const labels = {
  title: ['Connect your model', '连接你的模型'],
  intro: [
    'Use a model that supports tools. Your key is encrypted on this device when you save.',
    '请选择支持工具调用的模型。保存后，密钥会在本机加密存储。',
  ],
  override: [
    'Your existing settings take priority. This default only applies to workspaces without a custom model.',
    '现有配置优先。此默认模型仅用于没有自定义模型的工作区。',
  ],
  provider: ['Provider', '模型服务商'],
  compatible: [
    'OpenAI-compatible · Chat Completions',
    '兼容 OpenAI · Chat Completions',
  ],
  url: ['API base URL', 'API 基础地址'],
  model: ['Model ID', '模型 ID'],
  modelHint: ['Choose or type a model ID', '选择或输入模型 ID'],
  key: ['API key', 'API 密钥'],
  keyHint: ['Enter your provider’s API key', '输入服务商提供的 API 密钥'],
  optional: ['Optional for a local server', '本地服务可留空'],
  hint: [
    'Testing sends “Reply with OK.” to this endpoint. Your provider may charge for this request. No files are sent.',
    '测试会向此地址发送“Reply with OK.”，不发送文件。服务商可能会收取少量费用。',
  ],
  skip: ['Set up later', '稍后设置'],
  cancel: ['Cancel', '取消'],
  test: ['Test connection', '测试连接'],
  testing: ['Testing connection…', '正在测试连接…'],
  ok: ['Connected. Ready to save.', '已连接，可以保存。'],
  save: ['Save & start', '保存并开始'],
  restart: ['Save & restart', '保存并重启'],
  starting: ['Starting BrickWing…', '正在启动 BrickWing…'],
  fields: [
    'Check your key and model. Use HTTPS or a local server on localhost.',
    '请检查密钥和模型。使用 HTTPS 地址或本机 localhost 服务。',
  ],
  denied: [
    'Access denied. Check the API key and model permissions.',
    '访问被拒绝，请检查 API 密钥和模型权限。',
  ],
  quota: [
    'Rate limit or quota reached. Check your plan or try later.',
    '请求过于频繁或额度不足，请检查用量或稍后重试。',
  ],
  invalid: [
    'Check the provider, base URL and model ID. Do not include the final API method in the URL.',
    '请检查服务商、基础地址和模型 ID，地址不要包含具体接口方法。',
  ],
  unavailable: [
    'Could not reach the service. Check the URL and network, then retry.',
    '无法连接服务，请检查地址和网络后重试。',
  ],
  storage: [
    'Unable to save securely. Check your system keychain and folder permissions.',
    '无法安全保存，请检查系统钥匙串和目录权限。',
  ],
}
const presets = {
  openai: ['https://api.openai.com/v1', 'gpt-5', 'gpt-4.1'],
  anthropic: [
    'https://api.anthropic.com/v1',
    'claude-sonnet-4-6',
    'claude-opus-4-6',
  ],
  'openai-compatible': [''],
}
const $ = id => document.getElementById(id)
let language = navigator.language.startsWith('zh') ? 1 : 0
let state = ''
let options = {}
const text = key => labels[key][language]

function render() {
  document.documentElement.lang = language ? 'zh-CN' : 'en'
  $('language').textContent = language ? 'English' : '简体中文'
  document.querySelectorAll('[data-label]').forEach(el => {
    el.textContent = text(el.dataset.label)
  })
  $('intro').textContent = text(options.configured ? 'override' : 'intro')
  $('model').placeholder = text('modelHint')
  $('apiKey').placeholder = text(
    $('provider').value === 'openai-compatible' ? 'optional' : 'keyHint',
  )
  $('skip').textContent = text(options.editing ? 'cancel' : 'skip')
  $('next').textContent = text(
    state === 'ok' ? (options.editing ? 'restart' : 'save') : 'test',
  )
  $('status').textContent = state ? text(state) : ''
  $('status').className =
    state === 'ok'
      ? 'success'
      : ['testing', 'starting'].includes(state)
        ? ''
        : 'error'
}

function selectProvider() {
  const [url, ...ids] = presets[$('provider').value]
  $('baseURL').value = url
  $('model').value = ids[0] || ''
  $('models').replaceChildren(...ids.map(id => new Option(id, id)))
  $('apiKey').value = ''
  state = ''
  render()
}

const form = document.querySelector('form')
const fields = document.querySelector('fieldset')
$('language').onclick = () => {
  language = 1 - language
  render()
}
$('provider').onchange = selectProvider
$('baseURL').oninput = () => {
  $('apiKey').value = ''
}
form.oninput = () => {
  if (!state) return
  state = ''
  render()
}

async function run(action) {
  fields.disabled = true
  state = action === 'test' ? 'testing' : 'starting'
  render()
  try {
    const result =
      action === 'test'
        ? await window.modelSetup.test({
            provider: $('provider').value,
            model: $('model').value,
            baseURL: $('baseURL').value,
            apiKey: $('apiKey').value,
          })
        : await window.modelSetup[action]()
    if (action !== 'test' && result === 'ok') return
    state = result
  } catch {
    state = 'unavailable'
  }
  fields.disabled = false
  render()
  if (state === 'ok') $('next').focus()
}

form.onsubmit = event => {
  event.preventDefault()
  if (!fields.disabled) void run(state === 'ok' ? 'save' : 'test')
}
$('skip').onclick = () => run('skip')
window.modelSetup.init().then(saved => {
  options = saved
  if (saved.provider) $('provider').value = saved.provider
  selectProvider()
  if (saved.model) {
    $('model').value = saved.model
    $('baseURL').value = saved.baseURL
  }
  fields.disabled = false
})
