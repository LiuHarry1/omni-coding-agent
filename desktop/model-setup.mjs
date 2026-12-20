import * as fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function normalizeProfile(input) {
  const { provider, baseURL, model, apiKey } = input ?? {}
  if (!['openai', 'anthropic', 'openai-compatible'].includes(provider)) return
  if (![baseURL, model, apiKey].every(value => typeof value === 'string'))
    return
  const url = URL.parse(baseURL.trim())
  if (!url || url.username || url.password || url.search || url.hash) return
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return
  if (!model.trim() || /[\r\n]/.test(model) || /[\r\n]/.test(apiKey)) return
  if (!apiKey.trim() && !(local && provider === 'openai-compatible')) return
  return {
    provider,
    model: model.trim(),
    baseURL: url.href.replace(/\/+$/, ''),
    apiKey: apiKey.trim() || 'not-needed',
  }
}

// Use the same endpoints as the agent, without sending any conversation,
// workspace or tool data. Do not return upstream error bodies or credentials.
export async function testProfile(profile, request = fetch) {
  const { provider, model, baseURL, apiKey } = profile
  const anthropic = provider === 'anthropic'
  const responses = provider === 'openai'
  const endpoint = anthropic
    ? 'messages'
    : responses
      ? 'responses'
      : 'chat/completions'
  const prompt = 'Reply with OK.'
  try {
    const response = await request(`${baseURL}/${endpoint}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: {
        'Content-Type': 'application/json',
        ...(anthropic
          ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
          : { Authorization: `Bearer ${apiKey}` }),
      },
      body: JSON.stringify({
        model,
        ...(responses
          ? { input: prompt, max_output_tokens: 32, store: false }
          : { messages: [{ role: 'user', content: prompt }], max_tokens: 16 }),
      }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if ([401, 403].includes(response.status)) return 'denied'
      if (response.status === 429) return 'quota'
      return response.status >= 500 ? 'unavailable' : 'invalid'
    }
    const data = await response.json()
    const output = anthropic
      ? data?.content
      : responses
        ? data?.output
        : data?.choices
    return !data?.error && Array.isArray(output) && output.length
      ? 'ok'
      : 'invalid'
  } catch (error) {
    return error instanceof SyntaxError ? 'invalid' : 'unavailable'
  }
}

export function modelStore(root) {
  const file = path.join(root, '.desktop-model.json')
  return {
    load() {
      try {
        return (
          normalizeProfile(JSON.parse(fs.readFileSync(file, 'utf8'))) ?? null
        )
      } catch {
        return null
      }
    },
    save(profile) {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 })
      const tmp = `${file}.${randomUUID()}`
      try {
        fs.writeFileSync(tmp, JSON.stringify(profile), {
          flag: 'wx',
          mode: 0o600,
        })
        fs.renameSync(tmp, file)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    },
  }
}
