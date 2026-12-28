export class CloudError extends Error {
  constructor(message, status = 0, retry = 0) {
    super(message)
    this.status = status
    this.retry = retry
  }
}

export function authFailure(error) {
  if (!(error instanceof CloudError)) return { reason: 'Unexpected internal error' }
  return { reason: error.message, status: error.status || undefined,
    retryAfterMs: error.retry ? Math.max(0, error.retry - Date.now()) : undefined, ...error.details }
}

export function providerError(data, body = {}) {
  const fields = {}
  for (const key of ['code', 'error', 'message']) {
    const value = data?.[key]
    if (typeof value === 'number') fields[key] = value
    if (typeof value !== 'string' || !value) continue
    let safe = value
    for (const input of Object.values(body)) {
      if (typeof input === 'string' && input) safe = safe.replaceAll(input, '[redacted]')
    }
    fields[key] = safe.replace(/[\w.+-]+@[\w.-]+|[A-Za-z0-9_./+=-]{32,}/g, '[redacted]').slice(0, 300)
  }
  return fields
}

async function request(region, signal, path, body, headers = {}, site = false, logFallback) {
  const domain = region === 'cn' ? 'bambulab.cn' : 'bambulab.com'
  const base = site ? 'https://' + domain + '/api/' : 'https://api.' + domain + '/v1/'
  const started = performance.now()
  const details = { region, endpoint: base + path.replace(/\/ticket\/.+$/, '/ticket/[redacted]'), method: body ? 'POST' : 'GET' }
  try {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: {
        Accept: 'application/json', 'Content-Type': 'application/json',
        'X-BBL-Client-Type': 'homeautomation', 'X-BBL-Client-Version': '01.00.00.00', ...headers
      },
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])
    })
    const { status } = response
    details.status = status
    const challenged = response.headers.get('cf-mitigated') === 'challenge'
    if (challenged) details.cloudflareChallenge = true
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const missingCookie = !challenged && path === 'sign-in/tfa' && status === 403 && text.includes('missing_cookie')
      try { details.provider = providerError(JSON.parse(text), body) } catch {}
      if (site && challenged)
        throw new CloudError('Bambu verification blocked by a Cloudflare challenge.', status)
      if (missingCookie || (path === 'csrf' && [400, 403, 404].includes(status))) {
        details.reason = missingCookie ? 'Bambu reported missing_cookie' : 'CSRF request rejected'
        return null
      }
      const after = response.headers.get('retry-after')
      const retry = /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after)
      throw new CloudError(status === 429 ? 'Rate limited' : 'Bambu Cloud returned ' + status, status, retry || 0)
    }
    if (path === 'csrf' || path === 'sign-in/tfa') {
      await response.body?.cancel()
      const name = path === 'csrf' ? 'bbl_csrf_token=' : 'token='
      const cookie = response.headers.getSetCookie().find(c => c.startsWith(name))
      const value = cookie?.split(';')[0].slice(name.length)
      if (!value) details.reason = 'Missing or empty ' + name.slice(0, -1) + ' cookie'
      return value
    }
    if (status === 204) return {}
    const bodyText = await response.text()
    if ((path === 'user-service/user/sendemail/code' || path.startsWith('user-service/my/ticket/')) && status === 200 && !challenged && !bodyText.trim()) return {}
    const data = JSON.parse(bodyText)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SyntaxError()
    if (data.error) {
      details.provider = providerError(data, body)
      throw new CloudError('Bambu Cloud returned an error', status)
    }
    return data
  } catch (error) {
    if (error instanceof CloudError) {
      error.details = details
      throw error
    }
    const failure = new CloudError(error instanceof SyntaxError ? 'Invalid provider response' :
      error.name === 'TimeoutError' ? 'Provider timed out' : signal.aborted ? 'Request cancelled' : 'Provider unavailable')
    failure.details = details
    const code = error.cause?.code
    if (typeof code === 'string' && /^(?:E[A-Z_]+|UND_ERR_[A-Z_]+|ERR_[A-Z_]+|CERT_[A-Z_]+)$/.test(code))
      details.networkCode = code
    throw failure
  } finally {
    details.elapsedMs = Math.round(performance.now() - started)
    if (details.reason) logFallback?.(details)
  }
}

export async function renewSession(region, signal, accessToken) {
  const headers = { Authorization: 'Bearer ' + accessToken }
  const { ticket } = await request(region, signal, 'user-service/user/ticket', undefined, headers)
  if (typeof ticket !== 'string' || !/^[A-Za-z0-9]{4,32}$/.test(ticket))
    throw new CloudError('Invalid sign-in ticket', 400)
  await request(region, signal, 'user-service/my/ticket/' + ticket, { ticket }, headers)
  return request(region, signal, 'user-service/user/ticket/' + ticket, { ticket })
}

export function auth(region, signal, action, body) {
  if (region === 'cn' && action === 'sendsmscode')
    return request(region, signal, 'v1/user-service/user/sendsmscode', body, {}, true)
  return request(region, signal, 'user-service/user/' + action, body)
}

export async function authenticator(region, signal, tfaKey, tfaCode, logFallback) {
  let csrf
  try {
    csrf = await request(region, signal, 'csrf', undefined, {}, true, logFallback)
  } catch (error) {
    if (signal.aborted || !(error instanceof CloudError) || error.status === 429 || error.retry) throw error
    logFallback?.({ ...error.details, reason: error.message })
    return null
  }
  if (!csrf) return null
  const accessToken = await request(region, signal, 'sign-in/tfa', { tfaKey, tfaCode },
    { 'x-bbl-csrf-token': csrf, Cookie: 'bbl_csrf_token=' + csrf }, true, logFallback)
  if (accessToken === null) return null
  if (!accessToken) throw new CloudError('Challenge failed', 400)
  return { accessToken }
}

export function cloudApi(token, region, signal, rejected = () => {}) {
  async function get(path) {
    try {
      return await request(region, signal, path, undefined, { Authorization: 'Bearer ' + token })
    } catch (error) {
      if ([401, 403].includes(error.status)) rejected(path.endsWith('/tasks'))
      throw error
    }
  }
  let cached, expires = 0
  return {
    async account() {
      const { devices } = await get('iot-service/api/user/bind')
      const { uid } = await get('design-user-service/my/preference')
      if (!Array.isArray(devices) || devices.some(d => !/^[A-Z0-9]{15}$/i.test(d?.dev_id)) ||
          !(typeof uid === 'string' || Number.isSafeInteger(uid)) || !/^\d+$/.test(uid))
        throw new CloudError('Invalid Bambu account response')
      return {
        uid: String(uid), ids: devices.map(device => device.dev_id.toUpperCase()),
        host: region === 'cn' ? 'cn.mqtt.bambulab.com' : 'us.mqtt.bambulab.com',
        username: 'u_' + uid, password: token
      }
    },
    tasks() {
      if (Date.now() >= expires) {
        expires = Date.now() + 30000
        cached = get('user-service/my/tasks').then(data => {
          if (!Array.isArray(data.hits)) throw new CloudError('Invalid Bambu task list')
          return data.hits
        })
      }
      return cached
    }
  }
}

function slot(row) {
  if (Number.isInteger(row.amsId) && Number.isInteger(row.slotId)) return row.amsId + '/' + row.slotId
  const n = row.ams
  if (!Number.isInteger(n) || n < 0) return
  if (n < 16) return Math.floor(n / 4) + '/' + n % 4
  if (n < 24) return (128 + n - 16) + '/0'
  if (n < 28) return '16/' + (n - 24)
}

export function track(serial, api, receive, fail) {
  const trays = new Map()
  let job, state, progress, stage, loading
  function apply() {
    for (const [key, { item, context }] of trays) {
      const total = job?.weights?.get(key)
      const usage = total && {
        id: job.id, total, progress: job.progress, start: job.start,
        active: job.active, baseline: job.baselines.get(key) ?? 0
      }
      const checkpoint = job?.active && { id: serial + '-' + job.ids[0], progress: job.progress, start: job.start }
      receive({ ...item, usage, checkpoint }, context)
    }
  }

  function load(current) {
    if (loading || current.weights || Date.now() < current.retry) return
    current.retry = Date.now() + 30000
    loading = api.tasks().then(tasks => {
      const task = tasks.find(t => t.deviceId === serial && current.ids.includes(String(t.id)))
      if (current !== job) return
      if (!Array.isArray(task?.amsDetailMapping)) {
        if (current.active) fail(Error('Waiting for matching cloud task and AMS weights'))
        return
      }
      const weights = new Map()
      for (const row of task.amsDetailMapping) {
        const key = slot(row)
        if (key && Number.isFinite(row.weight) && row.weight > 0 && row.weight <= 10000)
          weights.set(key, (weights.get(key) || 0) + row.weight)
      }
      if (!weights.size) return fail(Error('No usable AMS weights'))
      api.matched?.()
      current.weights = weights
      current.id = serial + '-' + current.ids[0]
      apply()
    }).catch(fail).finally(() => { loading = undefined })
  }

  return (data, entries) => {
    const ids = [data.subtask_id, data.task_id].map(String).filter(x => /^[1-9]\d*$/.test(x))
    if (!ids.length && (data.task_id !== undefined || data.subtask_id !== undefined)) job = undefined
    if (ids.length && (!job || !job.ids.includes(ids[0]))) {
      job = { ids, progress: 0, active: false, baselines: new Map(), retry: 0 }
      state = progress = stage = undefined
    }
    if (state === 'FINISH' && data.gcode_state === 'RUNNING' && !ids.length) job = undefined
    state = data.gcode_state ?? state
    progress = data.mc_percent ?? progress
    stage = data.stg_cur ?? stage
    if (job && ['RUNNING', 'PAUSE', 'FINISH', 'FAILED'].includes(state)) {
      const active = state === 'RUNNING' || state === 'PAUSE'
      if (active && !job.active && progress === 100) progress = undefined
      if (active) job.active = true
      if (state === 'FINISH') {
        job.progress = 100
        job.start ??= 0
      }
      else if (active && Number.isFinite(progress) && progress >= 0 && progress <= 100) {
        if (job.start === undefined && stage > 0 && progress < 10) job.start = null
        if (job.start === null && (stage === 0 || progress >= 10)) job.start = progress < 100 ? progress : 0
        if (job.start !== null) job.progress = Math.max(job.progress, progress)
      }
      load(job)
    }
    for (const { item, context } of entries) {
      const key = context.ams + '/' + context.slot
      if (job && trays.has(key) && trays.get(key)?.item.uuid !== item?.uuid)
        job.baselines.set(key, job.progress)
      if (item) trays.set(key, { item, context })
      else if (trays.has(key)) trays.delete(key)
    }
    apply()
  }
}
