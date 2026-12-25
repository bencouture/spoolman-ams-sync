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
  const report = cloud && track(serial, cloud.api, receive, error => failure('tasks', error, serial))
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
  let timer, flags
  function refresh() {
    client.publish('device/' + serial + '/request', JSON.stringify({
      pushing: { sequence_id: '0', command: 'pushall' }
    }))
  }
  client.on('error', error => failure('mqtt', error, host))
  client.on('connect', () => {
    client.subscribe('device/' + serial + '/report', (error, grants) => {
      if (error || grants?.[0]?.qos === 128) {
        failure('subscribe', error ?? Error('Subscription refused'), host)
        client.stream.destroy()
        return
      }
      if (!client.connected) return
      log('connected', { host, serial })
      connected.inc()
      refresh()
      timer = setInterval(refresh, 60000)
    })
  })
  client.on('message', (topic, payload) => {
    if (topic !== 'device/' + serial + '/report') return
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
    } catch (error) { failure('report', error, host) }
  })
  client.on('close', () => {
    flags = undefined
    if (!timer) return
    clearInterval(timer)
    timer = undefined
    connected.dec()
    log('disconnected', { host })
  })
  return () => client.endAsync(true)
}

export function start(env, dial = printer) {
  const controller = new AbortController()
  const token = env.BAMBU_TOKEN
  if (env.BAMBU_REGION && !['cn', 'global'].includes(env.BAMBU_REGION)) throw Error('Invalid region')
  const sync = inventory(env.SPOOLMAN_URL, controller.signal, !!token)
  if (token && (env.BAMBU_HOST || env.BAMBU_ACCESS_CODE || env.BAMBU_ACCESS_CODES))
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
    for (const [id, { item, context, key }] of pending) {
      pending.delete(id)
      const uuid = item.uuid
      try {
        const result = await sync(item)
        recently.set(uuid, { key, until: Date.now() + 55000 })
        synced.inc({ action: result.action })
        last.set(Date.now() / 1000)
        if (result.used) consumed.inc(result.used)
        if (['created', 'updated'].includes(result.action)) log(result.action, { ...context, ...result })
      } catch (error) {
        if (!controller.signal.aborted) failure('spoolman', error, context.host)
      }
    }
    running = undefined
  }
  function receive(item, context) {
    if (stopping) return
    const key = JSON.stringify(item)
    const previous = recently.get(item.uuid)
    if (previous?.key === key && previous.until > Date.now()) return
    pending.set(item.uuid + '/' + (item.usage?.id || ''), { item, context, key })
    running ??= drain()
  }

  const sockets = []
  const printers = new Map()
  let discovery
  if (token) {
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
    server,
    async stop() {
      log('stopping')
      stopping = true
      clearInterval(discovery)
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
