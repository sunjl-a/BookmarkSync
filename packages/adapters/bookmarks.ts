import {
  checkTree,
  children,
  descendants,
  list,
  normalize,
  path,
  roots,
  same,
  uid,
  validURL,
  type Tree,
  type Item,
} from '../core/model'
import { read, write } from '../storage'
type Node = chrome.bookmarks.BookmarkTreeNode & {
  folderType?: string
  syncing?: boolean
  unmodifiable?: string
}
// Only the browser-local folder ID identifies a substitute root. An existing
// user folder with the same name must remain an ordinary synced folder.
const optionalRoots: Record<string, string> = {
  mobile: '移动书签',
  barAccount: '账号书签栏',
  otherAccount: '账号其他书签',
  mobileAccount: '账号移动书签',
}
const rootLabels: Record<string, string> = {
  bar: '书签栏',
  other: '其他书签',
  mobile: '移动书签',
  barAccount: '账号书签栏',
  otherAccount: '账号其他书签',
  mobileAccount: '账号移动书签',
}
const formatFolderPath = (t: Tree, n: Item) =>
  path(t, n)
    .map((x, i) => (i ? x : (rootLabels[x] ?? x)))
    .join(' / ')
const isSkipped = (n: Node) => !!n.unmodifiable || (n.url !== undefined && !validURL(n.url))
type Bridge = { id: string; title: string }
type Binding = {
  barOnly?: boolean
  hiddenMobileId?: string
  mobileReview?: 'hidden' | 'returned'
  bridges?: Record<string, Bridge>
  retained?: string[]
  roots: Record<string, string>
  ids: Record<string, string>
  signature: string
}
export type SkippedItem = {
  nativeId: string
  parentId?: string
  path: string[]
  title: string
  url?: string
  reason: 'unmodifiable' | 'unsupported-url'
  inRetained?: boolean
}
export type RetainedFolder = {
  nativeId: string
  path: string[]
  skippedCount: number
}
export type RetainedNotice = {
  path: string[]
  items: { path: string[]; title: string; url?: string; reason: 'unmodifiable' | 'unsupported-url' }[]
}
export type Source = {
  tree: Tree
  binding?: Binding
  skipped: number
  skippedItems: SkippedItem[]
  pinned: Set<string>
  retainedFolders: RetainedFolder[]
  kind: 'native' | 'library'
}
export const rootChangeIssue = '浏览器书签根发生变化，已暂停。请恢复原账号和书签权限后再试。'

// Desktop Chrome can hide the last, empty mobile root. Only allow a single
// typed root to toggle in an otherwise identical, single-account layout.
function mobileChange(prev: Binding, next: Binding, nodes: Node[]) {
  if (prev.barOnly || Object.keys(prev.bridges ?? {}).length) return false
  const { bar, other, mobile } = next.roots
  const id = prev.hiddenMobileId ?? prev.roots.mobile
  const synced = nodes[0]?.syncing
  if (
    !id ||
    !bar ||
    !other ||
    typeof synced !== 'boolean' ||
    new Set([bar, other, id]).size !== 3 ||
    bar !== prev.roots.bar ||
    other !== prev.roots.other ||
    !nodes.every((n) => n.folderType && !n.unmodifiable && n.url === undefined && Array.isArray(n.children))
  )
    return false
  const pair = [
    [bar, synced, 'bookmarks-bar'],
    [other, synced, 'other'],
  ]
  const two = JSON.stringify(pair)
  const three = JSON.stringify([...pair, [id, synced, 'mobile']])
  if (prev.signature === three && next.signature === two && prev.roots.mobile === id) {
    next.hiddenMobileId = id
    next.mobileReview = 'hidden'
    return true
  }
  if (prev.signature === two && next.signature === three && prev.hiddenMobileId === mobile) {
    delete next.hiddenMobileId
    next.mobileReview = 'returned'
    return true
  }
  return false
}

// Only a committed transaction may clear the review. Reading status, making
// a backup or cancelling a preview must never authorize a future deletion.
export async function finishMobileReview(signature: string) {
  const current = await read<Binding>('binding')
  if (current?.signature === signature && current.mobileReview) {
    delete current.mobileReview
    await write('binding', current)
  }
}

// A previously untyped empty sibling may acquire explicit local metadata on
// restart. Keep the existing destination for each logical root in this case.
function barLayout(nodes: Node[], prev?: Binding) {
  const [bar, extra] = nodes
  if (
    nodes.length !== 2 ||
    bar.id !== '1' ||
    !/^[1-9]\d*$/.test(extra.id) ||
    Number(extra.id) <= 3 ||
    !nodes.every((n) => n.unmodifiable == null && n.url === undefined && Array.isArray(n.children))
  )
    return
  const untyped = nodes.every((n) => n.folderType == null && n.syncing == null)
  const explicit =
    prev?.barOnly &&
    bar.folderType === 'bookmarks-bar' &&
    extra.folderType === 'other' &&
    nodes.every((n) => n.syncing === false)
  if (!untyped && !explicit) return
  if (extra.children!.length) throw Error('未识别的根目录中有内容，已暂停同步。请保留原收藏并核对目录。')
  const previousForm = JSON.stringify([
    [bar.id, untyped ? false : null, 'bookmarks-bar'],
    [extra.id, untyped ? false : null, untyped ? 'other' : null],
  ])
  return { metadataChanged: prev?.barOnly && prev.roots.bar === bar.id && prev.signature === previousForm }
}
export function missingRoots(src: Source, target: Tree) {
  const bind = src.binding
  if (!bind) return []
  const parent = bind.barOnly ? 'bar' : 'other'
  const occupied = new Set(
    [...list(src.tree), ...list(target)].filter((n) => n.parent === parent).map((n) => n.title),
  )
  for (const bridge of Object.values(bind.bridges ?? {})) occupied.add(bridge.title)
  const needed = new Set(list(target).map((n) => n.parent))
  return roots
    .filter((k) => needed.has(k) && !bind.roots[k])
    .map((root) => {
      const label = bind.barOnly && root === 'other' ? '其他书签' : optionalRoots[root]
      if (!label || !bind.roots[parent]) throw Error('缺少必要的书签根目录，已暂停写入')
      const base = 'BookmarkSync · ' + label
      let title = base
      for (let i = 2; occupied.has(title); i++) title = base + ' (' + i + ')'
      return { root, title, ...(bind.barOnly ? { inBar: true } : {}) }
    })
}
export const usesNative = () =>
  chrome.runtime?.getManifest?.().permissions?.includes('bookmarks') !== false &&
  ['getTree', 'get', 'getChildren', 'create', 'move', 'update', 'remove'].every(
    (name) => typeof chrome.bookmarks?.[name as keyof typeof chrome.bookmarks] === 'function',
  )
export async function scan(library: boolean): Promise<Source> {
  if (library)
    return {
      tree: (await read<Tree>('library')) ?? {},
      skipped: 0,
      skippedItems: [],
      pinned: new Set(),
      retainedFolders: [],
      kind: 'library',
    }
  if (!usesNative()) throw Error('原生书签权限不可用，已暂停同步')
  const prev = await read<Binding>('binding')
  const tree: Tree = {},
    nodes = (await chrome.bookmarks.getTree())[0].children as Node[]
  const binding: Binding = { roots: {}, ids: {}, signature: '' }
  const prevRetained = new Set(prev?.retained ?? [])
  const nextRetained = new Set<string>()
  const skippedItems: SkippedItem[] = []
  const pinned = new Set<string>()
  const retainedFolders: RetainedFolder[] = []
  let skipped = 0
  const markPinned = (parent: string) => {
    let p = parent
    while (tree[p]) {
      pinned.add(p)
      p = tree[p].parent
    }
  }
  const hasSyncable = (node: Node): boolean => {
    for (const child of node.children ?? []) {
      if (isSkipped(child)) continue
      if (child.url !== undefined) return true
      if (!prevRetained.has(child.id) || hasSyncable(child)) return true
    }
    return false
  }
  const walkRetained = (node: Node, nearestParent: string, trail: string[]): number => {
    nextRetained.add(node.id)
    const nextTrail = [...trail, node.title]
    let count = 0
    for (const child of node.children ?? []) {
      if (isSkipped(child)) {
        if (prev?.ids[child.id])
          throw Error('已同步的书签变为受管项目或不支持的网址，已暂停，请检查最近编辑的书签')
        skipped++
        count++
        skippedItems.push({
          nativeId: child.id,
          parentId: roots.includes(nearestParent) ? undefined : nearestParent,
          path: nextTrail,
          title: child.title,
          ...(child.url !== undefined ? { url: child.url } : {}),
          reason: child.unmodifiable ? 'unmodifiable' : 'unsupported-url',
          inRetained: true,
        })
      } else {
        count += walkRetained(child, nearestParent, nextTrail)
      }
    }
    return count
  }
  const walk = (n: Node, parent: string, pos: number, trail: string[]) => {
    if (isSkipped(n)) {
      if (prev?.ids[n.id]) throw Error('已同步的书签变为受管项目或不支持的网址，已暂停，请检查最近编辑的书签')
      skipped++
      skippedItems.push({
        nativeId: n.id,
        parentId: roots.includes(parent) ? undefined : parent,
        path: trail,
        title: n.title,
        ...(n.url !== undefined ? { url: n.url } : {}),
        reason: n.unmodifiable ? 'unmodifiable' : 'unsupported-url',
      })
      markPinned(parent)
      return
    }
    if (n.url === undefined && prevRetained.has(n.id) && !hasSyncable(n)) {
      const skippedCount = walkRetained(n, parent, trail)
      retainedFolders.push({ nativeId: n.id, path: [...trail, n.title], skippedCount })
      markPinned(parent)
      return
    }
    const id = prev?.ids[n.id] ?? uid()
    binding.ids[n.id] = id
    tree[id] = { id, parent, pos, title: n.title, ...(n.url !== undefined ? { url: n.url } : {}) }
    n.children?.forEach((x, i) => walk(x, id, i, [...trail, n.title]))
  }
  const type = (r: Node) =>
    r.folderType ?? ({ '1': 'bookmarks-bar', '2': 'other', '3': 'mobile' } as Record<string, string>)[r.id]
  const logical: Record<string, string> = { 'bookmarks-bar': 'bar', other: 'other', mobile: 'mobile' }
  // Some browsers expose a single usable bar plus an untyped, empty sibling.
  // Never infer a writable destination from the sibling's numeric ID or title.
  const layout = barLayout(nodes, prev)
  if (layout) binding.barOnly = true
  for (const r of nodes) {
    if (binding.barOnly && r === nodes[1]) continue
    if (r.unmodifiable || type(r) === 'managed') continue
    if (!Object.hasOwn(logical, type(r))) throw Error('存在未识别的书签根目录，暂停写入')
    let k = logical[type(r)]
    if (r.syncing && nodes.some((x) => type(x) === type(r) && !x.syncing)) k += 'Account'
    if (binding.roots[k]) throw Error('书签根目录存在歧义，请检查浏览器账号')
    binding.roots[k] = r.id
  }
  binding.signature = JSON.stringify(nodes.map((n) => [n.id, n.syncing, type(n)]))
  if (prev?.hiddenMobileId) binding.hiddenMobileId = prev.hiddenMobileId
  if (prev?.mobileReview) binding.mobileReview = prev.mobileReview
  const changed = prev && prev.signature !== binding.signature && !layout?.metadataChanged
  if (
    !binding.roots.bar ||
    (!binding.barOnly && !binding.roots.other) ||
    (prev && !!prev.barOnly !== !!binding.barOnly) ||
    (changed && !mobileChange(prev, binding, nodes))
  )
    throw Error(rootChangeIssue)
  const bridges = new Map<string, string>()
  const host = nodes.find((n) => n.id === (binding.barOnly ? binding.roots.bar : binding.roots.other))
  for (const [root, ref] of Object.entries(prev?.bridges ?? {})) {
    const folder = host?.children?.find((n) => n.id === ref.id)
    if (
      (!optionalRoots[root] && !(binding.barOnly && root === 'other')) ||
      binding.roots[root] ||
      bridges.has(ref.id) ||
      !folder ||
      folder.title !== ref.title ||
      folder.unmodifiable ||
      folder.url !== undefined ||
      !Array.isArray(folder.children)
    )
      throw Error(
        '本机映射文件夹已移动、更名或删除，已暂停同步。请在' +
          (binding.barOnly ? '收藏栏' : '其他收藏夹') +
          '中恢复原文件夹「' +
          ref.title +
          '」',
      )
    bridges.set(ref.id, root)
    binding.roots[root] = ref.id
  }
  binding.bridges = prev?.bridges ?? {}
  for (const [root, id] of Object.entries(binding.roots)) {
    const native = nodes.find((n) => n.id === id)
    if (!native) continue
    native.children?.forEach((n, i) => {
      const alias = bridges.get(n.id)
      if (alias) n.children!.forEach((child, index) => walk(child, alias, index, [alias]))
      else walk(n, root, i, [root])
    })
  }
  if (nextRetained.size) binding.retained = [...nextRetained]
  checkTree(tree)
  normalize(tree)
  if (changed && binding.mobileReview) {
    const state = await read<{ base: { tree: Tree } }>('state')
    const journal = await read<{ step: string; target: Tree }>('journal')
    // The last mobile item can also disappear during a verified remote write.
    const applied =
      journal?.step === 'applying' &&
      binding.mobileReview === 'hidden' &&
      !!journal.target &&
      equivalent(tree, journal.target)
    if (
      !state ||
      (journal && !applied) ||
      (!applied &&
        !list(tree).some(
          (n) => n.url && n.url === state.base.tree[n.id]?.url && n.parent === state.base.tree[n.id]?.parent,
        ))
    )
      throw Error(rootChangeIssue)
    if (applied) delete binding.mobileReview
  }
  if (binding.mobileReview && prev) {
    // A temporarily hidden node may reappear before approval. Retain its ID.
    binding.ids = { ...prev.ids, ...binding.ids }
    if (prev.retained?.length) binding.retained = [...new Set([...prev.retained, ...(binding.retained ?? [])])]
  }
  if (layout?.metadataChanged) {
    // Only accept an exact match to a completed sync. Don't guess identities
    // from bookmark counts, names or a folder with a similar title.
    const state = await read<{ base: { tree: Tree } }>('state')
    if (
      !state ||
      skipped ||
      !list(tree).some((n) => n.url) ||
      !equivalent(tree, state.base.tree) ||
      (await read('journal')) ||
      (await read('preview'))
    )
      throw Error(
        '浏览器书签根发生变化，已暂停。目录类型有变化，无法确认与上次同步完全一致。请保留原收藏和备份。',
      )
  }
  await write('binding', binding)
  return { tree, binding, kind: 'native', skipped, skippedItems, pinned, retainedFolders }
}
export function retainedOnApply(
  src: Source,
  target: Tree,
  matched: Record<string, string> = {},
): RetainedNotice[] {
  if (!src.pinned.size) return []
  const kept = new Set<string>()
  for (const id of src.pinned) {
    const mapped = matched[id] ?? id
    if (src.tree[id] && !target[mapped]) kept.add(id)
  }
  if (!kept.size) return []
  const top = [...kept].filter((id) => !kept.has(src.tree[id].parent))
  return top.map((id) => {
    const subtree = descendants(src.tree, [id])
    const items = src.skippedItems
      .filter((item) => item.parentId && subtree.has(item.parentId))
      .map(({ path: p, title, url, reason }) => ({
        path: p,
        title,
        ...(url !== undefined ? { url } : {}),
        reason,
      }))
    return { path: path(src.tree, src.tree[id]), items }
  })
}
export async function rebind(src: Source, refs: Record<string, string>) {
  const remapped: Tree = {}
  for (const n of list(src.tree)) {
    const id = refs[n.id] ?? n.id
    remapped[id] = { ...n, id, parent: refs[n.parent] ?? n.parent }
  }
  if (src.binding) {
    for (const [k, id] of Object.entries(src.binding.ids)) src.binding.ids[k] = refs[id] ?? id
    await write('binding', src.binding)
  } else await write('library', remapped)
  src.tree = remapped
  src.pinned = new Set([...src.pinned].map((id) => refs[id] ?? id))
  src.skippedItems = src.skippedItems.map((item) =>
    item.parentId ? { ...item, parentId: refs[item.parentId] ?? item.parentId } : item,
  )
}
export function equivalent(a: Tree, b: Tree) {
  return Object.keys(a).length === Object.keys(b).length && list(a).every((n) => same(n, b[n.id]))
}
export async function apply(src: Source, target: Tree) {
  checkTree(target)
  if (equivalent(src.tree, target)) return
  if (!src.binding) {
    await write('library', target)
    return
  }
  const bm = chrome.bookmarks,
    bind = src.binding
  const ids: Record<string, string> = {
    ...bind.roots,
    ...Object.fromEntries(Object.entries(bind.ids).map(([k, v]) => [v, k])),
  }
  const planned = missingRoots(src, target)
  for (const n of list(target)) {
    if (src.tree[n.id] && !!n.url !== !!src.tree[n.id].url) throw Error('书签类型不匹配')
  }
  const live = await scan(false)
  if (!equivalent(src.tree, live.tree)) throw Error('本地发生新变化，已停止写入')
  const pinned = live.pinned
  if (live.binding?.retained?.length) bind.retained = [...live.binding.retained]
  else delete bind.retained
  // Create only while applying a confirmed transaction. Rescans flatten these
  // local containers back into their original roots, including after restart.
  for (const { root, title, inBar } of planned) {
    const parentId = inBar ? ids.bar : ids.other
    const created = await bm.create({ parentId, title })
    if (!created.id || created.parentId !== parentId || created.title !== title || created.url !== undefined)
      throw Error('创建本机映射文件夹失败，已暂停')
    bind.bridges ??= {}
    bind.bridges[root] = { id: created.id, title }
    bind.roots[root] = ids[root] = created.id
    await write('binding', bind)
  }
  const map = children(target)
  const visit = async (p: string) => {
    for (const n of map.get(p) ?? []) {
      const old = src.tree[n.id]
      if (!old) {
        const created = await bm.create({
          parentId: ids[p],
          title: n.title,
          ...(n.url ? { url: n.url } : {}),
        })
        ids[n.id] = created.id
        bind.ids[created.id] = n.id
        await write('binding', bind)
      } else {
        if (old.parent !== p || old.title !== n.title || old.url !== n.url) {
          const current = (await bm.get(ids[n.id]))[0]
          if (current.title !== old.title || current.url !== old.url || current.parentId !== ids[old.parent])
            throw Error('本地书签在写入期间变化')
          if (old.parent !== p) await bm.move(ids[n.id], { parentId: ids[p] })
          if (old.title !== n.title || old.url !== n.url)
            await bm.update(ids[n.id], { title: n.title, ...(n.url ? { url: n.url } : {}) })
        }
      }
      if (!n.url) await visit(n.id)
    }
  }
  for (const r of roots) await visit(r)
  const before = children(src.tree)
  async function remove(n: Item) {
    for (const c of before.get(n.id) ?? []) await remove(c)
    if (target[n.id]) return
    const current = (await bm.get(ids[n.id]))[0]
    if (current.title !== n.title || current.url !== n.url || current.parentId !== ids[n.parent])
      throw Error('本地书签发生变化，未删除')
    if (!n.url) {
      const remaining = (await bm.getChildren(ids[n.id])) as Node[]
      if (remaining.length) {
        const retained = new Set(bind.retained ?? [])
        if (pinned.has(n.id) && remaining.every((child) => isSkipped(child) || retained.has(child.id))) {
          retained.add(ids[n.id])
          bind.retained = [...retained]
          delete bind.ids[ids[n.id]]
          await write('binding', bind)
          return
        }
        const detail = remaining
          .slice(0, 3)
          .map((c) => c.title || c.url || '未命名')
          .join('、')
        throw Error(
          '目录「' +
            formatFolderPath(src.tree, n) +
            '」仍有受保护或未同步内容（' +
            detail +
            (remaining.length > 3 ? ' 等' : '') +
            '），未删除',
        )
      }
    }
    await bm.remove(ids[n.id])
  }
  for (const r of roots) for (const n of before.get(r) ?? []) await remove(n)
  // Never remove and recreate an entire folder just to change sibling order.
  for (const [parent, row] of map) {
    if (row.length < 2) continue
    if (
      row.every((n) => src.tree[n.id]?.parent === parent && src.tree[n.id].pos === n.pos) &&
      before.get(parent)?.length === row.length
    )
      continue
    const live = await bm.getChildren(ids[parent])
    const order = live.map((x) => x.id)
    const wanted = new Set(row.map((n) => ids[n.id]))
    const slots = order.map((id, i) => (wanted.has(id) ? i : -1)).filter((i) => i >= 0)
    if (slots.length !== row.length) throw Error('排序期间目录发生变化')
    for (let i = 0; i < row.length; i++) {
      const key = ids[row[i].id],
        at = slots[i]
      if (order[at] === key) continue
      await bm.move(key, { parentId: ids[parent], index: at })
      order.splice(order.indexOf(key), 1)
      order.splice(at, 0, key)
    }
  }
  const after = await scan(false)
  if (!equivalent(after.tree, target)) throw Error('写回结果需重新核对，已保留同步记录')
}
