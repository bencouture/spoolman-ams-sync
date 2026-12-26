import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const script = resolve('.github/image-tags.mjs')

test('image tags follow the version and branch without republishing a release', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ams-tags-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', dir])
  writeFileSync(join(dir, 'package.json'), '{"version":"1.2.3"}')
  const env = { ...process.env, IMAGE: 'example/sync', GITHUB_SHA: 'a'.repeat(40) }
  const run = branch => execFileSync(process.execPath, [script], {
    cwd: dir, env: { ...env, BRANCH: branch }, encoding: 'utf8'
  })
  assert.match(run('feature/filament'), /example\/sync:1\.2\.3-feature-filament/)
  const main = run('main')
  assert.match(main, /release=true/)
  assert.match(main, /example\/sync:1\.2\.3\n/)
  assert.match(main, /example\/sync:latest/)
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit', '--allow-empty', '-qm', 'test'])
  execFileSync('git', ['-C', dir, 'tag', 'v1.2.3'])
  const afterRelease = run('main')
  assert.match(afterRelease, /release=false/)
  assert.doesNotMatch(afterRelease, /example\/sync:1\.2\.3\n/)
  writeFileSync(join(dir, 'package.json'), '{"version":"1.02.3"}')
  assert.throws(() => run('main'))
})
