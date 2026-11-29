import { describe, expect, it } from 'vitest'
import type { Message } from '../types.js'
import type { IProvider } from '../../services/llm/types.js'
import {
  inlineReasoningAsText,
  sanitizeReasoningParts,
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
