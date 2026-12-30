import assert from 'node:assert/strict'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

// Simulate Chrome's account roots while keeping extension storage, reload,
// UI and the service worker in a real isolated Chromium profile.
export async function simulateMobile(worker, visible) {
  await worker.evaluate((show) => {
    globalThis.showMobile = show
    chrome.bookmarks.getTree = async () => {
      const folder = (id, folderType, size) => ({
        id,
        folderType,
        syncing: true,
        title: folderType,
        parentId: '0',
        children: Array.from({ length: size }, (_, i) => ({
          id: id + '00' + i,
          parentId: id,
          title: folderType + '-' + i,
          url: 'https://mobile.example/' + id + '/' + i,
        })),
      })
      const roots = [folder('1', 'bookmarks-bar', globalThis.showMobile ? 205 : 201), folder('2', 'other', 0)]
      if (globalThis.showMobile) roots.push(folder('3', 'mobile', 1))
      return [{ id: '0', children: roots }]
    }
    for (const op of ['create', 'move', 'remove', 'update'])
      chrome.bookmarks[op] = async () => {
        throw Error('unexpected native write')
      }
  }, visible)
}

export async function mobileUpgrade(session, previous, current) {
  const dir = await mkdtemp(resolve(tmpdir(), 'BookmarkSync-mobile-'))
  const opts = { ext: resolve(dir, 'ext'), profile: resolve(dir, 'profile'), roots: 'mobileVisible' }
  let active
  try {
    await cp(previous, opts.ext, { recursive: true })
    active = await session('MobileInitial', false, opts)
    await active.first()
    const original = await active.check()
    assert.equal(original.workerVersion, '0.2.5')
    const url = active.page.url()
    const sha = await active.worker.evaluate(() => globalThis.file.sha)
    await active.worker.evaluate(() => {
      globalThis.showMobile = false
    })
    await assert.rejects(active.rpc({ op: 'sync', options: {} }), /书签根发生变化/)
    await active.page.reload()
    await active.page.getByText('读取失败', { exact: true }).waitFor()
    await active.context.close()
    await cp(current, opts.ext, { recursive: true })
    active = await session('MobileUpdated', false, { ...opts, roots: 'mobileHidden' })
    const updated = await active.check()
    assert.equal(active.page.url(), url)
    assert.ok(updated.authorized && updated.unlocked && updated.hasState)
    assert.equal(updated.workerVersion, '0.2.7')
    assert.deepEqual(updated.config, original.config)
    assert.deepEqual(updated.settings, original.settings)
    assert.equal(Object.keys(updated.tree).length, 201)
    await active.button('预览同步').click()
    await active.page.getByText('云端 · mobile-0', { exact: true }).waitFor()
    const preview = (await active.check()).preview
    assert.equal(preview.changes.remove, 5)
    assert.equal(preview.local.remove + preview.local.add, 0)
    await active.button('取消预览').click()
    await active.page.reload()
    await active.button('预览同步').click()
    await active.button('确认合并书签').waitFor()
    assert.equal(await active.worker.evaluate(() => globalThis.file.sha), sha)
    await active.button('确认合并书签').click()
    await active.button('确认合并书签').waitFor({ state: 'hidden' })
    await active.button('立即同步').waitFor()
    const committed = await active.check()
    assert.equal(committed.preview, undefined)
    assert.equal(committed.mobileReview, undefined)
    assert.notEqual(await active.worker.evaluate(() => globalThis.file.sha), sha)
    assert.deepEqual((await active.check()).tree, updated.tree)
    console.log(
      'PASS · 0.2.5 mobile root hidden → 0.2.7, 201 retained, 5 pending until confirmed, config and ID unchanged',
    )
  } finally {
    await active?.context.close()
    await rm(dir, { recursive: true, force: true })
  }
}
