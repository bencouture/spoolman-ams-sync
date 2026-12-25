import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export function vault(env) {
  const path = join(env.DATA_DIR || '/data', 'accounts.enc')
  const hex = readFileSync(env.DATA_KEY_FILE, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/i.test(hex) || hex === readFileSync(env.ADMIN_SECRET_FILE, 'utf8').trim())
    throw Error('Invalid key')
  const key = Buffer.from(hex, 'hex')
  return {
    read() {
      let bytes
      try { bytes = readFileSync(path) }
      catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
      }
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 })
      cipher.setAuthTag(bytes.subarray(12, 28))
      return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]))
    },
    write(rows) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      const data = Buffer.concat([cipher.update(JSON.stringify(rows)), cipher.final()])
      const temp = path + '.' + nonce.toString('hex')
      try {
        writeFileSync(temp, Buffer.concat([nonce, cipher.getAuthTag(), data]), { mode: 0o600, flag: 'wx', flush: true })
        renameSync(temp, path)
      } catch (error) {
        try { unlinkSync(temp) } catch {}
        throw error
      }
    }
  }
}
