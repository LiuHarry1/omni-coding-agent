import { buildRgExcludeGlobs } from '../../constants/file_filters.js'
import type { GrepArgs } from './types.js'

export const MAX_COLUMNS = 500

function splitGlobs(value: string): string[] {
  const patterns: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '{') depth++
    if (ch === '}') depth--
    if (!depth && (ch === ',' || /\s/.test(ch))) {
      if (i > start) patterns.push(value.slice(start, i))
      start = i + 1
    }
  }
  if (start < value.length) patterns.push(value.slice(start))
  return patterns
}

export function grepContext(args: GrepArgs) {
  const both = args.context ?? args['-C']
  return { before: both ?? args['-B'] ?? 0, after: both ?? args['-A'] ?? 0 }
}

export function buildGrepArgs(args: GrepArgs): string[] {
  const argv = [
    '--hidden',
    '--no-follow',
    '--crlf',
    '--max-columns',
    String(MAX_COLUMNS),
  ]
  if (args.multiline) argv.push('-U', '--multiline-dotall')
  if (args['-i']) argv.push('-i')
  if (args.output_mode === 'content') {
    // Always collect line numbers; -n:false only changes the presentation.
    argv.push('--json', '-n')
    if (args['-o']) argv.push('-o')
    const { before, after } = grepContext(args)
    if (before) argv.push('-B', String(before))
    if (after) argv.push('-A', String(after))
  } else if (args.output_mode === 'count') {
    argv.push('-c', '-H', '--null')
  } else {
    argv.push('-l', '--null')
  }
  if (args.type) argv.push('--type', args.type)
  for (const pattern of splitGlobs(args.glob ?? ''))
    argv.push('--glob', pattern)
  argv.push(...buildRgExcludeGlobs('vcs'), '-e', args.pattern)
  return argv
}
