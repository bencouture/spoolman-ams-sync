// RFID inventory and tag handling adapted from SpoolmanSync (LICENSE-SpoolmanSync).
import { filamentName, lookup } from '@bencouture/bambu-filaments'

function tag(value) {
  if (typeof value !== 'string') return ''
  // Bare digit-only UUIDs must never pass through a JS number.
  if (value.startsWith('"')) {
    try { value = JSON.parse(value) } catch { return '' }
  }
  return value.trim().toLowerCase()
}

function rgb(value) {
  return typeof value === 'string' && /^#?[a-f0-9]{6}([a-f0-9]{2})?$/i.test(value)
    ? value.replace('#', '').slice(0, 6).toUpperCase() : undefined
}

function number(value) {
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) value = Number(value)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

const density = {
  PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PC: 1.20,
  PA: 1.14, 'PA-CF': 1.35, 'PA-GF': 1.36, PVA: 1.23, HIPS: 1.04
}

export function describeTray(tray) {
  const family = tag(tray.tray_info_idx)
  const variant = lookup('variantId', tag(tray.tray_id_name))
    .find(row => !family || tag(row.fila_id) === family)
  const type = tag(tray.tray_type).toUpperCase()
  const name = variant?.fila_type || filamentName(family) || type
  const color = rgb(tray.tray_color) || rgb(variant?.fila_color[0])
  return { name: name.slice(0, 64), color }
}

export function identify(tray, flags) {
  const uuid = tag(tray?.tray_uuid)
  if (!/^[a-f0-9]{32}$/.test(uuid) || /^0+$/.test(uuid)) return
  const { name, color } = describeTray(tray)
  const type = tag(tray.tray_type).toUpperCase()
  const material = type || name.split(' ')[0]
  const weight = number(tray.tray_weight)
  const percent = number(tray.remain)
  return {
    uuid, name: name.slice(0, 64), material: material.slice(0, 64), color,
    weight: weight && weight <= 10000 ? weight : undefined,
    grams: number(tray.remain_g),
    percent: (flags & 128) && percent <= 100 ? percent : undefined
  }
}

const bambu = vendor => /^bambu(?: lab)?$/i.test(vendor?.name?.trim())

async function filament(api, item) {
  const { name, material, color, weight } = item
  if (!name || !color) throw Error('Waiting for filament type and color')
  const match = (await api('/filament')).find(f =>
    bambu(f.vendor) && f.name === name && f.material === material &&
    !f.multi_color_hexes && rgb(f.color_hex) === color)
  if (match) return match

  const vendor = (await api('/vendor')).find(bambu) ?? await api('/vendor', { name: 'Bambu Lab' })
  const base = material.replace(/^PA\d*(HT)?-/, 'PA-').split(/[ +]/)[0]
  return api('/filament', {
    name, material, vendor_id: vendor.id, color_hex: color, diameter: 1.75,
    density: density[base] ?? density[base.split('-')[0]] ?? density.PLA,
    weight: weight ?? 1000
  })
}

function remaining(item, initial) {
  const grams = item.grams ?? (item.percent === undefined ? undefined : initial * item.percent / 100)
  if (grams <= initial) return Math.round(grams * 100) / 100
}

// Spoolman text extras contain JSON-encoded strings.
function marker({ id, progress, start }) {
  return JSON.stringify(JSON.stringify({ id, progress, start }))
}

export function inventory(url, signal, cloud = false) {
  const base = new URL(url)
  if (!['http:', 'https:'].includes(base.protocol) || base.search || base.hash || base.username || base.password)
    throw Error('Expected a Spoolman HTTP base URL')
  async function api(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(url.replace(/\/+$/, '') + '/api/v1' + path, {
      method, body: JSON.stringify(body), redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error(method + ' ' + path + ' returned ' + response.status)
    }
    return response.json()
  }

  let ready = false
  async function sync(item, onSpool) {
    if (!ready) {
      const fields = await api('/field/spool')
      const field = fields.find(f => f.key === 'tag')
      if (cloud) {
        const usage = fields.find(f => f.key === 'ams_usage')
        if (!usage) await api('/field/spool/ams_usage', { name: 'AMS print progress', field_type: 'text' })
        else if (usage.field_type !== 'text') throw Error('ams_usage must be a text field')
      }
      if (!field) await api('/field/spool/tag', { name: 'RFID tag', field_type: 'text' })
      else if (field.field_type !== 'text') throw Error('Spool tag must be a text field')
      ready = true
    }
    const matches = (await api('/spool?allow_archived=true'))
      .filter(s => tag(s.extra?.tag) === item.uuid)
    if (matches.length > 1) throw Error('Multiple spools share this RFID tag')
    const [spool] = matches
    if (spool) onSpool?.(spool)
    if (!spool) {
      const f = await filament(api, item)
      const initial = item.weight || f.weight || 1000
      const grams = remaining(item, initial)
      const extra = { tag: JSON.stringify(item.uuid) }
      if (item.checkpoint && grams !== undefined) extra.ams_usage = marker(item.usage ?? item.checkpoint)
      const created = await api('/spool', {
        filament_id: f.id, initial_weight: initial, remaining_weight: grams,
        extra
      })
      onSpool?.(created)
      return { action: 'created', id: created.id, grams }
    }
    if (spool.archived) return { action: 'archived', id: spool.id }
    const initial = spool.initial_weight || item.weight || spool.filament.weight || 1000
    if (cloud) {
      const usage = item.usage
      const unchanged = { action: 'unchanged', id: spool.id }
      if (!usage || usage.start === null) return unchanged
      const saved = spool.extra.ams_usage && JSON.parse(JSON.parse(spool.extra.ams_usage))
      const prior = saved?.id === usage.id ? saved : undefined
      if (!prior && !usage.active) return unchanged
      if (prior && prior.progress >= usage.progress) return unchanged
      const start = prior?.start ?? usage.start ?? 0
      if (start >= 100) return unchanged
      const from = Math.max(start, prior?.progress ?? usage.baseline)
      const estimate = pct => Math.round(Math.round(100 * usage.total) * (pct - start) / (100 - start))
      const used = Math.max(0, estimate(usage.progress) - estimate(from)) / 100
      const grams = Math.max(0, Math.round(((spool.remaining_weight ?? initial) - used) * 100) / 100)
      // Store the new cursor and absolute weight in the same Spoolman write.
      const extra = { ...spool.extra, ams_usage: marker({ ...usage, start }) }
      await api('/spool/' + spool.id, { extra, remaining_weight: grams }, 'PATCH')
      return { action: 'updated', id: spool.id, grams, task: usage.id, used }
    }
    const grams = remaining(item, initial)
    // Absolute writes survive retries. A stale reading must never add filament.
    if (grams !== undefined && grams < (spool.remaining_weight ?? initial) - 0.005) {
      await api('/spool/' + spool.id, { remaining_weight: grams }, 'PATCH')
      return { action: 'updated', id: spool.id, grams }
    }
    return { action: 'unchanged', id: spool.id }
  }
  sync.probe = async () => Array.isArray(await api('/field/spool'))
  return sync
}
