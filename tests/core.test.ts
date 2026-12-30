import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import {
  blank,
  defaults,
  dangerous,
  checkTree,
  expire,
  restore,
  normalize,
  type Tree,
  type Item,
} from '../packages/core/model'
import { plan, rule, type Input } from '../packages/sync/plan'
import { merge, resolve } from '../packages/core/merge'
import { provision, unlock, unpack, pack } from '../packages/crypto'
function link(id: string, parent = 'bar', pos = 0, title = id): Item {
  return { id, parent, title, pos, url: 'https://example.test/' + title }
}
const folder: Item = { id: 'folder', parent: 'bar', pos: 0, title: '测试目录' }
function batch(n: number, offset = 0, prefix = 'x'): Tree {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => [prefix + i, link(prefix + i, 'bar', i, 'item-' + (i + offset))]),
  )
}
function sample(tree: Tree = { folder, a: link('a', 'folder'), b: link('b', 'bar', 1) }): Input {
  const remote = { ...blank(), tree }
  return {
    base: structuredClone(remote),
    remote,
    local: structuredClone(tree),
    limits: defaults,
    localRules: [],
    now: 100,
    mode: 'merge',
  }
}
describe('接入和排除', () => {
  it.each([
    ['merge', 150],
    ['pull', 80],
    ['push', 100],
  ] as const)('T01 %s', async (mode, n) => {
    const i = sample(batch(80, 70, 'r'))
    i.base = undefined
    i.local = batch(100)
    i.mode = mode
    const result = await plan(i)
    expect(Object.keys(result.v.tree)).toHaveLength(n)
    expect(Object.keys(result.localTarget)).toHaveLength(n)
    expect(result.v.generation).toBe(mode === 'push' ? 2 : 1)
  })
  it('T02 重复网址按目录和标题逐条匹配', async () => {
    const i = sample({ folder, x: link('x', 'folder', 0, 'same') })
    i.base = undefined
    i.local = {
      folder,
      a: link('a', 'folder', 0, 'same'),
      b: link('b', 'folder', 1, 'same'),
      c: link('c', 'bar', 1, 'same'),
    }
    const r = await plan(i)
    expect(Object.keys(r.v.tree)).toHaveLength(4)
    expect(r.matched.a).toBe('x')
  })
  it('T03 全局排除后，离线新增不回传', async () => {
    const i = sample()
    const out = await plan({ ...i, decision: { kind: 'exclude', global: true, id: 'folder' } })
    expect(out.localTarget.a).toBeTruthy()
    expect(out.v.tree.a).toBeUndefined()
    i.local.c = link('c', 'folder', 1)
    const j = await plan({ ...i, remote: out.v })
    expect(j.localTarget.c).toBeTruthy()
    expect(j.v.tree.c).toBeUndefined()
    expect(j.v.trash).toEqual({})
  })
  it('T04 本地覆盖时保留仅本机排除的云端副本', async () => {
    const i = sample()
    i.local.a.title = 'local'
    i.localRules = [await rule(i.local, 'folder')]
    const j = await plan({ ...i, mode: 'push' })
    expect(j.v.tree.a.title).toBe('a')
    expect(j.localTarget.a.title).toBe('local')
  })
  it('本地移动到已排除目录时，禁止把原条目当作普通删除写进回收站', async () => {
    const i = sample()
    i.localRules = [await rule(i.local, 'folder')]
    i.local.b.parent = 'folder'
    const j = await plan(i)
    expect(j.v.tree.b).toEqual(i.remote.tree.b)
    expect(j.v.trash).toEqual({})
  })
  it('本地已排除目录重新纳入前，云端删除不影响本机副本', async () => {
    const i = sample()
    i.localRules = [await rule(i.local, 'folder')]
    delete i.remote.tree.a
    delete i.remote.tree.folder
    const j = await plan(i)
    expect(j.localTarget.a).toBeTruthy()
    expect(j.v.tree.a).toBeUndefined()
  })
})
describe('删除保护和合并', () => {
  it.each([
    [30, 5, false],
    [30, 6, true],
    [1000, 19, false],
    [1000, 20, true],
    [3, 3, true],
    [20, 4, false],
    [0, 0, false],
  ] as const)('T05 %i 条删 %i', (all, n, expected) => {
    expect(dangerous(all, n, defaults)).toBe(expected)
  })
  it('T06 删除文件夹按书签计数，撤销恢复整棵树', async () => {
    const t = batch(50)
    Object.values(t).forEach((n) => (n.parent = 'folder'))
    const i = sample({ folder, ...t })
    i.local = {}
    const r = await plan(i)
    expect(r.danger).toBe(true)
    expect(r.remoteDiff.remove).toBe(50)
    expect(Object.keys(r.v.trash)).toHaveLength(1)
    const j = await plan({ ...i, decision: { kind: 'undo' } })
    expect(j.v.trash).toEqual({})
    expect(j.localTarget).toEqual(i.remote.tree)
    expect(dangerous(10, 2, { ...defaults, min: 2 })).toBe(true)
  })
  it('T07 改名与移动可合并，同字段冲突可保留两条', async () => {
    const i = sample()
    i.local.a.title = 'new'
    i.remote.tree.a.parent = 'other'
    expect((await plan(i)).v.tree.a).toMatchObject({ title: 'new', parent: 'other' })
    i.remote.tree.a.title = 'other'
    const r = await plan(i)
    expect(r.v.conflicts.a.a?.title).toBe('new')
    expect(r.localTarget.a.title).toBe('new')
    resolve(r.v, 'a', 'both', 30, 100)
    expect(Object.keys(r.v.tree)).toHaveLength(4)
  })
  it('T07 删除与更新有冲突时保护子树，其他项继续修改', async () => {
    const i = sample()
    delete i.local.folder
    delete i.local.a
    i.remote.tree.a.title = 'new'
    i.local.b.title = 'independent'
    const r = await plan(i)
    expect(r.v.conflicts.folder).toBeDefined()
    expect(r.v.tree.b.title).toBe('independent')
    expect(r.localTarget.folder).toBeUndefined()
  })
  it('T09 代次跃迁时自动接收新版', async () => {
    const i = sample()
    i.remote.generation++
    i.remote.rev++
    i.local.new = link('new')
    const j = await plan(i)
    expect(j.replacement).toBe(true)
    expect(j.localTarget.new).toBeUndefined()
  })
  it.each([0, 7, 15, 30, 90])('T10 保留 %i 天与到期后防复活', (days) => {
    const i = sample()
    delete i.local.a
    const v = merge(i.base!, i.local, i.remote, days, 100)
    const bin = Object.keys(v.trash)[0]
    const copy = structuredClone(v)
    restore(copy, bin)
    expect(copy.tree.a).toBeDefined()
    expire(v, days ? 100 + days * 86400000 - 1 : 1e12)
    expect(v.trash[bin]).toBeDefined()
    if (days) {
      expire(v, 100 + days * 86400000)
      expect(v.trash[bin]).toBeUndefined()
    }
    expect(v.deleted.a).toBeDefined()
    expect(merge(i.base!, i.base!.tree, v, days, 200).tree.a).toBeUndefined()
  })
  it('T12 两端分别新增，往返合并保留两条', async () => {
    const i = sample({})
    i.local.a = link('a')
    i.remote.tree.b = link('b')
    const r = await plan(i)
    expect(Object.keys(r.v.tree).sort()).toEqual(['a', 'b'])
  })
  it('T18 旧版回退拒绝写入，循环目录拒绝写入', async () => {
    const i = sample()
    i.base!.rev = 3
    await expect(plan(i)).rejects.toThrow(/回退/)
    expect(() => checkTree({ folder: { ...folder, parent: 'folder' } })).toThrow(/循环/)
  })
  it('T19 不变树同步没有额外提交或副作用', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 150 }), async (n) => {
        const i = sample(normalize(batch(n)))
        const saved = structuredClone(i)
        const r = await plan(i)
        expect(r.changed).toBe(false)
        expect(i).toEqual(saved)
      }),
      { numRuns: 30 },
    )
  })
})
describe('加密与大库', () => {
  it('T15 两种解锁方式，篡改和错误密码拒绝', async () => {
    const v = sample().remote
    const { head, raw, recovery } = await provision(v.id, 'fixture-only-pass')
    const env = await pack(head, raw, v)
    expect(JSON.stringify(env)).not.toContain('example.test')
    expect(await unpack(env, await unlock(head, 'fixture-only-pass'))).toEqual(v)
    expect(await unlock(head, recovery, true)).toBe(raw)
    await expect(unlock(head, 'wrong')).rejects.toThrow()
    env.payload.data = 'AAAA' + env.payload.data.slice(4)
    await expect(unpack(env, raw)).rejects.toThrow()
  })
  it.each([100, 1000, 10000])('T17 %i 条完整加密往返', async (n) => {
    const i = sample(batch(n)),
      start = performance.now()
    const { head, raw } = await provision(i.remote.id, 'fixture-only-pass')
    const r = await plan(i)
    const env = await pack(head, raw, r.v)
    const result = await unpack(env, raw)
    expect(Object.keys(result.tree)).toHaveLength(n)
    const bytes = JSON.stringify(env).length
    if (n === 10000) expect(bytes).toBeGreaterThan(1000000)
    console.log(n, bytes + ' bytes', Math.round(performance.now() - start) + 'ms')
  })
})
it('T07 待决目录冲突在重试时保护未更改的兄弟项，接受保留后恢复整棵目录', async () => {
  const i = sample({ folder, a: link('a', 'folder'), c: link('c', 'folder', 1), b: link('b', 'bar', 1) })
  delete i.local.folder
  delete i.local.a
  delete i.local.c
  i.remote.tree.a.title = 'cloud'
  const first = await plan(i)
  expect(Object.keys(first.v.conflicts)).toEqual(['folder'])
  const again = { ...i, remote: first.v, base: first.v, local: first.localTarget }
  const next = await plan(again)
  expect(next.v.tree.c.title).toBe('c')
  expect(next.v.trash).toEqual({})
  expect(next.changed).toBe(false)
  const resolved = await plan({ ...again, decision: { kind: 'resolve', id: 'folder', choice: 'b' } })
  expect(resolved.localTarget.c).toBeTruthy()
  expect(resolved.localTarget.a.title).toBe('cloud')
  expect(resolved.v.conflicts).toEqual({})
})
it('T03 重新纳入目录时不复活无关目录里已删除的书签', async () => {
  const i = sample()
  const first = await plan({ ...i, decision: { kind: 'exclude', global: true, id: 'folder' } })
  const server = structuredClone(first.v)
  delete server.tree.b
  server.rev++
  const result = await plan({
    ...i,
    remote: server,
    base: first.v,
    local: first.localTarget,
    decision: { kind: 'include', global: true, id: 'folder' },
  })
  expect(result.v.tree.a).toBeTruthy()
  expect(result.v.tree.b).toBeUndefined()
})
it('T19 不同本机排除范围与遍历顺序不导致重复上传', async () => {
  const i = sample()
  i.localRules = [await rule(i.local, 'folder')]
  const result = await plan(i)
  expect(result.changed).toBe(false)
})
it('T04 首次合并已有同名父目录时，排除的子目录仍在合并后的父目录下', async () => {
  const i = sample({ cloud: { ...folder, id: 'cloud' } })
  i.base = undefined
  i.local = {
    folder,
    private: { ...folder, id: 'private', title: '本机', parent: 'folder' },
    a: link('a', 'private'),
  }
  i.localRules = [await rule(i.local, 'private')]
  const result = await plan(i)
  expect(Object.keys(result.v.tree)).toEqual(['cloud'])
  expect(result.localTarget.private.parent).toBe('cloud')
  expect(result.localTarget.folder).toBeUndefined()
  expect(result.localTarget.a.parent).toBe('private')
})
