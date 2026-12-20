/**
 * Public URL prefix when a reverse proxy serves this agent under `/code/`.
 * Keep in sync with web/src/lib/api/_http.js.
 *
 * The proxy may strip the prefix. Stripping it here as well supports direct
 * requests and gateways that forward the path unchanged.
 */
export const PUBLIC_MOUNT = '/code'

/** Strip PUBLIC_MOUNT from a request URL (path + query), if present. */
export function stripMountPath(url: string | undefined): string {
  if (!url) return '/'
  const q = url.indexOf('?')
  const path = q === -1 ? url : url.slice(0, q)
  const qs = q === -1 ? '' : url.slice(q)
  let next = path
  if (path === PUBLIC_MOUNT || path === `${PUBLIC_MOUNT}/`) next = '/'
  else if (path.startsWith(`${PUBLIC_MOUNT}/`)) {
    next = path.slice(PUBLIC_MOUNT.length) || '/'
  }
  return next + qs
}
