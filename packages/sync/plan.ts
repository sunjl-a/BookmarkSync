import {
  align,
  children,
  checkTree,
  counts,
  dangerous,
  descendants,
  expire,
  list,
  normalize,
  restore,
  path,
  pick,
  uid,
  type Limits,
  type Mode,
  type Rule,
  type Tree,
  type Vault,
} from '../core/model'
import { merge, resolve, conflictView } from '../core/merge'
import { digest } from '../crypto'
// Native traversal order varies across browsers and when exclusions are active.
function comparable(v: Vault) {
  return {
    ...v,
    tree: Object.keys(v.tree)
      .sort()
      .map((k) => {
        const n = v.tree[k]
        return [k, n.title, n.url, n.parent, n.pos]
      }),
  }
}
export type Decision =
  | { kind: 'resolve'; id: string; choice: 'a' | 'b' | 'both' }
  | { kind: 'restore'; id: string; parent?: string }
  | { kind: 'undo' }
  | { kind: 'exclude'; id: string; global: boolean }
  | { kind: 'include'; id: string; global: boolean }
export type Input = {
  base?: Vault
  local: Tree
  remote: Vault
  mode: Mode
  localRules: Rule[]
  limits: Limits
  now: number
  decision?: Decision
  initialExclusions?: Rule[]
}
export async function rule(t: Tree, id: string) {
  if (!t[id] || t[id].url) throw Error('仅支持排除文件夹')
  return { id, tag: await digest(path(t, t[id])) }
}
async function blocked(t: Tree, rules: Rule[]) {
  if (!rules.length) return new Set<string>()
  const ids = new Set(rules.map((r) => r.id)),
    tags = new Set(rules.map((r) => r.tag))
  for (const n of list(t)) if (!n.url && !ids.has(n.id) && tags.has(await digest(path(t, n)))) ids.add(n.id)
  return descendants(t, ids)
}
function attach(target: Tree, original: Tree, hidden: Set<string>) {
  const merged = { ...target, ...pick(original, hidden) }
  for (const n of list(pick(original, hidden))) {
    let p = n.parent
    while (original[p] && !merged[p]) {
      merged[p] = original[p]
      p = original[p].parent
    }
  }
  // Retain the original slots of hidden siblings. Visible positions are
  // relative to the filtered tree, so sorting the union directly causes drift.
  const result = structuredClone(merged)
  if (!hidden.size) return normalize(result)
  for (const row of children(result).values()) {
    const visible = row.filter((n) => !hidden.has(n.id))
    const fixed = row.filter((n) => hidden.has(n.id))
    const order: typeof row = []
    let a = 0,
      b = 0
    while (a < visible.length || b < fixed.length) {
      if (a === visible.length || (b < fixed.length && fixed[b].pos <= order.length)) order.push(fixed[b++])
      else order.push(visible[a++])
    }
    order.forEach((n, pos) => (n.pos = pos))
  }
  return result
}
function prune(v: Vault, ids: Set<string>) {
  v.tree = normalize(pick(v.tree, ids, false))
  for (const id of ids) delete v.conflicts[id]
}
export async function plan(i: Input) {
  const { base, local, remote, limits, now, decision: d } = i
  checkTree(local)
  if (
    base &&
    (remote.id !== base.id ||
      remote.rev < base.rev ||
      remote.generation < base.generation ||
      (remote.rev === base.rev && base.writeId !== remote.writeId))
  )
    throw Error('云端版本回退或书签库不匹配，请核查后恢复')
  const replacement = !!base && base.generation < remote.generation
  if (replacement && d) throw Error('有新的云端覆盖操作，请先同步')
  const mode = replacement ? 'pull' : i.mode
  const old = base ? structuredClone(base) : undefined
  let v = structuredClone(remote),
    rules = [...i.localRules]
  if (!base && i.initialExclusions) v.excluded.push(...i.initialExclusions)
  if (d?.kind === 'exclude') {
    const r = await rule(local, d.id)
    if (d.global) v.excluded = [...v.excluded.filter((x) => x.id !== d.id), r]
    else rules = [...rules.filter((x) => x.id !== d.id), r]
  }
  if (d?.kind === 'include') {
    if (d.global) v.excluded = v.excluded.filter((r) => r.id !== d.id)
    else rules = rules.filter((r) => r.id !== d.id)
  }
  const allRules = [...v.excluded, ...rules]
  const hidden = await blocked(local, allRules)
  const sharedIds = await blocked(v.tree, v.excluded)
  prune(v, sharedIds)
  // A bookmark crossing into an excluded folder only disappears from this
  // browser's projection. Keep its last cloud value out of the deletion diff.
  const cloudKeep = descendants(v.tree, [...(await blocked(v.tree, rules)), ...hidden])
  const cloudAll = structuredClone(v)
  prune(v, cloudKeep)
  const clean = normalize(structuredClone(pick(local, hidden, false)))
  const reconnect =
    !old || d?.kind === 'include' || !!old.excluded.some((r) => !v.excluded.some((x) => x.id === r.id))
  const matched = reconnect ? align(clean, v.tree) : { tree: clean, ids: {} as Record<string, string> }
  const work = matched.tree
  if (old)
    prune(old, descendants(old.tree, [...(await blocked(old.tree, allRules)), ...cloudKeep, ...sharedIds]))
  const before = structuredClone(v.tree)
  if (mode === 'push') {
    if (Object.keys(v.conflicts).length) throw Error('请先在原设备处理冲突再覆盖')
    v.tree = work
    v.generation++
    v.deleted = {}
  } else if (mode === 'merge') {
    if (!old) {
      for (const n of list(work)) if (!v.tree[n.id]) v.tree[n.id] = n
      v.tree = normalize(v.tree)
    } else {
      if (reconnect) {
        // Previously excluded subtrees have no common baseline. Other folders
        // still use the normal three-way merge, including offline deletions.
        const previous = [...old.excluded, ...i.localRules]
        prune(old, await blocked(old.tree, previous))
      }
      v = merge(old, work, v, limits.days, now)
    }
  }
  if (d?.kind === 'undo') {
    for (const n of list(before))
      if (!work[n.id] && old?.tree[n.id]) {
        v.tree[n.id] = n
        delete v.deleted[n.id]
      }
    for (const id of Object.keys(v.trash)) if (!remote.trash[id]) delete v.trash[id]
  }
  expire(v, now)
  if (d?.kind === 'resolve') resolve(v, d.id, d.choice, limits.days, now)
  if (d?.kind === 'restore') restore(v, d.id, d.parent)
  const view = conflictView(v, work)
  // A visible parent may have adopted another browser's ID on first join.
  // Keep excluded children under that parent instead of recreating a duplicate.
  const bound: Tree = {}
  for (const n of list(local)) {
    const id = matched.ids[n.id] ?? n.id
    bound[id] = { ...n, id, parent: matched.ids[n.parent] ?? n.parent }
  }
  const localTarget = attach(view, bound, hidden)
  const remoteDiff = counts(before, v.tree),
    localDiff = counts(work, view)
  const danger =
    mode === 'merge' && dangerous(list(before).filter((n) => n.url).length, remoteDiff.remove, limits)
  v.tree = attach(v.tree, cloudAll.tree, cloudKeep)
  for (const id of cloudKeep) if (cloudAll.conflicts[id]) v.conflicts[id] = cloudAll.conflicts[id]
  checkTree(v.tree)
  checkTree(localTarget)
  const changed = (await digest(comparable(v))) !== (await digest(comparable(remote)))
  if (changed) {
    v.rev++
    v.writeId = uid()
  }
  return { v, localTarget, localDiff, remoteDiff, rules, matched: matched.ids, danger, replacement, changed }
}
