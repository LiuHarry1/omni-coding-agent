import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildAgentSpawnEnv } from '../desktop/agent-launch.mjs'
import { ServiceUnavailableError } from '../desktop/auth/client.mjs'
import { createSession } from '../desktop/auth/session.mjs'
import { createStore } from '../desktop/auth/store.mjs'
import { desktopRequestGate } from './server/auth/desktop.js'

describe('desktop-only identity', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-session-'))
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    fs.rmSync(root, { recursive: true, force: true })
  })

  function setup() {
    const storage = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: vi.fn(() => 'keyring'),
      encryptString: vi.fn((text: string) => Buffer.from(text)),
      decryptString: (bytes: Buffer) => bytes.toString(),
    }
    const store = createStore(root, storage)
    const user = {
      iss: 'baix-desktop',
      sub: 'alice',
      username: 'Alice',
      email: 'a@example.com',
    }
    const initial = {
      user,
      token: 'initial',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }
    const client = {
      login: vi.fn(async () => initial),
      refresh: vi.fn(async () => ({ ...initial, token: 'rotated' })),
      logout: vi.fn(async () => {}),
    }
    const onLock = vi.fn()
    const session = createSession({ client, store, onLock })
    const login = () => session.login(new AbortController().signal)
    return {
      client,
      onLock,
      session,
      login,
      store,
      storage,
      initial,
    }
  }

  it('does not bind a cancelled first sign-in', async () => {
    const { client, session, store, initial } = setup()
    const controller = new AbortController()
    const pending = session.login(controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(store.account()).toBeUndefined()
    expect(session.user()).toBeNull()
    expect(client.logout).toHaveBeenCalledWith(initial.token)
  })

  it('automatically binds existing data on first sign-in and rejects a different subject after sign-out', async () => {
    const { client, session, login, store, initial } = setup()
    const settings = path.join(root, 'settings.json')
    fs.writeFileSync(settings, '{}')
    expect(await login()).toBeNull()
    expect(fs.readFileSync(settings, 'utf8')).toBe('{}')
    expect(session.user()).toEqual({
      username: 'Alice',
      email: 'a@example.com',
    })
    const account = store.account()
    expect(account).toBeTruthy()
    session.logout()
    expect(store.load()).toBeNull()
    expect(store.account()).toBe(account)
    client.login.mockResolvedValueOnce({
      ...initial,
      user: { ...initial.user, sub: 'different' },
    })
    expect(await login()).toMatch(/another account/)
    expect(session.user()).toBeNull()
    expect(store.account()).toBe(account)
    expect(await login()).toBeNull()
    session.stop()
  })

  it('restores the binding after partial reset failure, not after success', async () => {
    const { store, session, login, client, initial } = setup()
    await login()
    session.stop()
    const rollback = store.prepareReset()
    fs.rmSync(root, { recursive: true })
    rollback()
    client.login.mockResolvedValue({
      ...initial,
      user: { ...initial.user, sub: 'different' },
    })
    expect(await login()).toMatch(/another account/)
    fs.rmSync(root, { recursive: true })
    expect(await login()).toBeNull()
    session.stop()
  })

  it('does not persist credentials with a plaintext storage backend', async () => {
    const { storage, store, login, session } = setup()
    storage.getSelectedStorageBackend.mockReturnValue('basic_text')
    await login()
    expect(storage.encryptString).not.toHaveBeenCalled()
    expect(store.account()).toBeTruthy()
    expect(store.load()).toBeNull()
    session.stop()
  })

  it('restores a valid login across restarts without interactive sign-in', async () => {
    const first = setup()
    await first.login()
    expect(first.storage.encryptString).toHaveBeenCalledOnce()
    first.session.stop()
    const restarted = setup()
    expect(await restarted.session.restore()).toBe(true)
    expect(restarted.client.refresh).toHaveBeenCalledWith(first.initial.token)
    expect(restarted.client.login).not.toHaveBeenCalled()
    expect(restarted.session.user()?.username).toBe('Alice')
    restarted.session.logout()
    expect(await setup().session.restore()).toBe(false)
  })

  it('requires online verification on every startup, keeping only a token for retry', async () => {
    const { client, session, login, store } = setup()
    await login()
    session.stop()
    client.refresh.mockRejectedValueOnce(new ServiceUnavailableError())
    await expect(session.restore()).rejects.toThrow(ServiceUnavailableError)
    expect(session.user()).toBeNull()
    expect(store.load()).toEqual({ token: 'initial' })
    expect(await session.restore()).toBe(true)
    expect(client.refresh).toHaveBeenCalledTimes(2)
    session.stop()
  })

  it('locks when the periodic online check cannot reach auth-service', async () => {
    const { client, session, login, onLock, store } = setup()
    await login()
    client.refresh.mockRejectedValueOnce(new ServiceUnavailableError())
    await vi.advanceTimersByTimeAsync(300_000)
    expect(onLock).toHaveBeenCalledWith('unavailable')
    expect(session.user()).toBeNull()
    expect(store.load()).toEqual({ token: 'initial' })
  })

  it('expires at the server deadline even if a scheduled request stalls', async () => {
    const { client, session, login, onLock, store, initial } = setup()
    initial.expires_at = Math.floor(Date.now() / 1000) + 301
    await login()
    client.refresh.mockImplementationOnce(() => new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(301_000)
    expect(onLock).toHaveBeenCalledWith('expired')
    expect(session.user()).toBeNull()
    expect(store.load()).toBeNull()
  })

  it('rotates on startup and locks immediately upon refusal on resume', async () => {
    const { client, session, login, onLock, store } = setup()
    await login()
    session.stop()
    expect(await session.restore()).toBe(true)
    expect(store.load()).toEqual({ token: 'rotated' })
    client.refresh.mockRejectedValueOnce(new Error('revoked'))
    expect(await session.recheck()).toBe(false)
    expect(client.refresh).toHaveBeenLastCalledWith('rotated')
    expect(onLock).toHaveBeenCalledOnce()
    expect(store.load()).toBeNull()
  })

  it('discards obsolete offline credentials without losing the account binding', async () => {
    const { client, session, login, store } = setup()
    await login()
    session.stop()
    const bound = store.account()
    store.save(bound, { grant: 'obsolete' })
    expect(await session.restore()).toBe(false)
    expect(store.load()).toBeNull()
    expect(store.account()).toBe(bound)
    expect(client.refresh).not.toHaveBeenCalled()
  })

  it('rejects a refresh that changes identity', async () => {
    const { client, session, login, store, initial } = setup()
    await login()
    const bound = store.account()
    client.refresh.mockResolvedValueOnce({
      ...initial,
      user: { ...initial.user, sub: 'other' },
    })
    expect(await session.recheck()).toBe(false)
    expect(session.user()).toBeNull()
    expect(store.account()).toBe(bound)
  })

  it('does not restore rejected tokens or accept a late refresh after logout', async () => {
    const { client, session, login, store } = setup()
    await login()
    session.stop()
    client.refresh.mockRejectedValueOnce(new Error('expired'))
    expect(await session.restore()).toBe(false)
    await login()
    const recheck = session.recheck()
    session.logout()
    expect(await recheck).toBe(false)
    expect(store.load()).toBeNull()
    expect(client.logout).toHaveBeenCalledWith('rotated')
  })
})

it('gates only SSO desktop requests with a per-process value, independent of Cloud auth', () => {
  const inherited = { BAIZE_DESKTOP_SESSION_SHA256: 'ignored' }
  const plain = buildAgentSpawnEnv('.', 4567, inherited)
  expect(desktopRequestGate(plain)).toBeNull()
  const sso = buildAgentSpawnEnv('.', 4567, inherited, {
    desktopSession: 'per-launch',
  })
  expect(sso.AUTH_ENABLED).toBe('false')
  expect(sso.BAIZE_DESKTOP_SESSION_SHA256).not.toBe('per-launch')
  const gate = desktopRequestGate(sso)!
  expect(gate({})).toBe(false)
  expect(gate({ 'x-baix-desktop': 'old' })).toBe(false)
  const headers = { 'x-baix-desktop': 'per-launch' }
  expect(gate(headers)).toBe(true)
  expect(headers).toEqual({})
  expect(
    desktopRequestGate({ ...sso, BAIZE_RUNTIME_PROFILE: 'cloud' }),
  ).toBeNull()
})
