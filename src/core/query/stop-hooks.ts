/** Accept numeric prefixes like Claude Code. Nonpositive caps disable only this guard. */
export function stopHookBlockCap(
  value = process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP,
): number {
  const parsed = Number.parseFloat(value ?? '')
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 8
}

export function stopHookBlockWarning(count: number) {
  return {
    kind: 'stop_hook_block_cap',
    count,
    message:
      `A hook blocked the turn from ending ${count} consecutive times—overriding and ending turn. ` +
      "For Stop/SubagentStop hooks, check stop_hook_active in the input and return success while it's true. " +
      'Set CLAUDE_CODE_STOP_HOOK_BLOCK_CAP to raise this limit.',
  } as const
}
