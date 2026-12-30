export type Item = { id: string; parent: string; title: string; url?: string; pos: number }
export type Tree = Record<string, Item>
export type Rule = { id: string; tag: string }
export type Conflict = { base: Item | null; a: Item | null; b: Item | null }
export type Bin = { at: number; until: number; items: Tree }
export type Vault = {
  schema: 1
  id: string
  generation: number
  rev: number
  writeId: string
  tree: Tree
  excluded: Rule[]
  trash: Record<string, Bin>
  deleted: Record<string, number>
  conflicts: Record<string, Conflict>
}
export type Mode = 'merge' | 'push' | 'pull'
export type Limits = { count: number; min: number; percent: number; days: number }
export const defaults: Limits = { count: 20, min: 5, percent: 20, days: 30 }
export const uid = (): string => crypto.randomUUID()
export const roots = ['bar', 'other', 'mobile', 'barAccount', 'otherAccount', 'mobileAccount']
export const blank = (): Vault => ({
  schema: 1,
  id: uid(),
  generation: 1,
  rev: 0,
  writeId: uid(),
  tree: {},
  excluded: [],
  trash: {},
  deleted: {},
  conflicts: {},
})
export const list = (t: Tree) => Object.values(t)
export const sort = (a: Item, b: Item) => a.pos - b.pos || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1)
export function children(t: Tree) {
  const map = new Map<string, Item[]>()
  for (const n of list(t)) {
    const row = map.get(n.parent) ?? []
    row.push(n)
    map.set(n.parent, row)
  }
  for (const row of map.values()) row.sort(sort)
  return map
}
export function descendants(t: Tree, ids: Iterable<string>) {
  const set = new Set(ids),
    map = children(t)
  for (const id of set) for (const n of map.get(id) ?? []) set.add(n.id)
  return set
}
export function pick(t: Tree, ids: Set<string>, include = true): Tree {
  return Object.fromEntries(Object.entries(t).filter(([id]) => ids.has(id) === include))
}
export function validURL(s: string) {
  try {
    return ['http:', 'https:', 'ftp:'].includes(new URL(s).protocol)
  } catch {
    return false
  }
}
export function checkTree(t: Tree) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw Error('书签数据无效')
  for (const [id, n] of Object.entries(t)) {
    if (
      !/^[a-zA-Z0-9-]{1,100}$/.test(id) ||
      id in Object.prototype ||
      roots.includes(id) ||
      n.id !== id ||
      typeof n.title !== 'string' ||
      !Number.isSafeInteger(n.pos) ||
      n.pos < 0 ||
      typeof n.parent !== 'string' ||
      (n.url !== undefined && (typeof n.url !== 'string' || !validURL(n.url)))
    )
      throw Error('书签字段或网址无效')
    let p = n.parent,
      depth = 0
    while (!roots.includes(p)) {
      if (!Object.hasOwn(t, p) || t[p].url !== undefined || ++depth > 256)
        throw Error('目录缺失、层级过深或循环引用')
      p = t[p].parent
    }
  }
}
export function validate(v: Vault) {
  if (
    !v ||
    v.schema !== 1 ||
    !v.id ||
    !v.writeId ||
    !Number.isSafeInteger(v.generation) ||
    v.generation < 1 ||
    !Number.isSafeInteger(v.rev) ||
    v.rev < 0 ||
    !Array.isArray(v.excluded) ||
    !v.deleted ||
    !v.trash ||
    !v.conflicts
  )
    throw Error('未知或损坏的书签库版本')
  checkTree(v.tree)
  for (const r of v.excluded)
    if (typeof r.id !== 'string' || typeof r.tag !== 'string') throw Error('排除规则无效')
  return v
}
export function path(t: Tree, n: Item) {
  const names = [n.title]
  let p = n.parent
  while (t[p] && names.length < 258) {
    names.unshift(t[p].title)
    p = t[p].parent
  }
  return [p, ...names]
}
export const same = (a?: Item | null, b?: Item | null) =>
  a === b ||
  (!!a &&
    !!b &&
    a.id === b.id &&
    a.title === b.title &&
    a.url === b.url &&
    a.pos === b.pos &&
    a.parent === b.parent)
export function counts(before: Tree, after: Tree) {
  const diff = (a: Tree, b: Tree) => list(a).filter((n) => !b[n.id] && n.url).length
  return {
    add: diff(after, before),
    remove: diff(before, after),
    edit: list(after).filter((n) => before[n.id] && !same(before[n.id], n)).length,
  }
}
export function dangerous(total: number, removed: number, l: Limits) {
  return (
    removed > 0 &&
    (removed >= total || removed >= l.count || (removed >= l.min && removed * 100 >= total * l.percent))
  )
}
export function normalize(tree: Tree) {
  for (const row of children(tree).values()) row.forEach((n, i) => (n.pos = i))
  return tree
}
// Pair equal siblings once. Exact id matches win over title-based matches.
export function align(local: Tree, cloud: Tree) {
  const ids: Record<string, string> = {},
    out: Tree = {},
    a = children(local),
    b = children(cloud)
  const walk = (p: string, target: string) => {
    const groups = new Map<string, Item[]>(),
      key = (n: Item) => JSON.stringify([n.title, n.url])
    for (const c of b.get(target) ?? []) {
      if (local[c.id]) continue
      const row = groups.get(key(c)) ?? []
      row.push(c)
      groups.set(key(c), row)
    }
    for (const n of a.get(p) ?? []) {
      const paired = cloud[n.id] ?? groups.get(key(n))?.shift()
      const id = paired?.id ?? n.id
      ids[n.id] = id
      out[id] = { ...n, id, parent: target }
      if (!n.url) walk(n.id, id)
    }
  }
  for (const root of roots) walk(root, root)
  return { tree: out, ids }
}
export function restore(v: Vault, binId: string, parent?: string) {
  const entry = v.trash[binId]
  if (!entry) throw Error('回收站记录已失效')
  const t = structuredClone(v.tree)
  for (const n of list(entry.items)) {
    if (t[n.id]) throw Error('存在相同编号的书签，请先核对')
    const root = !entry.items[n.parent]
    t[n.id] = { ...n, parent: root && parent ? parent : n.parent }
  }
  checkTree(t)
  for (const id of Object.keys(entry.items)) delete v.deleted[id]
  v.tree = normalize(t)
  delete v.trash[binId]
}
export function expire(v: Vault, now: number) {
  for (const [id, b] of Object.entries(v.trash)) if (b.until && b.until <= now) delete v.trash[id]
}
