import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const version = JSON.parse(readFileSync('package.json', 'utf8')).version
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw Error('package.json must contain a stable MAJOR.MINOR.PATCH version')
}
const { BRANCH: branch, IMAGE: image, GITHUB_SHA: sha } = process.env
if (!branch || !image || !/^[a-f0-9]{40}$/.test(sha || '')) throw Error('Missing image, branch, or commit SHA')
const tags = []
let release = false
if (branch === 'main') {
  tags.push(`${image}:latest`, `${image}:${sha}`)
  const tag = `v${version}`
  const existing = execFileSync('git', ['tag', '--list', tag], { encoding: 'utf8' }).trim()
  if (!existing) {
    tags.push(`${image}:${version}`)
    release = true
  }
} else {
  // Docker tags cannot contain slashes or most punctuation used in Git branch names.
  const name = branch.replace(/[^a-zA-Z0-9_.-]/g, '-')
  const tag = `${version}-${name}`
  if (tag.length > 128) throw Error('Branch name is too long for a Docker image tag')
  tags.push(`${image}:${tag}`)
}
console.log(`version=${version}\nrelease=${release}\ntags<<IMAGE_TAGS\n${tags.join('\n')}\nIMAGE_TAGS`)
