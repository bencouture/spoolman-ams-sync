import { track } from '../cloud.js'
import http from 'node:http'
import WebSocket from 'ws'
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, renameSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setImmediate as turn } from 'node:timers/promises'
import { accounts } from '../accounts.js'
import { start } from '../service.js'
import { vault } from '../vault.js'

const serial = '01P123456789012'
const day = 86400000
const issued = 1800000000000
const tokens = (n = 1) => ({ accessToken: 'access-sentinel-' + n, refreshToken: 'refresh-sentinel-' + n, expiresIn: 90 * 86400 })
const login = { action: 'login', region: 'global', account: 'alice@example.org', password: 'password-sentinel' }
const native = global.fetch

function setup(t) {
  const dir = mkdtempSync(tmpdir() + '/ams-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { DATA_DIR: dir,
    ADMIN_ORIGIN: 'http://localhost:8080', ADMIN_PORT: 0, METRICS_PORT: 0, SPOOLMAN_URL: 'http://local' }
  let now = issued
  t.mock.method(Date, 'now', () => now)
  const calls = []
  const mock = { env, calls, advance: ms => { now += ms } }
  t.mock.method(global, 'fetch', async (url, options) => {
    let path = url.split('/').pop()
    if (url.endsWith('/my/ticket/ABC123')) path = 'authorize'
    if (url.endsWith('/user/ticket/ABC123')) path = 'exchange'
    const token = options.headers.Authorization
    const body = options.body && JSON.parse(options.body)
    if (url.startsWith(env.SPOOLMAN_URL + '/api/v1/')) return mock.spoolman?.(path, body) ?? Response.json([])
    calls.push({ url, path, token, body, method: options.method })
    if (mock[path]) return mock[path](body, token)
    if (path === 'bind') return Response.json({ devices: [{ dev_id: serial }] })
    if (path === 'preference') return Response.json({ uid: token.endsWith('B') ? 2 : 1 })
    if (path === 'login') return Response.json(tokens())
    if (path === 'ticket') return Response.json({ ticket: 'ABC123' })
    if (path === 'authorize') return new Response('')
    if (path === 'exchange') return Response.json(tokens(calls.filter(c => c.path === 'exchange').length + 1))
    throw Error('Unexpected provider request')
  })
  return mock
}

async function operator(app, env) {
  const url = 'http://127.0.0.1:' + app.admin.address().port + '/api'
  const headers = { 'content-type': 'application/json', origin: env.ADMIN_ORIGIN }
  const post = async (body, extra) => {
    const req = http.request(url, { method: 'POST', headers: { host: new URL(env.ADMIN_ORIGIN).host, ...headers, ...extra } })
    req.end(JSON.stringify(body))
    const [res] = await once(req, 'response')
    let text = ''
    for await (const chunk of res) text += chunk
    const data = JSON.parse(text)
    if (res.headers['set-cookie']) headers.cookie = res.headers['set-cookie'][0].split(';')[0]
    if (data.csrf) headers['x-csrf-token'] = data.csrf
    return { ...data, status: res.statusCode }
  }
  assert.equal((await post({ action: 'list' })).status, 401)
  const store = vault(env)
  store.read()
  assert.equal((await post({ action: 'unlock', secret: store.secret })).status, 200)
  await post({ action: 'list' })
  post.headers = headers
  return post
}

async function launch(t, mock, dial = () => () => {}) {
  const app = start(mock.env, dial)
  await once(app.admin, 'listening')
  t.after(() => app.stop())
  return app
}

test('Unraid console accepts server IPs and checks the browser origin', async t => {
  const m = setup(t)
  m.env.ADMIN_BIND = '0.0.0.0'
  m.env.ADMIN_ORIGIN = 'http://0.0.0.0:3030'
  const app = await launch(t, m)
  assert.equal(app.admin.address().address, '0.0.0.0')
  const url = 'http://127.0.0.1:' + app.admin.address().port
  const host = '192.168.1.10:3030'
  async function get(host) {
    const [res] = await once(http.get(url, { headers: { host } }), 'response')
    res.resume()
    return res.statusCode
  }
  assert.equal(await get(host), 200)
  assert.equal(await get('other.test:3030'), 403)
  const post = await operator(app, { ...m.env, ADMIN_ORIGIN: 'http://' + host })
  assert.equal((await post({ action: 'list' }, { origin: 'http://192.168.1.11:3030' })).status, 403)
})

test('startup logs the same encrypted unlock secret after saving an account and restarting', async t => {
  const m = setup(t)
  const secrets = []
  t.mock.method(console, 'log', line => {
    const event = JSON.parse(line)
    if (event.event === 'operator_secret') secrets.push(event.secret)
  })
  const app = await launch(t, m)
  assert.match(secrets[0], /^[a-f0-9]{64}$/)
  const post = await operator(app, m.env)
  assert.equal((await post({ action: 'unlock', secret: secrets[0] })).status, 200)
  await post({ action: 'list' })
  assert.equal((await post(login)).status, 200)
  await app.stop()
  const store = vault(m.env)
  assert.equal(store.read().length, 1)
  assert.equal(store.secret, secrets[0])
  assert.ok(!readFileSync(m.env.DATA_DIR + '/accounts.enc').includes(secrets[0]))
  await launch(t, m)
  assert.deepEqual(secrets, [store.secret, store.secret])
})

test('dashboard tracks Spoolman connectivity and retains successful sync totals', async t => {
  const m = setup(t)
  m.env.SPOOLMAN_URL = 'http://127.0.0.1'
  let receive, probe, spool, cloud
  const interval = global.setInterval
  t.mock.method(global, 'setInterval', (fn, ms) => {
    if (ms === 10000) probe = fn
    return interval(fn, ms)
  })
  const app = await launch(t, m, (host, id, password, callback, tls, settings) => {
    cloud = settings
    receive = callback
    return () => {}
  })
  const post = await operator(app, m.env)
  const status = async () => (await post({ action: 'list' })).spoolman
  assert.deepEqual(await status(), { discovered: true, connected: true, ip: '127.0.0.1', created: 0, grams: 0 })
  m.spoolman = () => new Response(null, { status: 503 })
  await probe()
  assert.equal((await status()).connected, false)
  assert.match((await status()).error, /HTTP 503/)
  assert.equal((await status()).discovered, true)
  m.spoolman = (path, body) => {
    if (path === 'spool?allow_archived=true') return Response.json(spool ? [spool] : [])
    if (path === 'spool') spool = { ...body, id: 1 }
    if (path === '1') Object.assign(spool, body)
    return Response.json(body ? { id: 1 } : [])
  }
  await probe()
  await post(login)
  const url = 'ws://127.0.0.1:' + app.admin.address().port + '/live'
  const headers = { host: new URL(m.env.ADMIN_ORIGIN).host, origin: m.env.ADMIN_ORIGIN, cookie: post.headers.cookie }
  for (const invalid of [{ cookie: '' }, { origin: 'https://other.test' }]) {
    const rejected = new WebSocket(url, { headers: { ...headers, ...invalid } })
    await assert.rejects(once(rejected, 'open'), /403/)
  }
  const socket = new WebSocket(url, { headers })
  const message = async () => JSON.parse((await once(socket, 'message'))[0])
  await message()
  const change = message()
  cloud.slots({ ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: '123456FF' }] }] })
  assert.equal((await change).accounts[0].printers[0].ams[0][1][0].color, '123456')
  cloud.status(true)
  cloud.report({ gcode_state: 'RUNNING', ams: { tray_now: '0' } })
  cloud.report({ ams: {} })
  let printer = (await post({ action: 'list' })).accounts[0].printers[0]
  assert.equal(printer.printState, 'RUNNING')
  assert.equal(printer.activeTray, '0')
  cloud.report({ gcode_state: 'IDLE', ams: { tray_now: '255' } })
  printer = (await post({ action: 'list' })).accounts[0].printers[0]
  assert.equal(printer.printState, 'IDLE')
  assert.equal(printer.activeTray, '255')
  cloud.nextSync(issued + 60000)
  let latest
  socket.on('message', data => { latest = JSON.parse(data) })
  const item = { uuid: '1'.repeat(32), name: 'PLA', material: 'PLA', color: 'FFFFFF', weight: 1000 }
  receive(item, { serial, ams: 0 })
  await turn()
  const usage = { id: 1, active: true, start: 0, baseline: 0, progress: 50, total: 25 }
  receive({ ...item, usage }, { serial, ams: 0 })
  await turn()
  receive({ ...item, usage }, { serial, ams: 0 })
  await turn()
  const expected = { discovered: true, connected: true, ip: '127.0.0.1', created: 1, grams: 12.5 }
  await t.waitFor(() => assert.deepEqual(latest?.spoolman, expected))
  assert.equal(latest.accounts[0].lastSync, issued)
  assert.equal(latest.accounts[0].nextSync, issued + 60000)
  assert.deepEqual(latest.accounts[0].printers[0].ams[0].slice(2), [issued, issued + 60000])
  assert.deepEqual(await status(), expected)
  await app.stop()
  const restarted = await launch(t, m)
  const next = await operator(restarted, m.env)
  assert.deepEqual((await next({ action: 'list' })).spoolman, expected)
})

test('operator boundary, one-use email challenge, cancel, expiry, regional authenticator and redaction', async t => {
  const m = setup(t)
  const app = await launch(t, m)
  const post = await operator(app, m.env), other = await operator(app, m.env)
  assert.equal((await post(login, { origin: 'https://evil.test' })).status, 403)
  assert.equal((await post(login, { 'x-csrf-token': 'wrong' })).status, 403)
  assert.equal((await post({ ...login, name: 'a'.repeat(9000) })).status, 413)
  assert.equal(m.calls.length, 0)
  m.login = body => body.code === '001234' ? Response.json(tokens()) : body.code ?
    new Response('password-sentinel', { status: 400 }) : Response.json({ loginType: 'verifyCode' })
  m.code = () => Response.json({})
  const challenge = await post(login)
  assert.equal(challenge.challenge, 'verifyCode')
  const verify = { action: 'verify', code: '001234', attempt: challenge.attempt }
  assert.equal((await other(verify)).status, 400)
  assert.equal((await post({ ...verify, action: 'resend' })).status, 400)
  assert.equal(m.calls.filter(c => c.path === 'code').length, 1)
  assert.match((await post({ ...verify, code: '123456' })).error, /incorrect/)
  assert.equal((await post(verify)).status, 200)
  assert.equal((await post(verify)).status, 400)
  m.advance(61000)
  verify.attempt = (await post(login)).attempt
  await post({ action: 'cancel' })
  assert.equal((await post(verify)).status, 400)
  m.advance(61000)
  verify.attempt = (await post(login)).attempt
  m.advance(301000)
  assert.equal((await post(verify)).status, 400)
  m.login = () => Response.json({ loginType: 'other' })
  assert.match((await post(login)).error, /Unsupported/)
  m.login = () => Response.json({ loginType: 'tfa', tfaKey: 'key-sentinel' })
  m.csrf = () => new Response(null, { status: 403, headers: { 'cf-mitigated': 'challenge' } })
  const blocked = await post({ ...login, region: 'cn' })
  assert.equal((await post({ ...verify, attempt: blocked.attempt })).challenge, 'verifyCode')
  m.csrf = () => new Response(null, { status: 204, headers: { 'set-cookie': 'bbl_csrf_token=csrf-sentinel' } })
  m.tfa = body => {
    assert.deepEqual(body, { tfaKey: 'key-sentinel', tfaCode: '001234' })
    return new Response(null, { headers: { 'set-cookie': 'token=access-sentinel-B; Secure' } })
  }
  const china = await post({ ...login, region: 'cn', name: '<img onerror=alert(1)>' })
  assert.equal(china.challenge, 'tfa')
  assert.equal((await post({ ...verify, attempt: china.attempt })).status, 200)
  assert.ok(m.calls.filter(c => c.url.includes('bambulab.cn')).length === 8 && m.calls.filter(c => ['csrf', 'tfa'].includes(c.path)).every(c => new URL(c.url).hostname.endsWith('bambulab.cn')))
  const list = await post({ action: 'list' })
  assert.equal(list.accounts.length, 2)
  assert.equal(list.accounts[1].next, Date.now() + 7 * day + 1)
  const metrics = await (await native('http://127.0.0.1:' + app.server.address().port + '/metrics')).text()
  assert.doesNotMatch(metrics + JSON.stringify(list) + readFileSync(m.env.DATA_DIR + '/accounts.enc'), /sentinel|alice@/)
})

test('sign-in defaults to a regional code without submitting a password', async t => {
  const m = setup(t)
  const post = await operator(await launch(t, m), m.env)
  m.code = m.sendsmscode = () => Response.json({})
  const phone = '13800000000'
  assert.equal((await post({ ...login, password: '', account: phone })).status, 400)
  assert.equal(m.calls.length, 0)
  for (const [region, account, field, url] of [
    ['global', login.account, 'email', 'https://api.bambulab.com/v1/user-service/user/sendemail/code'],
    ['cn', phone, 'phone', 'https://bambulab.cn/api/v1/user-service/user/sendsmscode']
  ]) {
    const challenge = await post({ action: 'login', account, region })
    assert.equal(challenge.challenge, 'verifyCode')
    assert.equal(m.calls.at(-1).url, url)
    assert.deepEqual(m.calls.at(-1).body, { [field]: account, type: 'codeLogin' })
    const verify = { action: 'verify', attempt: challenge.attempt, code: '000123' }
    assert.equal((await post({ ...verify, action: 'resend' })).status, 400)
    assert.equal((await post(verify)).status, 200)
    assert.deepEqual(m.calls.find(c => c.path === 'login' && c.body.account === account).body,
      { account, code: verify.code })
  }
  assert.equal(m.calls.filter(c => c.path === 'login').length, 2)
})

test('auth diagnostics identify the failed request without logging credentials or provider bodies', async t => {
  const m = setup(t)
  const post = await operator(await launch(t, m), m.env)
  const logs = t.mock.method(console, 'log', () => {})
  m.login = () => Response.json({ loginType: 'tfa', tfaKey: 'key-sentinel' })
  m.csrf = () => new Response(null, { status: 403, headers: { 'cf-mitigated': 'challenge' } })
  m.code = () => Response.json({ code: 429, error: 'Rate limited for alice@example.org' },
    { status: 429, headers: { 'retry-after': '60' } })
  const { attempt } = await post(login)
  assert.match((await post({ action: 'verify', attempt, code: '001234' })).error, /Could not send/)
  const [otp, email] = logs.mock.calls.map(call => JSON.parse(call.arguments[0]))
  assert.equal(otp.endpoint, 'https://bambulab.com/api/csrf')
  assert.equal(otp.status, 403)
  assert.equal(otp.cloudflareChallenge, true)
  assert.equal(email.step, 'send_email')
  assert.equal(email.status, 429)
  assert.equal(email.retryAfterMs, 60000)
  assert.deepEqual(email.provider, { code: 429, error: 'Rate limited for [redacted]' })
  assert.doesNotMatch(JSON.stringify([otp, email]), /sentinel|alice|001234/)
})

test('switches to a fresh email challenge after CSRF failure including Cloudflare', async t => {
  const m = setup(t)
  const post = await operator(await launch(t, m), m.env)
  let session = 0
  m.login = body => body.code ? Response.json(tokens(++session)) : Response.json({ loginType: 'tfa', tfaKey: 'key' })
  m.code = () => new Response('', { status: 200 })
  for (const mode of ['cloudflare', 'no cookie', 'missing_cookie']) {
    m.csrf = () => mode === 'cloudflare' ?
      new Response(null, { status: 403, headers: { 'cf-mitigated': 'challenge' } }) :
      new Response(null, { status: 204, headers: mode === 'no cookie' ? {} : { 'set-cookie': 'bbl_csrf_token=test' } })
    m.tfa = () => new Response('missing_cookie', { status: 403 })
    const verify = { action: 'verify', code: '123456', attempt: (await post(login)).attempt }
    const next = await post(verify)
    assert.equal(next.challenge, 'verifyCode')
    assert.equal(m.calls.at(-1).path, 'code')
    assert.equal((await post(verify)).status, 400)
    assert.equal((await post({ ...verify, code: '654321', attempt: next.attempt })).status, 200)
    m.advance(61000)
  }
})

test('timer rotates twice, restarts with durable credentials and transfers one shared subscription', async t => {
  const m = setup(t), dials = []
  let tick, discover
  const interval = global.setInterval
  t.mock.method(global, 'setInterval', (fn, ms) => {
    if (ms === 1000) tick = fn
    if (ms === 120000) discover = fn
    return interval(fn, ms)
  })
  const app = await launch(t, m, (host, id, password, receive, tls, cloud) => {
    const p = { password, cloud }
    dials.push(p)
    return () => { p.closed = true }
  })
  let post = await operator(app, m.env)
  await post(login)
  assert.match((await post(login)).error, /unchanged/)
  const list = async () => (await post({ action: 'list' })).accounts
  const [a] = await list()
  assert.equal((await list()).length, 1)
  const cloud = dials.at(-1).cloud
  cloud.status(true)
  cloud.nextSync(Date.now() + 60000)
  assert.equal((await list())[0].nextSync, Date.now() + 60000)
  cloud.status(false)
  assert.equal((await list())[0].nextSync, undefined)
  m.advance(7 * day)
  tick()
  cloud.rejected()
  assert.ok(!m.calls.some(c => c.path === 'ticket'))
  await discover()
  post = await operator(app, m.env)
  assert.equal((await list())[0].next, a.next)
  m.advance(5000)
  tick()
  dials.at(-1).cloud.rejected()
  await turn()
  assert.equal(dials.at(-1).password, tokens(2).accessToken)
  assert.equal(m.calls.at(-1).token, 'Bearer ' + tokens(2).accessToken)
  assert.equal(vault(m.env).read()[0].expires, issued + 97 * day + 5000)
  m.advance(7 * day + 1000)
  tick()
  await turn()
  assert.equal(dials.at(-1).password, tokens(3).accessToken)
  assert.deepEqual(m.calls.filter(c => c.path === 'ticket').map(c => c.token),
    [tokens(), tokens(2)].map(t => 'Bearer ' + t.accessToken))
  post = await operator(app, m.env)
  m.login = () => Response.json(tokens('B'))
  assert.match((await post({ ...login, id: a.id })).error, /UID/)
  await post(login)
  assert.ok((await list()).every(a => a.printers[0].shared))
  assert.equal(dials.at(-1).password, tokens(3).accessToken)
  m.bind = () => new Response(null, { status: 503 })
  await discover()
  assert.ok(!dials.at(-1).closed)
  const pending = Promise.withResolvers()
  m.exchange = () => pending.promise
  const renewal = post({ action: 'renew', id: a.id })
  await t.waitFor(() => assert.equal(m.calls.at(-1).path, 'exchange'))
  await post({ action: 'remove', confirm: true, id: a.id })
  pending.resolve(Response.json(tokens(4)))
  await renewal
  assert.equal(dials.at(-1).password, tokens('B').accessToken)
  assert.equal(dials.filter(p => !p.closed).length, 1)
  assert.deepEqual(vault(m.env).read().map(r => r.uid), ['2'])
  delete m.bind
  const restored = accounts(m.env, () => {}, () => {})
  await restored.discover()
  assert.equal([...restored.entries.values()][0].info.password, tokens('B').accessToken)
  restored.stop()
})

async function seeded(t, data = tokens()) {
  const m = setup(t)
  const manager = accounts(m.env, () => {}, () => {})
  await manager.connect(data, { ...login, existing: new Map() }, new AbortController().signal)
  t.after(manager.stop)
  return { m, manager, a: [...manager.entries.values()][0] }
}

test('ticket renewal uses only the access token and validates the replacement', async t => {
  const { m, manager, a } = await seeded(t, { ...tokens(), refreshToken: undefined })
  m.advance(1000)
  await manager.renew(a)
  const bearer = 'Bearer ' + tokens().accessToken
  assert.deepEqual(m.calls.slice(2, 5).map(c => [c.method, c.path, c.token, c.body]), [
    ['GET', 'ticket', bearer, undefined],
    ['POST', 'authorize', bearer, { ticket: 'ABC123' }],
    ['POST', 'exchange', undefined, { ticket: 'ABC123' }]
  ])
  assert.equal(vault(m.env).read()[0].accessToken, tokens(2).accessToken)
  assert.ok(a.controller.signal.aborted)
})

test('daily retry honors rate limits and keeps the original until verification succeeds', async t => {
  const { m, manager, a } = await seeded(t)
  m.ticket = () => new Response(null, { status: 429, headers: { 'retry-after': '90000' } })
  m.advance(8 * day)
  manager.tick()
  await turn()
  m.advance(day)
  manager.tick()
  assert.equal(m.calls.filter(c => c.path === 'ticket').length, 1)
  delete m.ticket
  m.advance(3600000)
  m.exchange = () => Response.json(tokens('B'))
  manager.tick()
  await turn()
  assert.match(a.row.failure, /Replacement rejected/)
  assert.equal(vault(m.env).read()[0].accessToken, tokens().accessToken)
  assert.ok(!a.controller.signal.aborted)
  m.bind = () => new Response(null, { status: 401 })
  await manager.discover()
  assert.ok(manager.suspended(a.row))
})

test('overdue legacy accounts recover from refresh rejection at startup', async t => {
  const { m, manager, a } = await seeded(t)
  manager.stop()
  const store = vault(m.env)
  store.read()
  store.write([{ ...a.row, refresh: null, reason: 'Renewal rejected', next: issued + 22 * day }])
  m.advance(8 * day)
  const restored = accounts(m.env, () => {}, () => {})
  restored.tick()
  await turn()
  assert.equal(vault(m.env).read()[0].accessToken, tokens(2).accessToken)
  restored.stop()
})

for (const [label, result] of [
  ['unchanged', () => Response.json(tokens())],
  ['malformed', () => new Response('{')],
  ['MFA', () => Response.json({ loginType: 'tfa' })],
  ['timeout', () => { throw new DOMException('sentinel', 'TimeoutError') }]
]) test(label + ' leaves the current session available', async t => {
  const { m, manager, a } = await seeded(t)
  m.exchange = result
  await manager.renew(a)
  manager.tick()
  assert.equal(m.calls.length, 5)
  assert.ok(a.row.failure)
  assert.equal(a.row.expires, issued + 90 * day)
  assert.equal(vault(m.env).read()[0].accessToken, tokens().accessToken)
})

test('private atomic storage preserves old file on failure and fails closed on corrupt or missing key', async t => {
  const { m, manager, a } = await seeded(t)
  const dir = m.env.DATA_DIR, path = dir + '/accounts.enc'
  const original = readFileSync(path)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  renameSync(dir, dir + '.old')
  try { assert.throws(() => manager.remove(a), /storage/) }
  finally { renameSync(dir + '.old', dir) }
  assert.deepEqual(readFileSync(path), original)
  writeFileSync(path, original.subarray(0, 20))
  assert.ok(accounts(m.env, () => {}, () => {}).problem)
  writeFileSync(path, original)
  rmSync(dir + '/key')
  assert.ok(accounts(m.env, () => {}, () => {}).problem)
  assert.throws(() => statSync(dir + '/key'), { code: 'ENOENT' })
  assert.deepEqual(readFileSync(path), original)
})

test('two trays keep their physical print cursors on a shared printer through owner removal', async t => {
  const m = setup(t)
  const spools = [1, 2].map(id => ({ id, remaining_weight: 100, initial_weight: 100,
    extra: { tag: JSON.stringify(String(id).repeat(32)) } }))
  const writes = []
  const upstream = global.fetch
  t.mock.method(global, 'fetch', async (url, options) => {
    if (!url.startsWith('http://local/')) return upstream(url, options)
    if (url.endsWith('/field/spool')) return Response.json(['tag', 'ams_usage'].map(key => ({ key, field_type: 'text' })))
    if (options.method === 'GET') return Response.json(spools)
    const spool = spools[Number(url.at(-1)) - 1]
    const patch = JSON.parse(options.body)
    writes.push(patch)
    return Response.json(Object.assign(spool, patch))
  })
  const connections = []
  const app = await launch(t, m, (_, id, password, receive, tls, cloud) => {
    connections.push(track(id, cloud.api, receive, assert.fail))
    return () => {}
  })
  const post = await operator(app, m.env)
  await post(login)
  m.login = () => Response.json(tokens('B'))
  await post(login)
  assert.equal(connections.length, 1)
  const [a] = (await post({ action: 'list' })).accounts
  m.tasks = () => Response.json({ hits: [
    { deviceId: serial, id: 5, amsDetailMapping: [{ ams: 0, weight: 999 }] },
    { deviceId: serial, id: 7, amsDetailMapping: [{ ams: 0, weight: 20 }, { ams: 1, weight: 40 }] }
  ] })
  const entries = spools.map((s, slot) => ({ item: { uuid: JSON.parse(s.extra.tag) }, context: { serial, ams: 0, slot } }))
  const report = (i, mc_percent) => connections[i]({ task_id: 7, gcode_state: 'RUNNING', mc_percent }, entries)
  report(0, 50)
  await turn()
  assert.deepEqual(spools.map(s => s.remaining_weight), [90, 80])
  await post({ action: 'remove', id: a.id, confirm: true })
  report(0, 99)
  report(1, 50)
  await turn()
  assert.equal(writes.length, 2)
  report(1, 100)
  await turn()
  assert.equal(writes.length, 4)
  assert.deepEqual(spools.map(s => s.remaining_weight), [80, 60])
  assert.deepEqual(m.calls.filter(c => c.path === 'tasks').map(c => c.token),
    [tokens(), tokens('B')].map(t => 'Bearer ' + t.accessToken))
})

test('verification retries use the replacement once and never replay its predecessor', async t => {
  const { manager, m, a } = await seeded(t)
  m.advance(25000)
  m.bind = () => new Response(null, { status: 503 })
  await manager.renew(a)
  assert.equal(vault(m.env).read()[0].accessToken, tokens().accessToken)
  delete m.bind
  m.advance(10000)
  await manager.renew(a)
  assert.equal(m.calls.filter(c => c.path === 'exchange').length, 1)
  assert.equal(vault(m.env).read()[0].accessToken, tokens(2).accessToken)
})

test('shutdown aborts auth and ignores a late response with persistent fallback', async t => {
  const { manager, m, a } = await seeded(t)
  const pending = Promise.withResolvers()
  m.exchange = () => pending.promise
  const rotation = manager.renew(a)
  manager.stop()
  assert.ok(a.controller.signal.aborted)
  pending.resolve(Response.json(tokens(2)))
  await rotation
  const [saved] = vault(m.env).read()
  assert.equal(saved.accessToken, tokens().accessToken)
  assert.ok(!saved.failure)
})

test('provider issue time survives restart and a different token with identical expiry fails', async t => {
  const token = n => 'header.' + Buffer.from(JSON.stringify({
    iat: issued / 1000 - 3600, exp: issued / 1000 + 82800
  })).toString('base64url') + '.' + n
  const { manager, m, a } = await seeded(t, { ...tokens(), accessToken: token(1) })
  assert.equal(a.row.issued, issued - 3600000)
  assert.equal(a.row.next, a.row.issued + 7 * day + 1)
  manager.stop()
  const restored = accounts(m.env, () => {}, () => {})
  const [b] = restored.entries.values()
  assert.equal(b.row.next, a.row.next)
  m.exchange = () => Response.json({ ...tokens(2), accessToken: token(2) })
  m.advance(18000000)
  await restored.renew(b)
  assert.match(b.row.failure, /No verified extension/)
  assert.equal(b.row.accessToken, token(1))
  restored.stop()
})

test('expired sessions suspend without sending a ticket request', async t => {
  const { m, manager, a } = await seeded(t)
  m.advance(91 * day)
  manager.tick()
  assert.ok(manager.suspended(a.row))
  assert.equal(m.calls.length, 2)
})

test('one regional outage leaves other accounts operating and sign-out fences pending login', async t => {
  const m = setup(t)
  const active = new Set()
  const app = await launch(t, m, (_, id) => {
    active.add(id)
    return () => active.delete(id)
  })
  const post = await operator(app, m.env)
  const second = '01P123456789013'
  m.bind = (_, token) => Response.json({ devices: [{ dev_id: token.endsWith('B') ? second : serial }] })
  await post(login)
  m.login = () => Response.json(tokens('B'))
  await post({ ...login, region: 'cn' })
  assert.deepEqual(active, new Set([serial, second]))
  const [first] = (await post({ action: 'list' })).accounts
  m.exchange = () => new Response(null, { status: 503 })
  await post({ action: 'renew', id: first.id })
  const result = await post({ action: 'list' })
  assert.deepEqual(result.accounts[1].issues, [])
  assert.deepEqual(active, new Set([serial, second]))
  const pending = Promise.withResolvers()
  m.login = () => pending.promise
  const signing = post({ ...login, id: first.id })
  await t.waitFor(() => assert.equal(m.calls.at(-1).path, 'login'))
  await post({ action: 'logout' })
  pending.resolve(Response.json(tokens(3)))
  assert.equal((await signing).status, 400)
  assert.equal((await post({ action: 'list' })).status, 401)
  assert.ok(vault(m.env).read().some(r => r.accessToken === tokens().accessToken))
})
