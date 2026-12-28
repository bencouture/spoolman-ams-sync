import { accounts } from './accounts.js'
import { admin } from './admin.js'
import { vault } from './vault.js'
import { cloudApi, track } from './cloud.js'
import dgram from 'node:dgram'
import http from 'node:http'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { readFileSync } from 'node:fs'
import mqtt from 'mqtt'
import prom from '@prometheus-io/client'
import { describeTray, identify, inventory } from './inventory.js'

const ca = readFileSync(new URL('./printer.pem', import.meta.url))
const consumed = new prom.Counter({ name: 'ams_print_grams_total', help: 'Estimated cloud print grams deducted' })
const connected = new prom.Gauge({ name: 'ams_connected_printers', help: 'Subscribed printers' })
const synced = new prom.Counter({ name: 'ams_sync_total', help: 'Tray reconciliation results', labelNames: ['action'] })
const errors = new prom.Counter({ name: 'ams_errors_total', help: 'Recoverable errors', labelNames: ['source'] })
const last = new prom.Gauge({ name: 'ams_last_sync_seconds', help: 'Unix time of last successful reconciliation' })

function log(event, fields) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }))
}

function failure(source, error, host) {
  errors.inc({ source })
  log('error', { source, host, message: error.message, cause: error.cause?.message,
    code: error.cause?.code || error.code, ...error.details })
}

const serialPattern = /^[A-Z0-9]{15}$/i

export function announcement(message) {
  const text = message.toString()
  if (!/^(NT|ST):\s*urn:bambulab-com:device:3dprinter:1\s*$/im.test(text)) return
  const serial = /^USN:\s*(\w+)\s*$/im.exec(text)?.[1]
  if (serialPattern.test(serial)) return serial.toUpperCase()
}

export function updateSlots(units, ams) {
  if (Array.isArray(ams?.ams) && !ams.ams.length) units.clear()
  for (const unit of Array.isArray(ams?.ams) ? ams.ams : []) {
    const id = Number(unit?.id)
    if (!Number.isInteger(id) || id < 0 || id > 255 || !Array.isArray(unit.tray)) continue
    const slots = units.get(id) ?? Array(id >= 128 ? 1 : 4).fill(null)
    for (const tray of unit.tray) {
      const slot = Number(tray?.id)
      if (!Number.isInteger(slot) || slot < 0 || slot > 3) continue
      const item = identify(tray, 128)
      const { name, color } = item ?? describeTray(tray)
      const previous = slots[slot]
      if (!name && !color && !item) {
        slots[slot] = { name: 'Empty' }
        continue
      }
      const same = item ? previous?.uuid === item.uuid : !previous?.uuid && previous?.name === name && previous?.color === color
      const changed = previous?.name === 'Empty' || (item && previous?.uuid && previous.uuid !== item.uuid)
      slots[slot] = same ? previous : {}
      Object.assign(slots[slot], { name: name || 'Unknown', color })
      if (item) slots[slot].uuid = item.uuid
      if (changed) slots[slot].loaded = Date.now()
      if (!item && tray.remain_g != null && Number.isFinite(Number(tray.remain_g)) && Number(tray.remain_g) >= 0)
        slots[slot].grams = Number(tray.remain_g)
    }
    units.set(id, slots)
  }
  if (/^[0-9a-f]{1,8}$/i.test(ams?.tray_exist_bits)) {
    const mask = parseInt(ams.tray_exist_bits, 16)
    for (const [id, slots] of units) {
      if (id > 3) continue
      slots.forEach((slot, index) => {
        if (!(mask & (1 << (id * 4 + index)))) slots[index] = { name: 'Empty' }
        else if (slot?.name === 'Empty') slots[index] = null
      })
    }
  }
}

export function printer(host, serial, code, receive, tls = {}, cloud) {
  const report = cloud && track(serial, cloud.api, receive, error => { cloud.missing?.(); failure('tasks', error, serial) })
  const client = mqtt.connect({
    host, protocol: 'mqtts', port: 8883,
    username: 'bblp', password: code, reconnectPeriod: 15000,
    connectTimeout: 10000, resubscribe: false, queueQoSZero: false,
    ...(cloud ? { username: cloud.username } : {
      ca,
      checkServerIdentity(_, cert) {
        const id = cert.subject?.CN?.toUpperCase()
        if (!serialPattern.test(id) || (serial && serial !== id)) return Error('Printer serial mismatch')
        serial = id
      }
    }), ...tls
  })
  let timer, flags, closed = false
  const refreshInterval = 60000
  function refresh() {
    cloud?.nextSync?.(Date.now() + refreshInterval)
    client.publish('device/' + serial + '/request', JSON.stringify({
      pushing: { sequence_id: '0', command: 'pushall' }
    }))
  }
  client.on('error', error => {
    cloud?.issue?.('connection', 'Printer connection failed. Check the printer network and Bambu sign-in.')
    if ([4, 5, 134, 135].includes(error.code)) cloud?.rejected?.()
    failure('mqtt', Error('Broker connection failed'), host)
  })
  client.on('connect', () => {
    if (closed) return
    client.subscribe('device/' + serial + '/report', (error, grants) => {
      if (error || grants?.[0]?.qos === 128) {
        cloud?.issue?.('connection', 'Printer subscription refused. Check the account’s printer access and sign in again.')
        failure('subscribe', Error('Subscription refused'), host)
        client.stream.destroy()
        return
      }
      if (closed || !client.connected) return
      log('connected', { host, serial })
      connected.inc()
      cloud?.status?.(true)
      refresh()
      timer = setInterval(refresh, refreshInterval)
    })
  })
  client.on('message', (topic, payload) => {
    if (closed || topic !== 'device/' + serial + '/report') return
    try {
      const data = JSON.parse(payload)?.print
      if (Number.isInteger(data?.home_flag)) flags = data.home_flag
      if (!data) return
      cloud?.report?.(data)
      cloud?.slots?.(data.ams)
      const entries = []
      for (const unit of Array.isArray(data.ams?.ams) ? data.ams.ams : []) {
        if (!Array.isArray(unit?.tray)) continue
        for (const tray of unit.tray) {
          const item = identify(tray, flags)
          if (!tray) continue
          const context = { host, serial, ams: unit.id, slot: tray.id }
          if (report) entries.push({ item, context })
          else if (item) receive(item, context)
        }
      }
      report?.(data, entries)
      cloud?.issue?.('report')
    } catch {
      cloud?.issue?.('report', 'Invalid printer report. Check the printer firmware and AMS connection.')
      failure('report', Error('Invalid printer report'), host)
    }
  })
  client.on('close', () => {
    flags = undefined
    if (!timer) return
    clearInterval(timer)
    timer = undefined
    connected.dec()
    cloud?.status?.(false)
    log('disconnected', { host })
  })
  return () => {
    closed = true
    return client.endAsync(true)
  }
}

export function start(env, dial = printer) {
  const controller = new AbortController()
  const token = env.BAMBU_TOKEN
  if (env.BAMBU_REGION && !['cn', 'global'].includes(env.BAMBU_REGION)) throw Error('Invalid region')
  const managed = !!env.ADMIN_ORIGIN
  if (managed && token) throw Error('Choose managed or static credentials')
  const spoolmanUrl = typeof env.SPOOLMAN_URL === 'string' && !env.SPOOLMAN_URL.includes('://')
    ? 'http://' + env.SPOOLMAN_URL : env.SPOOLMAN_URL
  const sync = inventory(spoolmanUrl, controller.signal, managed || !!token)
  const spoolman = { discovered: false, connected: false, created: 0, grams: 0 }
  const hostname = new URL(spoolmanUrl).hostname.replace(/^\[|\]$/g, '')
  let totals, monitor
  async function checkSpoolman() {
    let status = ''
    spoolman.connected = await sync.probe().catch(error => {
      if (!controller.signal.aborted) failure('spoolman', error, hostname)
      status = error.message.match(/returned (\d{3})$/)?.[1] || ''
      return false
    })
    spoolman.error = spoolman.connected ? undefined :
      'Spoolman connection failed' + (status ? ' (HTTP ' + status + ')' : '') +
      '. Check the Spoolman URL, service and network access.'
    if (spoolman.connected) {
      spoolman.discovered = true
      spoolman.ip = isIP(hostname) ? hostname : await lookup(hostname).then(r => r.address, () => undefined)
    }
    web.publish()
  }
  if ((managed || token) && (env.BAMBU_HOST || env.BAMBU_ACCESS_CODE || env.BAMBU_ACCESS_CODES))
    throw Error('Choose cloud or local mode')
  const codes = JSON.parse(env.BAMBU_ACCESS_CODES || '{}')
  if (!codes || typeof codes !== 'object' || Array.isArray(codes) ||
      Object.entries(codes).some(([id, code]) => !serialPattern.test(id) || !code || typeof code !== 'string'))
    throw Error('Expected a serial-to-code map')
  const code = env.BAMBU_ACCESS_CODE
  if (env.BAMBU_HOST && !code) throw Error('BAMBU_HOST requires BAMBU_ACCESS_CODE')
  const pending = new Map()
  const recently = new Map()
  let running, stopping = false
  // One writer across all printers. Keep only the newest queued reading per UUID.
  async function drain() {
    for (const [id, { item, context, key, source }] of pending) {
      pending.delete(id)
      if (source && printers.get(context.serial) !== source) continue
      const uuid = item.uuid
      try {
        const slot = source?.units.get(Number(context.ams))?.[context.slot]
        const result = await sync(item, spool => {
          if (!slot || slot.uuid !== uuid) return
          slot.firstSeen = spool.registered
          slot.grams = spool.remaining_weight
        })
        source?.issues.delete(uuid)
        if (slot?.uuid === uuid && result.grams != null) slot.grams = result.grams
        recently.set(uuid, { key, until: Date.now() + 55000 })
        synced.inc({ action: result.action })
        last.set(Date.now() / 1000)
        if (source && printers.get(context.serial) === source) {
          source.owner.lastSync = Date.now()
          source.lastSync.set(Number(context.ams), source.owner.lastSync)
        }
        if (result.used) consumed.inc(result.used)
        if (managed && (result.action === 'created' || result.used)) {
          if (result.action === 'created') spoolman.created++
          spoolman.grams = Math.round((spoolman.grams + (result.used || 0)) * 100) / 100
          try {
            totals?.write({ created: spoolman.created, grams: spoolman.grams })
            if (totals) spoolman.warning = undefined
          } catch (error) {
            failure('storage', error)
            spoolman.warning = 'Cannot save sync totals'
          }
        }
        web?.publish()
        if (['created', 'updated'].includes(result.action)) log(result.action, { ...context, ...result })
      } catch (error) {
        if (source) {
          const reason = error.message === 'Multiple spools share this RFID tag' ?
            'Duplicate RFID tag. Keep the tag on only one Spoolman record.' :
            error.message.endsWith('must be a text field') ? error.message + '. Check Spoolman custom fields.' :
            error.message === 'Waiting for filament type and color' ? 'Set the filament type and color on the printer.' :
            'Spoolman sync failed. Check the server and spool record.'
          source.issues.set(uuid, 'AMS ' + (Number(context.ams) + 1) + ', slot ' + (Number(context.slot) + 1) + '. ' + reason)
          web.publish()
        }
        if (!controller.signal.aborted) failure('spoolman', error, context.host)
      }
    }
    running = undefined
  }
  function receive(item, context, source) {
    if (stopping) return
    const key = JSON.stringify(item)
    const previous = recently.get(item.uuid)
    if (previous?.key === key && previous.until > Date.now()) return
    pending.set(item.uuid + '/' + (item.usage?.id || ''), { item, context, key, source })
    running ??= drain()
  }

  const sockets = []
  const printers = new Map()
  let discovery, scheduler, manager, web
  function reconcile() {
    const owners = new Map()
    const sorted = [...manager.entries.values()].sort((a, b) => a.row.id.localeCompare(b.row.id))
    for (const a of sorted) {
      if (manager.suspended(a.row)) continue
      for (const id of a.info?.ids || []) {
        if (!owners.has(id) || printers.get(id)?.owner.row.id === a.row.id) owners.set(id, a)
      }
    }
    for (const [id, p] of printers) {
      if (owners.get(id) === p.owner) continue
      printers.delete(id)
      p.stop()
    }
    for (const [id, owner] of owners) {
      if (printers.has(id)) continue
      const p = { owner, connected: false, units: new Map(), lastSync: new Map(), issues: new Map() }
      printers.set(id, p)
      const live = () => !stopping && printers.get(id) === p && !manager.suspended(owner.row)
      const { host, username, password } = owner.info
      p.stop = dial(host, id, password, (item, context) => {
        if (live()) receive(item, context, p)
      }, {}, {
        username, api: { tasks: owner.api.tasks, matched: () => { p.missing = false; web?.publish() } },
        issue: (key, message) => {
          if (p.issues.get(key) === message) return
          if (message) p.issues.set(key, message)
          else p.issues.delete(key)
          web?.publish()
        },
        status: up => {
          p.connected = up
          if (up) p.issues.delete('connection')
          if (!up) {
            p.nextSync = undefined
            p.printState = undefined
            p.activeTray = undefined
            p.units.clear()
            if (!p.issues.has('connection')) p.issues.set('connection', 'Printer disconnected. Check its power and network.')
          }
          web?.publish()
        },
        nextSync: time => { p.nextSync = time; web?.publish() },
        report: data => {
          if (typeof data.gcode_state === 'string') p.printState = data.gcode_state
          if (data.ams?.tray_now != null) p.activeTray = String(data.ams.tray_now)
          web?.publish()
        },
        slots: ams => {
          if (!ams) return
          updateSlots(p.units, ams)
          const loaded = new Set([...p.units.values()].flat().map(slot => slot?.uuid))
          for (const key of p.issues.keys()) if (key.length === 32 && !loaded.has(key)) p.issues.delete(key)
          web?.publish()
        },
        missing: () => { p.missing = true; web?.publish() },
        rejected: () => { if (live() && owner.row.next <= Date.now()) manager.renew(owner) }
      })
    }
  }
  if (managed) {
    manager = accounts(env, reconcile, log)
    web = admin(env, manager, printers, log, spoolman)
    try {
      const store = vault(env, 'totals.enc')
      const saved = store.read()
      if (!Array.isArray(saved)) Object.assign(spoolman, saved)
      totals = store
    } catch {
      spoolman.warning = 'Cannot load sync totals. Showing this session only.'
    }
    checkSpoolman()
    monitor = setInterval(checkSpoolman, 10000)
    manager.tick()
    manager.discover()
    discovery = setInterval(manager.discover, 120000)
    scheduler = setInterval(manager.tick, 1000)
  } else if (token) {
    const api = cloudApi(token, env.BAMBU_REGION, controller.signal)
    async function discover() {
      try {
        const { ids, host, username, password } = await api.account()
        if (stopping) return
        for (const [id, p] of printers) {
          if (ids.includes(id)) continue
          p.stop()
          printers.delete(id)
        }
        for (const id of ids) {
          if (!serialPattern.test(id) || printers.has(id)) continue
          const stop = dial(host, id, password, receive, {}, { api, username })
          printers.set(id, { stop })
          log('cloud_printer', { serial: id })
        }
      } catch (error) {
        if (!stopping) failure('cloud', error)
      }
    }
    discover()
    discovery = setInterval(discover, 120000)
  } else if (env.BAMBU_HOST) {
    printers.set('manual', { stop: dial(env.BAMBU_HOST, undefined, code, receive) })
  } else {
    for (const port of [1990, 2021]) {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      sockets.push(socket)
      socket.on('error', error => failure('discovery', error))
      socket.on('message', (message, { address }) => {
        const serial = announcement(message)
        if (!serial || stopping) return
        const prior = printers.get(serial)
        if (prior?.address === address) return
        const password = codes[serial] || code
        log('discovered', { serial, address, configured: !!password })
        prior?.stop?.()
        printers.set(serial, { address, stop: password && dial(address, serial, password, receive) })
      })
      socket.bind(port, () => {
        try { socket.addMembership('239.255.255.250') }
        catch (error) { failure('multicast', error) }
      })
    }
    if (!code && !Object.keys(codes).length) log('discovery_only')
  }

  const server = http.createServer(async (req, res) => {
    if (req.url !== '/metrics') return res.writeHead(404).end()
    res.setHeader('Content-Type', prom.register.contentType)
    res.end(await prom.register.metrics())
  })
  server.on('error', error => failure('metrics', error))
  server.listen(Number(env.METRICS_PORT ?? 9464), () => log('listening', { port: server.address().port }))
  return {
    server, admin: web?.server,
    async stop() {
      log('stopping')
      stopping = true
      clearInterval(discovery)
      clearInterval(scheduler)
      clearInterval(monitor)
      web?.stop()
      manager?.stop()
      pending.clear()
      for (const socket of sockets) socket.close()
      server.close()
      server.closeAllConnections()
      const timeout = setTimeout(() => controller.abort(), 7500)
      await Promise.all([running, ...Array.from(printers.values(), p => p.stop?.())])
      clearTimeout(timeout)
      controller.abort()
    }
  }
}
