const { sso } = window.desktop
const message = document.querySelector('#message')
const login = document.querySelector('#login')
const cancel = document.querySelector('#cancel')
const error = document.querySelector('#error')
const restore = document.querySelector('#restore')
const reason = new URLSearchParams(window.location.search).get('reason')
const introduction = message.textContent

if (reason === 'expired') {
  message.textContent =
    'Your session expired. Sign in again to open your local workspace.'
} else if (reason === 'unavailable') {
  message.textContent =
    'BrickWing could not verify your session. Check your connection and sign in again.'
}

let phase = 'idle'

function showSignIn(failure = '') {
  phase = 'idle'
  message.textContent = introduction
  error.textContent = failure
  document.querySelector('#login-label').textContent = failure
    ? 'Try again with Microsoft'
    : 'Sign in with Microsoft'
  cancel.hidden = true
  login.hidden = false
  restore.disabled = false
  login.focus()
}

sso.onStarting(() => {
  phase = 'starting'
  cancel.hidden = true
  cancel.disabled = true
  error.textContent = ''
  message.textContent = 'Signed in. Starting BrickWing…'
})

login.addEventListener('click', async () => {
  if (phase !== 'idle') return
  phase = 'authenticating'
  error.textContent = ''
  message.textContent =
    'Finish signing in with Microsoft in your default browser, then return to BrickWing.'
  login.hidden = true
  restore.disabled = true
  cancel.hidden = false
  cancel.disabled = false
  cancel.focus()
  try {
    const result = await sso.login()
    if (result.cancelled) showSignIn()
    else if (result.error) showSignIn(result.error)
  } catch {
    showSignIn('Could not start or complete sign-in. Please try again.')
  }
})

cancel.addEventListener('click', async () => {
  if (phase !== 'authenticating') return
  phase = 'cancelling'
  cancel.disabled = true
  try {
    // Only the login result can confirm cancellation. The main process
    // may already have accepted the session before this IPC arrives.
    await sso.cancel()
  } catch {
    if (phase !== 'cancelling') return
    phase = 'authenticating'
    cancel.disabled = false
    error.textContent = 'Could not cancel sign-in. Try again.'
    cancel.focus()
  }
})

const dialog = document.querySelector('dialog')
const confirmation = document.querySelector('#confirmation')
const dismiss = document.querySelector('#dismiss')
const confirmReset = document.querySelector('#confirm')
const resetError = document.querySelector('#reset-error')

restore.addEventListener('click', () => {
  confirmation.value = ''
  confirmReset.disabled = true
  resetError.textContent = ''
  dialog.showModal()
})

dismiss.addEventListener('click', () => dialog.close())
dialog.addEventListener('cancel', event => {
  if (confirmation.disabled) event.preventDefault()
})
confirmation.addEventListener('input', () => {
  confirmReset.disabled = confirmation.value !== 'RESET'
})

document.querySelector('form').addEventListener('submit', async event => {
  event.preventDefault()
  if (confirmation.disabled || confirmation.value !== 'RESET') return
  confirmation.disabled = dismiss.disabled = confirmReset.disabled = true
  confirmReset.textContent = 'Restoring…'
  resetError.textContent = ''
  try {
    await window.desktop.factoryReset(confirmation.value)
  } catch (err) {
    resetError.textContent = err?.message || 'Factory reset failed. Try again.'
    confirmation.disabled = dismiss.disabled = confirmReset.disabled = false
    confirmReset.textContent = 'Delete data and restore'
    confirmation.focus()
  }
})
