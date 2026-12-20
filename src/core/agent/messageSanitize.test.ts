import { describe, expect, it } from 'vitest'
import type { Message } from '../types.js'
import type { IProvider } from '../../services/llm/types.js'
import { createAttachmentMessage } from '../message-factory.js'
import { prepareMessagesForApi } from './prepareMessagesForApi.js'
import {
  inlineReasoningAsText,
  sanitizeReasoningParts,
  SYNTHETIC_TOOL_RESULT_PLACEHOLDER,
} from './messageSanitize.js'

const signed = {
  type: 'reasoning',
  text: 'check the folder first',
  providerOptions: { anthropic: { signature: 'sig-1' } },
} as const

function history(): Message[] {
  return [
    { role: 'user', content: 'tidy the folder' },
    {
      role: 'assistant',
      content: [
        signed,
        { type: 'reasoning', text: 'unsigned thought' },
        { type: 'text', text: '先看一下' },
        { type: 'tool-call', toolCallId: 't1', toolName: 'Bash', input: {} },
      ],
    },
  ] as unknown as Message[]
}

describe('inlineReasoningAsText', () => {
  it('replays signed reasoning natively for providers that support it', () => {
    const provider = { replaysSignedReasoning: () => true } as IProvider
    const [, assistant] = inlineReasoningAsText(history(), provider)
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: [
        signed,
        { type: 'text', text: '先看一下' },
        { type: 'tool-call', toolCallId: 't1' },
      ],
    })
  })

  it('inlines the latest reasoning as text for other providers', () => {
    const [, assistant] = inlineReasoningAsText(history(), {} as IProvider)
    expect(assistant).toMatchObject({
      content: [
        { type: 'text', text: '<thinking>\nunsigned thought\n</thinking>' },
        { type: 'text', text: '先看一下' },
        { type: 'tool-call', toolCallId: 't1' },
      ],
    })
    const withSigned = inlineReasoningAsText(
      [
        {
          role: 'assistant',
          content: [signed, { type: 'text', text: 'ok' }],
        },
      ] as unknown as Message[],
      {} as IProvider,
    )
    expect(withSigned[0]).toMatchObject({
      content: [
        {
          type: 'text',
          text: '<thinking>\ncheck the folder first\n</thinking>',
        },
        { type: 'text', text: 'ok' },
      ],
    })
  })
})

describe('prepareMessagesForApi', () => {
  it('pairs real results across attachments without changing the transcript', () => {
    const messages: Message[] = [
      ...history(),
      createAttachmentMessage({
        type: 'hook_additional_context',
        hookName: 'PostToolUse:Bash',
        content: ['Check the output.'],
      }),
      {
        role: 'tool',
        uuid: 'saved-tool',
        content: [
          {
            type: 'tool-result',
            toolName: 'Bash',
            toolCallId: 't1',
            output: { type: 'text', value: 'real result' },
            toolUseResult: { details: 'UI only' },
          },
        ],
      },
      createAttachmentMessage({
        type: 'tool_use_summary',
        precedingToolUseIds: ['t1'],
        summary: 'UI label',
      }),
      createAttachmentMessage({
        type: 'turn_error',
        message: 'Stream idle timeout',
      }),
    ]
    const original = structuredClone(messages)
    const model = prepareMessagesForApi(messages, {} as IProvider)
    // The reminder is folded into the real result, not another user turn.
    expect(model.map(m => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(model[2]?.content).toEqual([
      {
        type: 'tool-result',
        toolName: 'Bash',
        toolCallId: 't1',
        output: {
          type: 'text',
          value:
            'real result\n\n<system-reminder>\nPostToolUse:Bash hook additional context: Check the output.\n</system-reminder>',
        },
      },
    ])
    expect(messages).toEqual(original)
  })

  it('expands a standalone reminder without creating a new transcript ID', () => {
    const attachment = createAttachmentMessage({
      type: 'hook_additional_context',
      hookName: 'UserPromptSubmit',
      content: ['Use pnpm.'],
    })
    expect(prepareMessagesForApi([attachment], {} as IProvider)).toEqual([
      {
        role: 'user',
        isMeta: true,
        content:
          '<system-reminder>\nUserPromptSubmit hook additional context: Use pnpm.\n</system-reminder>',
      },
    ])
  })

  it('repairs a missing result only in the request', () => {
    const messages = history()
    const model = prepareMessagesForApi(messages, {} as IProvider)
    expect(model.at(-1)).toMatchObject({
      role: 'tool',
      content: [
        {
          toolCallId: 't1',
          output: { value: SYNTHETIC_TOOL_RESULT_PLACEHOLDER },
        },
      ],
    })
    expect(messages).toHaveLength(2)
  })
})

describe('sanitizeReasoningParts', () => {
  it('keeps the Anthropic signature but drops OpenAI item references', () => {
    const messages = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'r',
            providerOptions: {
              anthropic: { signature: 'sig' },
              openai: { itemId: 'rs_1' },
            },
          },
          {
            type: 'text',
            text: 't',
            providerOptions: { openai: { itemId: 'msg_1' } },
          },
        ],
      },
    ] as unknown as Message[]
    sanitizeReasoningParts(messages)
    expect(messages[0]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: 'r',
          providerOptions: { anthropic: { signature: 'sig' } },
        },
        { type: 'text', text: 't' },
      ],
    })
  })
})
