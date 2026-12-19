/**
 * Load an authenticated image URL into a blob: object URL.
 * Used for /sessions/.../uploads/... and /sessions/.../browser/... under SSO.
 */
import { useEffect, useState } from 'react'
import { apiUrl, withAuth } from '../lib/api/_http.js'

export async function fetchImageBlob(path, signal) {
  const res = await fetch(apiUrl(path), withAuth({ signal }))
  if (!res.ok) throw new Error(`Image unavailable (${res.status})`)
  return res.blob()
}

export function useAuthedImage(path) {
  const [loaded, setLoaded] = useState(null)
  const direct = /^(?:data:|blob:|https?:\/\/)/i.test(path)

  useEffect(() => {
    if (!path || direct) return
    const controller = new AbortController()
    let objectUrl = null

    fetchImageBlob(path, controller.signal)
      .then(blob => {
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        setLoaded({ path, src: objectUrl, failed: false })
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setLoaded({ path, src: null, failed: true })
      })

    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [path, direct])

  if (direct) return { src: path, failed: false }
  // Never paint a previous session's image while the next request is pending.
  return loaded && loaded.path === path ? loaded : { src: null, failed: false }
}
