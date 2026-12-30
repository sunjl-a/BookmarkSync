import assert from 'node:assert/strict'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'

// Only model the difference in native top-level folders. Creation, updates,
// persistence, extension UI and all other bookmark APIs run in Chromium.
export async function simulateRoots(worker, mode) {
  await worker.evaluate(async (mode) => {
    const bm = chrome.bookmarks
    const original = bm.getTree.bind(bm)
    let folder
    if (mode === 'mac') {
      const other = (await original())[0].children.find((r) => r.folderType === 'other')
      folder = await bm.create({ parentId: other.id, title: 'Fixture mobile root' })
      await bm.create({ parentId: folder.id, title: 'Mac mobile item', url: 'https://mobile.example/' })
    }
    bm.getTree = async () => {
      const result = await original()
      const root = result[0]
      root.children = root.children.filter((r) => r.folderType !== 'mobile')
      if (folder) {
        const other = root.children.find((r) => r.folderType === 'other')
        const [mobile] = other.children.splice(
          other.children.findIndex((r) => r.id === folder.id),
          1,
        )
        root.children.push({ ...mobile, folderType: 'mobile', parentId: root.id })
      }
      return result
    }
  }, mode)
}

export async function edgeRoundTrip(session, previous, current) {
  const dir = await mkdtemp(resolve(tmpdir(), 'BookmarkSync-edge-'))
  const upgrade = { ext: resolve(dir, 'ext'), profile: resolve(dir, 'profile'), roots: 'edge' }
  const contexts = []
  const open = async (name, opts) => {
    const x = await session(name, false, opts)
    contexts.push(x.context)
    return x
  }
  const native = (page) =>
    page.evaluate(async () => JSON.stringify((await chrome.bookmarks.getTree())[0].children))
  const find = (page) => page.evaluate(() => chrome.bookmarks.search({ url: 'https://mobile.example/' }))
  const rename = (page, title) =>
    page.evaluate(async (title) => {
      const [item] = await chrome.bookmarks.search({ url: 'https://mobile.example/' })
      await chrome.bookmarks.update(item.id, { title })
    }, title)
  try {
    const mac = await open('MacFixture', { roots: 'mac', ext: previous })
    await mac.first()
    await cp(previous, upgrade.ext, { recursive: true })
    const old = await open('EdgeOld', upgrade)
    const oldURL = old.page.url()
    await old.page.evaluate(async () => {
      const [bar] = (await chrome.bookmarks.getTree())[0].children
      await chrome.bookmarks.create({
        parentId: bar.id,
        title: 'Edge existing',
        url: 'https://edge.example/',
      })
      await chrome.bookmarks.create({ parentId: bar.id, title: 'Skip', url: 'file:///local-only.txt' })
    })
    const original = await native(old.page)
    const initialSHA = await old.worker.evaluate(() => globalThis.file.sha)
    await old.button('备份本地书签').click()
    await old.page.getByText('已验证并保存本地快照').waitFor()
    await old.button('预览同步').click()
    await old.page
      .getByText(/目标根目录不存在/)
      .first()
      .waitFor()
    assert.equal(await old.worker.evaluate(() => globalThis.file.sha), initialSHA)
    assert.equal(await native(old.page), original)
    console.log('PASS · 0.2.0 reproduced missing root without remote or native changes')
    await old.context.close()
    // Match a Windows user copying the update over the original unpacked directory.
    await cp(current, upgrade.ext, { recursive: true })
    const edge = await open('EdgeResume', upgrade)
    assert.equal(edge.page.url(), oldURL)
    const status = await edge.rpc({ op: 'status' })
    assert.equal(status.backups.length, 1)
    assert.equal(status.skipped, 1)
    assert.ok(status.authorized && status.unlocked && !status.hasState)
    await edge.button('预览同步').click()
    await edge.page
      .getByText(/「移动书签」。确认后将在「其他收藏夹」/)
      .waitFor()
      .catch(async (e) => {
        console.error(
          'resume diagnostic',
          await edge.worker.evaluate(() => chrome.runtime.getManifest().version),
          (await edge.page.locator('body').innerText()).slice(0, 650),
        )
        throw e
      })
    assert.equal(await native(edge.page), original)
    assert.equal(await edge.worker.evaluate(() => globalThis.file.sha), initialSHA)
    const preview = (await edge.check()).preview
    assert.equal(preview.local.remove + preview.changes.remove, 0)
    await edge.page.screenshot({ path: resolve('output/playwright/edge-preview.png') })
    await edge.button('确认合并书签').click()
    await edge.button('立即同步').waitFor()
    await edge.rpc({ op: 'settings', value: { ...status.settings, paused: true } })
    const items = await find(edge.page)
    assert.equal(items.length, 1)
    assert.deepEqual(
      await edge.page.evaluate(async (id) => {
        const folder = (await chrome.bookmarks.get(id))[0]
        const parent = (await chrome.bookmarks.get(folder.parentId))[0]
        return [folder.title, parent.folderType]
      }, items[0].parentId),
      ['BookmarkSync · 移动书签', 'other'],
    )
    assert.equal((await edge.check()).tree[Object.keys(status.tree)[0]].title, 'Edge existing')
    assert.ok((await native(edge.page)).includes('file:///local-only.txt'))
    await edge.publish()
    await mac.fetchRemote()
    assert.equal(
      await mac.page.evaluate(
        async () => (await chrome.bookmarks.search({ url: 'https://edge.example/' })).length,
      ),
      1,
    )
    await rename(edge.page, 'Edge changed')
    await edge.fetchRemote()
    await mac.fetchRemote()
    assert.equal((await find(mac.page))[0].title, 'Edge changed')
    await rename(mac.page, 'Mac reply')
    await mac.fetchRemote()
    await edge.fetchRemote()
    assert.equal((await find(edge.page))[0].title, 'Mac reply')
    const settled = await edge.worker.evaluate(() => globalThis.file.sha)
    await edge.context.close()
    const reopened = await open('EdgeReopen', upgrade)
    await reopened.fetchRemote()
    assert.equal(await reopened.worker.evaluate(() => globalThis.file.sha), settled)
    assert.equal((await find(reopened.page)).length, 1)
    assert.equal((await find(reopened.page))[0].title, 'Mac reply')
    assert.ok((await native(reopened.page)).includes('file:///local-only.txt'))
    console.log(
      'PASS · 0.2.0 upgrade after failed preview, backups retained, 0 removals, two-way sync with 0.2.0, restart/no-op, skipped URL preserved',
    )
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
    await rm(dir, { recursive: true, force: true })
  }
}
