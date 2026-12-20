/**
 * Workspace HTTP client. Talks to the `/workspace/*` module on the server,
 * which is itself decoupled from the agent/session/MCP routes.
 *
 * Owned by the workspace IDE feature. Nothing in `agent.js` should import
 * this file, and nothing here should import from `agent.js` — the only
 * shared code is the tiny `fetchJSON` helper.
 */
import { fetchJSON, apiUrl, postForm, withAuth } from './_http.js'
import { handleUnauthorized } from '../auth.js'
import { fileName } from '../utils.js'

const json = body => ({
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export const workspaceApi = {
  getRoot: () => fetchJSON('/workspace'),

  reset: (confirmation = 'RESET') =>
    fetchJSON('/workspace/reset', {
      method: 'POST',
      ...json({ confirmation }),
    }),

  listDir: (dir, showHidden = false) => {
    const params = new URLSearchParams({ dir })
    if (showHidden) params.set('showHidden', '1')
    return fetchJSON(`/workspace/list?${params}`)
  },

  /** @-mention autocomplete — fuzzy search over workspace files. */
  searchFiles: (q, dir, limit = 15, showHidden = false) => {
    const params = new URLSearchParams({
      q,
      limit: String(limit),
    })
    if (dir) params.set('dir', dir)
    if (showHidden) params.set('showHidden', '1')
    return fetchJSON(`/workspace/search?${params}`)
  },

  getFile: path =>
    fetchJSON(`/workspace/file?path=${encodeURIComponent(path)}`),

  /** Create a new file. Fails (409) if it already exists. */
  createFile: (path, content = '') =>
    fetchJSON('/workspace/file', {
      method: 'POST',
      ...json({ path, content }),
    }),

  /**
   * Save edits to an existing file. Pass `mtimeMs` (from a prior read) to
   * enable optimistic-concurrency: the server returns 409 if the file was
   * modified externally since then.
   */
  saveFile: (path, content, mtimeMs) =>
    fetchJSON('/workspace/file', {
      method: 'PUT',
      ...json({ path, content, mtimeMs }),
    }),

  createFolder: path =>
    fetchJSON('/workspace/mkdir', { method: 'POST', ...json({ path }) }),

  removeEntry: path =>
    fetchJSON(`/workspace/entry?path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
    }),

  // ── Binary transfer ─────────────────────────────────────
  /**
   * Upload one or more files into `dir`.
   *
   * @param {string} dir       Absolute target directory.
   * @param {FileList|File[]} files
   * @param {(pct:number)=>void} [onProgress]  0–100.
   * @returns {Promise<{dir:string, uploaded:Array<{name,path,size}>}>}
   */
  uploadFiles: (dir, files, onProgress) => {
    const form = new FormData()
    form.append('dir', dir)
    for (const f of files) form.append('file', f)
    return postForm('/workspace/upload', form, onProgress)
  },

  /** API path that streams a file (or a zip of a directory) as a download. */
  downloadPath: path => `/workspace/download?path=${encodeURIComponent(path)}`,

  /** URL that streams a file (or a zip of a directory) as a download. */
  downloadUrl: path => apiUrl(workspaceApi.downloadPath(path)),

  // ── Git (read-only) ─────────────────────────────────────
  gitStatus: () => fetchJSON('/workspace/git/status'),
  gitDiff: path =>
    fetchJSON(`/workspace/git/diff?path=${encodeURIComponent(path)}`),
}

function filenameFromContentDisposition(header) {
  if (!header) return null
  const star = header.match(/filename\*=UTF-8''([^;\n]+)/i)
  if (star) {
    try {
      return decodeURIComponent(star[1])
    } catch {}
  }
  const quoted = header.match(/filename="([^"]+)"/i)
  if (quoted) return quoted[1]
  const plain = header.match(/filename=([^;\n]+)/i)
  if (plain) return plain[1].trim()
  return null
}

async function fetchAuthenticatedResource(resourcePath) {
  const res = await fetch(apiUrl(resourcePath), withAuth())
  if (res.status === 401) {
    handleUnauthorized()
    throw new Error('Unauthorized')
  }
  if (!res.ok) {
    let detail = ''
    try {
      const body = await res.json()
      detail = body?.error ? `: ${body.error}` : ''
    } catch {}
    const err = new Error(`HTTP ${res.status}${detail}`)
    err.status = res.status
    throw err
  }
  return res
}

/** Fetch a download with auth headers (anchor href can't send them). */
async function fetchDownloadBlob(resourcePath, path) {
  const res = await fetchAuthenticatedResource(resourcePath)
  const blob = await res.blob()
  const name =
    filenameFromContentDisposition(res.headers.get('Content-Disposition')) ||
    fileName(path)
  return { blob, name }
}

/**
 * Trigger a browser download for `path` (file or directory-as-zip) by
 * fetching with auth and clicking a transient anchor. Kept out of
 * `workspaceApi` because it touches the DOM rather than the network.
 * `resourcePath` picks the download endpoint (local folder by default).
 */
export async function triggerDownload(
  path,
  resourcePath = workspaceApi.downloadPath(path),
) {
  const { blob, name } = await fetchDownloadBlob(resourcePath, path)
  const url = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * Authenticated blob URL for inline previews (e.g. images). Caller must
 * revoke the URL when done.
 */
export async function fetchAuthenticatedBlobUrl(
  path,
  resourcePath = workspaceApi.downloadPath(path),
) {
  const { blob } = await fetchDownloadBlob(resourcePath, path)
  return URL.createObjectURL(blob)
}

/**
 * Blob URLs inherit the app origin but not the response CSP. Give SVG an
 * opaque origin instead, even if the image is opened in a separate tab.
 */
export async function fetchAuthenticatedResourceBlobUrl(resourcePath) {
  const res = await fetchAuthenticatedResource(resourcePath)
  const blob = await res.blob()
  if (blob.type.split(';')[0].trim() === 'image/svg+xml') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(blob)
    })
  }
  return URL.createObjectURL(blob)
}
