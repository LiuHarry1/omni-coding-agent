import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { RipgrepTimeoutError, ripGrepWithStatus } from '../ripgrep.js'
import { displayPathFromCwd } from '../workspace/path.js'
import { grepPage } from './page.js'
import type { GrepOutput, GrepRequest } from './types.js'

/** Run on the machine that owns the files. Only the final page crosses RPC. */
export async function runGrepSearch(
  request: GrepRequest,
  signal: AbortSignal = new AbortController().signal,
  allowFallback = true,
): Promise<GrepOutput> {
  const { cwd, target, args } = request
  signal.throwIfAborted()
  const info = await stat(target)
  await access(target, constants.R_OK)
  if (!info.isDirectory() && !info.isFile())
    throw new Error('Grep requires a file or directory')
  const scan = await ripGrepWithStatus(args, target, signal, allowFallback)
  signal.throwIfAborted()
  const output = await grepPage(request, scan, info.isDirectory(), signal)
  signal.throwIfAborted()
  // -l stops at the first hit. Preserve the card's per-file counts, but
  // never restart a timed-out or capped search for display enrichment.
  if (
    output.mode === 'files_with_matches' &&
    output.files.length &&
    !output.incomplete
  ) {
    try {
      const counts = await ripGrepWithStatus(
        { ...args, output_mode: 'count' },
        target,
        signal,
        allowFallback,
      )
      const byPath = new Map(
        counts.files.map(file => [
          displayPathFromCwd(cwd, file.path),
          file.matchCount,
        ]),
      )
      for (const file of output.files) {
        const count = byPath.get(file.path)
        if (count === undefined) output.incomplete = true
        else file.matchCount = count
      }
      if (counts.incomplete) output.incomplete = true
      if (counts.timedOut) output.timedOut = true
    } catch (error) {
      // A failed count pass must not discard the completed file list.
      signal.throwIfAborted()
      if (error instanceof Error && error.name === 'AbortError') throw error
      output.incomplete = true
      if (error instanceof RipgrepTimeoutError) output.timedOut = true
    }
  }
  signal.throwIfAborted()
  return output
}
