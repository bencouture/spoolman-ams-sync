const el = id => document.getElementById(id)
const login = el('login'), verify = el('verify'), unlock = el('unlock')
let csrf, id, attempt, revision = 0
function show(panel) {
  revision++
  for (const p of [login, verify, unlock, el('dashboard')]) p.hidden = p !== panel
  el('logout').hidden = panel === unlock
  el('notice').textContent = ''
  panel.querySelector('input,button')?.focus()
}

async function call(action, fields = {}) {
  const response = await fetch('/api', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf || '' },
    body: JSON.stringify({ action, ...fields }) })
  const data = await response.json()
  if (response.status === 401) {
    login.reset()
    verify.reset()
    show(unlock)
    if (action === 'list') return
    throw Error('Unlock with the operator secret.')
  }
  if (!response.ok) throw Error(data.error || (response.status === 429 ? 'Rate limited. Wait a minute.' : 'Request failed.'))
  return data
}

function on(node, fn, event = 'click') {
  node.addEventListener(event, async e => {
    e.preventDefault()
    const button = e.submitter || node
    button.disabled = true
    el('notice').textContent = 'Working…'
    try {
      await fn()
      if (el('notice').textContent === 'Working…') el('notice').textContent = ''
    } catch (error) { el('notice').textContent = error.message }
    finally { button.disabled = false }
  })
}

function edit(a) {
  id = a?.id
  login.reset()
  login.querySelector('h1').textContent = a ? 'Sign in again' : 'Add Bambu account'
  login.elements.region.value = a?.region || 'global'
  login.elements.region.disabled = !!a
  login.elements.name.value = a?.name || ''
  show(login)
}

const date = time => time ? new Date(time).toLocaleString() : '—'
function card(a) {
  const article = document.createElement('article')
  function add(tag, text, parent = article) {
    const node = document.createElement(tag)
    node.textContent = text
    parent.append(node)
    return node
  }
  add('h2', [a.name, a.identity, a.region === 'cn' ? 'Mainland China' : 'Global'].filter(Boolean).join(' · '))
  add('p', [a.state, ...a.issues].join(' · ')).className = a.state === 'active' && !a.issues.length ? '' : 'warning'
  const dl = add('dl', '')
  const minutes = Math.max(0, Math.ceil((a.expires - Date.now()) / 60000))
  for (const [label, value] of [
    ['Time remaining', a.expires ? Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min' : 'Unknown'],
    ['Next attempt', date(a.next)], ['Last renewal', date(a.lastRenewal)], ['Last sync', date(a.lastSync)]
  ]) {
    const field = add('div', '', dl)
    add('dt', label, field)
    add('dd', value, field)
  }
  if (!a.printers.length) add('p', 'No printers discovered')
  for (const p of a.printers) add('p', [p.serial, p.connected ? 'Connected' : 'Disconnected',
    p.shared && (p.owner ? 'Shared · tracking here' : 'Shared'), p.missing && 'Task weights unavailable'].filter(Boolean).join(' · '))
  const renew = add('button', 'Renew now')
  renew.disabled = !a.next || a.state === 'renewing'
  on(renew, async () => { await call('renew', { id: a.id }); await list() })
  on(add('button', 'Sign in again'), () => edit(a))
  on(add('button', 'Remove'), async () => {
    if (!confirm('Remove this account locally? Bambu access and Spoolman history will be preserved.')) return
    await call('remove', { id: a.id, confirm: true })
    await list()
  })
  return article
}

async function list() {
  const version = ++revision
  const data = await call('list')
  if (!data || version !== revision) return
  csrf = data.csrf
  el('problem').textContent = data.problem || ''
  el('cards').replaceChildren(...data.accounts.map(card))
  if (!data.accounts.length) el('cards').textContent = 'Sign in to discover printers and track filament usage.'
  if (el('dashboard').hidden) show(el('dashboard'))
}

async function submit(action, form) {
  const fields = form && Object.fromEntries(new FormData(form))
  if (form === login) login.elements.password.value = ''
  if (form === verify) verify.reset()
  const result = await call(action, { ...fields, region: login.elements.region.value, attempt, id })
  if (!result.challenge) {
    login.reset()
    return list()
  }
  attempt = result.attempt
  const sent = result.challenge === 'verifyCode'
  const channel = login.elements.account.value.includes('@') ? 'email' : 'SMS'
  verify.reset()
  el('resend').textContent = sent ? 'Resend code' : 'Use ' + channel + ' instead'
  el('resend').dataset.action = sent ? 'resend' : 'useCode'
  el('prompt').textContent = sent ? 'Enter the code sent by ' + channel : 'Authenticator code'
  show(verify)
  if (sent && action === 'verify') el('notice').textContent = 'Authenticator verification was unavailable. Bambu sent a new sign-in code.'
}
on(unlock, async () => {
  const secret = unlock.elements.secret.value
  unlock.reset()
  await call('unlock', { secret })
  await list()
}, 'submit')
on(el('logout'), async () => { await call('logout'); location.reload() })
on(el('add'), () => edit())
on(login, () => submit('login', login), 'submit')
on(verify, () => submit('verify', verify), 'submit')
on(el('resend'), () => submit(el('resend').dataset.action))
for (const b of document.querySelectorAll('.cancel')) on(b, () => submit('cancel'))
function refresh() {
  list().catch(() => { el('notice').textContent = 'Cannot load accounts. Check the admin connection.' })
}
refresh()
setInterval(() => {
  if (!el('dashboard').hidden && !el('cards').contains(document.activeElement)) refresh()
}, 10000)
