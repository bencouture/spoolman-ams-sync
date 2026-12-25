// Cloud task weights and cumulative progress follow SpoolmanSync's usage/session.ts.
export function cloudApi(token, region, signal) {
  const domain = region === 'cn' ? 'bambulab.cn' : 'bambulab.com'
  async function get(path) {
    const response = await fetch('https://api.' + domain + '/v1/' + path, {
      headers: {
        Authorization: 'Bearer ' + token, Accept: 'application/json',
        'X-BBL-Client-Type': 'homeautomation', 'X-BBL-Client-Version': '01.00.00.00'
      },
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error('Bambu Cloud ' + path + ' returned ' + response.status)
    }
    return response.json()
  }

  let cached, expires = 0
  return {
    async account() {
      const { devices } = await get('iot-service/api/user/bind')
      const { uid } = await get('design-user-service/my/preference')
      if (!Array.isArray(devices) || !/^\d+$/.test(uid)) throw Error('Invalid Bambu account response')
      return {
        ids: devices.map(device => device.dev_id),
        host: region === 'cn' ? 'cn.mqtt.bambulab.com' : 'us.mqtt.bambulab.com',
        username: 'u_' + uid, password: token
      }
    },
    tasks() {
      if (Date.now() >= expires) {
        expires = Date.now() + 30000
        cached = get('user-service/my/tasks').then(data => {
          if (!Array.isArray(data.hits)) throw Error('Invalid Bambu task list')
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
      if (!weights.size) return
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
