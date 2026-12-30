import {
  children,
  checkTree,
  descendants,
  list,
  normalize,
  pick,
  same,
  uid,
  type Item,
  type Tree,
  type Vault,
} from './model'

function combine(old: Item | undefined, a: Item | undefined, b: Item | undefined): Item | undefined | null {
  if (same(a, b) || same(old, b)) return a
  if (same(old, a)) return b
  // Deleting or inserting a sibling shifts indices without editing this item.
  if (old && (!a || !b)) {
    const survivor = a ?? b
    if (survivor && same(old, { ...survivor, pos: old.pos })) return undefined
  }
  if (!old || !a || !b) return null
  const result = { ...b }
  for (const k of ['title', 'url', 'parent', 'pos'] as const) {
    if (old[k] === a[k]) continue
    if (old[k] !== b[k] && a[k] !== b[k]) return null
    Object.assign(result, { [k]: a[k] })
  }
  return result
}
export function bury(v: Vault, before: Tree, ids: Set<string>, days: number, now: number) {
  const map = children(before)
  for (const id of ids) {
    if (!before[id] || ids.has(before[id].parent)) continue
    const items: Tree = {},
      queue = [id]
    for (const k of queue) {
      items[k] = before[k]
      v.deleted[k] = v.rev + 1
      for (const n of map.get(k) ?? []) if (ids.has(n.id)) queue.push(n.id)
    }
    v.trash[uid()] = { items, at: now, until: days ? now + 86400000 * days : 0 }
  }
}
// Return an independent candidate. No edits to the input versions.
export function merge(base: Vault, local: Tree, remote: Vault, days: number, now: number) {
  const v = structuredClone(remote),
    old = base.tree,
    cloud = remote.tree
  const affected = new Set([...Object.keys(old), ...Object.keys(local), ...Object.keys(cloud)])
  const out: Tree = {},
    keep = new Set<string>()
  // A missing local folder can be the user's side of an unresolved conflict.
  // Do not interpret those absent children as a second round of deletions.
  const frozen = descendants(old, Object.keys(base.conflicts))
  for (const id of descendants(cloud, Object.keys(v.conflicts))) frozen.add(id)
  // An edited descendant prevents an automatic deletion of its parent.
  for (const [left, right] of [
    [local, cloud],
    [cloud, local],
  ]) {
    for (const n of list(left)) {
      if (same(n, old[n.id])) continue
      let p = n.parent
      while (left[p]) {
        if (old[p] && !right[p]) keep.add(p)
        p = left[p].parent
      }
    }
  }
  const branches = new Set([...descendants(local, keep), ...descendants(cloud, keep)])
  for (const id of affected) {
    const a = local[id],
      b = cloud[id],
      prior = old[id]
    if (frozen.has(id)) {
      if (b) out[id] = b
      continue
    }
    if (branches.has(id) && !keep.has(id)) continue
    if (!prior && remote.deleted[id] && !b) continue
    const n = keep.has(id) ? null : combine(prior, a, b)
    if (n === null) {
      v.conflicts[id] = { base: prior ?? null, a: a ?? null, b: b ?? null }
      if (b || a) out[id] = b ?? a
    } else if (n) out[id] = n
  }
  for (const id of keep) {
    if (frozen.has(id)) continue
    const branch = local[id] ? local : cloud
    Object.assign(out, pick(branch, descendants(branch, [id])))
  }
  checkTree(out)
  v.tree = normalize(out)
  bury(v, cloud, new Set(Object.keys(cloud).filter((k) => !out[k])), days, now)
  return v
}
export function resolve(v: Vault, id: string, choice: 'a' | 'b' | 'both', days: number, now: number) {
  const c = v.conflicts[id]
  if (!c) throw Error('冲突已变化，请刷新')
  if (choice === 'both') {
    if (!c.a?.url || !c.b?.url) throw Error('当前冲突不能保留两条')
    const key = uid()
    v.tree[key] = { ...c.a, id: key }
    v.tree[id] = c.b
  } else {
    const n = c[choice]
    if (n) {
      v.tree[id] = n
      delete v.deleted[id]
    } else {
      const ids = descendants(v.tree, [id])
      bury(v, v.tree, ids, days, now)
      v.tree = pick(v.tree, ids, false)
      for (const key of ids) delete v.conflicts[key]
    }
  }
  delete v.conflicts[id]
  checkTree(v.tree)
  normalize(v.tree)
}
export function conflictView(v: Vault, local: Tree) {
  const ids = Object.keys(v.conflicts)
  const copy = structuredClone(v.tree)
  for (const id of ids) {
    if (!local[id]) {
      for (const k of descendants(copy, [id])) delete copy[k]
    } else {
      if (!local[id].url && (!v.conflicts[id].a || !v.conflicts[id].b)) {
        for (const k of descendants(copy, [id])) delete copy[k]
        Object.assign(copy, pick(local, descendants(local, [id])))
      } else copy[id] = local[id]
    }
  }
  checkTree(copy)
  return copy
}
