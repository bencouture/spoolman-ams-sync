const el = id => document.getElementById(id)
const login = el('login'), verify = el('verify'), unlock = el('unlock')
let csrf, id, attempt, revision = 0
let live
function show(panel) {
  if (panel !== el('dashboard')) live?.close()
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

function updateAccountField() {
  const china = login.elements.region.value === 'cn'
  el('account-label').textContent = china ? 'Email or mainland China phone number' : 'Email'
  login.elements.account.type = china ? 'text' : 'email'
}

login.elements.region.addEventListener('change', updateAccountField)

function edit(a) {
  id = a?.id
  login.reset()
  login.querySelector('h1').textContent = a ? 'Sign in again' : 'Add Bambu account'
  login.elements.region.value = a?.region || 'global'
  login.elements.region.disabled = !!a
  updateAccountField()
  login.elements.name.value = a?.name || ''
  show(login)
}

const date = time => time ? new Date(time).toLocaleString() : '—'
function appendTo(container) {
  return function add(tag, text, parent = container) {
    const node = document.createElement(tag)
    node.textContent = text
    parent.append(node)
    return node
  }
}
function card(a) {
  const article = document.createElement('article')
  const add = appendTo(article)
  add('h2', [a.name, a.identity, a.region === 'cn' ? 'Mainland China' : 'Global'].filter(Boolean).join(' · '))
  add('p', [a.state, ...a.issues].join(' · ')).className = a.state === 'active' && !a.issues.length ? '' : 'warning'
  function row(fields) {
    const dl = add('dl', '')
    for (const [label, value] of fields) {
      const field = add('div', '', dl)
      add('dt', label, field)
      add('dd', value, field)
    }
  }
  const minutes = Math.max(0, Math.ceil((a.expires - Date.now()) / 60000))
  row([
    ['Token time remaining', a.expires ? Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min' : 'Unknown'],
    ['Last token renewal', date(a.lastRenewal)], ['Next token renewal attempt', date(a.next)]
  ])
  const printers = add('div', '')
  printers.dataset.account = a.id
  updatePrinters(printers, a)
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

function updatePrinters(container, a) {
  container.replaceChildren()
  const add = appendTo(container)
  if (!a.printers.length) add('p', 'No printers discovered')
  for (const p of a.printers) {
    const status = [p.serial, p.connected ? 'Connected' : 'Disconnected',
      p.shared && (p.owner ? 'Shared · tracking here' : 'Shared')].filter(Boolean).join(' · ')
    add('p', status)
    if (p.connected) {
      const states = { RUNNING: 'Print in progress', PREPARE: 'Preparing to print', PAUSE: 'Print paused',
        IDLE: 'Printer idle', FINISH: 'Print finished', FAILED: 'Print failed' }
      add('p', states[p.printState] || 'Print status unknown')
      const tray = Number(p.activeTray)
      const valid = p.activeTray != null && Number.isInteger(tray) && tray >= 0 && tray < 24
      const unit = tray < 16 ? Math.floor(tray / 4) : 128 + tray - 16
      const index = tray < 16 ? tray % 4 : 0
      const slot = valid && p.ams.find(([id]) => id === unit)?.[1][index]
      const location = unit >= 128 ? 'AMS HT ' + (unit - 127) : 'AMS ' + (unit + 1) + ', slot ' + (index + 1)
      add('p', valid ? 'Loaded filament: ' + (slot?.name || 'Unknown') + ' · ' + location :
        p.activeTray === '255' ? 'No filament loaded' : p.activeTray === '254' ? 'Loaded filament: external spool' : 'Loaded filament unknown')
    }
    for (const issue of p.issues) add('p', issue).className = 'warning'
    if (p.missing) add('p', 'Task weights unavailable. Check that the print was sent through Bambu Cloud with AMS mappings.').className = 'warning'
    if (p.connected && !p.ams.length) add('p', 'No AMS detected')
    for (const [id, slots, lastSync, nextSync] of p.ams) {
      const heading = add('h3', id >= 128 ? 'AMS HT ' + (id - 127) : 'AMS ' + (id + 1))
      const times = add('dl', '')
      times.className = 'sync-times'
      for (const [label, time] of [['AMS last synced', lastSync], ['AMS next sync', nextSync]]) {
        const field = add('div', '', times)
        add('dt', label, field)
        add('dd', date(time), field)
      }
      const grid = add('dl', '')
      grid.className = 'slots'
      slots.forEach((slot, index) => {
        const field = add('div', '', grid)
        add('dt', 'Slot ' + (index + 1), field)
        const value = add('dd', '', field)
        if (slot?.color) {
          const swatch = add('span', '', value)
          swatch.className = 'swatch'
          swatch.style.backgroundColor = '#' + slot.color
          swatch.title = '#' + slot.color
        }
        value.append(slot?.name ?? 'Unknown')
        if (slot?.grams != null) add('small', Math.round(slot.grams) + ' g remaining', value).className = 'remaining'
        if (slot?.loaded) add('small', 'Loaded ' + date(slot.loaded), value)
        if (slot?.firstSeen) add('small', 'First seen ' + date(slot.firstSeen), value)
      })
    }
  }
}

function renderStats(data) {
  const { discovered, connected, ip, created, grams, warning } = data.spoolman
  el('ip').textContent = ip || '—'
  el('spoolman-error').textContent = data.spoolman.error || ''
  el('discovery').textContent = discovered ? 'Discovered' : 'Not yet discovered'
  el('connection').textContent = connected ? 'Connected' : 'Disconnected'
  el('connection').className = connected ? '' : 'warning'
  el('created').textContent = created.toLocaleString()
  el('used').textContent = (grams / 1000).toLocaleString(undefined, { maximumFractionDigits: 5 }) + ' kg'
  el('totals-warning').textContent = warning || ''
  el('problem').textContent = data.problem || ''
}

function connectLive() {
  if (live && live.readyState < WebSocket.CLOSING) return
  live = new WebSocket('/live')
  live.onopen = () => { el('live-error').textContent = '' }
  live.onclose = () => {
    if (!el('dashboard').hidden) el('live-error').textContent =
      'Live updates disconnected. Refreshing every 10 seconds. Check WebSocket support on the proxy.'
  }
  live.onmessage = event => {
    if (el('dashboard').hidden || event.target !== live) return
    const data = JSON.parse(event.data)
    renderStats(data)
    for (const container of el('cards').querySelectorAll('[data-account]')) {
      const account = data.accounts.find(a => a.id === container.dataset.account)
      if (account) updatePrinters(container, account)
    }
  }
}

async function list() {
  const version = ++revision
  const data = await call('list')
  if (!data || version !== revision) return
  csrf = data.csrf
  renderStats(data)
  el('cards').replaceChildren(...data.accounts.map(card))
  if (!data.accounts.length) el('cards').textContent = 'Sign in to discover printers and track filament usage.'
  if (el('dashboard').hidden) show(el('dashboard'))
  connectLive()
}

async function submit(action, form) {
  const fields = form && Object.fromEntries(new FormData(form))
  if (form === verify) verify.reset()
  const result = await call(action, { ...fields, region: login.elements.region.value, attempt, id })
  if (!result.challenge) {
    login.reset()
    return list()
  }
  attempt = result.attempt
  const channel = login.elements.account.value.includes('@') ? 'email' : 'SMS'
  verify.reset()
  el('prompt').textContent = 'Enter the code sent by ' + channel
  show(verify)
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
on(el('resend'), () => submit('resend'))
for (const b of document.querySelectorAll('.cancel')) on(b, () => submit('cancel'))
function refresh() {
  list().catch(() => { el('notice').textContent = 'Cannot load accounts. Check the admin connection.' })
}
refresh()
setInterval(() => {
  if (!el('dashboard').hidden && !el('cards').contains(document.activeElement)) refresh()
}, 10000)
