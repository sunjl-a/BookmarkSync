// Real, isolated browser profiles; only the remote GitHub transport is simulated.
import { mobileUpgrade, simulateMobile } from './mobile-roots.mjs'
import { roots360, roundTrip360 } from './360-roots.mjs'
import { edgeRoundTrip, simulateRoots } from './edge-roots.mjs'
import { chromium } from 'playwright'
import { tmpdir } from 'node:os'
import { cp, mkdtemp, rm, mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const output = resolve('output/playwright')
await mkdir(output, { recursive: true })
const sessions = []
const errors = []
let remote = null
async function inject(worker) {
  await worker.evaluate((initial) => {
    globalThis.file = initial
    globalThis.fetch = async (url, options = {}) => {
      const json = (v, status = 200) =>
        new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } })
      if (url === 'https://github.com/login/device/code')
        return json({ user_code: 'TEST-0001', device_code: 'fake', interval: 0.05, expires_in: 120 })
      if (url === 'https://github.com/login/oauth/access_token')
        return json({ access_token: 'fixture', expires_in: 7200 })
      const base = 'https://api.github.com/repos/fixture/bookmarks'
      if (url === base) return json({ id: 42, private: true })
      if (url !== base + '/contents/data/vault.bin') throw Error('unexpected network')
      if (options.method === 'PUT') {
        const payload = JSON.parse(options.body)
        if (payload.sha !== globalThis.file?.sha) return json({}, 409)
        const sha = crypto.randomUUID()
        globalThis.file = { sha, content: payload.content, type: 'file' }
        return json({ content: { sha } })
      }
      return globalThis.file ? json(globalThis.file) : json({}, 404)
    }
  }, remote)
}
async function verifySaved(page, label) {
  const confirm = page.getByRole('button', { name: label, exact: true })
  await confirm.waitFor()
  assert.ok(await confirm.isDisabled())
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '下载恢复码文件' }).click(),
  ])
  const bytes = await readFile(await download.path())
  assert.ok(/^BookmarkSync-recovery-.*[.]txt$/.test(download.suggestedFilename()))
  assert.ok(/^[A-Za-z0-9+/]{43}=$/.test(bytes.toString().trim()))
  const input = page.locator('input[type=file][accept*="txt"]')
  await input.setInputFiles({
    name: 'wrong.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not a recovery code'),
  })
  await page.getByRole('alert').waitFor()
  assert.ok(await confirm.isDisabled())
  await input.setInputFiles({ name: download.suggestedFilename(), mimeType: 'text/plain', buffer: bytes })
  await page.getByText('副本与本次恢复码一致。').waitFor()
  assert.ok(await confirm.isDisabled())
  await page.getByLabel(/我已将恢复码/).check()
  await confirm.click()
  return bytes.toString().trim()
}
async function session(name, library = false, upgrade) {
  const ext = upgrade?.ext ?? resolve(process.env.BOOKMARKSYNC_DIST ?? 'dist', 'package/BookmarkSync')
  const context = await chromium.launchPersistentContext(upgrade?.profile ?? '', {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1160, height: 780 },
    args: [
      '--disable-extensions-except=' + ext,
      '--load-extension=' + ext,
      '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND',
    ],
  })
  sessions.push(context)
  const worker =
    context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 12000 }))
  await inject(worker)
  if (library)
    await worker.evaluate(() => {
      Object.defineProperty(chrome, 'bookmarks', { value: undefined })
    })
  if (upgrade?.roots === '360' || upgrade?.roots === 'typedBar')
    await roots360(worker, upgrade.roots === 'typedBar')
  else if (upgrade?.roots?.startsWith('mobile'))
    await simulateMobile(worker, upgrade.roots === 'mobileVisible')
  else if (upgrade?.roots) await simulateRoots(worker, upgrade.roots)

  const page = await context.newPage()
  page.setDefaultTimeout(7000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto('chrome-extension://' + new URL(worker.url()).host + '/index.html')
  const status = async () =>
    page.evaluate(async () => (await chrome.runtime.sendMessage({ op: 'status' })).data)
  const rpc = async (m) => {
    const r = await page.evaluate(async (m) => chrome.runtime.sendMessage(m), m)
    assert.equal(r.ok, true, JSON.stringify(r))
    return r.data
  }
  const button = (name) => page.getByRole('button', { name, exact: true })
  if (name === 'Updated') {
    await button('立即同步').waitFor()
    return { page, worker, context, status, button }
  }
  if (name === 'MobileUpdated') await button('预览同步').waitFor()
  else if (name === 'BeforeRootFix') await page.getByText('读取失败', { exact: true }).waitFor()
  else if (name === 'EdgeResume' || name === '360Resume') await button('预览同步').waitFor()
  else if (name === 'EdgeReopen' || name === '360Reopen') await button('立即同步').waitFor()
  else {
    await button('使用 GitHub 登录').waitFor()
    if (name === 'A') {
      console.log('Browser version:', await page.evaluate(() => navigator.userAgent))
      await page.screenshot({ path: output + '/login.png' })
    }
    await page.getByLabel('应用 Client ID').fill('FixtureId')
    await page.getByLabel('仓库路径').fill('fixture/bookmarks')
    if (library) assert.ok(await page.getByLabel(/使用插件内书签库/).isDisabled())
    await button('使用 GitHub 登录').click()
    await page.getByText('TEST-0001').waitFor()
    await page.getByLabel('同步密码').fill('test-secret-only')
    await page.getByLabel(/记住解锁状态/).check()
    if (!remote) {
      await button('初始化新库').click()
      await verifySaved(page, '验证并继续')
    } else await button('解锁已有书签库').click()
    await button('预览同步').waitFor()
  }
  const check = async () => {
    const s = await status()
    assert.equal(s.issue, undefined)
    assert.ok(s.tree)
    return s
  }
  const fetchRemote = async () => {
    await inject(worker)
    await rpc({ op: 'sync', options: {} })
    remote = await worker.evaluate(() => globalThis.file)
    return check()
  }
  const first = async () => {
    await button('预览同步').click()
    await button('确认合并书签').click()
    await button('立即同步').waitFor()
    remote = await worker.evaluate(() => globalThis.file)
    const state = await check()
    assert.ok(state.hasState, 'first sync')
    console.log(name, library ? 'library' : 'native', Object.keys(state.tree).length)
    // Advance mock server revisions only at explicit synchronization points.
    await rpc({ op: 'settings', value: { ...state.settings, paused: true } })
  }
  const publish = async () => {
    remote = await worker.evaluate(() => globalThis.file)
  }
  return { worker, first, fetchRemote, page, button, rpc, check, context, publish }
}
try {
  if (process.env.BOOKMARKSYNC_MOBILE_PREVIOUS) {
    await mobileUpgrade(
      session,
      resolve(process.env.BOOKMARKSYNC_MOBILE_PREVIOUS, 'package/BookmarkSync'),
      resolve(process.env.BOOKMARKSYNC_DIST ?? 'dist', 'package/BookmarkSync'),
    )
    sessions.length = 0
    remote = null
  }
  if (process.env.BOOKMARKSYNC_360_PREVIOUS) {
    await roundTrip360(
      session,
      resolve(process.env.BOOKMARKSYNC_360_PREVIOUS, 'chromium'),
      resolve(process.env.BOOKMARKSYNC_DIST ?? 'dist', 'package/BookmarkSync'),
    )
    sessions.length = 0
    remote = null
  }
  if (process.env.BOOKMARKSYNC_EDGE_PREVIOUS) {
    await edgeRoundTrip(
      session,
      resolve(process.env.BOOKMARKSYNC_EDGE_PREVIOUS, 'chromium'),
      resolve(process.env.BOOKMARKSYNC_DIST ?? 'dist', 'package/BookmarkSync'),
    )
    sessions.length = 0
    remote = null
  }
  const a = await session('A')
  await a.page.evaluate(async () => {
    const [bar] = (await chrome.bookmarks.getTree())[0].children
    const folder = await chrome.bookmarks.create({ parentId: bar.id, title: '学习资料' })
    await chrome.bookmarks.create({ parentId: folder.id, title: '测试指南', url: 'https://a.example/test' })
    await chrome.bookmarks.create({ parentId: bar.id, title: '项目文档', url: 'https://b.example/spec' })
  })
  await a.first()
  assert.ok(remote)
  assert.ok(!Buffer.from(remote.content, 'base64').toString().includes('a.example'))
  await a.page.screenshot({ path: output + '/overview.png' })
  const firstSHA = remote.sha
  await a.fetchRemote()
  assert.equal(remote.sha, firstSHA, 'no-op produced commit')
  const b = await session('B')
  await b.first()
  const read = (page) => page.evaluate(() => chrome.bookmarks.search({ url: 'https://a.example/test' }))
  assert.equal((await read(b.page)).length, 1)
  await b.page.evaluate(async () => {
    const [x] = await chrome.bookmarks.search({ url: 'https://a.example/test' })
    await chrome.bookmarks.update(x.id, { title: '接口测试指南' })
  })
  await b.fetchRemote()
  await a.fetchRemote()
  assert.equal((await read(a.page))[0].title, '接口测试指南')
  await a.button('书签管理').click()
  await a.page.getByText('学习资料', { exact: false }).last().waitFor()
  await a.page.screenshot({ path: output + '/library.png' })
  const rename = async (page, title) =>
    page.evaluate(async (title) => {
      const [x] = await chrome.bookmarks.search({ url: 'https://a.example/test' })
      await chrome.bookmarks.update(x.id, { title })
    }, title)
  await rename(a.page, '本机编辑')
  await rename(b.page, '异地编辑')
  await b.fetchRemote()
  const clash = await a.fetchRemote()
  const [key] = Object.keys(clash.conflicts)
  assert.ok(key)
  assert.equal((await read(a.page))[0].title, '本机编辑')
  await a.rpc({ op: 'sync', options: { decision: { kind: 'resolve', id: key, choice: 'b' } } })
  remote = await a.worker.evaluate(() => globalThis.file)
  assert.equal((await read(a.page))[0].title, '异地编辑')
  await b.fetchRemote()
  await b.page.evaluate(async () => {
    const [x] = await chrome.bookmarks.search({ url: 'https://a.example/test' })
    const [bar] = (await chrome.bookmarks.getTree())[0].children
    await chrome.bookmarks.move(x.id, { parentId: bar.id, index: 0 })
  })
  await b.fetchRemote()
  await a.fetchRemote()
  assert.equal(
    await a.page.evaluate(async () => (await chrome.bookmarks.getTree())[0].children[0].children[0].title),
    '异地编辑',
  )
  // Folder containing an unsupported URL (chrome://newtab/) is retained locally when cloud deletes the folder,
  // without stalling sync or bouncing back to other browsers.
  await a.page.evaluate(async () => {
    const [bar] = (await chrome.bookmarks.getTree())[0].children
    const ai = await chrome.bookmarks.create({ parentId: bar.id, title: 'AI' })
    await chrome.bookmarks.create({ parentId: ai.id, title: '新建标签页', url: 'chrome://newtab/' })
    await chrome.bookmarks.create({ parentId: ai.id, title: '临时工具', url: 'https://ai-temp.example/' })
  })
  await a.fetchRemote()
  await b.fetchRemote()
  assert.equal((await b.page.evaluate(() => chrome.bookmarks.search({ title: 'AI' }))).length, 1)
  await b.page.evaluate(async () => {
    const [ai] = await chrome.bookmarks.search({ title: 'AI' })
    await chrome.bookmarks.removeTree(ai.id)
  })
  await b.fetchRemote()
  const retainedState = await a.fetchRemote()
  assert.equal(retainedState.skipped, 1)
  assert.equal(retainedState.retainedFolders.length, 1)
  assert.deepEqual(retainedState.retainedFolders[0].path, ['bar', 'AI'])
  assert.equal(retainedState.skippedItems[0].inRetained, true)
  assert.equal(
    await a.page.evaluate(async () => (await chrome.bookmarks.search({ url: 'chrome://newtab/' })).length),
    1,
  )
  assert.equal(
    await a.page.evaluate(async () => (await chrome.bookmarks.search({ url: 'https://ai-temp.example/' })).length),
    0,
  )
  const shaAfterRetain = remote.sha
  await a.button('同步概览').click()
  await a.button('立即同步').click()
  await a.page.getByText('已在本机保留 1 个含未同步项目的目录').waitFor()
  await a.page.locator('summary', { hasText: '查看明细' }).click()
  await a.page.getByText(/书签栏 \/ AI · 新建标签页 · chrome:\/\/newtab\//).waitFor()
  assert.equal((await a.worker.evaluate(() => globalThis.file)).sha, shaAfterRetain, 'retained folder must not bounce back to cloud')
  await a.page.evaluate(async () => {
    const [ai] = await chrome.bookmarks.search({ title: 'AI' })
    await chrome.bookmarks.removeTree(ai.id)
  })
  await a.fetchRemote()
  assert.equal((await a.check()).retainedFolders.length, 0)
  await b.page.evaluate(async () => {
    const [bar] = (await chrome.bookmarks.getTree())[0].children
    for (const child of bar.children) await chrome.bookmarks.removeTree(child.id)
  })
  const before = remote.sha
  const pending = await b.fetchRemote()
  assert.ok(pending.preview?.danger)
  assert.equal(before, remote.sha)
  await b.rpc({ op: 'sync', options: { decision: { kind: 'undo' } } })
  assert.equal((await read(b.page)).length, 1)
  const c = await session('C', true)
  await c.first()
  assert.ok(Object.values((await c.check()).tree).some((n) => n.title === '异地编辑'))
  assert.equal((await c.check()).native, false)
  assert.equal((await c.check()).settings.library, true)
  assert.equal(c.page.url(), a.page.url())
  assert.equal(await c.page.evaluate(() => chrome.runtime.getManifest().name), 'BookmarkSync')
  await c.button('书签管理').click()
  await c.button('添加书签').click()
  await c.page.getByLabel('名称', { exact: true }).fill('插件收藏')
  await c.page.getByLabel('网址', { exact: true }).fill('https://library.example')
  await c.button('保存').click()
  await c.page.getByText('插件收藏', { exact: true }).waitFor()
  await c.fetchRemote()
  await a.fetchRemote()
  assert.equal(
    await a.page.evaluate(
      async () => (await chrome.bookmarks.search({ url: 'https://library.example/' })).length,
    ),
    1,
  )
  await c.button('锁定').click()
  await c.button('解锁已有书签库').waitFor()
  assert.equal((await c.rpc({ op: 'status' })).tree, undefined)
  const popup = await a.context.newPage()
  await popup.goto(a.page.url() + '?popup')
  await popup.getByText('管理书签', { exact: true }).waitFor({ timeout: 5000 })
  await popup.screenshot({ path: output + '/popup.png' })
  if (process.env.BOOKMARKSYNC_PREVIOUS) {
    const dir = await mkdtemp(resolve(tmpdir(), 'BookmarkSync-upgrade-'))
    const upgrade = { ext: resolve(dir, 'ext'), profile: resolve(dir, 'profile') }
    try {
      await cp(resolve(process.env.BOOKMARKSYNC_PREVIOUS, 'chromium'), upgrade.ext, { recursive: true })
      const legacy = await session('Legacy', false, upgrade)
      await legacy.first()
      const before = await legacy.check()
      const url = legacy.page.url()
      assert.equal(await legacy.page.evaluate(() => chrome.runtime.getManifest().version), '0.1.0')
      await legacy.context.close()
      await rm(upgrade.ext, { recursive: true })
      await cp(resolve(process.env.BOOKMARKSYNC_DIST ?? 'dist', 'package/BookmarkSync'), upgrade.ext, {
        recursive: true,
      })
      const updated = await session('Updated', false, upgrade)
      assert.equal(updated.page.url(), url)
      assert.equal(await updated.page.evaluate(() => chrome.runtime.getManifest().version), '0.2.7')
      const after = await updated.status()
      for (const key of [
        'authorized',
        'unlocked',
        'hasState',
        'settings',
        'config',
        'tree',
        'backups',
        'trash',
        'localRules',
        'globalRules',
      ])
        assert.deepEqual(after[key], before[key], key)
      await updated.button('同步设置').click()
      await updated.button('重新生成恢复码').waitFor()
      await updated.context.close()
      console.log(
        'PASS · in-place upgrade 0.1.0 to 0.2.7, ID, auth, settings, bookmarks, backups, trash, exclusions',
      )
    } finally {
      await Promise.all(sessions.slice(3).map((c) => c.close()))
      await rm(dir, { recursive: true, force: true })
    }
  }
  const prior = await a.check()
  const secret = 'test-secret-only'
  await a.button('同步设置').click()
  await a.page.screenshot({ path: output + '/security.png' })
  const start = async () => {
    await a.button('重新生成恢复码').click()
    await a.page.getByLabel('当前同步密码').fill(secret)
    await a.button('验证密码并生成新码').click()
  }
  await start()
  await a.button('取消更改').click()
  assert.deepEqual(await a.worker.evaluate(() => globalThis.file), remote)
  await start()
  const saved = await verifySaved(a.page, '验证并更新书签库')
  await a.page.getByText(/已核验云端快照，新恢复码/).waitFor()
  assert.deepEqual((await a.check()).tree, prior.tree)
  assert.deepEqual((await a.check()).settings, prior.settings)
  await a.button('锁定').click()
  await a.page.getByLabel('使用恢复码').check()
  await a.page.getByLabel('恢复码', { exact: true }).fill(saved)
  await a.button('解锁已有书签库').click()
  await a.button('同步设置').click()
  await a.button('修改同步密码').click()
  await a.page.getByLabel('当前同步密码').fill(secret)
  const changed = 'new-test-secret-only'
  await a.page.getByLabel('新同步密码').fill(changed)
  await a.page.getByLabel('再次输入新密码').fill(changed)
  await a.button('验证密码并生成新码').click()
  await verifySaved(a.page, '验证并更新书签库')
  await a.page.getByText(/已核验云端快照，新密码/).waitFor()
  await a.button('锁定').click()
  await a.page.getByLabel('使用恢复码').uncheck()
  await a.page.getByLabel('同步密码', { exact: true }).fill(changed)
  await a.button('解锁已有书签库').click()
  await a.button('立即同步').waitFor()
  assert.deepEqual((await a.check()).tree, prior.tree)
  assert.deepEqual((await a.check()).settings, prior.settings)
  console.log(
    'PASS · download and verify, reject invalid file, cancel, rotate, unlock with new code and changed password',
  )
  assert.deepEqual(errors, [])
  console.log(
    'PASS · encrypted push/pull, native round trip, no-op, guard/undo, conflict resolution, move/order, library write, lock, popup',
  )
} catch (err) {
  for (const c of sessions) {
    for (const page of c.pages())
      if (page.url().includes('extension://'))
        console.error(
          (
            await page
              .locator('body')
              .innerText()
              .catch(() => '-')
          ).slice(0, 500),
        )
  }
  throw err
} finally {
  await Promise.all(sessions.map((c) => c.close()))
}
