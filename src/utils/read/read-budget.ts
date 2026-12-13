import { DEFAULT_FILE_READ_MAX_TOKENS } from './limits.js'

/** One instance per model response, never cached on a session or tool. */
export class ReadBudget {
  private claimed = 0
  constructor(private readonly remaining: number) {}

  get available(): number {
    const cap = Math.floor((this.remaining - this.claimed) * 0.7)
    return Number.isFinite(cap) && cap > DEFAULT_FILE_READ_MAX_TOKENS
      ? cap
      : DEFAULT_FILE_READ_MAX_TOKENS
  }

  /** Recheck after I/O: another parallel Read may have finished first. */
  tryClaim(tokens: number): boolean {
    const cap = this.available
    if (tokens > cap) return false
    if (cap > DEFAULT_FILE_READ_MAX_TOKENS) this.claimed += tokens
    return true
  }
}
