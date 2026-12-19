/**
 * Unified loader for flat markdown-frontmatter extensions (agents, commands).
 *
 * Skills have their own loader (`skills/loadSkillsDir.ts`) because they are *folders*
 * with bundled assets, not flat `.md` files — but both share the project
 * directory walk in `utils/app-dir.ts`.
 *
 * Directory layout:
 *
 *   {managed}/.ai-agent/agents|commands/   # policySettings
 *   ~/.ai-agent/agents|commands/
 *   <ancestor>/.ai-agent/agents|commands/
 *
 * Resolution: managed > deepest project > user > plugin.
 */

import { promises as fs } from 'fs'
import * as path from 'path'
import matter from 'gray-matter'
import { getProjectAppDirsUpToHome } from './app-dir.js'
import { getExtensionDir } from './managed-path.js'

/** Flat-file kinds. Skills live in folders and use their own loader. */
export type FlatMarkdownKind = 'agents' | 'commands'

/**
 * Where an extension was discovered. `"plugin"` is lowest; `"managed"` is
 * policy and highest (see `sourceRank`).
 */
export type ExtensionSource = 'plugin' | 'user' | 'project' | 'managed'

/**
 * Override precedence (higher wins on duplicate name):
 * managed > project > user > plugin.
 */
export function sourceRank(source: ExtensionSource): number {
  switch (source) {
    case 'plugin':
      return 0
    case 'user':
      return 1
    case 'project':
      return 2
    case 'managed':
      return 3
  }
}

export interface MarkdownFile {
  /** Absolute path to the .md file. */
  filePath: string
  /** Absolute base directory the file was discovered under. */
  baseDir: string
  /** Where the file came from — used for priority resolution and UI display. */
  source: ExtensionSource
  /** Parsed YAML frontmatter (raw — per-kind parsers narrow this). */
  frontmatter: Record<string, unknown>
  /** Markdown body with the `--- frontmatter ---` block stripped. */
  body: string
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const files: string[] = []
  const visitedDirs = new Set<string>()

  async function walk(currentDir: string): Promise<void> {
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true })
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') return
      throw e
    }

    try {
      const stats = await fs.stat(currentDir)
      if (stats.isDirectory()) {
        const dirKey =
          stats.dev !== undefined && stats.ino !== undefined
            ? `${stats.dev}:${stats.ino}`
            : await fs.realpath(currentDir)
        if (visitedDirs.has(dirKey)) return
        visitedDirs.add(dirKey)
      }
    } catch {
      return
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name)
      try {
        if (entry.isSymbolicLink()) {
          const stats = await fs.stat(fullPath)
          if (stats.isDirectory()) await walk(fullPath)
          else if (stats.isFile() && entry.name.toLowerCase().endsWith('.md')) {
            files.push(fullPath)
          }
        } else if (entry.isDirectory()) {
          await walk(fullPath)
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          files.push(fullPath)
        }
      } catch {
        // skip inaccessible entries
      }
    }
  }

  await walk(dir)
  return files
}

async function readAndParse(
  filePath: string,
  baseDir: string,
  source: ExtensionSource,
): Promise<MarkdownFile | null> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf-8')
  } catch (e: unknown) {
    console.warn(
      `[markdown-loader] failed to read ${filePath}: ${(e as Error).message}`,
    )
    return null
  }

  let parsed: matter.GrayMatterFile<string>
  try {
    parsed = matter(raw)
  } catch (e: unknown) {
    console.warn(
      `[markdown-loader] invalid YAML frontmatter in ${filePath}: ${(e as Error).message}`,
    )
    return null
  }

  return {
    filePath,
    baseDir,
    source,
    frontmatter: (parsed.data ?? {}) as Record<string, unknown>,
    body: parsed.content ?? '',
  }
}

/**
 * Read + parse every `.md` file under `dir` (recursive), tagging each with
 * `source`. Returns an empty array when the directory is absent. Exposed so
 * the plugin loader can scan arbitrary `<plugin>/agents` and
 * `<plugin>/commands` directories with the same parsing path as built-in config.
 */
export async function loadMarkdownFilesFromDir(
  dir: string,
  source: ExtensionSource,
): Promise<MarkdownFile[]> {
  const paths = await listMarkdownFiles(dir)
  const files = await Promise.all(paths.map(p => readAndParse(p, dir, source)))
  return files.filter((f): f is MarkdownFile => f !== null)
}

/**
 * Read + parse a single `.md` file (its directory becomes `baseDir`). Returns
 * null if the file is missing or has invalid frontmatter. Used by the plugin
 * loader for manifest-specified single-file component paths.
 */
export async function loadMarkdownFile(
  filePath: string,
  source: ExtensionSource,
): Promise<MarkdownFile | null> {
  return readAndParse(filePath, path.dirname(filePath), source)
}

/**
 * Load all `.md` files for a flat extension kind.
 * Managed is always loaded; then user + project (when enabled).
 *
 * Returned list is unordered for merge purposes — callers sort via
 * `sourceRank` (managed wins on name collision).
 */
export async function loadMarkdownConfigs(
  kind: FlatMarkdownKind,
  cwd: string,
): Promise<MarkdownFile[]> {
  // `getProjectAppDirsUpToHome` returns deepest-first; reverse → shallow-first
  // so deeper project paths still win among project sources when sorted equal.
  const projectAppDirs = getProjectAppDirsUpToHome(cwd).slice().reverse()
  const userDir = getExtensionDir('user', kind)
  const managedDir = getExtensionDir('managed', kind)
  // projectAppDirs are already `…/.ai-agent` roots; kind dir = join(appDir, kind)
  // ≡ getExtensionDir('project', kind, ancestor) when ancestor = dirname(appDir).

  const [managedPaths, userPaths, ...projectPathLists] = await Promise.all([
    listMarkdownFiles(managedDir),
    listMarkdownFiles(userDir),
    ...projectAppDirs.map(appDir => listMarkdownFiles(path.join(appDir, kind))),
  ])

  const managedFiles = await Promise.all(
    managedPaths.map(p => readAndParse(p, managedDir, 'managed')),
  )
  const userFiles = await Promise.all(
    userPaths.map(p => readAndParse(p, userDir, 'user')),
  )
  const projectFilesNested = await Promise.all(
    projectPathLists.map((paths, i) => {
      const kindDir = path.join(projectAppDirs[i]!, kind)
      return Promise.all(paths.map(p => readAndParse(p, kindDir, 'project')))
    }),
  )

  return [...managedFiles, ...userFiles, ...projectFilesNested.flat()].filter(
    (f): f is MarkdownFile => f !== null,
  )
}

export {
  getAppDirName,
  getUserSubdir,
  getProjectAppDirsUpToHome,
} from './app-dir.js'
