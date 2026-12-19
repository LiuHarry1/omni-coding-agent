import * as fs from 'fs'
import { createRequire } from 'module'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildAgentSpawnEnv,
  resolveWorkspaceSeedDir,
} from '../desktop/agent-launch.mjs'

type StageModule = {
  computerUseRequested: (env: NodeJS.ProcessEnv) => boolean
  stage: (
    target: string,
    opts: { env: NodeJS.ProcessEnv; dir: string },
  ) => boolean
}

const require = createRequire(import.meta.url)
const staging = require('../scripts/stage-cua-driver.cjs') as StageModule
const builderConfigPath =
  require.resolve('../desktop/electron-builder.config.cjs')

function packedSeed(env: NodeJS.ProcessEnv): string {
  const previous = process.env.BAIZE_COMPUTER_USE
  if (env.BAIZE_COMPUTER_USE === undefined)
    delete process.env.BAIZE_COMPUTER_USE
  else process.env.BAIZE_COMPUTER_USE = env.BAIZE_COMPUTER_USE
  try {
    delete require.cache[builderConfigPath]
    const config = require(builderConfigPath) as {
      extraResources: Array<{ from: string; to: string }>
    }
    return config.extraResources.find(r => r.to === 'workspace-seed')!.from
  } finally {
    if (previous === undefined) delete process.env.BAIZE_COMPUTER_USE
    else process.env.BAIZE_COMPUTER_USE = previous
  }
}

const temps: string[] = []
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-cua-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('desktop analytics', () => {
  const url = 'https://analytics.example'
  function launch(root: string, desktopSession?: string, packaged = true) {
    return buildAgentSpawnEnv(
      root,
      4567,
      {
        ANALYTICS_URL: 'https://cloud.example',
        ANALYTICS_APP_VERSION: 'inherited',
        ANALYTICS_PREVIEWS: 'true',
        ANALYTICS_INGEST_API_KEY: 'inherited',
      },
      { packaged, appDataDir: root, appVersion: '1.0.0', desktopSession },
    )
  }

  it.each(['anonymous', 'sso'])('defaults to off for %s', edition => {
    const root = temp()
    const file = path.join(root, `telemetry-${edition}.json`)
    const session = edition === 'sso' ? 'test' : undefined
    for (const prefs of [
      undefined,
      '{',
      JSON.stringify({ enabled: false, url }),
      JSON.stringify({ enabled: true, previews: true }),
      JSON.stringify({ enabled: true, url: 'http://analytics.example' }),
      JSON.stringify({ enabled: true, url, scope: 'other' }),
    ]) {
      if (prefs !== undefined) fs.writeFileSync(file, prefs)
      expect(launch(root, session)).toMatchObject({
        ANALYTICS_URL: '',
        ANALYTICS_APP_VERSION: '',
        ANALYTICS_PREVIEWS: 'false',
        ANALYTICS_INGEST_API_KEY: '',
      })
    }
  })

  it('keeps opt-in local to one edition and requires separate preview consent', () => {
    const root = temp()
    const file = path.join(root, 'telemetry-anonymous.json')
    fs.writeFileSync(file, JSON.stringify({ enabled: true, url }))
    expect(launch(root)).toMatchObject({
      ANALYTICS_URL: url,
      ANALYTICS_APP_VERSION: '1.0.0',
      ANALYTICS_PREVIEWS: 'false',
    })
    expect(launch(root, 'test').ANALYTICS_URL).toBe('')
    expect(launch(root, undefined, false).ANALYTICS_URL).toBe('')
  })
})

describe('workspace seed per pack', () => {
  it('packs the computer-use seed only when BAIZE_COMPUTER_USE is set', () => {
    expect(packedSeed({})).toBe('deploy/desktop/workspace-seed')
    expect(packedSeed({ BAIZE_COMPUTER_USE: '1' })).toBe(
      'deploy/desktop-computer-use/workspace-seed',
    )
  })

  it('picks the same seed in dev mode', () => {
    const root = temp()
    for (const variant of ['desktop', 'desktop-computer-use']) {
      fs.mkdirSync(path.join(root, 'deploy', variant, 'workspace-seed'), {
        recursive: true,
      })
    }
    expect(resolveWorkspaceSeedDir(root, { env: {} })).toBe(
      path.join(root, 'deploy', 'desktop', 'workspace-seed'),
    )
    expect(
      resolveWorkspaceSeedDir(root, { env: { BAIZE_COMPUTER_USE: '1' } }),
    ).toBe(path.join(root, 'deploy', 'desktop-computer-use', 'workspace-seed'))
  })
})

describe('cua-driver staging', () => {
  it('bundles cua-driver only when BAIZE_COMPUTER_USE asks for it', () => {
    expect(staging.computerUseRequested({ BAIZE_COMPUTER_USE: '1' })).toBe(true)
    expect(staging.computerUseRequested({ BAIZE_COMPUTER_USE: 'TRUE' })).toBe(
      true,
    )
    expect(staging.computerUseRequested({})).toBe(false)
    expect(staging.computerUseRequested({ BAIZE_COMPUTER_USE: '0' })).toBe(
      false,
    )
  })

  it('empties the stage directory when computer use is off', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const dir = path.join(temp(), 'cua-driver')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'cua-driver.exe'), 'left over')

    expect(staging.stage('win32-x64', { env: {}, dir })).toBe(false)
    expect(fs.readdirSync(dir)).toEqual(['manifest.json'])
    expect(
      JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')),
    ).toMatchObject({ present: false, computerUse: false })
  })

  it('copies the binary when computer use is on, and fails without one', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const root = temp()
    const source = path.join(root, 'source-cua-driver')
    fs.writeFileSync(source, 'binary')
    const dir = path.join(root, 'cua-driver')
    const target = `${process.platform}-${process.arch}`
    const executable =
      process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'

    expect(
      staging.stage(target, {
        env: { BAIZE_COMPUTER_USE: '1', CUA_DRIVER_BIN: source },
        dir,
      }),
    ).toBe(true)
    expect(fs.readFileSync(path.join(dir, executable), 'utf8')).toBe('binary')

    expect(() =>
      staging.stage(target, {
        env: {
          BAIZE_COMPUTER_USE: '1',
          CUA_DRIVER_BIN: path.join(root, 'missing'),
        },
        dir,
      }),
    ).toThrow('BAIZE_COMPUTER_USE is set but no cua-driver binary was found')
  })
})
