/**
 * Pure-Node fallback for `rg`. Activated transparently by utils/ripgrep.ts
 * when the system `rg` binary is not found (ENOENT). The goal is **output
 * byte-compatibility** with the rg subset our glob/grep tools emit, so
 * downstream parsers see identical lines either way.
 *
 * Supported rg flag subset (anything our tools actually emit):
 *
 *   File-listing mode (utils/glob.ts):
 *     --files --glob <pat> --sort=modified [--no-ignore] [--hidden]
 *
 *   Search modes (tools/GrepTool):
 *     --hidden --glob !<dir> ...               (VCS exclusions)
 *     --max-columns 500                         (silently honored)
 *     [-U --multiline-dotall]                   (multiline)
 *     [-i]                                      (case-insensitive)
 *     [-l | -c]                                 (files_with_matches | count)
 *     [-n]                                      (line numbers, content mode)
 *     [-C N | -B N | -A N]                      (context)
 *     [--type <name>]                           (limited mapping below)
 *     [--glob <pat>] ...                        (include/exclude filters)
 *     [-e <pattern>] | <pattern>                (pattern)
 *
 * The legacy string API ignores unknown flags. The structured Grep API
 * validates its subset and leaves formatting and limits to its caller.
 *
 * Output line formats (matching rg):
 *   --files       : '<path-relative-to-search-dir>'
 *   -l            : '<absolute-path>'
 *   -c            : '<absolute-path>:<count>'
 *   content w/ -n : '<absolute-path>:<lineno>:<text>'   (match)
 *                   '<absolute-path>-<lineno>-<text>'   (context)
 *                   '--'                                (between groups)
 *   content no -n : '<absolute-path>:<text>' / '<absolute-path>-<text>'
 *
 * Same exit-code semantics as rg: 0 = matches, 1 = no matches. We don't
 * surface that via exit codes here; we just return a string[] and let
 * the caller treat empty as "no matches".
 *
 * Gitignore behavior: when `--no-ignore` is NOT in args and the target
 * is inside a git work tree, we enumerate files via
 * `git ls-files --cached --others --exclude-standard` — the same set rg
 * would see when respecting .gitignore. This delegates all .gitignore /
 * .git/info/exclude / global gitignore precedence to git itself rather
 * than re-implementing it.
 */

import { glob as globPkg } from 'glob'
import { execFile, execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { setImmediate } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { GrepScan } from './grep/types.js'
import {
  DEPENDENCY_DIRECTORIES,
  VCS_DIRECTORIES,
} from '../constants/file_filters.js'

const MAX_FILES_SCANNED = 50_000
const MAX_FILE_BYTES = 2 * 1024 * 1024

// Rough rg --type table. rg's real table has 50+ entries; we cover the
// languages the model is most likely to ask about. Unrecognized type
// names match nothing (same observable behavior as `rg --type bogus`).
const TYPE_GLOBS: Record<string, string[]> = {
  js: ['*.js', '*.jsx', '*.cjs', '*.mjs'],
  ts: ['*.ts', '*.tsx', '*.cts', '*.mts'],
  py: ['*.py'],
  rust: ['*.rs'],
  go: ['*.go'],
  java: ['*.java'],
  c: ['*.c', '*.h'],
  cpp: ['*.cpp', '*.cc', '*.cxx', '*.hpp', '*.hh', '*.hxx'],
  cs: ['*.cs'],
  rb: ['*.rb'],
  php: ['*.php'],
  json: ['*.json'],
  yaml: ['*.yaml', '*.yml'],
  md: ['*.md', '*.markdown'],
  html: ['*.html', '*.htm'],
  css: ['*.css', '*.scss', '*.sass', '*.less'],
  sh: ['*.sh', '*.bash', '*.zsh'],
}

interface ParsedArgs {
  filesMode: boolean // --files
  sortModified: boolean // --sort=modified
  hidden: boolean // --hidden
  noIgnore: boolean // --no-ignore (we always behave as if true)
  caseInsensitive: boolean // -i
  multiline: boolean // -U + --multiline-dotall
  filesWithMatches: boolean // -l
  countMode: boolean // -c
  onlyMatching: boolean // -o (structured content only)
  showLineNumbers: boolean // -n
  context: number // -C
  before: number // -B
  after: number // -A
  maxColumns?: number // --max-columns
  type?: string // --type
  includeGlobs: string[] // --glob X
  excludeGlobs: string[] // --glob !X
  pattern?: string // positional or -e
}

function parseArgs(rawArgs: string[], structured = false): ParsedArgs {
  const p: ParsedArgs = {
    filesMode: false,
    sortModified: false,
    hidden: false,
    noIgnore: false,
    caseInsensitive: false,
    multiline: false,
    filesWithMatches: false,
    countMode: false,
    onlyMatching: false,
    showLineNumbers: false,
    context: 0,
    before: 0,
    after: 0,
    includeGlobs: [],
    excludeGlobs: [],
  }

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]
    switch (a) {
      case '--no-follow':
      case '--crlf':
      case '--json':
      case '--null':
      case '-H':
        break
      case '-o':
        p.onlyMatching = true
        break
      case '--files':
        p.filesMode = true
        break
      case '--hidden':
        p.hidden = true
        break
      case '--no-ignore':
        p.noIgnore = true
        break
      case '-i':
        p.caseInsensitive = true
        break
      case '-U':
      case '--multiline-dotall':
        p.multiline = true
        break
      case '-l':
        p.filesWithMatches = true
        break
      case '-c':
        p.countMode = true
        break
      case '-n':
        p.showLineNumbers = true
        break
      case '-C':
        p.context = parseInt(rawArgs[++i] ?? '0', 10) || 0
        break
      case '-B':
        p.before = parseInt(rawArgs[++i] ?? '0', 10) || 0
        break
      case '-A':
        p.after = parseInt(rawArgs[++i] ?? '0', 10) || 0
        break
      case '--max-columns':
        p.maxColumns = parseInt(rawArgs[++i] ?? '0', 10) || undefined
        break
      case '--type':
        p.type = rawArgs[++i]
        if (structured && !Object.hasOwn(TYPE_GLOBS, p.type ?? '')) {
          throw new Error(`Unknown or unsupported grep file type: ${p.type}`)
        }
        break
      case '--sort=modified':
        p.sortModified = true
        break
      case '-e':
        if (structured && p.pattern !== undefined) {
          throw new Error('Grep fallback does not support multiple patterns')
        }
        p.pattern = rawArgs[++i]
        break
      case '--glob': {
        const g = rawArgs[++i] ?? ''
        if (g.startsWith('!')) p.excludeGlobs.push(g.slice(1))
        else p.includeGlobs.push(g)
        break
      }
      default:
        if (structured) throw new Error(`Unsupported grep argument: ${a}`)
        if (a.startsWith('--sort=')) {
          p.sortModified = a === '--sort=modified'
          break
        }
        // Unrecognized flags are skipped. Unknown long flags with values
        // would mis-parse — but the only flags we emit are listed above.
        break
    }
  }

  if (structured) {
    if (p.filesMode || p.sortModified || (p.countMode && p.filesWithMatches))
      throw new Error('Unsupported grep fallback mode')
    if (p.pattern === undefined) throw new Error('Missing grep pattern (-e)')
    p.onlyMatching &&= !p.countMode && !p.filesWithMatches
    return p
  }

  // Pattern extraction. ripGrepRaw appends `target` to args when spawning
  // the real rg binary, but the fallback receives `args` WITHOUT the
  // appended target (target is passed as the separate runner parameter).
  // So every positional in `rawArgs` here is either the pattern or
  // unrelated. -e takes precedence over a positional pattern (rg behavior).
  let positional: string | undefined
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]
    if (
      a === '-C' ||
      a === '-B' ||
      a === '-A' ||
      a === '--max-columns' ||
      a === '--type' ||
      a === '-e' ||
      a === '--glob'
    ) {
      i++
      continue
    }
    if (a.startsWith('-')) continue
    positional = a // last positional wins
  }
  const ePattern = (() => {
    for (let i = 0; i < rawArgs.length - 1; i++) {
      if (rawArgs[i] === '-e') return rawArgs[i + 1]
    }
    return undefined
  })()
  if (ePattern !== undefined) p.pattern = ePattern
  else if (!p.filesMode && positional !== undefined) p.pattern = positional

  return p
}

interface MiniMatchOptions {
  dot: boolean
  strict?: boolean
}

function patternToRegex(globPat: string, opts: MiniMatchOptions): RegExp {
  // Minimal glob → regex. Supports **, *, ?, [..], {a,b}. Anchored full
  // path match against POSIX-style paths. Mirrors what minimatch would
  // do for the patterns rg accepts.
  let re = ''
  let i = 0
  while (i < globPat.length) {
    const c = globPat[i]
    if (c === '*') {
      if (globPat[i + 1] === '*') {
        // ** = any number of path segments
        if (opts.strict && globPat[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 3
          continue
        }
        re += '.*'
        i += 2
        if (globPat[i] === '/') i++
        continue
      }
      re += opts.dot ? '[^/]*' : '(?:(?!\\.)[^/])*'
    } else if (c === '?') {
      re += '[^/]'
    } else if (c === '[') {
      const close = globPat.indexOf(']', i + 1)
      if (opts.strict && (close < 0 || close === i + 1))
        throw new Error('unclosed or empty character class')
      if (close === -1) {
        re += '\\['
        i++
        continue
      }
      const cls = globPat.slice(i, close + 1)
      re += opts.strict ? cls.replace(/^\[!/, '[^') : cls
      i = close + 1
      continue
    } else if (c === '{') {
      const close = globPat.indexOf('}', i + 1)
      if (
        opts.strict &&
        (close < 0 || globPat.slice(i + 1, close).includes('{'))
      )
        throw new Error('unclosed or unsupported nested braces')
      if (close === -1) {
        re += '\\{'
        i++
        continue
      }
      const parts = globPat.slice(i + 1, close).split(',')
      re +=
        '(?:' +
        parts.map(p => patternToRegex(p, opts).source.slice(1, -1)).join('|') +
        ')'
      i = close + 1
      continue
    } else if (opts.strict && c === '}') {
      throw new Error('unexpected closing brace')
    } else if (opts.strict && c === '\\') {
      throw new Error('backslash escapes are unsupported')
    } else if (/[.+^$()|\\]/.test(c)) {
      re += '\\' + c
    } else {
      re += c
    }
    i++
  }
  return new RegExp('^' + re + '$', opts.strict ? 'su' : '')
}

// Validate even for empty directories or explicit file targets. Compile once,
// since a scan can apply dozens of exclusion globs to every candidate.
function grepFileFilter(parsed: ParsedArgs) {
  function compile(glob: string) {
    try {
      if (!glob) throw new Error('empty pattern')
      const pattern = glob.includes('/')
        ? glob.replace(/^\//, '')
        : `**/${glob}`
      return patternToRegex(pattern, { dot: parsed.hidden, strict: true })
    } catch (error) {
      throw new Error(`Invalid or unsupported grep glob "${glob}": ${error}`, {
        cause: error,
      })
    }
  }
  const includes = [
    ...parsed.includeGlobs,
    ...(parsed.type ? TYPE_GLOBS[parsed.type] : []),
  ].map(compile)
  const excludes = parsed.excludeGlobs.map(compile)
  return ({ rel }: { rel: string }) =>
    (!includes.length || includes.some(re => re.test(rel))) &&
    !excludes.some(re => re.test(rel))
}

function matchesAnyGlob(
  relPath: string,
  globs: string[],
  dot: boolean,
): boolean {
  if (globs.length === 0) return false
  for (const g of globs) {
    // rg's --glob is anchored to repo root by default; patterns without
    // `/` should also match basename (rg gitignore-style).
    if (patternToRegex(g, { dot }).test(relPath)) return true
    if (!g.includes('/')) {
      const base = relPath.split('/').pop() ?? ''
      if (patternToRegex(g, { dot }).test(base)) return true
    }
  }
  return false
}

/**
 * Try to enumerate files via `git ls-files --cached --others
 * --exclude-standard`, which yields the exact set rg would see when
 * respecting .gitignore (tracked + untracked-but-not-ignored). Returns
 * null when `target` is not inside a git work tree.
 *
 * This is how we honor rg's default-respect-.gitignore behavior in the
 * fallback without parsing .gitignore ourselves: let git decide what's
 * ignored, never re-implement the .gitignore precedence rules.
 */
async function gitListFiles(
  targetAbs: string,
  includeHidden: boolean,
  signal?: AbortSignal,
): Promise<string[] | null> {
  try {
    // `git ls-files` outputs paths relative to the repo root, not to
    // `target`. We pass `target` as the path filter so we only get what's
    // under it, then make paths relative to `target` ourselves.
    const args = [
      '-C',
      targetAbs,
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
    ]
    const options = { encoding: 'utf-8', maxBuffer: 50 * 1024 * 1024 } as const
    const out = signal
      ? (await promisify(execFile)('git', args, { ...options, signal })).stdout
      : execFileSync('git', args, {
          ...options,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
    const rels = out.split('\0').filter(Boolean)
    return includeHidden
      ? rels
      : rels.filter(r => !r.split('/').some(seg => seg.startsWith('.')))
  } catch {
    signal?.throwIfAborted()
    return null // not a git repo, or git not installed
  }
}

async function enumerateFiles(
  targetAbs: string,
  parsed: ParsedArgs,
  scan?: { result: GrepScan; signal: AbortSignal },
): Promise<{ abs: string; rel: string }[]> {
  const filter = scan && grepFileFilter(parsed)
  function select(paths: string[]) {
    if (scan && paths.length > MAX_FILES_SCANNED) scan.result.incomplete = true
    const entries = paths.slice(0, MAX_FILES_SCANNED).map(rel => ({
      abs: path.join(targetAbs, rel),
      rel: rel.replaceAll('\\', '/'),
    }))
    return filter
      ? entries.filter(filter)
      : applyIncludeExcludeFilters(entries, parsed)
  }

  let st: fs.Stats
  try {
    st = scan ? fs.lstatSync(targetAbs) : fs.statSync(targetAbs)
  } catch (error) {
    if (scan) throw error
    return []
  }
  if (st.isFile()) {
    return [{ abs: targetAbs, rel: path.basename(targetAbs) }]
  }
  if (scan && !st.isDirectory()) return []

  // ── Respect .gitignore path ────────────────────────────────────────
  // rg defaults to honoring .gitignore. Our caller suppresses that by
  // passing `--no-ignore` (utils/glob.ts does this when the env var
  // GLOB_NO_IGNORE=true, its default). When the flag is absent, defer
  // to git for the file list.
  if (!parsed.noIgnore) {
    const gitFiles = await gitListFiles(targetAbs, parsed.hidden, scan?.signal)
    if (gitFiles !== null) return select(gitFiles)
    // Not in a git repo → fall through to full walk. Matches rg behavior:
    // outside a git repo, .gitignore has nothing to consult, so default is
    // "see everything".
  }

  // ── Full walk (rg --no-ignore equivalent) ─────────────────────────
  // Ignore patterns mirror `constants/file_filters.ts` (VCS + dependency dirs).
  // Built here as `**/<name>/**` patterns because `glob`'s `ignore` option
  // uses gitignore-style globs — same shape we'd emit for ripgrep.
  const ignored = scan
    ? VCS_DIRECTORIES
    : [...VCS_DIRECTORIES, ...DEPENDENCY_DIRECTORIES]
  const fullWalkIgnore = ignored.map(d => `**/${d}/**`)
  const found = await globPkg('**/*', {
    cwd: targetAbs,
    nodir: true,
    dot: parsed.hidden,
    absolute: false,
    ignore: fullWalkIgnore,
    signal: scan?.signal,
  })

  return select(found)
}

function applyIncludeExcludeFilters(
  entries: { abs: string; rel: string }[],
  parsed: ParsedArgs,
): { abs: string; rel: string }[] {
  // rg semantics: --type and --glob includes act as a whitelist if any
  // are present; --glob !X excludes always subtract.
  const typeIncludes = parsed.type
    ? (TYPE_GLOBS[parsed.type.toLowerCase()] ?? [])
    : []
  const allIncludes = [...parsed.includeGlobs, ...typeIncludes]

  let out = entries
  if (allIncludes.length > 0) {
    out = out.filter(e => matchesAnyGlob(e.rel, allIncludes, parsed.hidden))
  }
  if (parsed.excludeGlobs.length > 0) {
    out = out.filter(
      e => !matchesAnyGlob(e.rel, parsed.excludeGlobs, parsed.hidden),
    )
  }
  return out
}

function readUtf8OrNull(abs: string, scan?: GrepScan): string | null {
  let buf: Buffer
  try {
    const st = scan ? fs.lstatSync(abs) : fs.statSync(abs)
    if (!st.isFile()) return null
    if (st.size > MAX_FILE_BYTES) {
      if (scan) scan.incomplete = true
      return null
    }
    buf = fs.readFileSync(abs)
  } catch {
    if (scan) scan.incomplete = true
    return null
  }
  if ((scan ? buf : buf.subarray(0, 8192)).includes(0)) return null
  return buf.toString('utf-8')
}

function grepRegex(parsed: ParsedArgs): RegExp {
  const pattern = parsed.pattern!
  // JS accepts lookarounds and backreferences that rg's Rust engine rejects.
  // Consume escaped pairs together so literal backslashes stay literal.
  let inClass = false
  for (const [token] of pattern.matchAll(/\\.|[[\]]|\(\?<?[=!]/gs)) {
    if (token === '[') inClass = true
    if (token === ']') inClass = false
    if (!inClass && (token.startsWith('(') || /^\\[1-9k]/.test(token)))
      throw new Error('Unsupported grep regex: lookaround or backreference')
    if (!parsed.multiline && (token === '\\n' || token === '\\r'))
      throw new Error('Newline in grep regex requires multiline mode')
  }
  if (!parsed.multiline && /[\r\n]/.test(pattern))
    throw new Error('Newline in grep regex requires multiline mode')
  try {
    return new RegExp(
      pattern,
      `gu${parsed.caseInsensitive ? 'i' : ''}${parsed.multiline ? 'ms' : ''}`,
    )
  } catch (error) {
    throw new Error(`Invalid or unsupported grep regex: ${error}`, {
      cause: error,
    })
  }
}

async function scanFile(
  path: string,
  text: string,
  regex: RegExp,
  parsed: ParsedArgs,
  scan: GrepScan,
  signal: AbortSignal,
) {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  const before = parsed.context || parsed.before
  const after = parsed.context || parsed.after
  let next = 0
  let afterEnd = 0

  // Delay trailing context until the next match is known: a later match
  // inside the window must never be emitted as context or duplicated.
  function context(end: number) {
    while (next < end) {
      scan.rows.push({
        path,
        lineNo: next + 1,
        kind: 'context',
        text: lines[next],
      })
      next++
    }
  }
  function emit(line: number, fragment: string) {
    if (line >= next) {
      context(Math.min(line, afterEnd))
      next = Math.max(next, line - before)
      context(line)
      next = line + 1
      afterEnd = next + after
    } else if (!parsed.onlyMatching) return
    scan.rows.push({ path, lineNo: line + 1, kind: 'match', text: fragment })
  }

  let matchCount = 0
  let line = 0
  // Even with -U, rg uses its matching-line counter for patterns that
  // cannot span lines. Keep simple literal/anchored patterns on that path.
  const multiline = parsed.multiline && /[.[\\\r\n]/.test(parsed.pattern!)
  let newline = multiline ? text.indexOf('\n') : -1
  let previousEnd = -1
  let steps = 0
  const inputs = multiline ? [text] : lines
  for (let i = 0; i < inputs.length; i++) {
    if (++steps % 16384 === 0) await setImmediate(undefined, { signal })
    if (parsed.filesWithMatches || (!multiline && !parsed.onlyMatching)) {
      regex.lastIndex = 0
      if (!regex.test(inputs[i])) continue
      if (parsed.filesWithMatches) {
        scan.files.push({ path, matchCount: 1 })
        return
      }
      if (parsed.countMode) matchCount++
      else emit(i, lines[i])
      continue
    }

    // matchAll advances even for zero-width matches, including astral Unicode.
    for (const match of inputs[i].matchAll(regex)) {
      if (++steps % 16384 === 0) await setImmediate(undefined, { signal })
      if (parsed.onlyMatching && !match[0].length) continue
      if (!multiline) {
        emit(i, match[0])
        continue
      }

      if (match.index === text.length && text.endsWith('\n')) break
      if (!match[0].length && match.index === previousEnd) continue
      previousEnd = match.index + match[0].length
      if (parsed.countMode) {
        matchCount++
        continue
      }
      // Offsets and indexOf both use UTF-16 units. Advance monotonically,
      // without slicing and re-counting the entire prefix for each match.
      while (newline !== -1 && newline < match.index) {
        line++
        newline = text.indexOf('\n', newline + 1)
      }
      const parts = match[0].replace(/\r?\n$/, '').split(/\r?\n/)
      for (let j = 0; j < parts.length; j++)
        emit(line + j, parsed.onlyMatching ? parts[j] : lines[line + j])
    }
  }
  context(Math.min(afterEnd, lines.length))
  if (matchCount) scan.files.push({ path, matchCount })
}

/** Structured Grep records, before sorting, paging or display truncation. */
export async function grepFallback(
  args: string[],
  target: string,
  signal: AbortSignal,
): Promise<GrepScan> {
  signal.throwIfAborted()
  const parsed = parseArgs(args, true)
  const regex = grepRegex(parsed)
  const result: GrepScan = { files: [], rows: [] }
  const entries = await enumerateFiles(path.resolve(target), parsed, {
    result,
    signal,
  })
  for (let i = 0; i < entries.length; i++) {
    if (i % 64 === 0) await setImmediate(undefined, { signal })
    const { abs } = entries[i]
    const text = readUtf8OrNull(abs, result)
    if (text) await scanFile(abs, text, regex, parsed, result, signal)
  }
  signal.throwIfAborted()
  return result
}

export async function ripGrepFallback(
  args: string[],
  target: string,
): Promise<string[]> {
  const parsed = parseArgs(args)

  const entries = await enumerateFiles(target, parsed)

  // ── --files (Glob) ───────────────────────────────────────────────
  if (parsed.filesMode) {
    // rg --sort=modified emits oldest-first; utils/glob.ts slices the
    // result without re-sorting, so we mirror that order here. Paths are
    // returned relative to searchDir (the caller joins them).
    const sorted = parsed.sortModified
      ? [...entries].sort((a, b) => {
          let aT = 0,
            bT = 0
          try {
            aT = fs.statSync(a.abs).mtimeMs
          } catch {
            /* ignore */
          }
          try {
            bT = fs.statSync(b.abs).mtimeMs
          } catch {
            /* ignore */
          }
          return aT - bT
        })
      : entries
    return sorted.map(e => e.rel)
  }

  if (parsed.pattern === undefined) return []

  // Compile regex. JS regex flags: `g` always, `i` if -i, `s` if multi-
  // line (so `.` matches newlines). When multiline is OFF we scan
  // line-by-line so '\n' doesn't appear in input.
  let regex: RegExp
  try {
    const flags =
      'g' + (parsed.caseInsensitive ? 'i' : '') + (parsed.multiline ? 's' : '')
    regex = new RegExp(parsed.pattern, flags)
  } catch {
    return []
  }

  // ── -l (files_with_matches) ──────────────────────────────────────
  if (parsed.filesWithMatches) {
    const out: { abs: string }[] = []
    for (const e of entries) {
      const text = readUtf8OrNull(e.abs)
      if (text === null) continue
      regex.lastIndex = 0
      if (regex.test(text)) out.push({ abs: e.abs })
    }
    // GrepTool sorts these by mtime itself, but rg also sorts by
    // (its own ordering); returning unsorted is fine — caller sorts.
    return out.map(e => e.abs)
  }

  // ── -c (count) ───────────────────────────────────────────────────
  if (parsed.countMode) {
    const out: string[] = []
    for (const e of entries) {
      const text = readUtf8OrNull(e.abs)
      if (text === null) continue
      regex.lastIndex = 0
      let count = 0
      let m: RegExpExecArray | null
      while ((m = regex.exec(text)) !== null) {
        count++
        if (m.index === regex.lastIndex) regex.lastIndex++
      }
      if (count > 0) out.push(`${e.abs}:${count}`)
    }
    return out
  }

  // ── content mode ─────────────────────────────────────────────────
  // Output format mirrors rg with -n: `<abs>:<lineno>:<text>` for match
  // lines, `<abs>-<lineno>-<text>` for context lines, `--` between
  // groups within the same file.
  const before = parsed.context || parsed.before
  const after = parsed.context || parsed.after
  const showN = parsed.showLineNumbers
  const maxColumns = parsed.maxColumns
  const lines: string[] = []

  for (const e of entries) {
    const text = readUtf8OrNull(e.abs)
    if (text === null) continue

    const fileLines = text.split('\n')
    const matchedLines = new Set<number>()

    if (parsed.multiline) {
      regex.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = regex.exec(text)) !== null) {
        const upto = text.slice(0, m.index)
        const startLine = upto.split('\n').length
        const endLine = startLine + m[0].split('\n').length - 1
        for (let ln = startLine; ln <= endLine; ln++) matchedLines.add(ln)
        if (m.index === regex.lastIndex) regex.lastIndex++
      }
    } else {
      for (let i = 0; i < fileLines.length; i++) {
        regex.lastIndex = 0
        if (regex.test(fileLines[i])) matchedLines.add(i + 1)
      }
    }

    if (matchedLines.size === 0) continue

    // Build merged windows of [start,end] line ranges, merge overlaps.
    const matched = [...matchedLines].sort((a, b) => a - b)
    const windows: Array<[number, number]> = []
    for (const ln of matched) {
      const s = Math.max(1, ln - before)
      const en = Math.min(fileLines.length, ln + after)
      const last = windows[windows.length - 1]
      if (last && s <= last[1] + 1) last[1] = Math.max(last[1], en)
      else windows.push([s, en])
    }

    for (let w = 0; w < windows.length; w++) {
      if (w > 0) lines.push('--')
      const [s, en] = windows[w]
      for (let i = s; i <= en; i++) {
        const isMatch = matchedLines.has(i)
        const sep = isMatch ? ':' : '-'
        let body = fileLines[i - 1] ?? ''
        if (maxColumns && body.length > maxColumns) {
          body = body.slice(0, maxColumns) + ' [... omitted ...]'
        }
        lines.push(`${e.abs}${sep}${showN ? `${i}${sep}` : ''}${body}`)
      }
    }
  }

  return lines
}
