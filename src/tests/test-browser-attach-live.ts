/**
 * Conformance suite against the attach backend: the user's own running Chrome
 * over its built-in remote debugging.
 *
 * Needs Chrome 144+. The backend opens chrome://inspect/#remote-debugging when
 * remote debugging is off; tick "Allow remote debugging for this browser
 * instance" there and click Allow by hand. The suite opens and closes its own
 * tabs; the user's tabs are never listed or touched.
 *
 * Run: npx tsx src/tests/test-browser-attach-live.ts
 * Edge: set ATTACH_BROWSER=edge (default: auto, Chrome first).
 */
import {
  createAttachedBackend,
  disconnectAttachedChrome,
} from '../browser/backends/attached.js'
import {
  runBrowserToolSuite,
  startFixtureServer,
} from './browser-tool-suite.js'

const browser = (process.env.ATTACH_BROWSER ?? 'auto') as
  'auto' | 'chrome' | 'edge'

async function main() {
  const server = await startFixtureServer()
  try {
    // Wait for Allow here, so the suite's tool timeouts never include it.
    console.log(
      `connecting to ${browser}; tick the remote debugging box and click Allow`,
    )
    const started = Date.now()
    const warm = await createAttachedBackend({
      connectWaitMs: 180_000,
      browser,
    })
    console.log(`attached in ${Date.now() - started} ms`)
    await warm.dispose()
    await runBrowserToolSuite({
      label: 'attach',
      baseUrl: server.url,
      sessionId: 'browser-attach-live-test',
      backendFactory: () => createAttachedBackend({ browser }),
    })
    console.log('\nall attach-backend tests passed')
  } finally {
    await disconnectAttachedChrome()
    await server.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
