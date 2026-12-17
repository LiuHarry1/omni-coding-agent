import { defineScriptSuite } from '../lib/script-suite.js'

defineScriptSuite('llm', [
  'test-normalize-openai-tool-stream.ts',
  'test-openai-compatible-usage.ts',
])
