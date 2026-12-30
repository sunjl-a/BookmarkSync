import { chromium } from 'playwright'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const browser = await chromium.launch({ channel: 'chromium', headless: true })
try {
  const page = await browser.newPage()
  const requests = []
  await page.route(/^https?:/, (r) => {
    requests.push(r.request().url())
    return r.abort()
  })
  await page.goto(pathToFileURL(process.argv[2] ?? 'tools/compare.html').href)
  const format = (contents) => '<!DOCTYPE NETSCAPE-Bookmark-file-1>\r\n<DL><p>\n' + contents + '\n</DL><p>\n'
  const bookmark =
    '<DT><A HREF="https://example.org/?a=1&amp;b=2" ICON="data:image/png;base64,AAA">书签 &amp; Test</A>\n'
  const folder = (name, contents) => '<DT><H3>' + name + '</H3>\n<DL><p>\n' + contents + '</DL><p>\n'
  const source = (n) =>
    format(folder('收藏夹栏', folder('工作', bookmark.repeat(n)) + folder('空文件夹', '')))
  if (process.argv[2]) {
    for (const [data, expected] of [
      [source(3), '书签 3'],
      [source(2).trim().slice(0, -3), '书签 2'],
      ['invalid', '未能识别备份'],
    ]) {
      await page
        .locator('#before')
        .setInputFiles({ name: 'before.html', mimeType: 'text/html', buffer: Buffer.from(data) })
      await page.locator('#count').filter({ hasText: expected }).waitFor({ timeout: 3000 })
    }
    assert.ok(await page.locator('#compare').isDisabled())
    console.log('PASS · single-file preflight, optional trailing paragraph, invalid backup')
  }
  const compare = async (left, right) => {
    for (const [id, html] of [
      ['before', left],
      ['after', right],
    ]) {
      await page
        .locator('#' + id)
        .setInputFiles({ name: id + '.html', mimeType: 'text/html', buffer: Buffer.from(html) })
    }
    await page.locator('#compare').click()
    await page.waitForFunction(() => document.querySelector('#report').textContent.length > 0)
    return page.locator('#report').innerText()
  }
  assert.match(
    await compare(source(2), source(3)),
    /原有条目全部匹配。\s*书签\s+2 → 3\s+未匹配 0\s+新增 1\s+文件夹\s+3 → 3/,
  )
  assert.match(await compare(source(2), source(1)), /未匹配 1/)
  assert.match(await compare(source(2), source(2).replace('工作', '移动')), /未匹配 2/)
  assert.match(await compare(source(2), source(2).replace('b=2', 'b=3')), /未匹配 1/)
  assert.match(await compare(source(2), source(2)), /完全一致/)
  assert.match(await compare(source(2), source(2).slice(0, -10)), /不完整/)
  assert.match(await compare(source(2), 'invalid'), /请选择/)
  await compare(source(2), source(3).replace('<DT>', '<img src="https://example.net/tracker"><DT>'))
  assert.deepEqual(requests, [])
  console.log(
    'PASS · offline HTML comparison, duplicate count, nested folders, moved folder, changed URL, equal files, invalid/truncated data, no remote loads',
  )
} finally {
  await browser.close()
}
