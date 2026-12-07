import { describe, expect, it } from 'vitest'
import {
  CHROME,
  EDGE,
  installedBrowserPath,
  parseLoopbackListeners,
  parseWindowsCommandLine,
  userDataDirFromCommandLine,
} from './remote-debugging.js'

const DEFAULT_DIR = 'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data'

describe('Chrome command line', () => {
  it('splits Windows argv with quotes and backslashes', () => {
    expect(
      parseWindowsCommandLine(
        '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="D:\\My Profile" a\\\\"b c"',
      ),
    ).toEqual([
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      '--user-data-dir=D:\\My Profile',
      'a\\b c',
    ])
  })

  it('uses the default profile when argv names none', () => {
    expect(
      userDataDirFromCommandLine(
        '"chrome.exe" --flag-switches-begin',
        DEFAULT_DIR,
      ),
    ).toBe(DEFAULT_DIR)
  })

  it('reads both --user-data-dir forms and refuses ambiguity', () => {
    expect(
      userDataDirFromCommandLine(
        'chrome.exe "--user-data-dir=D:\\Profile"',
        DEFAULT_DIR,
      ),
    ).toBe('D:\\Profile')
    expect(
      userDataDirFromCommandLine(
        'chrome.exe --user-data-dir "D:\\Profile"',
        DEFAULT_DIR,
      ),
    ).toBe('D:\\Profile')
    expect(
      userDataDirFromCommandLine(
        'chrome.exe --user-data-dir=D:\\A --user-data-dir=D:\\B',
        DEFAULT_DIR,
      ),
    ).toBeNull()
    expect(
      userDataDirFromCommandLine(
        'chrome.exe --user-data-dir=relative',
        DEFAULT_DIR,
      ),
    ).toBeNull()
  })
})

describe('installed browser', () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
  }

  it('checks per-machine installs before the per-user one', () => {
    const present = new Set([
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    ])
    const exists = (file: string) => present.has(file)
    expect(installedBrowserPath(EDGE, env, exists)).toBe(
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    )
    expect(installedBrowserPath(CHROME, env, exists)).toBe(
      'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    )
    expect(installedBrowserPath(CHROME, env, () => false)).toBeNull()
  })
})

describe('loopback listeners', () => {
  const netstat = [
    '活动连接',
    '  协议  本地地址          外部地址        状态           PID',
    '  TCP    127.0.0.1:9223         0.0.0.0:0              LISTENING       13520',
    '  TCP    0.0.0.0:9300           0.0.0.0:0              LISTENING       13520',
    '  TCP    127.0.0.1:9223         127.0.0.1:50000        ESTABLISHED     13520',
    '  TCP    127.0.0.1:9555         0.0.0.0:0              LISTENING       999',
    '  TCP    [::1]:9224             [::]:0                 LISTENING       13520',
  ].join('\r\n')

  it('keeps loopback listeners of that pid only, whatever the locale', () => {
    expect(parseLoopbackListeners(netstat, 13520)).toEqual([9223, 9224])
    expect(parseLoopbackListeners(netstat, 999)).toEqual([9555])
    expect(parseLoopbackListeners(netstat, 1)).toEqual([])
  })
})
