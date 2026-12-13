import { z } from 'zod'

export const DEFAULT_HEAD_LIMIT = 250
const lines = z.number().int().nonnegative().optional()

export const GrepInputSchema = z.object({
  pattern: z.string().describe('Rust regex to search for in file contents.'),
  path: z
    .string()
    .optional()
    .describe('File or directory. Defaults to the working directory.'),
  glob: z.string().optional().describe('Filter files, e.g. "*.{ts,tsx},*.js".'),
  type: z.string().optional().describe('ripgrep file type, e.g. js, py, rust.'),
  output_mode: z
    .enum(['content', 'files_with_matches', 'count'])
    .optional()
    .describe(
      'Show matching lines (content), file paths (files_with_matches, default), or matching lines per file (count). Patterns that can span lines count individual matches in multiline mode.',
    ),
  '-B': lines.describe('Lines before each match (content only).'),
  '-A': lines.describe('Lines after each match (content only).'),
  '-C': lines.describe('Alias for context.'),
  context: lines.describe(
    'Lines before and after each match. Overrides -C, -B and -A (content only).',
  ),
  '-n': z
    .boolean()
    .optional()
    .describe('Show line numbers in content. Defaults to true.'),
  '-o': z
    .boolean()
    .optional()
    .describe(
      'Show nonempty matching fragments, one per result (rg --only-matching, content only). Use a bounded pattern for long lines.',
    ),
  '-i': z.boolean().optional().describe('Case insensitive search.'),
  head_limit: lines.describe(
    `Maximum lines or file entries to show. Default ${DEFAULT_HEAD_LIMIT}; 0 for unlimited.`,
  ),
  offset: lines.describe(
    'Skip this many lines or file entries before applying head_limit. Defaults to 0.',
  ),
  multiline: z
    .boolean()
    .optional()
    .describe('Allow matches across lines and make . match newlines.'),
})

export const GrepFileHitSchema = z.object({
  path: z.string(),
  matchCount: z.number(),
})
const row = z.object({
  path: z.string(),
  lineNo: z.number(),
  kind: z.enum(['match', 'context']),
  text: z.string(),
})

export const GrepOutputSchema = z.object({
  mode: z.enum(['content', 'files_with_matches', 'count']),
  numFiles: z.number(),
  filenames: z.array(z.string()),
  files: z.array(GrepFileHitSchema),
  content: z.string().optional(),
  rows: z.array(row).optional(),
  numLines: z.number().optional(),
  numMatches: z.number().optional(),
  totalLines: z.number().optional(),
  totalFiles: z.number().optional(),
  appliedLimit: z.number().optional(),
  appliedOffset: z.number().optional(),
  timedOut: z.boolean().optional(),
  incomplete: z.boolean().optional(),
})

export type GrepArgs = z.infer<typeof GrepInputSchema>
export type GrepOutput = z.infer<typeof GrepOutputSchema>
export type GrepFileHit = z.infer<typeof GrepFileHitSchema>
export type GrepRow = z.infer<typeof row>
export interface GrepRequest {
  cwd: string
  target: string
  args: GrepArgs
}
/** Before sorting and paging: paths are absolute, text has no display prefix. */
export interface GrepScan {
  files: GrepFileHit[]
  rows: GrepRow[]
  timedOut?: boolean
  incomplete?: boolean
}
