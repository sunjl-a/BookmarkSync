import assert from 'node:assert/strict'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'

// Only simulate getTree's root metadata. All bookmark writes use Chromium's API.
export async function roots360(worker, typed = false) {
  await worker.evaluate(async (typed) => {
    const bm = chrome.bookmarks
    const original = bm.getTree.bind(bm)
    const bar = (await original())[0].children[0]
    if (!bar.children.length) {
      for (let f = 0; f < 6; f++) {
        const folder = await bm.create({ parentId: bar.id, title: 'Folder ' + f })
        for (let j = 0; j < 7; j++) {
          const entry = {
            parentId: folder.id,
            title: 'Local ' + j,
            url: 'https://local.example/' + f + '/' + j,
          }
          const node = await bm.create(entry)
          if (node.id === '46') {
            await bm.remove(node.id)
            await bm.create(entry)
          }
        }
      }
    }
    bm.getTree = async () => {
      const rows = await original()
      const root = rows[0]
      const [bar, other] = root.children
      delete bar.folderType
      delete bar.syncing
      root.children = [bar, { id: '46', parentId: '0', title: 'Unknown', children: other.children }]
      if (typed) {
        Object.assign(bar, { folderType: 'bookmarks-bar', syncing: false })
        Object.assign(root.children[1], { folderType: 'other', syncing: false })
      }
      return rows
    }
  }, typed)
}

export async function roundTrip360(session, previous, current) {
  const dir = await mkdtemp(resolve(tmpdir(), 'BookmarkSync-360-'))
  const upgrade = { ext: resolve(dir, 'ext'), profile: resolve(dir, 'profile'), roots: '360' }
  const contexts = []
  async function open(name, opts) {
    const s = await session(name, false, opts)
    contexts.push(s.context)
    s.page.setDefaultTimeout(30000)
    return s
  }
  const native = (page) =>
    page.evaluate(async () => JSON.stringify((await chrome.bookmarks.getTree())[0].children))
  const sha = (s) => s.worker.evaluate(() => globalThis.file.sha)
  const count = async (s) => Object.values((await s.check()).tree).filter((x) => x.url).length
  try {
    const mac = await open('Mac360', { roots: 'mac', ext: previous })
    await mac.page.evaluate(async () => {
      const bm = chrome.bookmarks
      const [bar, other] = (await bm.getTree())[0].children
      const folder = await bm.create({ parentId: bar.id, title: 'Cloud' })
      for (let i = 0; i < 278; i++)
        await bm.create({
          parentId: i < 10 ? bar.id : folder.id,
          title: 'Cloud ' + i,
          url: 'https://cloud.example/' + i,
        })
      await bm.create({ parentId: other.id, title: 'Other', url: 'https://other.example/' })
    })
    await mac.first()
    assert.equal(await count(mac), 280)
    await cp(previous, upgrade.ext, { recursive: true })
    const old = await open('360Old', upgrade)
    await old.page.getByText(/存在未识别的书签根目录/).waitFor()
    assert.equal(await old.page.locator('.tiles b').first().innerText(), '0')
    const before = await native(old.page),
      original = await sha(old),
      url = old.page.url()
    await old.context.close()
    if (process.env.BOOKMARKSYNC_360_UPGRADE) {
      await cp(resolve(process.env.BOOKMARKSYNC_360_UPGRADE, '360se/BookmarkSync'), upgrade.ext, {
        recursive: true,
      })
      const middle = await open('360Resume', upgrade)
      assert.equal(await count(middle), 42)
      assert.equal((await middle.check()).workerVersion, '0.2.2')
      assert.equal(await native(middle.page), before)
      await middle.context.close()
    }
    const baseline = process.env.BOOKMARKSYNC_BAR_PREVIOUS
    await cp(baseline ? resolve(baseline, 'package/BookmarkSync') : current, upgrade.ext, { recursive: true })
    const se = await open('360Resume', upgrade)
    assert.equal(se.page.url(), url)
    assert.equal(await count(se), 42)
    assert.equal(await se.page.locator('.tiles b').first().innerText(), '42')
    assert.equal((await se.check()).workerVersion, baseline ? '0.2.4' : '0.2.7')
    assert.equal(await se.page.evaluate(() => chrome.runtime.getManifest().name), 'BookmarkSync')
    await checkCommunications(se)
    await se.button('备份本地书签').click()
    await se.page.getByText('已验证并保存本地快照').waitFor()
    await se.button('预览同步').click()
    await se.button('确认合并书签').waitFor()
    const state = await se.check()
    assert.ok(state.authorized && state.unlocked && !state.hasState && state.barOnly)
    assert.equal(state.backups.length, 1)
    const { local, changes, folders } = state.preview
    assert.deepEqual([local.add, changes.add, local.remove, changes.remove], [280, 42, 0, 0])
    assert.deepEqual(
      folders.map((x) => [x.root, x.inBar]),
      [
        ['other', true],
        ['mobile', true],
      ],
    )
    assert.equal(await native(se.page), before)
    assert.equal(await sha(se), original)
    await se.page.screenshot({ path: resolve('output/playwright/360-preview.png'), fullPage: true })
    console.log(
      'PASS · 0.2.1 reproduced false 0, unified upgrade reads 42, retains authorization, preview 42 + 280, 0 removals, no local or remote mutation',
    )
    await se.button('确认合并书签').click()
    await se.button('立即同步').waitFor()
    await se.rpc({ op: 'settings', value: { ...state.settings, paused: true } })
    await se.publish()
    assert.equal(await count(se), 322)
    const rows = JSON.parse(await native(se.page))
    assert.equal(rows[1].children.length, 0)
    for (const folder of JSON.parse(before)[0].children) {
      const copy = rows[0].children.find((x) => x.id === folder.id)
      assert.deepEqual(copy.children, folder.children)
    }
    await mac.fetchRemote()
    assert.equal(await count(mac), 322)
    const testURL = 'https://temporary.example/'
    const find = (s) => s.page.evaluate((url) => chrome.bookmarks.search({ url }), testURL)
    await se.page.evaluate((url) => chrome.bookmarks.create({ parentId: '1', url, title: '360' }), testURL)
    await se.fetchRemote()
    await mac.fetchRemote()
    const [added] = await find(mac)
    assert.equal(added.title, '360')
    await mac.page.evaluate((id) => chrome.bookmarks.update(id, { title: 'Mac reply' }), added.id)
    await mac.fetchRemote()
    await se.fetchRemote()
    assert.equal((await find(se))[0].title, 'Mac reply')
    await mac.page.evaluate((id) => chrome.bookmarks.remove(id), added.id)
    await mac.fetchRemote()
    await se.fetchRemote()
    assert.equal((await find(se)).length, 0)
    assert.equal(await count(se), 322)
    const settled = await sha(se)
    const originalTree = (await se.check()).tree
    const bookmarks = await native(se.page)
    assert.equal(JSON.parse(bookmarks)[0].children.length, 19)
    await se.context.close()
    upgrade.roots = 'typedBar'
    if (baseline) {
      const blocked = await open('BeforeRootFix', upgrade)
      await blocked.page.getByText(/浏览器书签根发生变化/).waitFor()
      await assert.rejects(blocked.rpc({ op: 'sync', options: {} }), /浏览器书签根发生变化/)
      assert.equal(await native(blocked.page), bookmarks)
      assert.equal(await sha(blocked), settled)
      await blocked.context.close()
      await cp(current, upgrade.ext, { recursive: true })
      console.log('PASS · 0.2.4 reproduces blocked scan when roots 1 and 46 gain local types')
    }
    const reopened = await open('360Reopen', upgrade)
    const checked = await reopened.check()
    assert.equal(checked.workerVersion, '0.2.7')
    assert.ok(checked.authorized && checked.unlocked && checked.hasState && checked.barOnly)
    assert.equal(reopened.page.url(), url)
    assert.deepEqual(checked.tree, originalTree)
    assert.equal(await native(reopened.page), bookmarks)
    const peer = await open('SharedDirectory', { ext: upgrade.ext, roots: 'edge' })
    assert.equal(peer.page.url(), url)
    const independent = await peer.check()
    assert.ok(!independent.barOnly && !independent.hasState)
    assert.equal(await count(peer), 0)
    await peer.context.close()
    await reopened.fetchRemote()
    assert.equal(await sha(reopened), settled)
    assert.equal(await count(reopened), 322)
    assert.equal(await native(reopened.page), bookmarks)
    console.log('PASS · same directory, isolated profiles, 19 children / 322 bookmarks unchanged, no upload')
    await reopened.page.evaluate(() => chrome.bookmarks.create({ parentId: '2', title: 'Unknown child' }))
    await reopened.page.reload()
    await reopened.page.getByText('读取失败', { exact: true }).waitFor()
    assert.ok(await reopened.button('备份本地书签').isDisabled())
    assert.equal(await reopened.button('立即同步').count(), 0)
    assert.equal(await sha(reopened), settled)
    console.log(
      'PASS · dual roots, preserved 42, mapped other/mobile, add/rename/delete, restart stable, unknown content blocks sync and shows read error',
    )
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
    await rm(dir, { recursive: true, force: true })
  }
}

async function checkCommunications(se) {
  const errors = []
  const watch = (page) => {
    page.on('console', (message) => {
      if (message.type() === 'error' || message.text().includes('runtime.lastError'))
        errors.push(message.text())
    })
    page.on('pageerror', (e) => errors.push(e.message))
  }
  const openPopup = async () => {
    const page = await se.context.newPage()
    page.setDefaultTimeout(5000)
    watch(page)
    await page.addInitScript(() => {
      const rt = chrome.runtime
      if (!rt?.id) return
      rt.sendMessage = () => {
        throw Error('unexpected one-off message in 360 UI')
      }
    })
    await page.goto(se.page.url() + '?popup')
    await page.getByText(/42 条书签/).waitFor()
    return page
  }
  for (let i = 0; i < 5; i++) {
    const page = await openPopup()
    await page.close()
  }
  const popup = await openPopup()
  await se.button('锁定').click()
  await popup.getByRole('button', { name: '解锁书签库' }).waitFor()
  await popup.close()
  await se.page.getByLabel('同步密码').fill('test-secret-only')
  await se.page.getByLabel(/记住解锁状态/).check()
  await se.button('解锁已有书签库').click()
  await se.button('预览同步').waitFor()
  await se.button('同步设置').click()
  const [control] = await Promise.all([
    se.context.waitForEvent('page', { timeout: 6000 }),
    se.page.getByText('打开静态对照页').click(),
  ])
  await control
    .getByText('BookmarkSync · 静态对照页', { exact: true })
    .filter({ visible: true })
    .waitFor({ timeout: 6000 })
  assert.match(control.url(), /\/check\.html$/)
  assert.equal(await control.locator('script').count(), 0)
  await control.close()
  await se.button('同步概览').click()
  const missing = await se.context.newPage()
  watch(missing)
  await missing.addInitScript(() => {
    if (!chrome.runtime?.id) return
    const rt = chrome.runtime
    const connect = rt.connect.bind(rt)
    globalThis.attempts = 0
    rt.connect = () => {
      globalThis.attempts++
      return connect({ name: 'not-a-receiver' })
    }
  })
  await missing.goto(se.page.url() + '?popup')
  await missing
    .getByRole('alert')
    .getByText(/无法连接扩展后台/)
    .waitFor({ timeout: 5000 })
  assert.equal(await missing.evaluate(() => globalThis.attempts), 2)
  await missing.close()
  assert.deepEqual(errors, [])
  console.log(
    'PASS · shared port, repeated popup, lock propagation, inert check page, disconnected receiver & bounded status retry',
  )
}
