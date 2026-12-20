/**
 * Session-startup block for the Browser Automation primary agent.
 * Isolated vs extension are different products; say which one this process is.
 * browser_tabs results repeat the backend note, but the isolated login-wall and
 * captcha lines stay here: that flow navigates first and may never list tabs.
 * CDP usage lives on `.ai-agent/agents/browser.md`; the loaded tool schema
 * stays a one-liner.
 */

export function browserAgentSessionSection(
  mode: 'isolated' | 'attached' | 'extension',
): string {
  const navigation =
    'When continuing a task, reuse the current tab. If unsure, check `browser_tabs` or `browser_snapshot` before navigating. For a new task with a URL from the user or a skill, start with `browser_navigate`.'
  if (mode === 'attached') {
    return `Session startup (this process is driving the user's signed-in Chrome or Edge):

Tabs you open here carry the user's cookies and logins. \`browser_tabs\` lists only tabs this chat opened; the user's own tabs are never listed or touched. ${navigation} The first navigation opens a new tab.

The first connection may need the user. If a browser error says the browser is not running or remote debugging is off, relay its instructions to the user and stop; do not retry. If the setup page is open, ask the user to tick "Allow remote debugging for this browser instance". Ask for Allow only if a prompt is visible. If already approved or CDP initialization stalls, retry once, then report the error without asking for approval again.

If captcha, 2FA, or payment appears, \`browser_lock\` action \`unlock\`, let them finish, then \`lock\`.`
  }
  if (mode === 'extension') {
    return `Session startup (this process is driving the user's signed-in Chrome):

Call \`browser_tabs\` with action \`list\` first. Reuse a tab the user shared or one whose URL matches the task. An empty list is normal — open one with action \`new\`, then navigate. Do not snapshot leftover unshared tabs or guess an id.

Reads briefly activate the agent tab in the background, then restore the tab the user had open. Clicks and typing do the same unless Chrome rejects input on a hidden tab. Reading a page they asked you to open is the job; do not refuse on privacy grounds before trying.

If captcha, 2FA, or payment appears, \`browser_lock\` action \`unlock\`, let them finish, then \`lock\`.`
  }

  return `Session startup (this process launched an agent-only Chrome, not the user's daily browser):

${navigation} Do not pick a leftover tab from a previous task.

A login wall on a site they said they are logged into means this isolated profile has no session. Say so. Do not invent credentials. Their signed-in Chrome is \`browser.mode: "attach"\` (the default) or \`"extension"\`, plus a restart.

A captcha or bot-check on a public site is often this blank profile looking like a bot — say that rather than retrying.`
}
