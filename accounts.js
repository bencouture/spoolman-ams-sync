import { randomUUID } from 'node:crypto'
import prom from '@prometheus-io/client'
import { auth, authFailure, cloudApi, CloudError } from './cloud.js'
import { vault } from './vault.js'

const outcomes = new prom.Counter({ name: 'ams_renewals_total', help: 'Cloud renewal events', labelNames: ['result'] })
const states = new prom.Gauge({ name: 'ams_accounts', help: 'Managed accounts by state', labelNames: ['state'] })
const expiry = new prom.Gauge({ name: 'ams_min_expiry_seconds', help: 'Minimum known remaining lifetime or -1' })
const storageError = 'Account storage unavailable. Check the mounted key, data and permissions.'
const interrupted = 'Renewal interrupted. Sign in again.'
const validToken = value => typeof value === 'string' && /^[!-~]+$/.test(value)
const seconds = value => Number.isSafeInteger(value) && value > 0 && value < 1e11 ? value * 1000 : 0

function credentials(data) {
  const { accessToken, refreshToken, expiresIn, refreshExpiresIn } = data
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
  const refresh = validToken(refreshToken) ? refreshToken : null
  const refreshEnd = seconds(refreshExpiresIn) ? now + seconds(refreshExpiresIn) : null
  const life = issued && issued <= now && expires > issued ? expires - issued : null
  // Allow for the one-second timer interval. Avoid immediate loops on very short tokens.
  const due = life ? issued + Math.max(1, life * (0.24 + Math.random() * 0.01) - 1000) : now
  return {
    accessToken, refresh, issued, expires, refreshEnd,
    next: Math.floor(refreshEnd ? Math.min(due, now + Math.max(1, (refreshEnd - now) / 4 - 1000)) : due),
    warning: life && issued + life * 0.4, halfway: life && issued + life / 2,
    reason: refresh ? null : 'Renewal unsupported. Sign in again.'
  }
}

export function accounts(env, reconcile, log) {
  const entries = new Map()
  let store, problem, stopped = false
  function save(row, remove = false) {
    if (stopped || !store) throw new CloudError(storageError)
    const rows = Array.from(entries.values(), a => a.row).filter(r => r.id !== row.id)
    if (!remove) rows.push(row)
    try {
      store.write(rows.map(r => r.inFlight ? { ...r, refresh: null, reason: interrupted } : r))
      problem = undefined
    } catch {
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
    renew(a)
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
  function missed(r) {
    if (!r.missed && r.halfway && Date.now() >= r.halfway) {
      r.missed = true
      outcomes.inc({ result: 'missed' })
      try { save(r) } catch {}
    }
  }

  function renew(a) {
    const r = a.row
    if (!current(a) || a.renewing || r.reason || r.retry > Date.now()) return
    if (r.refreshEnd && r.refreshEnd <= Date.now() && !a.candidate) {
      r.refresh = null
      r.reason = 'Refresh expired. Sign in again.'
      try { save(r) } catch {}
      return
    }
    a.renewing = true
    return rotate(a).finally(() => { a.renewing = false })
  }

  async function rotate(a) {
    const r = a.row
    const { signal } = a.controller
    try {
      if (!a.candidate) {
        // A crash after POST must never replay a possibly consumed refresh token.
        save({ ...r, refresh: null, reason: interrupted })
        r.inFlight = true
        log('renewal_attempt')
        outcomes.inc({ result: 'attempt' })
        const data = await auth(r.region, signal, 'refreshtoken', { refreshToken: r.refresh })
        if (!current(a)) return
        if (data.loginType && !data.accessToken) throw new CloudError('Verification required', 400)
        const fresh = credentials(data)
        if (fresh.accessToken === r.accessToken || fresh.accessToken === r.refresh || !fresh.expires || (r.expires && fresh.expires <= r.expires))
          throw new CloudError('No verified extension', 400)
        if (fresh.refresh === r.refresh) {
          fresh.refresh = null
          fresh.reason = 'Refresh credential unchanged. Sign in again.'
        }
        a.candidate = fresh
      }
      const fresh = a.candidate
      const info = await cloudApi(fresh.accessToken, r.region, signal).account()
      if (!current(a)) return
      if (info.uid !== r.uid || fresh.expires <= Date.now()) throw new CloudError('Replacement rejected', 400)
      missed(r)
      const row = { id: r.id, name: r.name, identity: r.identity, region: r.region, uid: r.uid,
        lastRenewal: Date.now(), previousMiss: !!r.missed, ...fresh }
      save(row)
      install(row, info)
      outcomes.inc({ result: 'success' })
      log('renewal_success')
      reconcile()
    } catch (error) {
      if (!current(a)) return
      const transient = error.beforeSend || error.status === 429 || error.status >= 500 ||
        (a.candidate && !error.status) || error.message === storageError
      if (transient) {
        const delay = 60000 * 2 ** (r.failures || 0)
        const lifetimeCap = r.halfway ? (r.halfway - r.issued) / 10 : 900000
        const cap = Math.min(900000, lifetimeCap)
        const jitter = Math.random() * 0.1
        const wait = Math.max(1000, Math.min(cap * (1 - jitter), delay * (1 + jitter)))
        r.failures = (r.failures || 0) + 1
        r.retry = Math.max(error.retry || 0, Date.now() + Math.floor(wait))
        r.next = r.retry
        r.failure = error.status === 429 ? 'Rate limited' : 'Renewal unavailable'
      } else {
        r.reason = (error.status === 401 || error.status === 403 ? 'Renewal rejected' :
          error instanceof CloudError ? error.message : 'Renewal failed') + '. Sign in again.'
        r.refresh = null
        a.candidate = null
      }
      if (a.candidate) r.refresh = null
      r.inFlight = !!a.candidate
      outcomes.inc({ result: transient ? 'retry' : 'failed' })
      log('bambu_renewal_error', { region: r.region, ...authFailure(error),
        retryAt: transient ? new Date(r.retry).toISOString() : undefined })
      try { save(r) } catch {}
    }
  }

  function tick() {
    const counts = { active: 0, attention: 0, suspended: 0 }
    let min = Infinity
    for (const a of entries.values()) {
      const r = a.row
      missed(r)
      if (r.next <= Date.now() || suspended(r)) renew(a)
      a.state = suspended(r) ? 'suspended' : r.reason || (r.warning && Date.now() >= r.warning) ? 'attention' : 'active'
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
    for (const row of rows) install(row.inFlight ? { ...row, refresh: null, reason: interrupted } : row)
    if (!store.secret) store.write(rows)
  } catch {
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
