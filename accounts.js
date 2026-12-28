import { randomUUID } from 'node:crypto'
import prom from '@prometheus-io/client'
import { renewSession, authFailure, cloudApi, CloudError } from './cloud.js'
import { vault } from './vault.js'

const outcomes = new prom.Counter({ name: 'ams_renewals_total', help: 'Cloud renewal events', labelNames: ['result'] })
const states = new prom.Gauge({ name: 'ams_accounts', help: 'Managed accounts by state', labelNames: ['state'] })
const expiry = new prom.Gauge({ name: 'ams_min_expiry_seconds', help: 'Minimum known remaining lifetime or -1' })
const storageError = 'Account storage unavailable. Check the mounted key, data and permissions.'
const day = 86400000
const renewalAge = 7 * day + 1 // Strictly older than seven days, in milliseconds.
const validToken = value => typeof value === 'string' && /^[!-~]+$/.test(value)
const seconds = value => Number.isSafeInteger(value) && value > 0 && value < 1e11 ? value * 1000 : 0

function credentials(data) {
  const { accessToken, expiresIn } = data
  if (!validToken(accessToken)) throw new CloudError('Invalid provider response')
  const now = Date.now()
  let issued = now, expires = seconds(expiresIn) ? now + seconds(expiresIn) : null
  if (accessToken.split('.').length === 3) {
    // Claims only guide scheduling. account() always verifies access.
    try {
      const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url'))
      if (seconds(claims.exp) && (seconds(claims.iat) || !expires)) {
        expires = seconds(claims.exp)
        issued = seconds(claims.iat) || null
      }
    } catch {}
  }
  if (expires && expires <= now) throw new CloudError('Expired session')
  if (!issued || issued > now) issued = now
  return { accessToken, issued, expires, next: issued + renewalAge }
}

export function accounts(env, reconcile, log) {
  const entries = new Map()
  let store, problem, stopped = false
  function save(row, remove = false) {
    if (stopped || !store) throw new CloudError(storageError)
    const rows = Array.from(entries.values(), a => a.row).filter(r => r.id !== row.id)
    if (!remove) rows.push(row)
    try {
      store.write(rows)
      problem = undefined
    } catch (error) {
      log('storage_error', { message: error.message, code: error.code })
      problem = storageError
      throw new CloudError(problem)
    }
  }

  function install(row, info) {
    const old = entries.get(row.id)
    const controller = new AbortController()
    const a = { row, controller, info, generation: Symbol(), lastSync: old?.lastSync,
      state: row.reason ? 'attention' : 'active' }
    a.api = cloudApi(row.accessToken, row.region, controller.signal, tasks => tasks ? discover(a) : reject(a))
    entries.set(row.id, a)
    old?.controller.abort()
    return a
  }

  function current(a) {
    return !stopped && entries.get(a.row.id) === a
  }

  function reject(a) {
    if (!current(a) || a.row.revoked) return
    a.row.revoked = true
    try { save(a.row) } catch {}
    reconcile()
  }

  async function discover(a) {
    if (a.busy || suspended(a.row) || !current(a)) return
    a.busy = true
    try {
      const info = await a.api.account()
      if (!current(a)) return
      if (info.uid !== a.row.uid) return reject(a)
      a.info = info
      a.outage = null
      reconcile()
    } catch (error) {
      if (current(a)) {
        log('bambu_discovery_error', { region: a.row.region, ...authFailure(error) })
        a.outage = error.status === 429 ? 'Rate limited' : 'Discovery unavailable'
      }
    } finally { a.busy = false }
  }

  async function connect(data, attempt, signal) {
    const fresh = credentials(data)
    const info = await cloudApi(fresh.accessToken, attempt.region, signal).account()
    signal.throwIfAborted()
    if (Date.now() >= attempt.until || (fresh.expires && Date.now() >= fresh.expires))
      throw new CloudError('Sign-in expired. Start again.')
    const old = [...entries.values()].find(a => a.row.region === attempt.region && a.row.uid === info.uid)
    if (attempt.target && attempt.target !== old?.generation)
      throw new CloudError('Account changed or UID mismatch. Use Add Bambu account.')
    if (!attempt.target && attempt.existing.get(attempt.region + '/' + info.uid) !== old?.generation)
      throw new CloudError('Account changed. Start again.')
    if (old?.row.accessToken === fresh.accessToken)
      throw new CloudError('Provider returned the current session. Its deadlines are unchanged.')
    const row = {
      id: old?.row.id || randomUUID(), region: attempt.region, uid: info.uid,
      name: attempt.name || old?.row.name, identity: attempt.account[0] + '•••',
      lastRenewal: old?.row.lastRenewal, ...fresh
    }
    save(row)
    install(row, info)
    tick()
  }

  const suspended = r => r.revoked || (r.expires && r.expires <= Date.now())

  function renew(a) {
    const r = a.row
    if (!current(a) || a.renewing || suspended(r) || r.retry > Date.now()) return
    a.renewing = true
    return rotate(a).finally(() => { a.renewing = false })
  }

  async function rotate(a) {
    const r = a.row
    const { signal } = a.controller
    try {
      if (a.candidate?.expires <= Date.now()) a.candidate = null
      if (!a.candidate) {
        log('renewal_attempt')
        outcomes.inc({ result: 'attempt' })
        const data = await renewSession(r.region, signal, r.accessToken)
        if (!current(a)) return
        if (data.loginType && !data.accessToken) throw new CloudError('Verification required', 400)
        const fresh = credentials(data)
        if (fresh.accessToken === r.accessToken || !fresh.expires || (r.expires && fresh.expires <= r.expires))
          throw new CloudError('No verified extension', 400)
        a.candidate = fresh
      }
      const fresh = a.candidate
      const info = await cloudApi(fresh.accessToken, r.region, signal).account()
      if (!current(a)) return
      if (info.uid !== r.uid || fresh.expires <= Date.now()) throw new CloudError('Replacement rejected', 400)
      const row = { id: r.id, name: r.name, identity: r.identity, region: r.region, uid: r.uid,
        lastRenewal: Date.now(), ...fresh }
      save(row)
      install(row, info)
      outcomes.inc({ result: 'success' })
      log('renewal_success')
      reconcile()
    } catch (error) {
      if (!current(a)) return
      if (error.status && error.status < 500 && error.status !== 429) a.candidate = null
      r.retry = error.retry || 0
      a.checkAt = null
      r.next = Math.max(Date.now() + day, r.retry)
      r.failure = error.status === 429 ? 'Rate limited' :
        error instanceof CloudError ? error.message : 'Renewal failed'
      outcomes.inc({ result: 'retry' })
      log('bambu_renewal_error', { region: r.region, ...authFailure(error),
        retryAt: new Date(r.next).toISOString() })
      try { save(r) } catch {}
    }
  }

  function tick() {
    const counts = { active: 0, attention: 0, suspended: 0 }
    let min = Infinity
    for (const a of entries.values()) {
      const r = a.row
      const now = Date.now()
      if (!a.checkAt || now >= a.checkAt) {
        a.checkAt = now + day
        if (r.next <= now) renew(a)
        else a.checkAt = Math.min(a.checkAt, r.next)
      }
      a.state = suspended(r) ? 'suspended' : r.failure ? 'attention' : 'active'
      counts[a.state]++
      if (r.expires) min = Math.min(min, r.expires - Date.now())
    }
    for (const [state, count] of Object.entries(counts)) states.set({ state }, count)
    expiry.set(min === Infinity ? -1 : Math.max(0, min / 1000))
    reconcile()
  }

  try {
    store = vault(env)
    const rows = store.read()
    for (const row of rows) {
      // Older vaults scheduled refresh-token requests and may carry a stale rejection.
      if ('refresh' in row) {
        const { id, region, uid, identity, name, lastRenewal, revoked, accessToken, expires } = row
        const issued = row.issued || lastRenewal || Date.now()
        install({ id, region, uid, identity, name, lastRenewal, revoked, accessToken, expires,
          issued, next: issued + renewalAge })
      } else install(row)
    }
    if (!store.secret || rows.some(row => 'refresh' in row)) store.write(Array.from(entries.values(), a => a.row))
  } catch (error) {
    log('storage_error', { message: error.message, code: error.code })
    entries.clear()
    store = null
    problem = storageError
  }
  return {
    entries, connect, renew, tick, suspended,
    get problem() { return problem },
    get secret() { return store?.secret },
    get locked() { return !store },
    discover: () => Promise.all([...entries.values()].map(discover)),
    remove(a) {
      save(a.row, true)
      entries.delete(a.row.id)
      a.controller.abort()
      tick()
    },
    stop() {
      stopped = true
      for (const a of entries.values()) a.controller.abort()
    }
  }
}
