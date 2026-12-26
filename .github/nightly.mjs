import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim()
const dockerfile = readFileSync('Dockerfile', 'utf8')
const [, image, previous] = dockerfile.match(/^FROM (\S+)@(sha256:[a-f0-9]{64})$/m)
const digest = run('docker', 'buildx', 'imagetools', 'inspect', image, '--format', '{{.Manifest.Digest}}')
if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('Invalid base image digest')
if (digest !== previous) writeFileSync('Dockerfile', dockerfile.replace(previous, digest))

const pkg = JSON.parse(readFileSync('package.json'))
const original = JSON.parse(readFileSync('package-lock.json'))
const groups = ['dependencies', 'devDependencies']
const options = ['--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']
// ponytail: let npm resolve compatible upgrades, then restore exact pins.
const ranges = groups.flatMap(group => Object.entries(pkg[group]).map(
  ([name, version]) => `${group}.${name}=^${version}`))
run('npm', 'pkg', 'set', ...ranges)
run('npm', 'update', ...options)
const { packages } = JSON.parse(readFileSync('package-lock.json'))
for (const group of groups) {
  for (const name of Object.keys(pkg[group])) pkg[group][name] = packages['node_modules/' + name].version
}
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n')
run('npm', 'install', ...options)
if (digest !== previous || !isDeepStrictEqual(original, JSON.parse(readFileSync('package-lock.json')))) {
  run('npm', 'version', 'patch', '--no-git-tag-version', '--ignore-scripts')
} else {
  run('git', 'restore', 'package.json', 'package-lock.json')
}
