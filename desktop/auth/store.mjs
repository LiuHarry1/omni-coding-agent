import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'

// Store the non-secret binding even if the OS cannot protect credentials.
// The binding and encrypted login always change together, in one rename.
export function createStore(root, safeStorage) {
  const file = path.join(root, '.desktop-account.json')
  function canPersist() {
    return (
      safeStorage.isEncryptionAvailable() &&
      safeStorage.getSelectedStorageBackend?.() !== 'basic_text'
    )
  }
  function read() {
    let data
    try {
      data = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    const record = JSON.parse(data)
    if (!/^[a-f0-9]{64}$/.test(record?.account ?? ''))
      throw new Error('Invalid desktop account binding')
    return record
  }
  function write(account, session) {
    const record = { account }
    if (session && canPersist()) {
      record.encrypted = safeStorage
        .encryptString(JSON.stringify(session))
        .toString('base64')
    }
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID()}`
    try {
      fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      fs.renameSync(tmp, file)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }
  return {
    account: () => read()?.account,
    // A damaged binding must block normal sign-in, but not an explicit RESET.
    // If recursive deletion fails after removing this file, restore the exact
    // record (including an unreadable one) so the profile stays bound.
    prepareReset() {
      if (!fs.existsSync(file)) return () => {}
      const snapshot = fs.readFileSync(file)
      return () => {
        if (fs.existsSync(file)) return
        fs.mkdirSync(root, { recursive: true, mode: 0o700 })
        fs.writeFileSync(file, snapshot, { flag: 'wx', mode: 0o600 })
      }
    },
    load() {
      const record = read()
      if (!record?.encrypted || !canPersist()) return null
      return JSON.parse(
        safeStorage.decryptString(Buffer.from(record.encrypted, 'base64')),
      )
    },
    save(account, session) {
      const existing = read()
      if (existing && existing.account !== account)
        throw new Error('Account mismatch')
      write(account, session)
    },
    clearSession() {
      const record = read()
      if (record?.encrypted) write(record.account)
    },
  }
}

export function accountId({ iss, sub }) {
  return createHash('sha256')
    .update(JSON.stringify([iss, sub]))
    .digest('hex')
}
