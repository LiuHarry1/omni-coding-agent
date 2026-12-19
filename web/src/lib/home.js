/**
 * The chip shows `label`; a click fills the composer with `prompt` and does
 * not send it. `needsToken` marks a starter whose skill needs a token first.
 */
export const DESKTOP_HOME_STARTERS = [
  {
    label: '在 Concur 中填写报销单',
    icon: 'browser',
    prompt:
      '请帮我在 Concur 里报销一下，我的发票都在这个目录里：【请粘贴发票目录路径】',
  },
  {
    label: 'Automate a desktop workflow',
    icon: 'desktop',
    prompt:
      'Help me complete the workflow below. Confirm the steps with me before saving changes or sending anything.\n\nDesktop app and task: ',
  },
  {
    label: 'Summarize a document',
    icon: 'book',
    prompt:
      'Summarize the attached document for my team. Lead with the main takeaway, then list decisions, open questions, and next steps. Include owners and deadlines only where the document specifies them.',
  },
  {
    label: 'Draft a weekly status update',
    icon: 'draft',
    prompt:
      'Draft a concise weekly update for my team based on the notes below. Highlight progress, blockers that need attention, and priorities for next week.\n\nNotes: ',
  },
]

export const CLOUD_HOME_STARTERS = [
  {
    label: 'Look up WeTrack STS-14441',
    icon: 'issue',
    prompt:
      'Look up WeTrack issue STS-14441 using wetrack-manager skill and summarize its status and linked SWRs',
    needsToken: true,
  },
  {
    label: 'Search WeShare',
    icon: 'search',
    prompt:
      'Use weshare-manager to find relevant WeShare pages, summarize them, and include links. Topic: ',
    needsToken: true,
  },
  {
    label: 'Search TDC documentation',
    icon: 'book',
    prompt:
      'Use TDC Docs MCP to explain how to write a SmarTest 8 test method. Include an example and cite the documentation.',
  },
  {
    label: 'Write a Memory Test program',
    icon: 'code',
    prompt:
      'Use the search-memory knowledge base to write a minimal Memory Test program and explain how it works.',
  },
  {
    label: 'Debug test failures',
    icon: 'tools',
    prompt:
      'Analyze this SmarTest or Memory Test failure log against the workspace files. Identify the likely root cause and suggest a fix: ',
  },
  {
    label: 'Explore the cloud workspace',
    icon: 'workspace',
    prompt:
      'Inspect the cloud workspace, identify the main entry points, and summarize how the project is organized.',
  },
]

/** The sentences under the composer for this runtime. */
export function homeStarters(profile) {
  return profile === 'cloud' ? CLOUD_HOME_STARTERS : DESKTOP_HOME_STARTERS
}

/**
 * The home page shows for a chat with nothing said in it that something can
 * be said in: not one still being read, and not someone else's.
 */
export function isHome(state) {
  return (
    !state.sessionLoading &&
    !state.sessionReadOnly &&
    state.bubbleOrder.length === 0
  )
}
