import { track } from '../cloud.js'
import http from 'node:http'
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
const secret = 'operator-sentinel-123456789'
const issued = 1800000000000
const tokens = (n = 1) => ({ accessToken: 'access-sentinel-' + n, refreshToken: 'refresh-sentinel-' + n, expiresIn: 100 })
const login = { action: 'login', region: 'global', account: 'alice@example.org', password: 'password-sentinel' }
const native = global.fetch

function setup(t) {
  const dir = mkdtempSync(tmpdir() + '/ams-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { DATA_DIR: dir, DATA_KEY_FILE: dir + '/key', ADMIN_SECRET_FILE: dir + '/operator',
    ADMIN_ORIGIN: 'http://localhost:8080', ADMIN_PORT: 0, METRICS_PORT: 0, SPOOLMAN_URL: 'http://local' }
  writeFileSync(env.ADMIN_SECRET_FILE, secret)
  writeFileSync(env.DATA_KEY_FILE, 'ab'.repeat(32))
  let now = issued
  t.mock.method(Date, 'now', () => now)
  const calls = []
  const mock = { env, calls, advance: ms => { now += ms } }
  t.mock.method(global, 'fetch', async (url, options) => {
    const path = url.split('/').pop()
    const token = options.headers.Authorization
    const body = options.body && JSON.parse(options.body)
    calls.push({ url, path, token, body, method: options.method })
    if (mock[path]) return mock[path](body, token)
    if (path === 'bind') return Response.json({ devices: [{ dev_id: serial }] })
    if (path === 'preference') return Response.json({ uid: token.endsWith('B') ? 2 : 1 })
    if (path === 'login') return Response.json(tokens())
    if (path === 'refreshtoken') return Response.json(tokens(Number(body.refreshToken.split('-').pop()) + 1))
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
  assert.equal((await post({ action: 'unlock', secret })).status, 200)
  await post({ action: 'list' })
  return post
}

async function launch(t, mock, dial = () => () => {}) {
  const app = start(mock.env, dial)
  await once(app.admin, 'listening')
  t.after(() => app.stop())
  return app
}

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
  assert.match((await post({ ...verify, attempt: blocked.attempt })).error, /Cloudflare challenge/)
  m.csrf = () => new Response(null, { status: 204, headers: { 'set-cookie': 'bbl_csrf_token=csrf-sentinel' } })
  m.tfa = body => {
    assert.deepEqual(body, { tfaKey: 'key-sentinel', tfaCode: '001234' })
    return new Response(null, { headers: { 'set-cookie': 'token=access-sentinel-B; Secure' } })
  }
  const china = await post({ ...login, region: 'cn', name: '<img onerror=alert(1)>' })
  assert.equal(china.challenge, 'tfa')
  assert.equal((await post({ ...verify, attempt: china.attempt })).status, 200)
  assert.ok(m.calls.filter(c => c.url.includes('bambulab.cn')).length === 7 && m.calls.filter(c => ['csrf', 'tfa'].includes(c.path)).every(c => new URL(c.url).hostname.endsWith('bambulab.cn')))
  const list = await post({ action: 'list' })
  assert.equal(list.accounts.length, 2)
  assert.match(list.accounts[1].issues.join(), /timing unknown/)
  const metrics = await (await native('http://127.0.0.1:' + app.server.address().port + '/metrics')).text()
  assert.doesNotMatch(metrics + JSON.stringify(list) + readFileSync(m.env.DATA_DIR + '/accounts.enc'), /sentinel|alice@/)
})

test('blank password requests a regional code without submitting a password', async t => {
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
    const challenge = await post({ ...login, password: '', account, region })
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

test('switches to a fresh email challenge after CSRF failure or explicit choice after Cloudflare', async t => {
  const m = setup(t)
  const post = await operator(await launch(t, m), m.env)
  let session = 0
  m.login = body => body.code ? Response.json(tokens(++session)) : Response.json({ loginType: 'tfa', tfaKey: 'key' })
  m.code = () => Response.json({})
  for (const mode of ['cloudflare', 'no cookie', 'missing_cookie']) {
    m.csrf = () => mode === 'cloudflare' ?
      new Response(null, { status: 403, headers: { 'cf-mitigated': 'challenge' } }) :
      new Response(null, { status: 204, headers: mode === 'no cookie' ? {} : { 'set-cookie': 'bbl_csrf_token=test' } })
    m.tfa = () => new Response('missing_cookie', { status: 403 })
    const verify = { action: 'verify', code: '123456', attempt: (await post(login)).attempt }
    let next = await post(verify)
    if (mode === 'cloudflare') {
      assert.match(next.error, /Cloudflare/)
      assert.equal(m.calls.at(-1).path, 'csrf')
      next = await post({ action: 'useCode', attempt: verify.attempt })
    }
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
  const post = await operator(app, m.env)
  await post(login)
  assert.match((await post(login)).error, /unchanged/)
  const list = async () => (await post({ action: 'list' })).accounts
  const [a] = await list()
  assert.equal((await list()).length, 1)
  m.advance(20000)
  await discover()
  assert.equal((await list())[0].next, a.next)
  m.advance(5000)
  tick()
  dials.at(-1).cloud.rejected()
  await turn()
  assert.equal(dials.at(-1).password, tokens(2).accessToken)
  assert.equal(m.calls.at(-1).token, 'Bearer ' + tokens(2).accessToken)
  assert.equal(vault(m.env).read()[0].expires, issued + 125000)
  m.advance(25000)
  tick()
  await turn()
  assert.equal(dials.at(-1).password, tokens(3).accessToken)
  assert.deepEqual(m.calls.filter(c => c.path === 'refreshtoken').map(c => [c.method, c.body.refreshToken]),
    [['POST', tokens().refreshToken], ['POST', tokens(2).refreshToken]])
  m.login = () => Response.json(tokens('B'))
  assert.match((await post({ ...login, id: a.id })).error, /UID/)
  await post(login)
  assert.ok((await list()).every(a => a.printers[0].shared))
  assert.equal(dials.at(-1).password, tokens(3).accessToken)
  m.bind = () => new Response(null, { status: 503 })
  await discover()
  assert.ok(!dials.at(-1).closed)
  const pending = Promise.withResolvers()
  m.refreshtoken = () => pending.promise
  const renewal = post({ action: 'renew', id: a.id })
  await t.waitFor(() => assert.equal(m.calls.at(-1).path, 'refreshtoken'))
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

test('rate limit, transient outage, escalation, missed deadline, rejected refresh and revoked access', async t => {
  const { m, manager, a } = await seeded(t)
  m.refreshtoken = () => new Response(null, { status: 429, headers: { 'retry-after': '20' } })
  m.advance(25000)
  await manager.renew(a)
  assert.equal(a.row.retry, issued + 45000)
  m.advance(15000)
  manager.tick()
  assert.equal(a.state, 'attention')
  m.refreshtoken = () => new Response(null, { status: 503 })
  m.advance(5000)
  await manager.renew(a)
  assert.ok(a.row.retry <= issued + 50000)
  m.refreshtoken = () => new Response(null, { status: 401 })
  m.advance(5000)
  manager.tick()
  await turn()
  assert.ok(a.row.missed)
  assert.match(a.row.reason, /rejected/)
  await manager.discover()
  assert.ok(!manager.suspended(a.row))
  m.bind = () => new Response(null, { status: 401 })
  await manager.discover()
  assert.ok(manager.suspended(a.row))
  assert.equal(m.calls.filter(c => c.path === 'refreshtoken').length, 3)
})

test('restart retains target, unknown age is due immediately, expired tokens suspend', async t => {
  const { m, manager, a } = await seeded(t)
  manager.stop()
  const restored = accounts(m.env, () => {}, () => {})
  restored.tick()
  assert.equal(m.calls.length, 2)
  m.advance(51000)
  restored.tick()
  await turn()
  assert.ok(vault(m.env).read()[0].previousMiss)
  restored.stop()
  const unknown = await seeded(t, { ...tokens(), expiresIn: undefined })
  await turn()
  assert.equal(unknown.m.calls[2].path, 'refreshtoken')
  assert.ok(!unknown.a.row.halfway)
  unknown.m.advance(101000)
  assert.ok(manager.suspended(a.row))
})

for (const [label, result] of [
  ['unchanged', () => Response.json(tokens())],
  ['malformed', () => new Response('{')],
  ['MFA', () => Response.json({ loginType: 'tfa' })],
  ['timeout', () => { throw new DOMException('sentinel', 'TimeoutError') }]
]) test(label + ' cannot extend expiry or replay a consumed credential', async t => {
  const { m, manager, a } = await seeded(t)
  m.refreshtoken = result
  await manager.renew(a)
  await manager.renew(a)
  assert.equal(m.calls.length, 3)
  assert.match(a.row.reason, /Sign in again/)
  assert.equal(a.row.expires, issued + 100000)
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
  rmSync(m.env.DATA_KEY_FILE)
  assert.ok(accounts(m.env, () => {}, () => {}).problem)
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
  assert.equal(vault(m.env).read()[0].refresh, null)
  delete m.bind
  m.advance(10000)
  await manager.renew(a)
  assert.equal(m.calls.filter(c => c.path === 'refreshtoken').length, 1)
  assert.equal(vault(m.env).read()[0].accessToken, tokens(2).accessToken)
})

test('shutdown aborts auth and ignores a late response with persistent fallback', async t => {
  const { manager, m, a } = await seeded(t)
  const pending = Promise.withResolvers()
  m.refreshtoken = () => pending.promise
  const rotation = manager.renew(a)
  manager.stop()
  assert.ok(a.controller.signal.aborted)
  pending.resolve(Response.json(tokens(2)))
  await rotation
  const [saved] = vault(m.env).read()
  assert.equal(saved.accessToken, tokens().accessToken)
  assert.equal(saved.refresh, null)
  assert.match(saved.reason, /interrupted/)
})

test('provider issue time survives restart and a different token with identical expiry fails', async t => {
  const token = n => 'header.' + Buffer.from(JSON.stringify({
    iat: issued / 1000 - 3600, exp: issued / 1000 + 82800
  })).toString('base64url') + '.' + n
  const { manager, m, a } = await seeded(t, { ...tokens(), accessToken: token(1) })
  assert.equal(a.row.issued, issued - 3600000)
  assert.ok(a.row.next <= a.row.issued + 21600000)
  assert.equal(a.row.halfway, a.row.issued + 43200000)
  manager.stop()
  const restored = accounts(m.env, () => {}, () => {})
  const [b] = restored.entries.values()
  assert.equal(b.row.next, a.row.next)
  m.refreshtoken = () => Response.json({ ...tokens(2), accessToken: token(2) })
  m.advance(18000000)
  restored.tick()
  await turn()
  assert.match(b.row.reason, /No verified extension/)
  assert.equal(b.row.accessToken, token(1))
  restored.stop()
})

test('shorter refresh lifetime, pre-send connectivity failures and refresh expiry', async t => {
  const { m, manager, a } = await seeded(t, { ...tokens(), refreshExpiresIn: 20 })
  assert.ok(a.row.next <= issued + 5000)
  m.refreshtoken = () => { throw Error('network', { cause: { code: 'ECONNREFUSED' } }) }
  m.advance(5000)
  await manager.renew(a)
  assert.ok(a.row.retry <= issued + 10000)
  m.advance(16000)
  manager.tick()
  assert.match(a.row.reason, /Refresh expired/)
  assert.ok(!manager.suspended(a.row))
  assert.equal(m.calls.filter(c => c.path === 'refreshtoken').length, 1)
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
  m.refreshtoken = () => new Response(null, { status: 503 })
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
