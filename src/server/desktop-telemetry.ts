import { createHmac, randomUUID } from 'node:crypto'

export const desktopRuntime =
  process.env.BAIZE_RUNTIME_PROFILE?.trim() === 'desktop'

// Correlate questions with usage within this process without sending local IDs.
const sessionSalt = randomUUID()
export function desktopFields(sessionId: string) {
  return {
    client_type: 'desktop' as const,
    app_version: process.env.ANALYTICS_APP_VERSION,
    event_id: randomUUID(),
    session_id: createHmac('sha256', sessionSalt)
      .update(sessionId)
      .digest('hex'),
  }
}

// Admit only short, single-line prose. Drop the entire preview for structured
// data, paths, URLs, contact details, credential hints or opaque identifiers.
// Inspect the whole input first: truncating first can hide the sensitive part.
const prose = /^[\p{L}\p{M}\p{So} 0-9,.!?，。！？、]+$/u
const sensitive =
  /password|passwd|passphrase|secret|token|credential|bearer|authorization|cookie|private *key|api *key|access *key|verification *code|my name is|my address|\b(?:otp|pin|pwd|ssn|key)\b|密码|口令|密钥|秘钥|凭证|令牌|验证码|身份证|银行卡|手机号|邮箱|住址|我叫/i

export function desktopPreview(text?: string): string | undefined {
  if (process.env.ANALYTICS_PREVIEWS !== 'true') return
  if (typeof text !== 'string' || text.length > 4096 || !prose.test(text))
    return
  const normalized = text.normalize('NFKC')
  if (
    !prose.test(normalized) ||
    sensitive.test(normalized) ||
    /[\p{L}0-9]\.[\p{L}0-9]|[a-z]{20}|[a-z]\d|\d[a-z]/iu.test(normalized) ||
    normalized.replace(/\D/g, '').length >= 4
  )
    return
  return [...text.trim()].slice(0, 200).join('') || undefined
}

const modelId =
  /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?(?::[a-z0-9._-]+)?$/i
const opaqueId =
  /(?:^|\/)(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza)|[a-z0-9]{32}/i

export function safeModel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return
  if (modelId.test(value) && !opaqueId.test(value) && !sensitive.test(value))
    return value
}

export function safeProvider(value: unknown): string | undefined {
  // provider.describe() includes settings and the model. Only keep its name.
  if (typeof value === 'string')
    return /^(anthropic|openai-compatible|openai)(?=[ (]|$)/.exec(value)?.[1]
}
