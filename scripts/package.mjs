import { readFileSync, writeFileSync, mkdirSync, cpSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { build } from 'vite'

const manifest = JSON.parse(readFileSync('apps/extension/manifest.json', 'utf8'))
const folder = resolve(process.env.BOOKMARKSYNC_DIST ?? 'dist', 'package')
const extension = resolve(folder, 'BookmarkSync')
// One self-contained classic service worker, versioned to avoid stale caches on upgrade.
const worker = 'background-' + manifest.version + '.js'
manifest.background.service_worker = worker
await build({
  configFile: false,
  logLevel: 'error',
  build: {
    outDir: extension,
    emptyOutDir: false,
    target: 'es2022',
    lib: {
      entry: resolve('apps/extension/src/background.ts'),
      name: 'BookmarkSync',
      formats: ['iife'],
      fileName: () => worker,
    },
  },
})
writeFileSync(resolve(extension, 'manifest.json'), JSON.stringify(manifest, null, 2))
cpSync('tools/check.html', resolve(extension, 'check.html'))
cpSync('tools/compare.html', resolve(folder, 'compare.html'))
writeFileSync(
  resolve(folder, 'README.txt'),
  '\ufeffBookmarkSync ' +
    manifest.version +
    '\r\n' +
    readFileSync('tools/README.txt', 'utf8').replace(/\r?\n/g, '\r\n'),
)
mkdirSync('release', { recursive: true })
const entries = readdirSync(folder).sort()
if (entries.join(',') !== 'BookmarkSync,README.txt,compare.html')
  throw Error('打包目录包含意外文件，请改用独立构建目录')
archive(folder)

function archive(folder) {
  const zip = resolve('release/BookmarkSync-' + manifest.version + '.zip')
  const paths = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((x) => x.isFile())
    .map((x) => resolve(x.parentPath, x.name).slice(resolve(folder).length + 1))
    .sort()
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path * -DestinationPath '${zip.replaceAll("'", "''")}' -Force`,
      ],
      { cwd: folder },
    )
  } else {
    const data = execFileSync('zip', ['-qX', '-', ...paths], { cwd: folder, maxBuffer: 20000000 })
    writeFileSync(zip, data)
  }
  const sha = createHash('sha256').update(readFileSync(zip)).digest('hex')
  writeFileSync(zip + '.sha256', sha + '  ' + zip.split(/[\\/]/).pop() + '\n')
}
