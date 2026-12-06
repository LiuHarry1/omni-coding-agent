import type { CloudWorkspaceRecord } from './cloud-workspaces/store.js'
import { workspaceOrigin } from './cloud-workspaces/manager.js'

/**
 * Standing instructions a caller attaches to one session (KnowBot project
 * instructions for Work tasks). Accepted only for chatbot-origin cloud
 * workspaces; cloud sessions ignore workspace AGENTS.md, so this is the only
 * per-session rules channel.
 */

export const SESSION_INSTRUCTIONS_MAX_CHARS = 16_000

export class SessionInstructionsError extends Error {}

/**
 * Validate a request's `instructions` for the session's bound workspace.
 * Returns the trimmed text; an empty string clears the session's instructions.
 */
export function validateSessionInstructions(
  raw: unknown,
  record: Pick<CloudWorkspaceRecord, 'origin' | 'name'> | undefined,
): string {
  if (!record || workspaceOrigin(record) !== 'chatbot') {
    throw new SessionInstructionsError(
      'instructions is only accepted for chatbot workspaces',
    )
  }
  if (typeof raw !== 'string') {
    throw new SessionInstructionsError('instructions must be a string')
  }
  const text = raw.trim()
  if (text.length > SESSION_INSTRUCTIONS_MAX_CHARS) {
    throw new SessionInstructionsError(
      `instructions exceeds ${SESSION_INSTRUCTIONS_MAX_CHARS} characters`,
    )
  }
  return text
}

/** System-prompt block for a session's instructions; empty when there are none. */
export function renderSessionInstructions(text: string | undefined): string {
  const body = (text ?? '').trim()
  if (!body) return ''
  const safe = body.replaceAll('</project_instructions>', '')
  return `<project_instructions>\nThe user set these instructions for the project this task belongs to. Follow them throughout the task; they refine, but do not override, the platform rules above.\n\n${safe}\n</project_instructions>`
}
