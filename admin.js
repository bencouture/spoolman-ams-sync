import http from 'node:http'
import { WebSocketServer } from 'ws'
import { isIP } from 'node:net'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { auth, authenticator, authFailure, CloudError } from './cloud.js'

const assets = new Map([['/', 'index.html', 'text/html'], ['/ui.js', 'ui.js', 'text/javascript'],
  ['/ui.css', 'ui.css', 'text/css'], ['/favicon.png', 'favicon.png', 'image/png']].map(([path, file, type]) =>
  [path, { type, body: readFileSync(new URL(file, import.meta.url)) }]))

function summary(a, printers, entries) {
  let nextSync
  for (const p of printers.values()) {
    if (p.owner === a && p.connected && p.nextSync && (!nextSync || p.nextSync < nextSync))
      nextSync = p.nextSync
  }
  const { id, name, identity, region, next, expires, lastRenewal, reason, failure, missed, previousMiss, halfway, revoked } = a.row
  const issues = [a.outage, revoked ? 'Access revoked' : expires && expires <= Date.now() ? 'Expired session' : null,
    !halfway && 'Renewal timing unknown', missed && 'Missed half-life deadline',
    previousMiss && 'Previous renewal was late', reason || failure]
  return {
    id, name, identity, region, expires, lastRenewal, lastSync: a.lastSync, nextSync, next: reason ? null : next,
    state: a.renewing ? 'renewing' : a.state, issues: issues.filter(Boolean),
    printers: (a.info?.ids || []).map(serial => {
      const p = printers.get(serial)
      return { serial, connected: !!p?.connected, missing: !!p?.missing,
        printState: p?.printState, activeTray: p?.activeTray,
        issues: p ? [...p.issues.values()] : [],
        ams: p ? [...p.units].sort(([a], [b]) => a - b).map(([id, slots]) =>
          [id, slots.map(slot => {
            if (!slot) return null
            const { name, color, grams, loaded, firstSeen } = slot
            return { name, color, grams, loaded, firstSeen }
          }), p.lastSync.get(id), p.connected ? p.nextSync : undefined]) : [],
        shared: [...entries.values()].some(b => b !== a && b.info?.ids.includes(serial)), owner: p?.owner === a }
    })
  }
}

export function admin(env, manager, printers, log, spoolman) {
  const origin = new URL(env.ADMIN_ORIGIN)
  const secure = origin.protocol === 'https:'
  const anyIP = origin.protocol === 'http:' && origin.hostname === '0.0.0.0'
  if (origin.origin !== env.ADMIN_ORIGIN || (!secure && origin.protocol !== 'http:'))
    throw Error('Invalid admin origin')
  const secret = manager.secret && Buffer.from(manager.secret)
  const sessions = new Map(), cooldown = new Map()
  const { entries } = manager
  let resets = 0, requests, logins

  function cancel(session) {
    session.attempt?.controller.abort()
    delete session.attempt
  }
  function expire() {
    for (const [id, s] of sessions) {
      if (s.until <= Date.now()) {
        cancel(s)
        sessions.delete(id)
      } else if (s.attempt?.until <= Date.now()) cancel(s)
    }
    for (const [key, until] of cooldown) if (until <= Date.now()) cooldown.delete(key)
  }

  async function send(a) {
    const email = a.account.includes('@')
    if (email ? !/^[^\s@]+@[^\s@]+$/.test(a.account) : a.region !== 'cn' || !/^\+?\d{7,15}$/.test(a.account))
      throw new CloudError(a.region === 'cn' ? 'Enter an email address or mainland China phone number.' : 'Enter an email address.')
    const key = a.region + '/' + a.account.toLowerCase()
    if (cooldown.get(key) > Date.now()) throw new CloudError('Wait one minute before resending.')
    cooldown.set(key, Date.now() + 60000)
    try {
      await auth(a.region, a.controller.signal, email ? 'sendemail/code' : 'sendsmscode',
        { [email ? 'email' : 'phone']: a.account, type: 'codeLogin' })
    } catch (error) {
      const failure = new CloudError('Could not send a sign-in code. Check your account and try again in a minute.')
      failure.details = { step: email ? 'send_email' : 'send_sms', ...authFailure(error) }
      throw failure
    }
    a.controller.signal.throwIfAborted()
    a.kind = 'verifyCode'
    delete a.key
  }

  async function signin(s, body) {
    const { action, account, password = '', region, name, code, id } = body
    let a = s.attempt
    if (action === 'cancel') {
      cancel(s)
      return {}
    }
    if (action === 'login') {
      if (manager.locked) throw new CloudError(manager.problem)
      cancel(s)
      const target = entries.get(id)
      if (!['cn', 'global'].includes(region) || (id && target?.row.region !== region) ||
          typeof account !== 'string' || !account.trim() || account.trim() !== account || typeof password !== 'string' ||
          (name != null && (typeof name !== 'string' || name.length > 60))) throw new CloudError('Check your sign-in fields.')
      a = s.attempt = { account, region, name, target: target?.generation,
        existing: new Map([...entries.values()].map(a => [a.row.region + '/' + a.row.uid, a.generation])),
        controller: new AbortController(), until: Math.min(s.until, Date.now() + 300000) }
    } else if (!a || !a.nonce || body.attempt !== a.nonce || a.busy) {
      throw new CloudError('Challenge expired or used. Start again.')
    }
    a.busy = true
    const signal = a.controller.signal
    try {
      if (action === 'resend' || action === 'useCode' || (action === 'login' && !password)) {
        if (action === 'resend' && a.kind !== 'verifyCode') throw new CloudError('Cannot resend this challenge.')
        if (action === 'useCode' && a.kind !== 'tfa') throw new CloudError('Already using a sign-in code.')
        await send(a)
      } else {
        if (action === 'verify' && (typeof code !== 'string' || !/^\d{4,10}$/.test(code)))
          throw new CloudError('Enter the numeric code.')
        if (action === 'verify' && (a.tries = (a.tries || 0) + 1) > 5) {
          cancel(s)
          throw new CloudError('Too many attempts. Start again.')
        }
        const data = action === 'login' ? await auth(region, signal, 'login', { account, password, apiError: '' }) :
          a.kind === 'tfa' ? await authenticator(a.region, signal, a.key, code,
            details => log('bambu_auth_cookie_error', { action, ...details })) :
            await auth(a.region, signal, 'login', { account: a.account, code })
        signal.throwIfAborted()
        if (data?.accessToken) {
          delete a.nonce
          await manager.connect(data, a, signal)
          cancel(s)
          return {}
        }
        if (data === null) await send(a)
        else if (action !== 'login') throw new CloudError('Challenge failed. Retry the code.')
        else if (data.loginType === 'verifyCode') await send(a)
        else if (data.loginType === 'tfa' && typeof data.tfaKey === 'string' && data.tfaKey) {
          a.kind = 'tfa'
          a.key = data.tfaKey
        } else throw new CloudError('Unsupported challenge.')
      }
      a.nonce = randomUUID()
      return { attempt: a.nonce, challenge: a.kind }
    } finally {
      a.busy = false
      if (!a.nonce && s.attempt === a) cancel(s)
    }
  }

  function validHost(host) {
    if (!anyIP) return host === origin.host
    const target = URL.parse('http://' + host)
    return target && target.host === host && target.port === origin.port &&
      (isIP(target.hostname) || target.hostname.startsWith('['))
  }
  function sessionId(req) {
    return /(?:^|; *)ams=([a-f0-9-]+)/.exec(req.headers.cookie || '')?.[1]
  }
  function snapshot() {
    return { problem: manager.problem, spoolman, accounts: [...entries.values()].map(a => summary(a, printers, entries)) }
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    function reply(status, data = {}) {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    }
    const host = req.headers.host
    if (!validHost(host)) return reply(403)
    const asset = assets.get(req.url)
    if (asset && req.method === 'GET') return res.writeHead(200, { 'Content-Type': asset.type }).end(asset.body)
    if (req.url !== '/api' || req.method !== 'POST' || req.headers.origin !== origin.protocol + '//' + host ||
        req.headers['content-type'] !== 'application/json') return reply(403)
    if (Date.now() >= resets) {
      resets = Date.now() + 60000
      requests = logins = 0
    }
    if (++requests > 120) return reply(429)
    let body
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        if ((size += chunk.length) > 8192) return reply(413)
        chunks.push(chunk)
      }
      body = JSON.parse(Buffer.concat(chunks))
      if (typeof body?.action !== 'string') return reply(400)
    } catch { return reply(400) }
    expire()
    const sid = sessionId(req)
    const s = sessions.get(sid)
    const { action, id } = body
    if (action === 'unlock') {
      if (++logins > 10) return reply(429)
      const given = Buffer.from(typeof body.secret === 'string' ? body.secret : '')
      if (!secret) return reply(503, { error: manager.problem })
      if (secret.length !== given.length || !timingSafeEqual(secret, given)) return reply(401)
      if (s) {
        cancel(s)
        sessions.delete(sid)
      }
      const key = randomUUID()
      const sessionSeconds = 3600
      sessions.set(key, { until: Date.now() + sessionSeconds * 1000, csrf: randomUUID() })
      res.setHeader('Set-Cookie', 'ams=' + key + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + sessionSeconds + (secure ? '; Secure' : ''))
      return reply(200)
    }
    if (!s) return reply(401)
    if (action === 'list') return reply(200, { csrf: s.csrf, ...snapshot() })
    if (s.csrf !== req.headers['x-csrf-token']) return reply(403)
    const challenge = action === 'login' ? undefined : s.attempt?.kind
    try {
      if (action === 'logout') {
        cancel(s)
        sessions.delete(sid)
        res.setHeader('Set-Cookie', 'ams=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (secure ? '; Secure' : ''))
      } else if (['login', 'cancel', 'verify', 'resend', 'useCode'].includes(action)) {
        return reply(200, await signin(s, body))
      } else {
        const a = entries.get(id)
        if (!a) return reply(404)
        if (action === 'remove' && body.confirm === true) manager.remove(a)
        else if (action === 'renew') await manager.renew(a)
        else return reply(400)
      }
      return reply(200)
    } catch (error) {
      if (['login', 'verify', 'resend', 'useCode'].includes(action))
        log('bambu_auth_error', { action, challenge, ...authFailure(error) })
      const message = error instanceof CloudError && error.message === 'Bambu verification blocked by a Cloudflare challenge.' ? error.message :
        error.status >= 500 ? 'Provider unavailable. Try again later.' :
        [400, 401, 403].includes(error.status) ?
        (action === 'verify' ? 'Code incorrect or expired.' : 'Invalid credentials or access denied.') :
        error instanceof CloudError ? error.message : 'Request cancelled.'
      reply(400, { error: message })
    }
  })
  const stream = new WebSocketServer({ noServer: true, maxPayload: 1024 })
  server.on('upgrade', (req, socket, head) => {
    const { host, origin: browser } = req.headers
    const sid = sessionId(req)
    expire()
    if (req.url !== '/live' || !validHost(host) || browser !== origin.protocol + '//' + host || !sessions.has(sid))
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    stream.handleUpgrade(req, socket, head, ws => {
      ws.sid = sid
      ws.on('error', () => ws.terminate())
      ws.on('message', () => ws.terminate())
      ws.send(JSON.stringify(snapshot()))
    })
  })
  function publish() {
    if (!stream.clients.size) return
    const data = JSON.stringify(snapshot())
    for (const ws of stream.clients) {
      if (!(sessions.get(ws.sid)?.until > Date.now()) || ws.bufferedAmount > 65536) ws.terminate()
      else if (ws.readyState === ws.OPEN) ws.send(data)
    }
  }
  server.requestTimeout = 15000
  server.on('error', () => console.error('Admin listener unavailable'))
  server.once('listening', () => {
    if (secret) log('operator_secret', { secret: manager.secret })
    else console.error(manager.problem)
  })
  server.listen(Number(env.ADMIN_PORT ?? 8080), env.ADMIN_BIND || '127.0.0.1')
  const timer = setInterval(expire, 1000)
  return { server, publish, stop() {
    for (const ws of stream.clients) ws.terminate()
    stream.close()
    clearInterval(timer)
    for (const s of sessions.values()) cancel(s)
    sessions.clear()
    server.close()
    server.closeAllConnections()
  } }
}
