import { prepareChange, commitChange } from '../packages/sync/credentials'
import 'fake-indexeddb/auto'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { read, write, remember, currentKey } from '../packages/storage'
import {
  connect,
  confirmInitial,
  retryInitial,
  settings,
  sync,
  backupLocal,
  type Preview,
  type State,
  type Backup,
} from '../packages/sync/engine'
import {
  unlock,
  unpackBackup,
  unpack,
  pack,
  parse,
  bytes,
  encode,
  b64,
  type Envelope,
} from '../packages/crypto'
import { Github, begin, poll } from '../packages/github'
import { uid, type Tree } from '../packages/core/model'
import { scan } from '../packages/adapters/bookmarks'

const config = { client: 'clientid', repo: 'test/fixture' }
const secret = 'local-only-secret'
const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status })
const tree: Tree = {
  work: { id: 'work', parent: 'bar', title: '公司', pos: 0 },
  otherfolder: { id: 'otherfolder', parent: 'bar', title: '私有', pos: 1 },
  a: { id: 'a', parent: 'work', pos: 0, url: 'https://test.example/', title: 'A' },
  b: { id: 'b', parent: 'bar', pos: 2, url: 'https://other.example/', title: 'B' },
}
let sha: string | undefined,
  content: string | undefined,
  puts = 0,
  failOnce = 0,
  drop = false,
  large = false
let metadata = { private: true, id: 24, archived: false }
const transport = async (url: string, init: RequestInit) => {
  if (url.endsWith('device/code'))
    return json({ user_code: 'CODE', device_code: 'fake', expires_in: 60, interval: 0.001 })
  if (url.endsWith('oauth/access_token'))
    return json({ access_token: 'fake-new', expires_in: 3600, refresh_token: 'refresh' })
  if (url.endsWith('/test/fixture')) return json(metadata)
  if (url.includes('/git/blobs/')) return json({ encoding: 'base64', sha, content })
  if (!url.endsWith('/contents/data/vault.bin')) throw Error('unexpected URL')
  if (init.method === 'PUT') {
    if (failOnce) {
      const code = failOnce
      failOnce = 0
      return json({}, code)
    }
    const data = JSON.parse(String(init.body))
    if (data.sha !== sha) return json({}, 409)
    sha = uid()
    content = data.content
    puts++
    if (drop) {
      drop = false
      throw Error('模拟提交成功后断网')
    }
    return json({ content: { sha } }, 201)
  }
  if (!content) return json({}, 404)
  if (large) return json({ sha, type: 'file', content: '', encoding: 'none' })
  return json({ sha, type: 'file', content })
}
beforeEach(async () => {
  vi.stubGlobal('chrome', { storage: {}, bookmarks: undefined })
  vi.stubGlobal('fetch', vi.fn(transport))
  sha = undefined
  content = undefined
  puts = 0
  failOnce = 0
  drop = false
  large = false
  metadata = { private: true, id: 24, archived: false }
  for (const k of [
    'pendingChange',
    'state',
    'token',
    'repoId',
    'setup',
    'rules',
    'draft',
    'journal',
    'preview',
    'library',
    'backups',
    'binding',
    'issue',
    'unlock',
    'retry',
    'lastCheck',
  ])
    await write(k, undefined)
  await remember()
  await write('cfg', config)
  await write('token', { token: 'fixture' })
  await write('settings', { ...(await settings()), paused: false, library: true })
  await write('library', tree)
})
afterEach(() => vi.unstubAllGlobals())
const preview = async () => (await read<Preview>('preview'))!
const state = async () => (await read<State>('state'))!
async function first() {
  const code = await connect(secret, false, true, true)
  await confirmInitial(code)
  await sync()
  expect(puts).toBe(0)
  await sync({ approve: (await preview()).hash })
  expect(puts).toBe(1)
  return code
}
async function getVault() {
  const file: Envelope = parse(bytes(content!))
  return unpack(file, (await currentKey())!)
}
async function changeCloud() {
  const file: Envelope = parse(bytes(content!))
  const v = await getVault()
  v.rev++
  v.writeId = uid()
  v.tree.b.title = 'cloud'
  content = b64(encode(await pack(file.head, (await currentKey())!, v)))
  sha = uid()
}
it('T01 T03 T04 首次接入允许多项排除，确认前不上传任何内容', async () => {
  await confirmInitial(await connect(secret, false, true, true))
  await sync({ decision: { kind: 'exclude', id: 'work', global: true } })
  await sync({ decision: { kind: 'exclude', id: 'otherfolder', global: false } })
  await sync()
  expect(puts).toBe(0)
  await sync({ approve: (await preview()).hash })
  expect(Object.keys((await getVault()).tree)).toEqual(['b'])
  expect((await state()).rules).toHaveLength(1)
  expect(Object.keys((await read<Tree>('library'))!)).toHaveLength(4)
})
it('T08 预览后云端版本变化，旧确认失效', async () => {
  await first()
  await sync({ mode: 'push' })
  const prior = await preview()
  await changeCloud()
  await expect(sync({ mode: 'push', approve: prior.hash })).rejects.toThrow('变化')
  expect(puts).toBe(1)
  expect((await preview()).hash).not.toEqual(prior.hash)
})
it('T09 自动接收新版前备份离线数据，备份可解密', async () => {
  await first()
  const v = await getVault(),
    key = (await currentKey())!
  v.generation++
  v.rev++
  v.writeId = uid()
  content = b64(encode(await pack(parse(bytes(content!)).head, key, v)))
  sha = uid()
  await write('library', { ...tree, c: { ...tree.b, id: 'c', title: 'offline', pos: 3 } })
  await sync({ automatic: true })
  const local = await read<Tree>('library')
  expect(local?.c).toBeUndefined()
  const backup = (await read<Backup[]>('backups'))![0]
  expect((await unpack(backup.data, key)).tree.c.title).toBe('offline')
  expect(puts).toBe(1)
})
it('T11 书签根消失暂停，不触发删除', async () => {
  let root = [
    { id: '1', title: '书签栏', children: [] },
    { id: '2', title: '其他', children: [] },
  ]
  vi.stubGlobal('chrome', {
    bookmarks: {
      getTree: async () => [{ children: root }],
      create: vi.fn(),
      get: vi.fn(),
      getChildren: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
      update: vi.fn(),
    },
  })
  await scan(false)
  root = root.slice(1)
  await expect(scan(false)).rejects.toThrow('书签根')
})
it('T12 409 重读后再写，连续无变化不反复提交', async () => {
  await first()
  failOnce = 409
  await write('library', { ...tree, b: { ...tree.b, title: 'local' } })
  await sync()
  for (let i = 0; i < 3; i++) await sync()
  expect(puts).toBe(2)
  expect((await getVault()).tree.b.title).toBe('local')
})
it('T13 首次设备授权、刷新凭据、撤销后拒绝访问', async () => {
  expect(await begin(config)).toEqual('CODE')
  await new Promise((resolve) => setTimeout(resolve, 4))
  expect(await poll(config)).toBe(true)
  await write('token', { token: 'old', expires: 1, refresh: 'refresh' })
  await new Github(config).verify()
  expect((await read<{ token: string }>('token'))?.token).toBe('fake-new')
  await write('token', undefined)
  await expect(new Github(config).verify()).rejects.toThrow(/登录/)
})
it.each([401, 403, 404, 429, 500])('T13 HTTP %i 不会初始化新库或清空数据', async (code) => {
  await first()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => json({}, code)),
  )
  await expect(sync()).rejects.toThrow()
  expect(puts).toBe(1)
  expect(await read('library')).toEqual(tree)
})
it('T13 拒绝公开仓库、仓库 ID 替换', async () => {
  metadata.private = false
  await expect(connect(secret, false, true, true)).rejects.toThrow('私有')
  metadata.private = true
  await first()
  metadata.id = 25
  await expect(sync()).rejects.toThrow('身份')
})
it('T14 写成功后响应丢失，不重复上传', async () => {
  await first()
  drop = true
  await write('library', { ...tree, b: { ...tree.b, title: 'changed' } })
  await expect(sync()).rejects.toThrow(/网络/)
  expect(await read('journal')).toBeTruthy()
  await sync()
  expect(puts).toBe(2)
  expect(await read('journal')).toBeUndefined()
  expect((await state()).base.tree.b.title).toBe('changed')
})
it('T15 新建后在首次提交前中途锁定，恢复码可用', async () => {
  const code = await connect(secret, false, false, true)
  await remember()
  await connect(code, true, false, false)
  expect(await currentKey()).toBeTruthy()
})
it('T16 暂停时不自动上传，手动允许同步', async () => {
  await first()
  await write('settings', { ...(await settings()), paused: true })
  await write('library', { ...tree, b: { ...tree.b, title: 'changed' } })
  await sync({ automatic: true })
  expect(puts).toBe(1)
  await sync()
  expect(puts).toBe(2)
  await write('settings', { ...(await settings()), paused: false })
})
it('T17 大文件通过固定 blob 版本读取', async () => {
  await first()
  large = true
  expect((await new Github(config).get()).sha).toBe(sha)
})
it('T18 独立备份恢复预览不碰云端', async () => {
  await first()
  await backupLocal()
  await write('library', { ...tree, b: { ...tree.b, title: 'later' } })
  await sync()
  const backup = (await read<Backup[]>('backups'))![0]
  await sync({ mode: 'push', imported: backup.data })
  expect(puts).toBe(2)
  expect((await preview()).local.edit).toBeGreaterThan(0)
  await sync({ mode: 'push', imported: backup.data, approve: (await preview()).hash })
  expect((await getVault()).tree.b.title).toBe('B')
})

it('T15 会话解锁不在本地保存书签库密钥，记住后锁定清除密钥', async () => {
  const store: Record<string, string> = {}
  vi.stubGlobal('chrome', {
    storage: {
      session: {
        get: async () => store,
        set: async (x: object) => Object.assign(store, x),
        remove: async (k: string) => {
          delete store[k]
        },
      },
    },
  })
  await remember('session-only')
  expect(await currentKey()).toBe('session-only')
  expect(await read('unlock')).toBeUndefined()
  delete store.sessionKey
  expect(await currentKey()).toBeUndefined()
  await remember('trusted', true)
  expect(await currentKey()).toBe('trusted')
  await remember()
  expect(await currentKey()).toBeUndefined()
})
it('T18 刷新后遗失备份选择，禁止降级为普通覆盖', async () => {
  await first()
  await sync({ mode: 'push', backup: (await read<Backup[]>('backups'))![0].at })
  await expect(sync({ mode: 'push', approve: (await preview()).hash })).rejects.toThrow('重新选择备份')
  expect(puts).toBe(1)
})
it('T11 原生网址由正常变为受限时暂停', async () => {
  const child = { id: '9', title: 'x', url: 'https://example.com/' }
  const roots = [
    { id: '1', children: [child] },
    { id: '2', children: [] },
  ]
  vi.stubGlobal('chrome', {
    bookmarks: {
      getTree: async () => [{ children: roots }],
      create: vi.fn(),
      get: vi.fn(),
      getChildren: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
      update: vi.fn(),
    },
  })
  await scan(false)
  child.url = 'file:///tmp/local-only'
  await expect(scan(false)).rejects.toThrow('已暂停')
})
it('T08 写本地备份时空间不足，停止云端覆盖', async () => {
  await first()
  await sync({ mode: 'push' })
  const prior = await preview()
  const put = IDBObjectStore.prototype.put
  const block = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ) {
    if (key === 'backups') throw Error('空间不足')
    return put.call(this, value, key)
  })
  try {
    await expect(sync({ mode: 'push', approve: prior.hash })).rejects.toThrow('空间不足')
  } finally {
    block.mockRestore()
  }
  expect(puts).toBe(1)
  expect(await read('library')).toEqual(tree)
  expect(await read('journal')).toBeUndefined()
})
it('T05 预览后发生的本地编辑使旧撤销失效', async () => {
  await first()
  await write('library', {})
  await sync()
  expect((await preview()).danger).toBe(true)
  await write('library', { b: { ...tree.b, pos: 0, title: 'new' } })
  await expect(sync({ decision: { kind: 'undo' } })).rejects.toThrow('数据已变化')
  expect(puts).toBe(1)
  expect((await read<Tree>('library'))?.b.title).toBe('new')
})
it('T14 中断期间云端另有新提交，不自动回放旧写入', async () => {
  await first()
  const last = await state()
  await write('journal', {
    step: 'applying',
    before: tree,
    target: {},
    refs: {},
    state: last,
    expected: last.base.writeId,
  })
  await changeCloud()
  await expect(sync()).rejects.toThrow('中断期间')
  expect(await read('library')).toEqual(tree)
})
it('T11 区分账号与本机根，忽略托管根并拦截账号切换', async () => {
  const roots = [
    { id: '1', folderType: 'bookmarks-bar', syncing: false, children: [] },
    { id: '2', folderType: 'other', syncing: false, children: [] },
    { id: '20', folderType: 'bookmarks-bar', syncing: true, children: [{ id: '33', title: 'cloud' }] },
    { id: '30', folderType: 'managed', children: [{ id: '34', title: 'managed' }] },
  ]
  vi.stubGlobal('chrome', {
    bookmarks: {
      getTree: async () => [{ children: roots }],
      create: vi.fn(),
      get: vi.fn(),
      getChildren: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
      update: vi.fn(),
    },
  })
  const result = await scan(false)
  expect(Object.values(result.tree).map((n) => n.parent)).toEqual(['barAccount'])
  roots.splice(2, 1)
  await expect(scan(false)).rejects.toThrow('根发生变化')
})
it('T13 限流期间不重复发请求', async () => {
  await first()
  const hit = vi.fn(async () => new Response('', { status: 429, headers: { 'retry-after': '60' } }))
  vi.stubGlobal('fetch', hit)
  await expect(sync()).rejects.toThrow('限流')
  await expect(sync()).rejects.toThrow('请求受限')
  expect(hit).toHaveBeenCalledTimes(1)
})

it('新库保存校验不可跳过，重开后可凭密码重新生成', async () => {
  const old = await connect(secret, false, false, true)
  await remember()
  await connect(secret, false, false, false)
  await expect(sync()).rejects.toThrow('保存并验证')
  await expect(confirmInitial('bad')).rejects.toThrow()
  await expect(retryInitial('invalid')).rejects.toThrow()
  const fresh = await retryInitial(secret)
  await expect(confirmInitial(old)).rejects.toThrow()
  await confirmInitial(fresh)
  await sync()
  expect(await preview()).toBeTruthy()
  expect(puts).toBe(0)
})
it('凭据变更验证当前密码、候选码、期限与云端版本，失败不写入', async () => {
  const old = await first()
  const original = content
  await expect(prepareChange('incorrect')).rejects.toThrow()
  await expect(prepareChange(secret, 'short')).rejects.toThrow()
  await expect(prepareChange(secret, secret)).rejects.toThrow()
  const code = await prepareChange(secret)
  await expect(commitChange(old)).rejects.toThrow('不匹配')
  const staged = await read<object>('pendingChange')
  expect(JSON.stringify(staged)).not.toContain(code)
  await write('pendingChange', { ...staged, expires: 0 })
  await expect(commitChange(code)).rejects.toThrow('过期')
  await write('pendingChange', undefined)
  await expect(commitChange(code)).rejects.toThrow()
  await write('pendingChange', staged)
  failOnce = 409
  await expect(commitChange(code)).rejects.toThrow()
  expect(content).toBe(original)
  await changeCloud()
  await expect(commitChange(code)).rejects.toThrow('云端已更新')
  expect(puts).toBe(1)
}, 15000)
it('兼容旧版，连续更换恢复码和密码，保留设置、本地树和旧备份，提交丢响应可核验', async () => {
  const old = await first(),
    before = await state(),
    original = await getVault(),
    preferences = await settings()
  await write('setup', { head: before.file.env.head })
  const key = (await currentKey())!
  const code = await prepareChange(secret)
  expect(puts).toBe(1)
  drop = true
  await commitChange(code)
  const current = (await state()).file.env
  const newKey = (await currentKey())!
  expect(newKey).not.toEqual(key)
  expect(await unlock(current.head, secret)).toEqual(newKey)
  expect(await unlock(current.head, code, true)).toEqual(newKey)
  await expect(unlock(current.head, old, true)).rejects.toThrow()
  await expect(unpack(current, key)).rejects.toThrow()
  expect(await getVault()).toEqual({ ...original, rev: original.rev + 1, writeId: expect.any(String) })
  expect(await read('unlock')).toBeTruthy()
  expect(await read('pendingChange')).toBeUndefined()
  const backup = (await read<Backup[]>('backups'))![0].data
  await remember(newKey, false)
  const changed = 'next-password-test'
  const nextCode = await prepareChange(secret, changed)
  await commitChange(nextCode)
  const final = (await state()).file.env.head
  const finalKey = (await currentKey())!
  expect(await read('unlock')).toBeUndefined()
  expect(await unlock(final, changed)).toBe(finalKey)
  expect(await unlock(final, nextCode, true)).toBe(finalKey)
  await expect(unlock(final, secret)).rejects.toThrow()
  await expect(unlock(final, code, true)).rejects.toThrow()
  expect(await unpackBackup(backup, final, finalKey)).toEqual(original)
  expect(await read('cfg')).toEqual(config)
  expect(await settings()).toEqual(preferences)
  expect(await read('library')).toEqual(tree)
  expect(puts).toBe(3)
  await sync({ mode: 'push', imported: backup })
  expect(await preview()).toBeTruthy()
  expect(puts).toBe(3)
}, 15000)
it('旧设备遇到换码后锁定，原密码可重新解锁并同步', async () => {
  await first()
  const prior = await state(),
    key = await currentKey()
  await commitChange(await prepareChange(secret))
  await write('state', prior)
  await write('setup', { head: prior.file.env.head })
  await remember(key, true)
  await expect(sync()).rejects.toThrow('重新解锁')
  expect(await currentKey()).toBeUndefined()
  await connect(secret, false, true, false)
  await sync()
  expect(puts).toBe(2)
  expect((await state()).base.tree).toEqual(prior.base.tree)
})

it('提交后无法回读时锁定，重连可用新码核对且不重复写入', async () => {
  await first()
  const code = await prepareChange(secret)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (puts === 2 && url.endsWith('/contents/data/vault.bin')) throw Error('模拟回读中断')
      return transport(url, init)
    }),
  )
  await expect(commitChange(code)).rejects.toThrow('提交结果待核对')
  expect(await currentKey()).toBeUndefined()
  expect(await read('library')).toEqual(tree)
  vi.stubGlobal('fetch', vi.fn(transport))
  await connect(code, true, true, false)
  await sync()
  expect(puts).toBe(2)
  expect((await state()).file.sha).toBe(sha)
  expect(await getVault()).toEqual((await state()).base)
})
it('保留待同步的本地修改，换码过程不把设备上的新数据覆盖到云端', async () => {
  await first()
  const code = await prepareChange(secret)
  const local = structuredClone(tree)
  local.a.title = '稍后同步'
  await write('library', local)
  await write('dirty', true)
  await commitChange(code)
  expect((await getVault()).tree.a.title).toBe(tree.a.title)
  expect(await read('dirty')).toBe(true)
  expect(await read('library')).toEqual(local)
  await sync()
  expect((await getVault()).tree.a.title).toBe('稍后同步')
})

function edgeFixture() {
  type Node = {
    id: string
    title: string
    parentId: string
    children?: Node[]
    url?: string
    folderType?: string
  }
  const bar: Node = {
    id: '1',
    parentId: '0',
    title: '收藏夹栏',
    folderType: 'bookmarks-bar',
    children: [{ id: '5', parentId: '1', title: 'Edge', url: 'https://edge.example/' }],
  }
  const existing: Node = { id: '7', parentId: '2', title: 'BookmarkSync · 移动书签', children: [] }
  const other: Node = {
    id: '2',
    parentId: '0',
    title: '其他收藏夹',
    folderType: 'other',
    children: [existing, { id: '8', parentId: '2', title: 'local', url: 'edge://settings/' }],
  }
  const roots = [bar, other]
  const nodes = new Map<string, Node>()
  for (const r of roots) {
    nodes.set(r.id, r)
    for (const n of r.children!) nodes.set(n.id, n)
  }
  const create = vi.fn(
    async ({ parentId, title, url }: { parentId: string; title: string; url?: string }) => {
      const id = uid(),
        n = { id, parentId, title, ...(url ? { url } : { children: [] }) }
      nodes.get(parentId)!.children!.push(n)
      nodes.set(id, n)
      return n
    },
  )
  const reject = async () => {
    throw Error('unexpected destructive operation')
  }
  vi.stubGlobal('chrome', {
    storage: {},
    bookmarks: {
      getTree: async () => [{ children: structuredClone(roots) }],
      getChildren: async (id: string) => nodes.get(id)!.children,
      get: async (id: string) => [nodes.get(id)],
      create,
      move: reject,
      remove: reject,
      update: vi.fn(async (id: string, change: Partial<Node>) => Object.assign(nodes.get(id)!, change)),
    },
  })
  return { bar, other, existing, create, roots }
}
async function edgeJoin(root = 'mobile') {
  await write('library', {
    mobileOnly: { id: 'mobileOnly', title: 'from Mac', url: 'https://mobile.example/', parent: root, pos: 0 },
  })
  const recovery = await first()
  for (const k of ['setup', 'state', 'binding', 'backups']) await write(k, undefined)
  await remember()
  await write('settings', { ...(await settings()), library: false })
  const fixture = edgeFixture()
  await connect(recovery, true, true, false)
  await backupLocal()
  await sync()
  return fixture
}
it('Edge 没有移动根时先预览，确认前不创建目录、不写云端', async () => {
  const { create } = await edgeJoin()
  expect((await preview()).local).toMatchObject({ add: 1, remove: 0 })
  expect((await preview()).changes).toMatchObject({ add: 1, remove: 0 })
  expect(create).not.toHaveBeenCalled()
  expect(puts).toBe(1)
})
it('Edge 映射与同名用户文件夹隔离，往返修改保留云端目录，不支持的本地网址不变', async () => {
  const { bar, other, existing, create } = await edgeJoin()
  const before = structuredClone(other)
  const title = 'BookmarkSync · 移动书签 (2)'
  expect((await preview()).folders).toEqual([{ root: 'mobile', title }])
  await sync({ approve: (await preview()).hash })
  expect(create).toHaveBeenCalledTimes(2)
  expect(other.children!.slice(0, 2)).toEqual(before.children)
  expect(existing.children).toEqual([])
  expect(bar.children![0].title).toBe('Edge')
  const folder = other.children![2],
    item = folder.children![0]
  expect(folder.title).toBe(title)
  expect(item.title).toBe('from Mac')
  expect((await scan(false)).skipped).toBe(1)
  expect((await getVault()).tree.mobileOnly.parent).toBe('mobile')
  expect(Object.values((await getVault()).tree).some((n) => n.title === title)).toBe(false)
  const writes = puts
  await sync()
  expect(puts).toBe(writes)
  expect(create).toHaveBeenCalledTimes(2)
  item.title = 'from Edge'
  await sync()
  const v = await getVault()
  expect(v.tree.mobileOnly).toMatchObject({ title: 'from Edge', parent: 'mobile' })
  v.tree.mobileOnly.title = 'Mac reply'
  v.rev++
  v.writeId = uid()
  content = b64(encode(await pack((await state()).file.env.head, (await currentKey())!, v)))
  sha = uid()
  await sync()
  expect(item.title).toBe('Mac reply')
  expect(puts).toBe(writes + 1)
  expect(other.children!.slice(0, 2)).toEqual(before.children)
})
it.each(['barAccount', 'otherAccount', 'mobileAccount'])(
  '独立承接额外根 %s 并拦截映射目录丢失',
  async (root) => {
    const { other } = await edgeJoin(root)
    await sync({ approve: (await preview()).hash })
    expect((await scan(false)).tree.mobileOnly.parent).toBe(root)
    const writes = puts
    const folder = other.children!.pop()!
    await expect(sync()).rejects.toThrow('映射文件夹')
    expect(puts).toBe(writes)
    other.children!.push({ ...folder, id: 'recreated' })
    await expect(sync()).rejects.toThrow('映射文件夹')
    expect(puts).toBe(writes)
  },
)
it('确认前 Edge 新增书签使预览失效，不创建目录也不提交', async () => {
  const { bar, create } = await edgeJoin()
  const prior = await preview()
  bar.children!.push({ id: '13', title: 'offline', parentId: '1', url: 'https://late.example/' })
  await expect(sync({ approve: prior.hash })).rejects.toThrow('变化')
  expect(puts).toBe(1)
  expect(create).not.toHaveBeenCalled()
})
it.each([false, true])('已接入后首次出现缺失根必须预览，整库覆盖 %s', async (replacement) => {
  const { create } = await edgeJoin('bar')
  await sync({ approve: (await preview()).hash })
  const writes = puts
  create.mockClear()
  const v = await getVault()
  v.tree.later = {
    id: 'later',
    parent: 'mobile',
    title: 'late mobile',
    pos: 0,
    url: 'https://later.example/',
  }
  v.rev++
  if (replacement) v.generation++
  v.writeId = uid()
  content = b64(encode(await pack((await state()).file.env.head, (await currentKey())!, v)))
  sha = uid()
  await sync({ automatic: true })
  const p = await preview()
  expect(p.mode).toBe(replacement ? 'pull' : 'merge')
  expect(p.folders?.[0].root).toBe('mobile')
  expect(create).not.toHaveBeenCalled()
  expect(puts).toBe(writes)
  await sync({ mode: p.mode, approve: p.hash })
  expect((await scan(false)).tree.later.parent).toBe('mobile')
  expect(puts).toBe(writes)
})

function fixture360() {
  const ctx = edgeFixture()
  const { bar, other } = ctx
  delete bar.folderType
  delete other.folderType
  other.id = '46'
  other.children = []
  bar.children![0].title = '360'
  return ctx
}
async function prepare360() {
  await write('library', {
    otherOnly: { id: 'otherOnly', parent: 'other', pos: 0, title: '云端收藏', url: 'https://other.example/' },
    mobileOnly: {
      id: 'mobileOnly',
      parent: 'mobile',
      pos: 0,
      title: '手机收藏',
      url: 'https://mobile.example/',
    },
  })
  const recovery = await first()
  for (const k of ['setup', 'state', 'binding', 'backups']) await write(k, undefined)
  await remember()
  await write('settings', { ...(await settings()), library: false })
  const ctx = fixture360()
  await connect(recovery, true, true, false)
  return ctx
}
it('按目录结构识别无类型的空辅助根，不依赖品牌或固定编号', async () => {
  const { other } = fixture360()
  other.id = '173'
  const source = await scan(false)
  expect(source.binding?.roots).toEqual({ bar: '1' })
  expect(Object.values(source.tree)).toHaveLength(1)
  other.id = '46'
  await expect(scan(false)).rejects.toThrow('根发生变化')
})
async function joinedBar() {
  const fixture = await prepare360()
  await sync()
  await sync({ approve: (await preview()).hash })
  return fixture
}
function exposeRootTypes({ bar, other }: ReturnType<typeof fixture360>) {
  Object.assign(bar, { folderType: 'bookmarks-bar', syncing: false })
  Object.assign(other, { folderType: 'other', syncing: false })
}
it('重启后同一对根补充类型和本机标记，沿用收藏栏内映射，无需改写云端', async () => {
  const ctx = await joinedBar()
  const { bar, other, create } = ctx
  const before = await scan(false)
  const original = structuredClone(bar.children)
  const writes = puts
  create.mockClear()
  exposeRootTypes(ctx)
  await sync({ automatic: true })
  const after = await scan(false)
  expect(after.tree).toEqual(before.tree)
  expect(after.binding?.barOnly).toBe(true)
  expect(after.binding?.roots).toEqual(before.binding?.roots)
  expect(after.binding?.bridges).toEqual(before.binding?.bridges)
  expect(after.binding?.ids).toEqual(before.binding?.ids)
  expect(JSON.parse(after.binding!.signature)).toEqual([
    ['1', false, 'bookmarks-bar'],
    ['46', false, 'other'],
  ])
  for (const root of ctx.roots) {
    delete root.folderType
    Reflect.deleteProperty(root, 'syncing')
  }
  await sync({ automatic: true })
  expect((await scan(false)).binding).toEqual(before.binding)
  expect(puts).toBe(writes)
  expect(bar.children).toEqual(original)
  expect(other.children).toEqual([])
  expect(create).not.toHaveBeenCalled()
})
it.each([
  '删除',
  '新增',
  '改名',
  '重编号',
  '映射变化',
  '有内容',
  '账号',
  '预览',
  '写入中断',
  '根编号',
  '受管',
  '缺少子项',
  '部分字段',
  '额外根',
  '错误类型',
])('补充根元数据同时发生%s，拒绝更新绑定，不传输本地变化', async (change) => {
  const ctx = await joinedBar()
  const { bar, other, create } = ctx
  const saved = await read('binding')
  const writes = puts
  create.mockClear()
  exposeRootTypes(ctx)
  const row = bar.children!
  if (change === '删除') row.shift()
  if (change === '新增') row.push({ ...row[0], id: '123' })
  if (change === '改名') row[0].title += '2'
  if (change === '重编号') row[0].id = '445'
  if (change === '映射变化') row[1].title = 'changed'
  if (change === '有内容') other.children!.push({ ...row[0], id: '123', parentId: other.id })
  if (change === '账号') Object.assign(bar, { syncing: true })
  if (change === '预览') await write('preview', { mode: 'merge' })
  if (change === '写入中断') await write('journal', { step: 'applying' })
  if (change === '根编号') other.id = '352'
  if (change === '受管') Object.assign(other, { unmodifiable: 'managed' })
  if (change === '缺少子项') delete other.children
  if (change === '部分字段') delete other.folderType
  if (change === '额外根') ctx.roots.push({ ...other, id: '99' })
  if (change === '错误类型') other.folderType = 'mobile'
  await expect(scan(false)).rejects.toThrow()
  if (change !== '预览') await expect(sync({ automatic: true })).rejects.toThrow()
  expect(await read('binding')).toEqual(saved)
  expect(puts).toBe(writes)
  expect(create).not.toHaveBeenCalled()
})
it('首次读取即有类型的根仍按正常目录处理，其他收藏夹有内容也可读取', async () => {
  const ctx = fixture360()
  exposeRootTypes(ctx)
  ctx.other.children!.push({ id: '340', parentId: '46', title: 'other', children: [] })
  const src = await scan(false)
  expect(src.binding?.barOnly).toBeFalsy()
  expect(src.binding?.roots).toEqual({ bar: '1', other: '46' })
  expect(Object.values(src.tree).map((item) => item.parent)).toEqual(['bar', 'other'])
})
it.each(['有内容', '缺少子项字段', '受管', '额外根', '未知类型', '账号根', '网址节点'])(
  '不猜测有风险的根目录含义：%s',
  async (kind) => {
    const { roots, other, create } = fixture360()
    if (kind === '有内容') other.children!.push({ id: '77', parentId: '46', title: '空文件夹', children: [] })
    if (kind === '缺少子项字段') delete other.children
    if (kind === '受管') Object.assign(other, { unmodifiable: 'managed' })
    if (kind === '额外根') roots.push({ id: '66', parentId: '0', title: '未知', children: [] })
    if (kind === '未知类型') other.folderType = 'strange'
    if (kind === '账号根') Object.assign(other, { syncing: true })
    if (kind === '网址节点') other.url = 'https://example.org/'
    await expect(scan(false)).rejects.toThrow()
    expect(await read('binding')).toBeUndefined()
    expect(create).not.toHaveBeenCalled()
  },
)
it('预览及确认期间未知根新增内容时不上传、不创建映射', async () => {
  const { other, create } = await prepare360()
  await sync()
  const p = await preview()
  expect(p.changes.remove + p.local.remove).toBe(0)
  expect(p.folders).toEqual([
    { root: 'other', title: 'BookmarkSync · 其他书签', inBar: true },
    { root: 'mobile', title: 'BookmarkSync · 移动书签', inBar: true },
  ])
  other.children!.push({ id: '99', parentId: '46', title: '保留', url: 'https://local.example/' })
  await expect(sync({ approve: p.hash })).rejects.toThrow('有内容')
  expect(create).not.toHaveBeenCalled()
  expect(puts).toBe(1)
})
it('同名避让、映射目录受保护，空根出现新内容后暂停自动同步', async () => {
  const { bar, other, create } = await prepare360()
  bar.children!.push({ id: '9', title: 'BookmarkSync · 其他书签', parentId: '1', children: [] })
  await sync()
  expect((await preview()).folders?.[0].title).toBe('BookmarkSync · 其他书签 (2)')
  await sync({ approve: (await preview()).hash })
  expect(other.children).toEqual([])
  expect(bar.children![1].children).toEqual([])
  expect(create.mock.calls.map(([x]) => x.parentId)).not.toContain('46')
  expect((await scan(false)).tree.otherOnly.parent).toBe('other')
  expect((await scan(false)).tree.mobileOnly.parent).toBe('mobile')
  const writes = puts
  await sync()
  expect(puts).toBe(writes)
  const mapped = bar.children![2],
    name = mapped.title
  mapped.title = 'changed'
  await expect(sync({ automatic: true })).rejects.toThrow('映射文件夹')
  mapped.title = name
  other.children!.push({ id: '300', parentId: '46', title: '新建文件夹', children: [] })
  await expect(sync({ automatic: true })).rejects.toThrow('有内容')
  expect(puts).toBe(writes)
})

async function chromeMobile() {
  await write('settings', { ...(await settings()), library: false })
  const ctx = edgeFixture()
  const { bar, other, roots } = ctx
  other.children = []
  for (const root of roots) Object.assign(root, { syncing: true })
  bar.children = Array.from({ length: 205 }, (_, i) => ({
    id: String(i + 10),
    parentId: '1',
    title: 'bar-' + i,
    url: 'https://bar.example/' + i,
  }))
  const mobile = {
    id: '3',
    parentId: '0',
    title: '移动书签',
    folderType: 'mobile',
    syncing: true,
    children: [{ id: '300', parentId: '3', title: 'mobile-only', url: 'https://mobile.example/' }],
  }
  roots.push(mobile)
  await first()
  roots.pop()
  return { ...ctx, mobile }
}
it('Chrome 隐藏移动根并另删四条，刷新、备份、取消和自动重试均不能代替确认', async () => {
  const { bar, create, roots, mobile } = await chromeMobile()
  bar.children!.splice(-4)
  const tree = structuredClone(roots)
  const src = await scan(false)
  expect(Object.keys(src.tree)).toHaveLength(201)
  expect(src.binding?.mobileReview).toBe('hidden')
  await backupLocal()
  await sync({ automatic: true })
  const p = await preview()
  expect(p).toMatchObject({
    mobileReview: 'hidden',
    danger: false,
    changes: { remove: 5, add: 0 },
    local: { remove: 0, add: 0 },
  })
  expect(p.names).toContain('云端 · mobile-only')
  expect(p.folders).toEqual([])
  await write('preview', undefined)
  await scan(false)
  await sync({ automatic: true })
  expect((await preview()).mobileReview).toBe('hidden')
  expect(puts).toBe(1)
  expect(roots).toEqual(tree)
  await sync({ approve: (await preview()).hash })
  expect(puts).toBe(2)
  expect(roots).toEqual(tree)
  expect(create).not.toHaveBeenCalled()
  expect(Object.keys((await getVault()).tree)).toHaveLength(201)
  expect((await read<Backup[]>('backups'))![0].side).toBe('移动书签变化前云端')
  expect((await scan(false)).binding?.mobileReview).toBeUndefined()
  await sync({ automatic: true })
  expect(await preview()).toBeUndefined()
  expect(puts).toBe(2)
  roots.push({ ...mobile, children: [{ ...mobile.children[0], id: '500' }] })
  await sync({ automatic: true })
  expect((await preview()).mobileReview).toBe('returned')
  expect(puts).toBe(2)
  await sync({ approve: (await preview()).hash })
  expect(puts).toBe(3)
  expect((await scan(false)).binding?.mobileReview).toBeUndefined()
  roots.pop()
  await sync({ automatic: true })
  expect((await preview()).mobileReview).toBe('hidden')
  expect(puts).toBe(3)
})
it('移动根重现时保留原书签标识，旧确认无法删除，换编号继续拦截', async () => {
  const { roots, mobile } = await chromeMobile()
  const before = (await state()).base.tree
  await sync()
  const p = await preview()
  expect(p.changes.remove).toBe(1)
  roots.push({ ...mobile, id: '9' })
  await expect(scan(false)).rejects.toThrow('书签根')
  roots.pop()
  roots.push(mobile)
  await expect(sync({ approve: p.hash })).rejects.toThrow('数据已变化')
  expect((await scan(false)).tree).toEqual(before)
  expect((await preview()).mobileReview).toBe('returned')
  expect(puts).toBe(1)
  await sync({ approve: (await preview()).hash })
  expect(puts).toBe(1)
  expect(await preview()).toBeUndefined()
})
it.each(['账号', '其他根', '主根编号', '额外根', '状态丢失', '无法确认身份', '中断写入', '根缺少子树'])(
  '移动根隐藏同时发生%s，仍拦截且不更新绑定',
  async (kind) => {
    const { roots, bar, other } = await chromeMobile()
    const prior = await read('binding')
    if (kind === '账号') for (const r of roots) Object.assign(r, { syncing: false })
    if (kind === '其他根') roots.pop()
    if (kind === '主根编号') bar.id = '77'
    if (kind === '额外根') roots.push({ ...other, id: '66', folderType: 'managed' })
    if (kind === '状态丢失') await write('state', undefined)
    if (kind === '无法确认身份') bar.children = []
    if (kind === '中断写入') await write('journal', { step: 'sending' })
    if (kind === '根缺少子树') delete other.children
    await expect(scan(false)).rejects.toThrow('书签根')
    expect(await read('binding')).toEqual(prior)
    expect(puts).toBe(1)
  },
)
it('同步删除最后一个移动书签时浏览器隐藏根，写回核对可完成', async () => {
  const { roots, mobile } = await chromeMobile()
  roots.push(mobile)
  const v = await getVault()
  const n = Object.values(v.tree).find((x) => x.parent === 'mobile')!
  delete v.tree[n.id]
  v.deleted[n.id] = Date.now()
  v.rev++
  v.writeId = uid()
  content = b64(encode(await pack((await state()).file.env.head, (await currentKey())!, v)))
  sha = uid()
  chrome.bookmarks.get = vi.fn(async () => mobile.children) as unknown as typeof chrome.bookmarks.get
  chrome.bookmarks.remove = vi.fn(async (id: string) => {
    expect(id).toBe('300')
    roots.pop()
  }) as unknown as typeof chrome.bookmarks.remove
  await sync({ automatic: true })
  expect(await read('journal')).toBeUndefined()
  expect((await scan(false)).binding?.mobileReview).toBeUndefined()
  expect(puts).toBe(1)
})

type MockNode = {
  id: string
  parentId?: string
  title: string
  url?: string
  folderType?: string
  unmodifiable?: string
  children?: MockNode[]
}
function mutableNative(initial: { bar?: MockNode[]; other?: MockNode[] } = {}) {
  const bar: MockNode = {
    id: '1',
    parentId: '0',
    title: '书签栏',
    folderType: 'bookmarks-bar',
    children: initial.bar ?? [],
  }
  const other: MockNode = {
    id: '2',
    parentId: '0',
    title: '其他书签',
    folderType: 'other',
    children: initial.other ?? [],
  }
  const roots = [bar, other]
  let seq = 500
  const find = (id: string, list: MockNode[] = roots): { node: MockNode; parent?: MockNode } | undefined => {
    for (const node of list) {
      if (node.id === id) return { node }
      if (node.children) {
        for (const child of node.children) if (child.id === id) return { node: child, parent: node }
        const hit = find(id, node.children)
        if (hit) return hit
      }
    }
  }
  const remove = vi.fn(async (id: string) => {
    const hit = find(id)
    if (!hit?.parent?.children) throw Error('missing ' + id)
    if (hit.node.children?.length) throw Error('cannot remove non-empty ' + id)
    hit.parent.children = hit.parent.children.filter((c) => c.id !== id)
  })
  const create = vi.fn(async (arg: { parentId: string; title: string; url?: string }) => {
    const parent = find(arg.parentId)?.node
    if (!parent?.children) throw Error('missing parent ' + arg.parentId)
    const node: MockNode = {
      id: String(++seq),
      parentId: arg.parentId,
      title: arg.title,
      ...(arg.url ? { url: arg.url } : { children: [] }),
    }
    parent.children.push(node)
    return structuredClone(node)
  })
  const move = vi.fn(async (id: string, dest: { parentId?: string; index?: number }) => {
    const hit = find(id)
    if (!hit?.parent?.children) throw Error('missing ' + id)
    hit.parent.children = hit.parent.children.filter((c) => c.id !== id)
    const targetParent = dest.parentId ? find(dest.parentId)!.node : hit.parent
    hit.node.parentId = targetParent.id
    if (dest.index === undefined) targetParent.children!.push(hit.node)
    else targetParent.children!.splice(dest.index, 0, hit.node)
    return structuredClone(hit.node)
  })
  const update = vi.fn(async (id: string, change: Partial<MockNode>) => {
    const hit = find(id)!.node
    Object.assign(hit, change)
    return structuredClone(hit)
  })
  vi.stubGlobal('chrome', {
    storage: {},
    bookmarks: {
      getTree: async () => [{ id: '0', title: '', children: structuredClone(roots) }],
      getChildren: async (id: string) => structuredClone(find(id)?.node.children ?? []),
      get: async (id: string) => [structuredClone(find(id)!.node)],
      create,
      move,
      update,
      remove,
    },
  })
  return { bar, other, roots, remove, create, move, update }
}

it('含不支持网址的目录在覆盖或删目录时本机保留且不回传，清理与新增合法书签均可自愈', async () => {
  await write('library', {
    kept: { id: 'kept', parent: 'bar', title: '保留站点', url: 'https://kept.example/', pos: 0 },
  })
  const recovery = await first()
  for (const k of ['setup', 'state', 'binding', 'backups']) await write(k, undefined)
  await remember()
  await write('settings', { ...(await settings()), library: false })
  const aiFolder = {
    id: '20',
    parentId: '1',
    title: 'AI',
    children: [
      { id: '21', parentId: '20', title: '新建标签页', url: 'edge://newtab/' },
      { id: '22', parentId: '20', title: '旧链接', url: 'https://old-ai.example/' },
    ],
  }
  const { bar, remove } = mutableNative({
    bar: [
      { id: '10', parentId: '1', title: '保留站点', url: 'https://kept.example/' },
      aiFolder,
    ],
  })
  await connect(recovery, true, true, false)
  await sync({ mode: 'pull' })
  const p = await preview()
  expect(p.retained).toEqual([
    {
      path: ['bar', 'AI'],
      items: [
        {
          path: ['bar', 'AI'],
          title: '新建标签页',
          url: 'edge://newtab/',
          reason: 'unsupported-url',
        },
      ],
    },
  ])
  await sync({ mode: 'pull', approve: p.hash })
  expect(await read('journal')).toBeUndefined()
  expect(await preview()).toBeUndefined()
  // Synced child inside AI was removed, while AI and edge://newtab/ remain intact locally.
  expect(remove).toHaveBeenCalledWith('22')
  expect(bar.children!.map((c) => c.id)).toEqual(['10', '20'])
  expect(aiFolder.children).toEqual([{ id: '21', parentId: '20', title: '新建标签页', url: 'edge://newtab/' }])
  // Subsequent scan omits retained AI from tree, reports it in skippedItems/retainedFolders, and does not push back to cloud.
  const scanned = await scan(false)
  expect(Object.values(scanned.tree).map((n) => n.title)).toEqual(['保留站点'])
  expect(scanned.skipped).toBe(1)
  expect(scanned.skippedItems).toEqual([
    {
      nativeId: '21',
      parentId: undefined,
      path: ['bar', 'AI'],
      title: '新建标签页',
      url: 'edge://newtab/',
      reason: 'unsupported-url',
      inRetained: true,
    },
  ])
  expect(scanned.retainedFolders).toEqual([{ nativeId: '20', path: ['bar', 'AI'], skippedCount: 1 }])
  const writes = puts
  await sync({ automatic: true })
  expect(puts).toBe(writes)
  expect(Object.values((await getVault()).tree).some((n) => n.title === 'AI')).toBe(false)
  // Deleting edge://newtab/ leaves AI retained (empty) without resurrecting an empty folder to cloud.
  aiFolder.children = []
  const emptyScan = await scan(false)
  expect(emptyScan.skipped).toBe(0)
  expect(emptyScan.retainedFolders).toEqual([{ nativeId: '20', path: ['bar', 'AI'], skippedCount: 0 }])
  await sync({ automatic: true })
  expect(puts).toBe(writes)
  // Adding a new valid bookmark inside AI automatically un-retains AI and syncs it to cloud.
  aiFolder.children.push({ id: '23', parentId: '20', title: '新 AI 工具', url: 'https://new-ai.example/' })
  const restored = await scan(false)
  expect(restored.retainedFolders).toEqual([])
  expect(Object.values(restored.tree).map((n) => n.title)).toContain('AI')
  await sync({ automatic: true })
  expect(puts).toBe(writes + 1)
  expect(Object.values((await getVault()).tree).map((n) => n.title)).toEqual(
    expect.arrayContaining(['保留站点', 'AI', '新 AI 工具']),
  )
})

it('嵌套受管节点目录在自动合并删除时整链本机保留，旧中断日志可直接核对恢复', async () => {
  await write('settings', { ...(await settings()), library: false })
  const inner = {
    id: '31',
    parentId: '30',
    title: 'Inner',
    children: [
      { id: '32', parentId: '31', title: '策略入口', url: 'https://corp.example/', unmodifiable: 'managed' },
      { id: '33', parentId: '31', title: '普通项', url: 'https://normal.example/' },
    ],
  }
  const outer = { id: '30', parentId: '1', title: 'Outer', children: [inner] }
  const { bar } = mutableNative({
    bar: [{ id: '10', parentId: '1', title: '首页', url: 'https://home.example/' }, outer],
  })
  await first()
  // Cloud deletes Outer + Inner + 普通项.
  const v = await getVault()
  for (const n of Object.values(v.tree)) if (n.title !== '首页') delete v.tree[n.id]
  v.rev++
  v.writeId = uid()
  content = b64(encode(await pack((await state()).file.env.head, (await currentKey())!, v)))
  sha = uid()
  await sync({ automatic: true })
  expect(await read('journal')).toBeUndefined()
  expect(bar.children!.map((c) => c.id)).toEqual(['10', '30'])
  expect(inner.children.map((c) => c.id)).toEqual(['32'])
  const after = await scan(false)
  expect(Object.values(after.tree).map((n) => n.title)).toEqual(['首页'])
  expect(after.binding?.retained).toEqual(expect.arrayContaining(['30', '31']))
  expect(after.retainedFolders).toEqual([{ nativeId: '30', path: ['bar', 'Outer'], skippedCount: 1 }])
  expect(after.skippedItems[0]).toMatchObject({
    path: ['bar', 'Outer', 'Inner'],
    title: '策略入口',
    reason: 'unmodifiable',
    inRetained: true,
  })
  const writes = puts
  await sync({ automatic: true })
  expect(puts).toBe(writes)
})

it('删目录期间并发冒出未扫描到的普通书签时，拒绝删除并在报错中指出目录路径和子项', async () => {
  await write('settings', { ...(await settings()), library: false })
  const folder = { id: '40', parentId: '1', title: '待删目录', children: [] as { id: string; parentId: string; title: string; url?: string }[] }
  mutableNative({
    bar: [{ id: '10', parentId: '1', title: '首页', url: 'https://home.example/' }, folder],
  })
  await first()
  const v = await getVault()
  for (const n of Object.values(v.tree)) if (n.title === '待删目录') delete v.tree[n.id]
  v.rev++
  v.writeId = uid()
  content = b64(encode(await pack((await state()).file.env.head, (await currentKey())!, v)))
  sha = uid()
  const origGetChildren = chrome.bookmarks.getChildren
  chrome.bookmarks.getChildren = vi.fn(async (id: string) => {
    if (id === '40') return [{ id: '999', parentId: '40', title: '突发新书签', url: 'https://concurrent.example/' }]
    return origGetChildren(id)
  }) as unknown as typeof chrome.bookmarks.getChildren
  await expect(sync({ automatic: true })).rejects.toThrow(
    '目录「书签栏 / 待删目录」仍有受保护或未同步内容（突发新书签），未删除',
  )
})

it('升级前遗留在 applying 阶段的含跳过项中断日志，重试核对可直接恢复并保留本机目录', async () => {
  await write('settings', { ...(await settings()), library: false })
  const ai = {
    id: '50',
    parentId: '1',
    title: 'AI',
    children: [{ id: '51', parentId: '50', title: '新建标签页', url: 'edge://newtab/' }],
  }
  const { bar } = mutableNative({
    bar: [{ id: '10', parentId: '1', title: '首页', url: 'https://home.example/' }, ai],
  })
  await first()
  const before = (await scan(false)).tree
  const currentState = await state()
  const target = Object.fromEntries(Object.entries(before).filter(([, n]) => n.title === '首页'))
  const nextBase = { ...structuredClone(currentState.base), tree: target }
  await write('journal', {
    step: 'applying',
    expected: nextBase.writeId,
    before,
    target,
    refs: {},
    state: { ...currentState, base: nextBase },
  })
  await sync()
  expect(await read('journal')).toBeUndefined()
  expect(bar.children!.map((c) => c.id)).toEqual(['10', '50'])
  expect(ai.children).toEqual([{ id: '51', parentId: '50', title: '新建标签页', url: 'edge://newtab/' }])
  expect((await scan(false)).retainedFolders).toEqual([{ nativeId: '50', path: ['bar', 'AI'], skippedCount: 1 }])
})
