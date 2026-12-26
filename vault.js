import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, unlinkSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function vault(env, file = 'accounts.enc') {
  const dir = env.DATA_DIR || '/data'
  const path = join(dir, file)
  const keyPath = env.DATA_KEY_FILE || join(dir, 'key')
  const exists = path => statSync(path, { throwIfNoEntry: false })
  if (!env.DATA_KEY_FILE && !exists(keyPath) && !exists(join(dir, 'accounts.enc')) && !exists(join(dir, 'totals.enc'))) {
    writeFileSync(keyPath, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx', flush: true })
  }
  const hex = readFileSync(keyPath, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/i.test(hex)) throw Error('Invalid key')
  const key = Buffer.from(hex, 'hex')
  let secret
  return {
    get secret() { return secret },
    read() {
      let bytes
      try { bytes = readFileSync(path) }
      catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
      }
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 })
      cipher.setAuthTag(bytes.subarray(12, 28))
      const saved = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]))
      // Older account files contain just the array. Totals use their own format.
      if (file !== 'accounts.enc' || Array.isArray(saved)) return saved
      if (!Array.isArray(saved.rows) || typeof saved.secret !== 'string' || !/^[a-f0-9]{64}$/.test(saved.secret))
        throw Error('Invalid account vault')
      secret = saved.secret
      return saved.rows
    },
    write(rows) {
      if (file === 'accounts.enc' && !secret && env.ADMIN_SECRET_FILE) {
        const legacy = readFileSync(env.ADMIN_SECRET_FILE, 'utf8').trim()
        if (/^[a-f0-9]{64}$/.test(legacy)) secret = legacy
      }
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      const saved = file === 'accounts.enc' ? { rows, secret: secret ?? randomBytes(32).toString('hex') } : rows
      const data = Buffer.concat([cipher.update(JSON.stringify(saved)), cipher.final()])
      const temp = path + '.' + nonce.toString('hex')
      try {
        writeFileSync(temp, Buffer.concat([nonce, cipher.getAuthTag(), data]), { mode: 0o600, flag: 'wx', flush: true })
        renameSync(temp, path)
        secret = saved.secret
      } catch (error) {
        try { unlinkSync(temp) } catch {}
        throw error
      }
    }
  }
}
