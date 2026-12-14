import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

/** Independent of Cloud identity: local requests keep the OS user's workspace. */
export function desktopRequestGate(env: NodeJS.ProcessEnv) {
  const digest = env.BAIZE_DESKTOP_SESSION_SHA256
  if (env.BAIZE_RUNTIME_PROFILE !== 'desktop' || digest === undefined)
    return null
  if (!/^[0-9a-f]{64}$/.test(digest))
    throw new Error('Invalid desktop session configuration')
  const expected = Buffer.from(digest, 'hex')
  return (headers: IncomingHttpHeaders) => {
    const value = headers['x-baix-desktop']
    delete headers['x-baix-desktop']
    return (
      typeof value === 'string' &&
      timingSafeEqual(createHash('sha256').update(value).digest(), expected)
    )
  }
}
