import { apiUrl, withAuth } from './api/_http.js'

async function isUnavailable(path) {
  const query = new URLSearchParams({ environmentId: 'local', path })
  try {
    const res = await fetch(
      apiUrl(`/environments/fs/stat?${query}`),
      withAuth({ cache: 'no-store', signal: AbortSignal.timeout(5000) }),
    )
    if (res.status !== 200 && res.status !== 404) return false
    const stat = await res.json()
    // Auth can hide the entire environment behind an unqualified 404.
    return res.status === 404
      ? stat.code === 'ENOENT' || stat.code === 'ENOTDIR'
      : stat.type === 'file' || stat.type === 'other'
  } catch {
    // A failed probe is not evidence that the project disappeared.
    return false
  }
}

/** @param {string[]} paths @returns {Promise<Set<string>>} */
export async function unavailableFolders(paths) {
  const pending = new Set(
    paths.filter(
      path => typeof path === 'string' && /^(\/|[a-z]:[\\/])/i.test(path),
    ),
  )
  const missing = new Set()
  const iterator = pending.values()
  async function probe() {
    for (const path of iterator) {
      if (await isUnavailable(path)) missing.add(path)
    }
  }
  await Promise.all(Array.from({ length: Math.min(pending.size, 6) }, probe))
  return missing
}

const desktop = globalThis.desktop
export const openFolderLabel =
  desktop?.isDesktop && typeof desktop.openProjectFolder === 'function'
    ? ({
        darwin: 'Open in Finder',
        win32: 'Open in File Explorer',
        linux: 'Open in File Manager',
      }[desktop.platform] ?? null)
    : null

export async function openProjectFolder(cwd) {
  if (!openFolderLabel)
    throw new Error('Opening folders requires the desktop app')
  return desktop.openProjectFolder(cwd)
}
