import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import tls from 'node:tls'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { parser, generate } from 'mqtt-packet'
import { cloudApi, track } from '../cloud.js'
import { identify, inventory } from '../inventory.js'
import { announcement, printer, start, updateSlots } from '../service.js'

const uuid = '12345678901234567890123456789012'
const serial = '01P123456789012'
const tray = { tray_uuid: uuid, tray_id_name: 'A01-B6', tray_weight: '750', remain: 80 }
const item = identify(tray, 128)
const host = '127.0.0.1'

test('AMS display retains other slots across partial reports and clears unloaded filament', () => {
  const units = new Map()
  updateSlots(units, { ams: [
    { id: '0', tray: [{ ...tray, id: '0' }, { id: '1', tray_type: 'PETG', tray_color: 'FFFFFFFF' }] },
    { id: '128', tray: [{ id: '0', tray_type: 'ABS' }] }
  ] })
  updateSlots(units, { tray_exist_bits: '2' })
  assert.deepEqual(units.get(0), [
    { name: 'Empty' }, { name: 'PETG', color: 'FFFFFF' }, { name: 'Empty' }, { name: 'Empty' }
  ])
  assert.equal(units.get(128)[0].name, 'ABS')
  const reload = { ams: [{ id: '0', tray: [{ ...tray, id: '0' }] }] }
  updateSlots(units, reload)
  const loaded = units.get(0)[0]
  assert.ok(loaded.loaded)
  updateSlots(units, reload)
  assert.equal(units.get(0)[0], loaded)
  updateSlots(units, { ams: [{ id: '0', tray: [{ ...tray, id: '0', tray_uuid: 'a'.repeat(32) }] }] })
  assert.notEqual(units.get(0)[0], loaded)
})

test('RFID, family, variant, RGB, capacity and sensor validation', () => {
  assert.deepEqual(item, { uuid, name: 'PLA Matte', material: 'PLA', weight: 750,
    color: '042F56', percent: 80, grams: undefined })
  for (const id of [undefined, 1, '', 'unavailable', '0'.repeat(32), 'x'.repeat(32)])
    assert.equal(identify({ tray_uuid: id }), undefined)
  const raw = identify({ ...tray, tray_info_idx: 'GFA19', tray_color: '#aabbccFF',
    tray_weight: '-1', remain_g: '21.2' }, 0)
  assert.equal(raw.name, 'PLA Pure')
  assert.equal(raw.color, 'AABBCC')
  assert.equal(raw.weight, undefined)
  assert.equal(raw.percent, undefined)
  assert.equal(raw.grams, 21.2)
  for (const remain of [true, null, '', -1, 101, Infinity])
    assert.equal(identify({ ...tray, remain }, 128).percent, undefined)
})

test('only accepts Bambu announcements and valid config', () => {
  const packet = 'NOTIFY * HTTP/1.1\r\nNT: urn:bambulab-com:device:3dprinter:1\r\nUSN: ' + serial + '\r\n'
  assert.equal(announcement(packet), serial)
  assert.equal(announcement(packet.replace('NT:', 'ST:')), serial)
  assert.equal(announcement(packet.replace('bambu', 'other')), undefined)
  assert.equal(announcement(packet.replace(serial, 'bad')), undefined)
  assert.throws(() => start({ SPOOLMAN_URL: 'file:///foo' }))
  assert.throws(() => start({ SPOOLMAN_URL: 'http://local', BAMBU_HOST: host }))
  assert.throws(() => start({ SPOOLMAN_URL: 'http://local', BAMBU_ACCESS_CODES: '{"bad":12}' }))
})

async function spoolman(t) {
  const db = { spool: [], vendor: [], filament: [], fields: [], writes: [] }
  const server = http.createServer(async (req, res) => {
    const path = req.url.slice('/api/v1/'.length)
    const [table, id] = path.split('/')
    if (db.fail === path) return res.writeHead(503).end()
    if (req.method === 'GET') {
      const list = path === 'field/spool' ? db.fields :
        path === 'spool?allow_archived=true' ? db.spool : db[table]
      return res.end(JSON.stringify(list))
    }
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    db.writes.push(path)
    if (path.startsWith('field/spool/')) {
      db.fields.push({ ...body, key: path.split('/').at(-1) })
      return res.end('[]')
    }
    if (req.method === 'PATCH') {
      const spool = db.spool.find(s => s.id === Number(id))
      return res.end(JSON.stringify(Object.assign(spool, body)))
    }
    const record = { ...body, id: db[table].length + 1 }
    if (table === 'filament') record.vendor = db.vendor[body.vendor_id - 1]
    db[table].push(record)
    if (db.lost === path) return res.destroy()
    res.end(JSON.stringify(record))
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  db.url = 'http://' + host + ':' + server.address().port
  db.sync = inventory(db.url, new AbortController().signal)
  return db
}

test('create, reload, reuse Bambu filament, move, consume to zero, archive and duplicates', async t => {
  const db = await spoolman(t)
  db.vendor.push({ id: 1, name: 'Other' })
  db.filament.push({ ...item, color_hex: item.color, vendor: db.vendor[0], id: 1 })
  assert.deepEqual(await db.sync(item), { action: 'created', id: 1, grams: 600 })
  assert.deepEqual(db.writes, ['field/spool/tag', 'vendor', 'filament', 'spool'])
  const [s] = db.spool
  assert.equal(s.filament_id, 2)
  assert.equal(s.extra.tag, JSON.stringify(uuid))
  assert.equal(s.initial_weight, 750)
  s.extra.tag = uuid
  for (const percent of [80, 90, undefined])
    assert.equal((await db.sync({ ...item, percent })).action, 'unchanged')
  await db.sync({ ...item, uuid: 'a'.repeat(32) })
  assert.equal(db.filament.length, 2)
  await db.sync({ ...item, grams: 240 })
  assert.equal(s.remaining_weight, 240)
  await db.sync({ ...item, percent: 0 })
  assert.equal(s.remaining_weight, 0)
  s.archived = true
  assert.equal((await db.sync(item)).action, 'archived')
  db.spool.push(s)
  await assert.rejects(db.sync(item), /Multiple/)
  assert.deepEqual(db.writes.slice(4), ['spool', 'spool/1', 'spool/1'])
})

test('API failures, incomplete profiles, lost creation response and retry', async t => {
  const db = await spoolman(t)
  db.fields.push({ key: 'tag', field_type: 'integer' })
  await assert.rejects(db.sync(item), /text field/)
  db.fields[0].field_type = 'text'
  await assert.rejects(db.sync({ ...item, color: undefined }), /Waiting/)
  for (const path of ['spool?allow_archived=true', 'filament', 'vendor']) {
    db.fail = path
    await assert.rejects(db.sync(item), /503/)
  }
  db.fail = undefined
  db.lost = 'spool'
  await assert.rejects(db.sync(item))
  assert.equal((await db.sync(item)).action, 'unchanged')
  assert.equal(db.spool.length, 1)
})

test('TLS MQTT subscription, startup snapshot, two AMS units, metrics and shutdown', { timeout: 8000 }, async t => {
  const db = await spoolman(t)
  const dir = mkdtempSync(tmpdir() + '/ams-')
  t.after(() => rmSync(dir, { recursive: true }))
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=' + serial,'-keyout','key','-out','cert'], { cwd: dir, stdio: 'ignore' })
  const cert = readFileSync(dir + '/cert')
  let deny = false, online = false
  const broker = tls.createServer({ cert, key: readFileSync(dir + '/key') }, socket => {
    const packets = parser()
    socket.on('data', chunk => packets.parse(chunk))
    socket.on('error', () => {})
    const send = packet => socket.write(generate(packet))
    packets.on('packet', p => {
      if (p.cmd === 'connect') {
        assert.equal(p.username, online ? 'u_42' : 'bblp')
        assert.equal(p.password.toString(), 'test-code')
        send({ cmd: 'connack', returnCode: 0 })
      } else if (p.cmd === 'subscribe') {
        assert.equal(p.subscriptions[0].topic, 'device/' + serial + '/report')
        send({ cmd: 'suback', messageId: p.messageId, granted: [deny ? 128 : 0] })
      } else if (p.cmd === 'publish') {
        assert.equal(p.topic, 'device/' + serial + '/request')
        assert.equal(JSON.parse(p.payload).pushing.command, 'pushall')
        const ams = [{ id: '0', tray: [{...tray, id: '0'}, {}, {...tray, id: '0'}] },
          { id: '1', tray: [{ ...tray, id: '0', tray_uuid: 'b'.repeat(32) }] }]
        for (const payload of ['{', '{}', JSON.stringify({ print: { home_flag: 128, task_id: '77', gcode_state: 'RUNNING', mc_percent: 50, ams: { ams } } })])
          send({ cmd: 'publish', topic: 'device/' + serial + '/report', payload })
      }
    })
  })
  broker.listen(0, host)
  await once(broker, 'listening')
  t.after(() => broker.close())
  const app = start({ SPOOLMAN_URL: db.url.replace('http://', ''), BAMBU_HOST: host, BAMBU_ACCESS_CODE: 'test-code', METRICS_PORT: 0 },
    (...args) => printer(...args, { ca: cert, port: broker.address().port }))
  t.after(() => app.stop())
  for (let i = 0; i < 100 && db.spool.length < 2; i++) await delay(40)
  assert.equal(db.spool.length, 2)
  assert.equal(db.filament.length, 1)
  const url = 'http://127.0.0.1:' + app.server.address().port
  assert.equal((await fetch(url)).status, 404)
  const metrics = await (await fetch(url + '/metrics')).text()
  assert.match(metrics, /ams_connected_printers 1/)
  assert.match(metrics, /ams_errors_total\{source="report"\} 1/)

  online = true
  mockAccount(t)
  const cloud = start({ SPOOLMAN_URL: db.url, BAMBU_TOKEN: 'test-code', METRICS_PORT: 0 },
    (brokerHost, id, token, receive, _, settings) => {
      assert.equal(brokerHost, 'us.mqtt.bambulab.com')
      return printer(host, id, token, receive, {
        ca: cert, servername: serial, port: broker.address().port
      }, settings)
    })
  try {
    for (let i = 0; i < 100 && db.spool[1].remaining_weight === 600; i++) await delay(20)
    assert.deepEqual(db.spool.map(s => s.remaining_weight), [590, 585])
  } finally {
    await cloud.stop()
  }
  online = false
  deny = true
  const stop = printer(host, serial, 'test-code', () => assert.fail('Denied subscription'), {
    ca: cert, port: broker.address().port
  })
  try {
    for (let i = 0; i < 50; i++) {
      const snapshot = await (await fetch(url + '/metrics')).text()
      if (snapshot.includes('source="subscribe"')) break
      await delay(20)
    }
    assert.match(await (await fetch(url + '/metrics')).text(), /source="subscribe"/)
  } finally {
    await stop()
  }

})

test('SIGTERM stops discovery cleanly', { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, ['main.js'], { env: { SPOOLMAN_URL: 'http://local', METRICS_PORT: '0' } })
  t.after(() => child.kill('SIGKILL'))
  for await (const chunk of child.stdout) {
    if (chunk.includes('listening')) child.kill('SIGTERM')
  }
  assert.equal(child.exitCode ?? (await once(child, 'exit'))[0], 0)
})

test('discovery deduplicates advertisements and recovers from an outage', async t => {
  const { createSocket } = await import('node:dgram')
  const db = await spoolman(t)
  db.fail = 'field/spool'
  let report, calls = 0, stops = 0
  const app = start({
    SPOOLMAN_URL: db.url, METRICS_PORT: 0,
    BAMBU_ACCESS_CODES: JSON.stringify({ [serial]: 'private' })
  }, (address, id, password, receive) => {
    calls++
    assert.deepEqual([address, id, password], [host, serial, 'private'])
    report = () => receive(item, { host })
    return () => { stops++ }
  })
  t.after(async () => { await app.stop(); assert.equal(stops, 1) })
  await once(app.server, 'listening')
  const socket = createSocket('udp4')
  t.after(() => socket.close())
  for (const port of [1990, 2021]) {
    socket.send('NT: urn:bambulab-com:device:3dprinter:1\r\nUSN: ' + serial + '\r\n', port, host)
  }
  for (let i = 0; i < 50 && !report; i++) await delay(10)
  report()
  const metrics = async () => (await fetch('http://127.0.0.1:' + app.server.address().port + '/metrics')).text()
  for (let i = 0; i < 50 && !(await metrics()).includes('source="spoolman"'); i++) await delay(10)
  assert.match(await metrics(), /ams_errors_total\{source="spoolman"\} 1/)
  db.fail = undefined
  report()
  for (let i = 0; i < 50 && !db.spool.length; i++) await delay(10)
  assert.equal(db.spool.length, 1)
  assert.equal(calls, 1)
})

test('bad startup configuration fails without printing credentials', async () => {
  const child = spawn(process.execPath, ['main.js'], { env: { SPOOLMAN_URL: 'file://bad-secret' } })
  let message = ''
  child.stderr.on('data', chunk => { message += chunk })
  assert.equal((await once(child, 'exit'))[0], 1)
  assert.match(message, /Invalid configuration/)
  assert.doesNotMatch(message, /bad-secret/)
})

function mockAccount(t) {
  const native = global.fetch
  const calls = []
  t.mock.method(global, 'fetch', async (url, options) => {
    if (!url.startsWith('https://api.bambulab.')) return native(url, options)
    calls.push(url)
    if (options.headers.Authorization !== 'Bearer test-code') return new Response(null, { status: 401 })
    if (url.endsWith('/bind')) return Response.json({ devices: [{ dev_id: serial }] })
    if (url.endsWith('/preference')) return Response.json({ uid: 42 })
    if (url.endsWith('/tasks')) return Response.json({ hits: [
      { id: 77, deviceId: 'wrong', amsDetailMapping: [{ ams: 0, weight: 400 }] },
      { id: 76, deviceId: serial, amsDetailMapping: [{ ams: 0, weight: 500 }] },
      { id: 77, deviceId: serial, amsDetailMapping: [{ ams: 0, weight: 20 }, { ams: 4, weight: 30 }] }
    ] })
    throw Error('Unexpected endpoint')
  })
  return calls
}

test('cloud discovery, region, task cache and expired token', async t => {
  const calls = mockAccount(t)
  const signal = new AbortController().signal
  const api = cloudApi('test-code', 'cn', signal)
  assert.equal((await api.account()).host, 'cn.mqtt.bambulab.com')
  await Promise.all([api.tasks(), api.tasks()])
  assert.equal(calls.length, 3)
  assert.ok(calls.every(url => url.startsWith('https://api.bambulab.cn/')))
  await assert.rejects(cloudApi('wrong', 'us', signal).account(), /401/)
  assert.throws(() => start({ SPOOLMAN_URL: 'http://local', BAMBU_TOKEN: 'x', BAMBU_HOST: host }))
})

test('print progress excludes preparation, handles pause, duplicate, restart, failure and finish', async t => {
  const db = await spoolman(t)
  const client = () => inventory(db.url, new AbortController().signal, true)
  await client()(item)
  const [spool] = db.spool
  spool.extra.other = '"keep"'
  const api = { tasks: async () => [1, 2, 3].map(id => ({ id, deviceId: serial, amsDetailMapping: [
    { ams: 16, weight: 7.55 }, { amsId: 128, slotId: 0, weight: 30 },
    { ams: 255, weight: 300 }, { ams: 16, weight: -1 }
  ] })) }
  let latest
  const session = () => track(serial, api, value => { latest = value }, assert.fail)
  const entries = [{ item, context: { ams: 128, slot: 0 } }]
  let report = session()
  async function update(data, expected) {
    report(data, entries)
    await delay(0)
    await client()(latest)
    assert.equal(spool.remaining_weight, expected)
  }
  await update({ task_id: 1, gcode_state: 'RUNNING', stg_cur: 2, mc_percent: 2 }, 600)
  await update({ stg_cur: 0, mc_percent: 4 }, 600)
  await update({ mc_percent: 52 }, 581.22)
  await update({ gcode_state: 'PAUSE', mc_percent: 51 }, 581.22)
  report = session()
  await update({ task_id: 1, gcode_state: 'RUNNING', mc_percent: 52 }, 581.22)
  await update({ gcode_state: 'FINISH' }, 562.45)
  await update({ gcode_state: 'FINISH' }, 562.45)
  await update({ task_id: 2, gcode_state: 'RUNNING', mc_percent: 50 }, 543.67)
  await update({ gcode_state: 'FAILED', mc_percent: 100 }, 543.67)
  report = session()
  await update({ task_id: 3, gcode_state: 'FINISH' }, 543.67)
  assert.equal(spool.extra.other, '"keep"')
})

test('new mid-print RFID starts at current estimate and ignores unrelated jobs', async t => {
  const db = await spoolman(t)
  const sync = inventory(db.url, new AbortController().signal, true)
  const usage = { id: 'A', progress: 50, active: true, total: 100, baseline: 0 }
  await sync({ ...item, checkpoint: usage })
  assert.equal((await sync({ ...item, usage })).action, 'unchanged')
  assert.equal((await sync({ ...item, usage: { ...usage, progress: 100 } })).grams, 550)
  assert.equal((await sync({ ...item, percent: 0 })).action, 'unchanged')
})

test('stale cloud task is never charged and RFID replacements start at the swap', async () => {
  const reports = [], errors = []
  const entries = [{ item, context: { ams: '0', slot: '1' } }]
  const api = { tasks: async () => [{ id: 22, deviceId: serial, amsDetailMapping: [{ ams: 1, weight: 60 }] }] }
  const report = track(serial, api, value => reports.push(value), e => errors.push(e))
  report({ task_id: 21, gcode_state: 'RUNNING', mc_percent: 17 }, entries)
  await delay(0)
  assert.equal(reports.at(-1).usage, undefined)
  assert.equal(errors.length, 1)
  report({ task_id: 22, gcode_state: 'RUNNING', mc_percent: 30 }, entries)
  await delay(0)
  report({ mc_percent: 40 }, [{ item: { ...item, uuid: 'c'.repeat(32) }, context: entries[0].context }])
  assert.equal(reports.at(-1).usage.baseline, 40)
  report({ gcode_state: 'FINISH' }, [])
  assert.equal(reports.at(-1).usage.progress, 100)
  report({ task_id: 0, gcode_state: 'IDLE' }, [])
  assert.equal(reports.at(-1).usage, undefined)
})

test('cloud discovery backs off after an outage and removes unbound printers', async t => {
  let refresh, count = 0, closed = 0
  const interval = global.setInterval
  t.mock.method(global, 'setInterval', (fn, ms) => {
    if (ms === 120000) { refresh = fn; return }
    return interval(fn, ms)
  })
  t.mock.method(global, 'fetch', async url => {
    if (url.endsWith('/preference')) return Response.json({ uid: '42' })
    if (++count === 1) return new Response(null, { status: 503 })
    return Response.json({ devices: count === 2 ? [{ dev_id: serial }] : [] })
  })
  const app = start({ SPOOLMAN_URL: 'http://local', BAMBU_TOKEN: 'test', METRICS_PORT: 0 },
    () => () => { closed++ })
  t.after(() => app.stop())
  await once(app.server, 'listening')
  await refresh()
  await refresh()
  assert.equal(closed, 1)
})
