import { accounts } from './accounts.js'
import { admin } from './admin.js'
import { cloudApi, track } from './cloud.js'
import dgram from 'node:dgram'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import mqtt from 'mqtt'
import prom from '@prometheus-io/client'
import { identify, inventory } from './inventory.js'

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
  log('error', { source, host, message: error.message, code: error.cause?.code })
}

const serialPattern = /^[A-Z0-9]{15}$/i

export function announcement(message) {
  const text = message.toString()
  if (!/^(NT|ST):\s*urn:bambulab-com:device:3dprinter:1\s*$/im.test(text)) return
  const serial = /^USN:\s*(\w+)\s*$/im.exec(text)?.[1]
  if (serialPattern.test(serial)) return serial.toUpperCase()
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
  function refresh() {
    client.publish('device/' + serial + '/request', JSON.stringify({
      pushing: { sequence_id: '0', command: 'pushall' }
    }))
  }
  client.on('error', error => {
    if ([4, 5, 134, 135].includes(error.code)) cloud?.rejected?.()
    failure('mqtt', Error('Broker connection failed'), host)
  })
  client.on('connect', () => {
    if (closed) return
    client.subscribe('device/' + serial + '/report', (error, grants) => {
      if (error || grants?.[0]?.qos === 128) {
        failure('subscribe', Error('Subscription refused'), host)
        client.stream.destroy()
        return
      }
      if (closed || !client.connected) return
      log('connected', { host, serial })
      connected.inc()
      cloud?.status?.(true)
      refresh()
      timer = setInterval(refresh, 60000)
    })
  })
  client.on('message', (topic, payload) => {
    if (closed || topic !== 'device/' + serial + '/report') return
    try {
      const data = JSON.parse(payload)?.print
      if (Number.isInteger(data?.home_flag)) flags = data.home_flag
      if (!data) return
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
    } catch { failure('report', Error('Invalid printer report'), host) }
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
  const sync = inventory(env.SPOOLMAN_URL, controller.signal, managed || !!token)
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
        const result = await sync(item)
        recently.set(uuid, { key, until: Date.now() + 55000 })
        synced.inc({ action: result.action })
        last.set(Date.now() / 1000)
        if (source && printers.get(context.serial) === source) source.owner.lastSync = Date.now()
        if (result.used) consumed.inc(result.used)
        if (['created', 'updated'].includes(result.action)) log(result.action, { ...context, ...result })
      } catch (error) {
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
      const p = { owner, connected: false }
      printers.set(id, p)
      const live = () => !stopping && printers.get(id) === p && !manager.suspended(owner.row)
      const { host, username, password } = owner.info
      p.stop = dial(host, id, password, (item, context) => {
        if (live()) receive(item, context, p)
      }, {}, {
        username, api: { tasks: owner.api.tasks, matched: () => { p.missing = false } },
        status: up => { p.connected = up },
        missing: () => { p.missing = true },
        rejected: () => { if (live()) manager.renew(owner) }
      })
    }
  }
  if (managed) {
    manager = accounts(env, reconcile, log)
    web = admin(env, manager, printers)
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
