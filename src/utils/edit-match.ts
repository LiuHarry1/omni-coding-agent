/** Match whole lines ignoring indentation, but return the original whitespace. */
function matchTrimmedLines(content: string, search: string): string | null {
  const lines = content.split('\n')
  const needle = search.split('\n')
  if (needle.at(-1) === '') needle.pop()
  if (!needle.length) return null

  const trimmed = needle.map(line => line.trim())
  for (let i = 0; i <= lines.length - trimmed.length; i++) {
    if (trimmed.every((line, j) => lines[i + j].trim() === line)) {
      return lines.slice(i, i + trimmed.length).join('\n')
    }
  }
  return null
}

/** Count non-overlapping replacements. Stale edits require an exact match. */
export function findEditMatch(
  content: string,
  oldString: string,
  exact = false,
): { search: string; matchCount: number } | null {
  if (!oldString) return null
  let search = oldString
  let pos = content.indexOf(search)
  if (pos === -1) {
    if (exact) return null
    const match = matchTrimmedLines(content, search)
    if (!match) return null
    search = match
    pos = content.indexOf(search)
  }
  let matchCount = 0
  while (pos !== -1) {
    matchCount++
    pos = content.indexOf(search, pos + search.length)
  }
  return { search, matchCount }
}
