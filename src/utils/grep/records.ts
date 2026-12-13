import type { GrepArgs, GrepRow, GrepScan } from './types.js'

type Field = { text: string } | { bytes: string }
type RgEvent =
  | { type: 'begin' | 'summary' }
  | { type: 'end'; data: { path: Field; binary_offset: number | null } }
  | {
      type: 'match' | 'context'
      data: {
        path: Field
        lines: Field
        line_number: number
        submatches: { start: number; match: Field }[]
      }
    }

function decode(field: Field): string {
  return 'text' in field
    ? field.text
    : Buffer.from(field.bytes, 'base64').toString()
}

function contentRows(stdout: string, onlyMatching: boolean): GrepRow[] {
  const rows: GrepRow[] = []
  const binary = new Set<string>()
  let cursor = 0
  while (cursor < stdout.length) {
    const end = stdout.indexOf('\n', cursor)
    if (end < 0) break
    const event: RgEvent = JSON.parse(stdout.slice(cursor, end))
    cursor = end + 1
    if (event.type === 'end' && event.data.binary_offset != null) {
      binary.add(decode(event.data.path))
    }
    if (event.type !== 'match' && event.type !== 'context') continue
    const kind = event.type
    const { lines, line_number, submatches } = event.data
    const path = decode(event.data.path)
    const emit = (value: string, lineNo: number) => {
      for (const text of value.replace(/\r?\n$/, '').split(/\r?\n/)) {
        rows.push({ path, kind, lineNo: lineNo++, text })
      }
    }
    if (!onlyMatching || kind === 'context') {
      emit(decode(lines), line_number)
      continue
    }
    // rg offsets count UTF-8 bytes. Scan the original buffer just once, even
    // when several matches span lines in the same JSON event.
    const bytes =
      'text' in lines
        ? Buffer.from(lines.text)
        : Buffer.from(lines.bytes, 'base64')
    let pos = 0
    let number = line_number
    for (const { match, start } of submatches) {
      while (pos < start && pos < bytes.length) {
        if (bytes[pos++] === 10) number++
      }
      const text = decode(match)
      if (text.length) emit(text, number)
    }
  }
  return binary.size ? rows.filter(row => !binary.has(row.path)) : rows
}

/** Only consume complete records. A path itself may contain colons or newlines. */
export function parseGrepRecords(stdout: string, args: GrepArgs): GrepScan {
  if (args.output_mode === 'content') {
    return { files: [], rows: contentRows(stdout, !!args['-o']) }
  }
  const files: GrepScan['files'] = []
  let cursor = 0
  while (cursor < stdout.length) {
    const nul = stdout.indexOf('\0', cursor)
    if (nul < 0) break
    const path = stdout.slice(cursor, nul)
    cursor = nul + 1
    let matchCount = 1
    if (args.output_mode === 'count') {
      const end = stdout.indexOf('\n', cursor)
      if (end < 0) break
      matchCount = Number(stdout.slice(cursor, end))
      if (!Number.isSafeInteger(matchCount) || matchCount <= 0) {
        throw new Error('Invalid ripgrep count record')
      }
      cursor = end + 1
    }
    files.push({ path, matchCount })
  }
  return { files, rows: [] }
}
