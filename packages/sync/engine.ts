import {
  blank,
  checkTree,
  counts,
  defaults,
  uid,
  validate,
  list,
  same,
  type Mode,
  type Tree,
  type Rule,
  type Vault,
  type Limits,
} from '../core/model'
import {
  apply,
  scan,
  finishMobileReview,
  rebind,
  equivalent,
  missingRoots,
  retainedOnApply,
  type RetainedNotice,
  type Source,
} from '../adapters/bookmarks'
import {
  pack,
  unpack,
  unpackBackup,
  replaceInitialRecovery,
  provision,
  unlock,
  digest,
  type Header,
  type Envelope,
} from '../crypto'
import { Github, HttpError, type Config, type File } from '../github'
import { read, write, currentKey, remember } from '../storage'
import { plan, rule, type Decision } from './plan'

export type Settings = Limits & { minutes: number; paused: boolean; library: boolean }
export const settings = async () =>
  (await read<Settings>('settings')) ?? { ...defaults, minutes: 5, paused: false, library: false }
type State = { base: Vault; file: File; rules: Rule[]; time: number }
type Preview = {
  restoring: boolean
  hash: string
  mode: Mode
  changes: Awaited<ReturnType<typeof plan>>['remoteDiff']
  local: Preview['changes']
  danger: boolean
  mobileReview?: 'hidden' | 'returned'
  names: string[]
  folders?: ReturnType<typeof missingRoots>
  retained?: RetainedNotice[]
  decision?: Decision
}
type Journal = {
  mobileSignature?: string
  step: 'sending' | 'applying'
  expected: string
  before: Tree
  target: Tree
  refs: Record<string, string>
  state: State
}
type Backup = { at: number; side: string; data: Envelope }
type Setup = { head: Header; initial?: Vault; awaitingSave?: boolean }
export type Draft = { global: Rule[]; local: Rule[] }
export const draft = async () => (await read<Draft>('draft')) ?? { global: [], local: [] }
export type SyncOptions = {
  mode?: Mode
  decision?: Decision
  approve?: string
  automatic?: boolean
  backup?: number
  imported?: Envelope
}

export async function remote() {
  const cfg = await read<Config>('cfg')
  if (!cfg) throw Error('请先连接 GitHub')
  const git = new Github(cfg)
  const until = await read<number>('retry')
  if (until && until > Date.now())
    throw Error('请求受限，将在 ' + new Date(until).toLocaleTimeString() + ' 后重试')
  const repoId = await git.verify()
  const prior = await read<string>('repoId')
  if (prior && prior !== repoId) throw Error('仓库身份已变化，请检查账号')
  await write('repoId', repoId)
  return git
}
export async function connect(password: string, recovery: boolean, keep: boolean, create: boolean) {
  const gh = await remote()
  const setup = await read<Setup>('setup')
  let file: File | undefined
  try {
    file = await gh.get()
  } catch (e) {
    if (!((create || setup?.initial) && e instanceof HttpError && e.status === 404)) throw e
  }
  if (!file) {
    if (setup?.initial && !create) {
      const raw = await unlock(setup.head, password, recovery)
      await remember(raw, keep)
      return ''
    }
    if (!create || setup || (await read('state'))) throw Error('无法确认已有书签库，请检查授权')
    const initial = blank()
    const { head, raw, recovery: code } = await provision(initial.id, password)
    await write('setup', { head, initial, awaitingSave: true })
    await remember(raw, keep)
    return code
  }
  if (create) throw Error('远端书签库已存在，请解锁')
  if (setup && setup.head.id !== file.env.head.id) throw Error('仓库与本机记录不匹配')
  const raw = await unlock(file.env.head, password, recovery)
  const opened = await unpack(file.env, raw)
  const state = await read<State>('state')
  if (
    state &&
    (opened.rev < state.base.rev ||
      opened.generation < state.base.generation ||
      (opened.rev === state.base.rev && opened.writeId !== state.base.writeId))
  )
    throw Error('云端版本回退，请核对书签库')
  await remember(raw, keep)
  await write('setup', { head: file.env.head })
  return ''
}
export async function confirmInitial(code: string) {
  const setup = await read<Setup>('setup')
  const raw = await currentKey()
  if (!raw || !setup?.initial || !setup.awaitingSave) throw Error('没有待确认的新书签库')
  if ((await unlock(setup.head, code, true)) !== raw) throw Error('恢复码校验失败')
  await write('setup', { ...setup, awaitingSave: false })
}
export async function retryInitial(password: string) {
  const setup = await read<Setup>('setup'),
    raw = await currentKey()
  if (!raw || !setup?.initial || !setup.awaitingSave || (await read('state')) || (await read('journal')))
    throw Error('没有待确认的新书签库')
  if ((await unlock(setup.head, password)) !== raw) throw Error('密码验证失败')
  const { head, recovery } = await replaceInitialRecovery(setup.head, raw)
  await write('setup', { ...setup, head })
  return recovery
}
export async function snapshot(head: Header, raw: string, v: Vault, side: string) {
  const data = await pack(head, raw, v)
  const saved = (await read<Backup[]>('backups')) ?? []
  const id = Math.max(Date.now(), (saved[0]?.at ?? 0) + 1)
  await write('backups', [{ at: id, side, data }, ...saved])
  const latest = (await read<Backup[]>('backups'))?.[0]
  if (latest?.at !== id || (await digest(await unpack(latest.data, raw))) !== (await digest(v)))
    throw Error('备份校验失败，已暂停')
}
export async function backupLocal() {
  const raw = await currentKey(),
    setup = await read<Setup>('setup'),
    state = await read<State>('state')
  if (!raw || !setup) throw Error('请解锁书签库')
  const src = await scan((await settings()).library)
  await snapshot(
    setup.head,
    raw,
    { ...(state?.base ?? blank()), id: setup.head.id, tree: src.tree },
    '本地手动备份',
  )
}
async function finish(j: Journal, src: Source) {
  // The server and IndexedDB cannot be committed in one transaction.
  // Reject unrelated local edits instead of replaying a stale destructive diff.
  const ok = (x: Tree) => equivalent(src.tree, x)
  if (!ok(j.before) && !ok(j.target)) {
    for (const n of list(src.tree)) {
      const prior = j.before[n.id],
        next = j.target[j.refs[n.id] ?? n.id]
      const matches = (k: typeof prior | undefined) => !!k && same({ ...n, pos: k.pos }, k)
      if (!matches(prior) && !matches(next)) throw Error('写回中断后检测到新的本地内容，请备份后重新合并')
    }
    for (const id of Object.keys(j.before))
      if (!src.tree[id] && !src.tree[j.refs[id]] && j.target[j.refs[id] ?? id])
        throw Error('写回期间检测到本地删除，请备份后重新合并')
  }
  if (Object.keys(j.refs).length && !ok(j.target)) await rebind(src, j.refs)
  await apply(src, j.target)
  await write('state', j.state)
  await write('lastCheck', undefined)
  await write('rules', j.state.rules)
  await write('setup', { head: j.state.file.env.head })
  await write('draft', undefined)
  if (j.mobileSignature) await finishMobileReview(j.mobileSignature)
  await write('preview', undefined)
  await write('journal', undefined)
  await write('issue', undefined)
  await write('dirty', false)
}
export async function recover(j: Journal, src: Source, file: File, raw: string) {
  if (j.step === 'applying' && j.state.file.sha !== file.sha)
    throw Error('中断期间远端已改变，请备份并重新接入')
  if (j.step === 'sending') {
    const server = await unpack(file.env, raw)
    if (server.writeId !== j.expected) {
      if (file.sha === j.state.file.sha) {
        await write('journal', undefined)
        return false
      }
      throw Error('提交结果已发生变化，请备份后重新合并')
    }
    j.state.file = file
    j.step = 'applying'
    await write('journal', j)
  }
  await finish(j, src)
  return true
}
export async function run(o: SyncOptions = {}) {
  const key = await currentKey(),
    setup = await read<Setup>('setup'),
    s = await settings()
  if (!key || !setup) throw Error('请先解锁')
  if (setup.awaitingSave) throw Error('请先保存并验证恢复码')
  const state = await read<State>('state')
  const oldPreview = await read<Preview>('preview')
  const journal = await read<Journal>('journal')
  if (o.automatic && (s.paused || (!state && !journal) || (oldPreview && !journal))) return
  const gh = await remote()
  let file: File | undefined
  try {
    file = await gh.get(state?.file)
  } catch (e) {
    if (!(setup.initial && !state && e instanceof HttpError && e.status === 404)) throw e
  }
  if (file && (await digest(file.env.head)) !== (await digest(setup.head))) {
    await remember()
    throw Error('书签库凭据已更新或不匹配，请重新解锁后同步')
  }
  const src = await scan(s.library)
  if (journal) {
    if (file && (await recover(journal, src, file, key))) return
    if (!file) throw Error('上次提交结果未知，请核实仓库后再接入')
  }
  const v = file ? await unpack(file.env, key) : setup.initial
  if (!v || v.id !== setup.head.id) throw Error('快照不匹配，已阻止写入')
  const rules = (await read<Rule[]>('rules')) ?? []
  // Select any number of exclusions locally before sending the first byte.
  const staged = await draft()
  const d = o.decision
  if (!state && d && (d.kind === 'exclude' || d.kind === 'include')) {
    const scope = d.global ? 'global' : 'local'
    staged[scope] = staged[scope].filter((r) => r.id !== d.id)
    if (d.kind === 'exclude') staged[scope].push(await rule(src.tree, d.id))
    await write('draft', staged)
    await write('preview', undefined)
    return
  }
  if (!state) rules.push(...staged.local)
  const mode = state && v.generation > state.base.generation ? 'pull' : (o.mode ?? 'merge')
  if (o.approve && (!oldPreview || oldPreview.hash !== o.approve || oldPreview.mode !== mode))
    throw Error('原预览已失效，请重新预览')
  if (d?.kind === 'undo' && !oldPreview?.danger) throw Error('删除预览已失效，请重新同步')
  if (!file && mode === 'pull') throw Error('空仓库不允许覆盖本地')
  if (o.decision && ['resolve', 'restore'].includes(o.decision.kind) && state?.base.writeId !== v.writeId)
    throw Error('云端已更新，请先同步再选择')
  let local = src.tree
  const restoreData =
    o.imported ??
    (o.backup !== undefined
      ? (await read<Backup[]>('backups'))?.find((b) => b.at === o.backup)?.data
      : undefined)
  if (o.approve && oldPreview?.restoring && !restoreData)
    throw Error('备份恢复窗口已关闭，请取消预览后重新选择备份')
  if (o.backup !== undefined && !restoreData) throw Error('未找到备份')
  if (restoreData) {
    const archived = await unpackBackup(restoreData, setup.head, key)
    if (archived.id !== v.id || mode !== 'push') throw Error('备份与当前书签库不匹配')
    local = archived.tree
  }
  const candidate = await plan({
    base: state?.base,
    local,
    remote: v,
    mode,
    limits: s,
    now: Date.now(),
    decision: o.decision,
    localRules: rules,
    initialExclusions: state ? [] : staged.global,
  })
  const { v: next, changed, matched, danger, replacement, remoteDiff, localDiff } = candidate
  let target = candidate.localTarget
  if (restoreData) {
    // Apply local exclusions against the current tree, not just the backup.
    target = (
      await plan({
        base: next,
        remote: next,
        mode: 'pull',
        local: src.tree,
        limits: s,
        now: Date.now(),
        localRules: rules,
      })
    ).localTarget
    Object.assign(localDiff, counts(src.tree, target))
  }
  validate(next)
  checkTree(target)
  const folders = missingRoots(src, target)
  const retained = retainedOnApply(src, target, restoreData ? {} : matched)
  const mobileReview = src.binding?.mobileReview
  const reviewContext = mobileReview
    ? [mobileReview, src.binding?.signature, src.binding?.hiddenMobileId]
    : []
  const need = !state || mode !== 'merge' || danger || o.decision?.kind === 'include' || !!o.approve
  if (
    d?.kind === 'undo' &&
    oldPreview?.hash !==
      (await digest([
        mode,
        v.writeId,
        file?.sha,
        src.tree,
        local,
        rules,
        staged,
        s,
        oldPreview?.decision,
        undefined,
        ...(oldPreview?.folders?.length ? [oldPreview.folders] : []),
        ...(oldPreview?.retained?.length ? [oldPreview.retained] : []),
        ...reviewContext,
      ]))
  )
    throw Error('数据已变化，请取消预览后重新同步')
  if ((need && !replacement) || folders.length || mobileReview || (o.approve && oldPreview?.mobileReview)) {
    const hash = await digest([
      mode,
      v.writeId,
      file?.sha,
      src.tree,
      local,
      rules,
      staged,
      s,
      o.decision,
      restoreData?.payload.iv,
      ...(folders.length ? [folders] : []),
      ...(retained.length ? [retained] : []),
      ...reviewContext,
    ])
    if (o.approve !== hash || oldPreview?.hash !== hash) {
      const names = [
        ...list(v.tree)
          .filter((n) => !next.tree[n.id] && n.url)
          .map((n) => '云端 · ' + n.title),
        ...list(src.tree)
          .filter((n) => !target[matched[n.id] ?? n.id] && n.url)
          .map((n) => '本地 · ' + n.title),
      ]
      await write('preview', {
        restoring: !!restoreData,
        hash,
        mode,
        changes: remoteDiff,
        local: localDiff,
        danger,
        mobileReview,
        names,
        folders,
        ...(retained.length ? { retained } : {}),
        decision: o.decision,
      } satisfies Preview)
      if (o.approve) throw Error('数据已变化，请重新检查预览')
      return
    }
  }
  if (!state || replacement || mode !== 'merge' || localDiff.remove > 0 || danger || mobileReview) {
    await snapshot(
      setup.head,
      key,
      { ...(state?.base ?? v), tree: src.tree },
      replacement ? '接收覆盖前' : '本地变更前',
    )
    if ((mode === 'push' || danger || mobileReview) && file)
      await snapshot(
        setup.head,
        key,
        v,
        mobileReview ? '移动书签变化前云端' : danger ? '大量删除前云端' : '覆盖前云端',
      )
  }
  const shouldSend = changed || !file
  if (!file && !changed) {
    next.rev++
    next.writeId = uid()
  }
  // A clean poll must not rewrite the complete local journal every time.
  if (
    state &&
    file &&
    !shouldSend &&
    !o.decision &&
    !oldPreview &&
    mode === 'merge' &&
    file.sha === state.file.sha &&
    equivalent(src.tree, target)
  ) {
    await write('lastCheck', Date.now())
    await write('issue', undefined)
    await write('dirty', false)
    return
  }
  const env = shouldSend ? await pack(setup.head, key, next) : file!.env
  const j: Journal = {
    mobileSignature: mobileReview ? src.binding?.signature : undefined,
    before: src.tree,
    refs: restoreData ? {} : matched,
    target,
    step: shouldSend ? 'sending' : 'applying',
    expected: next.writeId,
    state: {
      base: next,
      rules: candidate.rules,
      time: Date.now(),
      file: { env, sha: file?.sha ?? '', etag: shouldSend ? undefined : file?.etag },
    },
  }
  const live = await scan(s.library)
  if (
    !equivalent(src.tree, live.tree) ||
    src.binding?.signature !== live.binding?.signature ||
    mobileReview !== live.binding?.mobileReview
  )
    throw Error('本地已有新变化，请重新同步')
  await write('journal', j)
  if (shouldSend) {
    try {
      j.state.file = await gh.put(env, file?.sha)
    } catch (e) {
      if (e instanceof HttpError && e.status >= 400 && e.status < 500) await write('journal', undefined)
      throw e
    }
    j.step = 'applying'
    await write('journal', j)
  }
  await finish(j, src)
}
export async function sync(o: SyncOptions = {}) {
  for (let retry = 0; ; retry++) {
    try {
      return await run(o)
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 409 && retry < 2)) throw e
      o = { ...o, approve: undefined }
    }
  }
}
export async function startOver() {
  await backupLocal()
  await write('state', undefined)
  await write('journal', undefined)
  await write('preview', undefined)
  await write('issue', undefined)
}
export type { Preview, State, Backup, Setup }
