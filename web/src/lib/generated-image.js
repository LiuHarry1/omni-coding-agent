import { getTur } from './tool-result.js'
import { fetchImageBlob } from '../hooks/useAuthedImage.js'

// Match the server's image upload allowlist. Never forward auth to a URL
// supplied by model text, a different session, or an arbitrary API endpoint.
export function isSessionImage(url, sessionId) {
  if (!sessionId || typeof url !== 'string') return false
  const prefix = `/sessions/${encodeURIComponent(sessionId)}/uploads/`
  return (
    url.startsWith(prefix) &&
    /^[\w-]+\.(png|jpe?g|webp|gif)$/.test(url.slice(prefix.length))
  )
}

const text = value => (typeof value === 'string' ? value : '')

export function generatedImage(part, sessionId) {
  const result = getTur(part)
  if (!isSessionImage(result?.url, sessionId)) return null
  const { width, height } = result
  const hasSize =
    Number.isInteger(width) &&
    width > 0 &&
    Number.isInteger(height) &&
    height > 0
  return {
    url: result.url,
    preview: isSessionImage(result.thumbnailUrl, sessionId)
      ? result.thumbnailUrl
      : result.url,
    filename: /^[^/\\]+\.png$/i.test(text(result.filename))
      ? result.filename
      : result.url.split('/').at(-1),
    projectPath: text(result.projectPath),
    description: text(result.description) || text(part.args?.description),
    ratio: hasSize ? width / height : 1,
  }
}

export async function transferImage(action, image, signal) {
  if (
    action === 'copy' &&
    (!navigator.clipboard?.write || !globalThis.ClipboardItem)
  ) {
    throw new Error(
      'Image copying is unavailable here. Download the PNG instead.',
    )
  }
  const original = fetchImageBlob(image.url, signal).then(blob => {
    signal.throwIfAborted()
    if (blob.type !== 'image/png') throw new Error('Original PNG unavailable.')
    return blob
  })
  if (action === 'copy') {
    // Start the clipboard write during the click, including on Safari.
    // A browser may deny the write without ever reading the promised blob.
    original.catch(() => {})
    return navigator.clipboard.write([
      new ClipboardItem({ 'image/png': original }),
    ])
  }
  const href = URL.createObjectURL(await original)
  try {
    const link = document.createElement('a')
    link.href = href
    link.download = image.filename
    link.click()
  } finally {
    URL.revokeObjectURL(href)
  }
}
