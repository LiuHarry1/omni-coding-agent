import os from 'os'
import { describe, expect, it } from 'vitest'
import { TOOL_SEARCH_TOOL_NAME } from '../../constants/tool_names.js'
import { createCompactBoundaryMessage } from '../../core/messages/compact-boundary.js'
import type {
  AnyTool,
  AttachmentMessage,
  Message,
  ToolUseContext,
} from '../../core/types.js'
import { isAttachmentMessage } from '../../core/types.js'
import { buildPostCompactAttachmentMessages } from '../../services/compact/post-compact-attachments.js'
import {
  createAttachmentMessage,
  getAttachments,
} from '../../utils/attachments.js'
import { expandAttachmentMessagesForAPI } from '../../utils/messages.js'
import { createToolSearchDefinition } from './ToolSearchTool.js'
import {
  getDeferredToolsDelta,
  getDeferredToolsDeltaAttachments,
} from './deferredToolsDelta.js'

function context(
  loaded: string[],
  deferred: string[],
  session: Partial<ToolUseContext['session']> = {},
): ToolUseContext {
  return {
    cwd: os.tmpdir(),
    session: {
      id: 'deferred-delta-test',
      permissionMode: { mode: 'agent' },
      ...session,
    } as ToolUseContext['session'],
    readFileState: new Map(),
    options: {
      tools: Object.fromEntries(
        loaded.map(name => [name, {} as unknown as AnyTool]),
      ),
    },
    deferredToolNames: deferred,
  }
}

function announced(
  addedNames: string[],
  removedNames: string[] = [],
): AttachmentMessage {
  return createAttachmentMessage({
    type: 'deferred_tools_delta',
    addedNames,
    addedLines: addedNames,
    removedNames,
  })
}

function reminderText(messages: Message[]): string {
  return JSON.stringify(expandAttachmentMessagesForAPI(messages))
}

describe('getDeferredToolsDelta', () => {
  it('announces the whole deferred pool, sorted, on the first turn', () => {
    const [att] = getDeferredToolsDeltaAttachments(
      context(
        [TOOL_SEARCH_TOOL_NAME, 'Bash'],
        ['WebFetch', 'cua-driver_click'],
      ),
      [],
    )

    expect(att).toEqual({
      type: 'deferred_tools_delta',
      addedNames: ['WebFetch', 'cua-driver_click'],
      addedLines: ['WebFetch', 'cua-driver_click'],
      removedNames: [],
    })
  })

  it('says nothing when ToolSearch is not in the tool list', () => {
    expect(
      getDeferredToolsDeltaAttachments(context(['Bash'], ['WebFetch']), []),
    ).toEqual([])
  })

  it('says nothing once every deferred tool has been announced', () => {
    expect(
      getDeferredToolsDelta(
        ['WebFetch', 'cua-driver_click'],
        [TOOL_SEARCH_TOOL_NAME],
        [announced(['WebFetch', 'cua-driver_click'])],
      ),
    ).toBeNull()
  })

  it('announces only the tools added since the last announcement', () => {
    const delta = getDeferredToolsDelta(
      ['WebFetch', 'cua-driver_click', 'cua-driver_hotkey'],
      [TOOL_SEARCH_TOOL_NAME],
      [announced(['WebFetch', 'cua-driver_click'])],
    )

    expect(delta?.addedNames).toEqual(['cua-driver_hotkey'])
    expect(delta?.removedNames).toEqual([])
  })

  it('does not report a tool that was loaded as removed', () => {
    expect(
      getDeferredToolsDelta(
        ['WebFetch'],
        [TOOL_SEARCH_TOOL_NAME, 'cua-driver_click'],
        [announced(['WebFetch', 'cua-driver_click'])],
      ),
    ).toBeNull()
  })

  it('reports a tool that left the pool and was not loaded as removed', () => {
    const delta = getDeferredToolsDelta(
      ['WebFetch'],
      [TOOL_SEARCH_TOOL_NAME],
      [announced(['WebFetch', 'cua-driver_click'])],
    )

    expect(delta?.addedNames).toEqual([])
    expect(delta?.removedNames).toEqual(['cua-driver_click'])
  })

  it('treats a removal as un-announcing the tool', () => {
    const delta = getDeferredToolsDelta(
      ['WebFetch', 'cua-driver_click'],
      [TOOL_SEARCH_TOOL_NAME],
      [
        announced(['WebFetch', 'cua-driver_click']),
        announced([], ['cua-driver_click']),
      ],
    )

    expect(delta?.addedNames).toEqual(['cua-driver_click'])
  })

  it('ignores announcements that compaction dropped', () => {
    const delta = getDeferredToolsDelta(
      ['WebFetch', 'cua-driver_click'],
      [TOOL_SEARCH_TOOL_NAME],
      [
        announced(['WebFetch', 'cua-driver_click']),
        createCompactBoundaryMessage('auto', 1000),
      ],
    )

    expect(delta?.addedNames).toEqual(['WebFetch', 'cua-driver_click'])
  })
})

describe('deferred_tools_delta rendering', () => {
  it('becomes a system-reminder naming added and removed tools', () => {
    const text = reminderText([
      announced(['cua-driver_hotkey'], ['cua-driver_old_tool']),
    ])

    expect(text).toContain('<system-reminder>')
    expect(text).toContain(
      'The following deferred tools are now available via ToolSearch:\\ncua-driver_hotkey',
    )
    expect(text).toContain(
      'The following deferred tools are no longer available. Do not search for them',
    )
    expect(text).toContain('cua-driver_old_tool')
  })
})

describe('deferred tools after compaction', () => {
  it('re-announces the whole deferred pool', async () => {
    const msgs = await buildPostCompactAttachmentMessages(os.tmpdir(), {
      toolNames: [TOOL_SEARCH_TOOL_NAME, 'Bash', 'cua-driver_click'],
      getDeferredToolNames: () => ['cua-driver_hotkey', 'WebFetch'],
    })
    const deltas = msgs.filter(
      m =>
        isAttachmentMessage(m) && m.attachment.type === 'deferred_tools_delta',
    )

    expect(deltas).toHaveLength(1)
    expect((deltas[0] as AttachmentMessage).attachment).toMatchObject({
      addedNames: ['WebFetch', 'cua-driver_hotkey'],
      removedNames: [],
    })
  })

  it('says nothing when ToolSearch is not in the tool list', async () => {
    const msgs = await buildPostCompactAttachmentMessages(os.tmpdir(), {
      toolNames: ['Bash'],
      getDeferredToolNames: () => ['WebFetch'],
    })

    expect(msgs).toEqual([])
  })
})

describe('getAttachments and deferred tools', () => {
  const deltas = (atts: Awaited<ReturnType<typeof getAttachments>>) =>
    atts.filter(a => a.type === 'deferred_tools_delta')

  it('announces on a user turn and not again on the next one', async () => {
    const ctx = context(
      [TOOL_SEARCH_TOOL_NAME],
      ['WebFetch', 'cua-driver_click'],
      { skillListingAnnounced: true },
    )
    const messages: Message[] = []

    const first = deltas(await getAttachments('hello', ctx, messages))
    expect(first).toHaveLength(1)
    messages.push(...first.map(createAttachmentMessage))

    expect(deltas(await getAttachments('again', ctx, messages))).toEqual([])
  })

  it('does not announce between tool rounds', async () => {
    const ctx = context([TOOL_SEARCH_TOOL_NAME], ['WebFetch'], {
      skillListingAnnounced: true,
    })

    expect(deltas(await getAttachments(null, ctx, []))).toEqual([])
  })
})

describe('ToolSearch description', () => {
  it('points at system-reminder messages instead of listing tool names', () => {
    const def = createToolSearchDefinition([
      { name: 'cua-driver_hotkey', description: 'Press keys', isMcp: true },
    ])

    expect(def.description).toContain(
      'Deferred tools appear by name in <system-reminder> messages.',
    )
    expect(def.description).not.toContain('cua-driver_hotkey')
  })

  it('stays the same as the deferred pool changes', () => {
    const a = createToolSearchDefinition([
      { name: 'WebFetch', description: 'Fetch', isMcp: false },
    ])
    const b = createToolSearchDefinition(
      [
        { name: 'WebFetch', description: 'Fetch', isMcp: false },
        { name: 'cua-driver_hotkey', description: 'Press keys', isMcp: true },
      ],
      ['Bash'],
    )

    expect(a.description).toBe(b.description)
  })
})
