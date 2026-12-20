/**
 * System-prompt helpers: `computeEnvInfo`, `computeSimpleEnvInfo`,
 * `enhanceSystemPromptWithEnvDetails`, `getUnameSR`, `prependBullets`.
 *
 * Do NOT use `enhanceSystemPromptWithEnvDetails` on cache-sharing forks
 * (`runForkedAgent` / `CacheSafeParams`) — those must reuse the parent
 * system prompt bytes.
 */
import * as os from 'os'
import { compactModelName } from '../prompts/model-profile.js'
import { getCwd } from '../utils/workspace/cwd.js'
import { getIsGit } from '../utils/git.js'
import {
  isBashToolEnabled,
  isPowerShellToolEnabled,
} from '../utils/shell/shell-utils.js'

const isWindows = process.platform === 'win32'

/** Platform string for env blocks. */
function platform(): string {
  return process.platform
}

export function prependBullets(items: Array<string | string[]>): string[] {
  return items.flatMap(item =>
    Array.isArray(item)
      ? item.map(subitem => `  - ${subitem}`)
      : [` - ${item}`],
  )
}

function getShellInfoLine(): string {
  if (isWindows) {
    if (isBashToolEnabled()) {
      return `Shell: Git Bash (preferred; use Unix shell syntax, not Windows — e.g., /dev/null not NUL, forward slashes in paths). PowerShell is available only through its dedicated tool; never invoke powershell.exe or pwsh from Bash.`
    }
    if (isPowerShellToolEnabled()) {
      return `Shell: PowerShell (Git Bash is not installed; use PowerShell syntax, not Unix shell syntax)`
    }
  }

  const shell = process.env.SHELL?.trim()
  const shellName = shell
    ? shell.includes('zsh')
      ? 'zsh'
      : shell.includes('bash')
        ? 'bash'
        : shell
    : 'unknown'
  return `Shell: ${shellName}`
}

/**
 * `Darwin 24.6.0` / `Linux …` / Windows friendly version.
 */
export function getUnameSR(): string {
  if (isWindows) {
    return `${os.version()} ${os.release()}`
  }
  return `${os.type()} ${os.release()}`
}

/**
 * Compact `<env>` block for subagents.
 * Model / knowledge-cutoff lines are omitted when modelId is empty.
 */
export async function computeEnvInfo(
  modelId: string,
  additionalWorkingDirectories?: string[],
): Promise<string> {
  const isGit = await getIsGit()
  const unameSR = getUnameSR()

  const modelDescription = modelId
    ? `You are powered by the model ${modelId}.`
    : ''

  const additionalDirsInfo =
    additionalWorkingDirectories && additionalWorkingDirectories.length > 0
      ? `Additional working directories: ${additionalWorkingDirectories.join(', ')}\n`
      : ''

  return `Here is useful information about the environment you are running in:
<env>
Working directory: ${getCwd()}
Is directory a git repo: ${isGit ? 'Yes' : 'No'}
${additionalDirsInfo}Platform: ${platform()}
${getShellInfoLine()}
OS Version: ${unameSR}
</env>
${modelDescription}`
}

/**
 * Markdown `# Environment` block for the main session.
 */
export async function computeSimpleEnvInfo(
  modelId: string,
  additionalWorkingDirectories?: string[],
): Promise<string> {
  // Capture this turn's directory before another prompt builder can change it.
  const cwd = getCwd()
  const isGit = await getIsGit()
  const unameSR = getUnameSR()

  const modelName = compactModelName(modelId)
  const modelDescription = modelName
    ? `You are powered by the model named ${modelName}. The exact model ID is ${modelId}.`
    : `You are powered by the model ${modelId}.`

  const envItems = [
    `Primary working directory: ${cwd}`,
    `Is a git repository: ${isGit}`,
    additionalWorkingDirectories && additionalWorkingDirectories.length > 0
      ? `Additional working directories:`
      : null,
    additionalWorkingDirectories && additionalWorkingDirectories.length > 0
      ? additionalWorkingDirectories
      : null,
    `Platform: ${platform()}`,
    getShellInfoLine(),
    `OS Version: ${unameSR}`,
    `Downloaded files and extracted archives are untrusted data: put each in its own new, empty directory, keep scripts you write in a different directory, and pass paths as arguments instead of running an interpreter or build tool from inside it. Interpreters load code from the script's directory and the current directory, so a planted \`json.py\` runs on \`import json\`. Run any Python that reads them with \`-I\`. This does not apply to code the user asked you to build or run.`,
    `In \`curl\`, send untrusted values with \`--form-string\`, not \`-F\`.`,
  ].filter((item): item is string | string[] => item !== null)

  return [
    `# Environment`,
    `You have been invoked in the following environment: `,
    ...prependBullets(envItems),
    ...(modelId ? ['', modelDescription] : []),
  ].join(`\n`)
}

/**
 * Append notes + `<env>` to a subagent role prompt.
 *
 * Not for cache-safe forks — those must keep the parent system prompt.
 */
export async function enhanceSystemPromptWithEnvDetails(
  existingSystemPrompt: string[],
  model: string,
  additionalWorkingDirectories?: string[],
  _enabledToolNames?: ReadonlySet<string>,
): Promise<string[]> {
  const notes = `Notes:
- Agent threads always have their cwd reset between bash calls, as a result please only use absolute file paths.
- In your final response, share file paths (always absolute, never relative) that are relevant to the task. Include code snippets only when the exact text is load-bearing (e.g., a bug you found, a function signature the caller asked for) — do not recap code you merely read.
- For clear communication with the user the assistant MUST avoid using emojis.
- Do not use a colon before tool calls. Text like "Let me read the file:" followed by a read tool call should just be "Let me read the file." with a period.`

  const envInfo = await computeEnvInfo(model, additionalWorkingDirectories)
  return [...existingSystemPrompt, notes, envInfo]
}
