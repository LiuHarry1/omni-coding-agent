/**
 * Conformance suite against the attach backend: the user's own running Chrome
 * over its built-in remote debugging.
 *
 * Needs Chrome 144+ running. On Windows auto setup ticks "Allow remote
 * debugging for this browser instance" and clicks Allow; elsewhere tick it at
 * chrome://inspect/#remote-debugging and click Allow by hand. The suite opens
 * and closes its own tabs; the user's tabs are never listed or touched.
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
    console.log(`connecting to ${browser}; auto setup answers the Allow prompt`)
    const started = Date.now()
    const warm = await createAttachedBackend({
      connectWaitMs: 180_000,
      autoSetup: true,
      browser,
    })
    console.log(`attached in ${Date.now() - started} ms`)
    await warm.dispose()
    await runBrowserToolSuite({
      label: 'attach',
      baseUrl: server.url,
      sessionId: 'browser-attach-live-test',
      backendFactory: () => createAttachedBackend({ autoSetup: true, browser }),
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
