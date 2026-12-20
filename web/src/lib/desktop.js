import { useEffect, useState } from 'react'

/** Desktop (Electron) bridge exposed via preload. No-op on web. */
export function isDesktop() {
  return Boolean(globalThis.desktop?.isDesktop)
}

/** The main process owns the session and replaces the window on sign-out. */
export function useDesktopSso() {
  const sso = isDesktop() ? globalThis.desktop.sso : null
  const [user, setUser] = useState()

  useEffect(() => {
    if (!sso) return
    let active = true
    sso.getUser().then(
      account => {
        if (active) setUser(account)
      },
      () => {
        if (active) setUser(null)
      },
    )
    return () => {
      active = false
    }
  }, [sso])

  return { sso, user }
}

export async function pickWorkspaceDir() {
  if (!isDesktop()) return null
  return globalThis.desktop.pickWorkspace()
}

export async function factoryResetDesktop(confirmation) {
  if (!isDesktop()) throw new Error('Factory reset requires the desktop app')
  return globalThis.desktop.factoryReset(confirmation)
}
