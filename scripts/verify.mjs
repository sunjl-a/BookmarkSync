import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const load = (path) => readFileSync(path, 'utf8')
const { version } = JSON.parse(load('package.json'))
const root = resolve(process.env.BOOKMARKSYNC_DIST ?? 'dist', 'package')
const zip = resolve('release', 'BookmarkSync-' + version + '.zip')
const extension = resolve(root, 'BookmarkSync')
assert.deepEqual(readdirSync(root).sort(), ['BookmarkSync', 'README.txt', 'compare.html'])
assert.deepEqual(readdirSync(extension).sort(), [
  'assets',
  'background-' + version + '.js',
  'check.html',
  'index.html',
  'index.js',
  'manifest.json',
])
assert.equal(load(resolve(root, 'compare.html')), load('tools/compare.html'))
assert.equal(load(resolve(extension, 'check.html')), load('tools/check.html'))
assert.doesNotMatch(load(resolve(extension, 'check.html')), /<script/i)
assert.ok(load(resolve(root, 'README.txt')).includes(version))
const manifest = JSON.parse(load(extension + '/manifest.json'))
assert.equal(manifest.name, 'BookmarkSync')
assert.equal(manifest.version, version)
assert.equal(manifest.manifest_version, 3)
assert.deepEqual(manifest.host_permissions, ['https://api.github.com/*', 'https://github.com/*'])
assert.deepEqual(manifest.permissions, ['storage', 'alarms', 'bookmarks', 'activeTab'])
const worker = 'background-' + version + '.js'
assert.deepEqual(manifest.background, { service_worker: worker })
assert.equal(load(extension + '/' + worker).includes('import{'), false)
const generated = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((x) => x.isFile())
  .map((x) => resolve(x.parentPath, x.name))
assert.equal(generated.filter((x) => x.endsWith('manifest.json')).length, 1)
for (const file of generated)
  assert.doesNotMatch(
    load(file),
    /360SE|fixture\/bookmarks|test-secret-only|TEST-0001|<script[^>]+src=["']https?:/i,
  )
const actual = createHash('sha256').update(readFileSync(zip)).digest('hex')
assert.equal(actual, load(zip + '.sha256').split(' ')[0])
if (process.platform !== 'win32') {
  const names = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n')
  const paths = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((x) => x.isFile())
    .map((x) => resolve(x.parentPath, x.name).slice(root.length + 1))
    .sort()
  assert.deepEqual(names.sort(), paths)
  for (const file of paths)
    assert.ok(execFileSync('unzip', ['-p', zip, file]).equals(readFileSync(resolve(root, file))))
}
console.log('BookmarkSync', version, actual, 'OK')
