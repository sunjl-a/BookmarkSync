import { supportsPorts, requestPort, notify } from './transport'
import { prepareChange, commitChange } from '../../../packages/sync/credentials'
import { scan, apply, usesNative, rootChangeIssue } from '../../../packages/adapters/bookmarks'
import { read, write, remember, currentKey } from '../../../packages/storage'
import {
  confirmInitial,
  retryInitial,
  draft,
  sync,
  connect,
  settings,
  backupLocal,
  startOver,
  type Backup,
  type State,
  type Setup,
  type Preview,
  type SyncOptions,
  type Settings,
} from '../../../packages/sync/engine'
import { begin, poll, type Config } from '../../../packages/github'
import {
  checkTree,
  normalize,
  uid,
  descendants,
  pick,
  type Item,
  type Rule,
} from '../../../packages/core/model'

export type Command =
  | { op: 'status' | 'lock' | 'backup' | 'reset' | 'poll' | 'cancel' | 'disconnect' }
  | { op: 'confirmInitial' | 'commitChange'; code: string }
  | { op: 'retryInitial'; password: string }
  | { op: 'prepareChange'; password: string; newPassword?: string }
  | { op: 'cancelChange' }
  | { op: 'login'; config: Config; library: boolean }
  | { op: 'unlock'; password: string; recovery: boolean; keep: boolean; create: boolean }
  | { op: 'sync'; options: SyncOptions }
  | { op: 'settings'; value: Settings }
  | { op: 'export'; at: number }
  | { op: 'edit'; item: Item; remove?: boolean }
const alarm = 'remote-check'
async function schedule() {
  const s = await settings()
  if (!chrome.alarms?.get) return
  const current = await chrome.alarms.get(alarm)
  if (current?.periodInMinutes !== s.minutes)
    await chrome.alarms.create(alarm, { periodInMinutes: s.minutes })
}
async function status() {
  const config = await read<Config>('cfg'),
    key = await currentKey(),
    s = await settings()
  const state = key ? await read<State>('state') : undefined
  const setup = await read<Setup>('setup')
  let scanIssue = typeof chrome.alarms?.get === 'function' ? '' : '当前浏览器不支持定时检查，请使用立即同步'
  const src = key
    ? await scan(s.library).catch((e: Error) => {
        scanIssue = e.message
        return undefined
      })
    : undefined
  const staged = key && !state ? await draft() : { local: [], global: [] }
  const backups = key ? ((await read<Backup[]>('backups')) ?? []).map(({ side, at }) => ({ side, at })) : []
  const base = state?.base
  let issue = await read<string>('issue')
  if (src?.binding && issue === rootChangeIssue) {
    await write('issue', undefined)
    issue = undefined
    await badge()
  }
  return {
    supportsRootMapping: true,
    workerVersion: chrome.runtime.getManifest().version,
    barOnly: !!src?.binding?.barOnly,
    mobileReview: src?.binding?.mobileReview,
    native: usesNative(),
    config,
    settings: s,
    authorized: !!(await read('token')),
    unlocked: !!key,
    configured: !!setup,
    hasVault: !!setup && !setup.initial,
    hasState: !!state,
    awaitingSave: !!setup?.awaitingSave,
    issue: scanIssue || issue,
    dirty: !!(await read('dirty')),
    interrupted: !!(await read('journal')),
    time: state ? ((await read<number>('lastCheck')) ?? state.time) : undefined,
    tree: src?.tree,
    skipped: src?.skipped,
    skippedItems: src?.skippedItems ?? [],
    retainedFolders: src?.retainedFolders ?? [],
    preview: key ? await read<Preview>('preview') : undefined,
    localRules: key ? [...((await read<Rule[]>('rules')) ?? []), ...staged.local] : [],
    globalRules: base?.excluded ?? staged.global,
    conflicts: base?.conflicts ?? {},
    trash: base?.trash ?? {},
    backups,
  }
}
export type View = Awaited<ReturnType<typeof status>>
async function handle(m: Command) {
  if (m.op === 'status') return status()
  if (m.op === 'login') {
    const prior = await read<Config>('cfg'),
      s = await settings()
    if (
      (await read('setup')) &&
      (prior?.repo !== m.config.repo || prior.client !== m.config.client || s.library !== m.library)
    )
      throw Error('此配置已绑定书签库，请使用原配置重新登录')
    const result = await begin(m.config)
    if (prior?.repo !== m.config.repo && !(await read('setup'))) await write('repoId', undefined)
    await write('cfg', m.config)
    await write('settings', { ...s, library: m.library })
    return result
  }
  if (m.op === 'poll') {
    const cfg = await read<Config>('cfg')
    if (!cfg) throw Error('请先发起登录')
    return poll(cfg)
  }
  if (m.op === 'lock' || m.op === 'disconnect') {
    await remember()
    await write('pendingChange', undefined)
    if (m.op === 'disconnect') {
      await write('token', undefined)
      await write('attempt', undefined)
    }
    return
  }
  if (m.op === 'unlock') return connect(m.password, m.recovery, m.keep, m.create)
  if (!(await currentKey())) throw Error('书签库已锁定')
  if (m.op === 'confirmInitial') return confirmInitial(m.code)
  if (m.op === 'retryInitial') return retryInitial(m.password)
  if ((await read<Setup>('setup'))?.awaitingSave) throw Error('请先保存并验证恢复码')
  switch (m.op) {
    case 'prepareChange':
      return prepareChange(m.password, m.newPassword)
    case 'commitChange':
      return commitChange(m.code)
    case 'cancelChange':
      return write('pendingChange', undefined)
    case 'sync':
      await sync(m.options)
      await write('issue', undefined)
      break
    case 'cancel':
      await write('preview', undefined)
      break
    case 'backup':
      await backupLocal()
      break
    case 'reset':
      await startOver()
      break
    case 'export':
      return (await read<Backup[]>('backups'))?.find((b) => b.at === m.at)?.data
    case 'settings': {
      const s = m.value
      if (
        ![s.count, s.min, s.minutes, s.percent].every((v) => Number.isSafeInteger(v) && v > 0) ||
        s.percent > 100 ||
        s.minutes > 1440 ||
        ![0, 7, 15, 30, 90].includes(s.days)
      )
        throw Error('请检查间隔和删除阈值')
      await write('settings', { ...s, library: (await settings()).library })
      await schedule()
      break
    }
    case 'edit': {
      const src = await scan((await settings()).library)
      const n = m.item,
        t = structuredClone(src.tree)
      if (m.remove) {
        if (!t[n.id]) throw Error('书签不存在')
        await apply(src, normalize(pick(t, descendants(t, [n.id]), false)))
      } else {
        const id = n.id || uid()
        if (n.id && !t[id]) throw Error('原书签已不存在，请刷新后再试')
        t[id] = { ...n, id }
        checkTree(t)
        if (n.url) t[id].url = new URL(n.url).href
        await apply(src, normalize(t))
      }
      await dirty()
      break
    }
  }
}
let tail = Promise.resolve()
function serial<T>(fn: () => Promise<T>) {
  const task = tail.then(fn)
  tail = task.then(
    () => {},
    () => {},
  )
  return task
}
async function auto() {
  if (!(await currentKey()) || !(await read('token'))) return
  try {
    const s = await settings()
    if (
      (await read<Setup>('setup'))?.awaitingSave ||
      s.paused ||
      ((await read('preview')) && !(await read('journal')))
    )
      return
    await sync({ automatic: true })
  } catch (e) {
    await write('issue', String((e as Error).message))
  }
  await badge()
  notify({ op: 'refresh' })
}
async function badge() {
  const pending = !!(await read('issue')) || !!(await read('preview'))
  await chrome.action?.setBadgeText({ text: pending ? '!' : '' })
}
let timer: ReturnType<typeof setTimeout>
async function dirty() {
  await write('dirty', true)
  clearTimeout(timer)
  timer = setTimeout(() => void serial(auto), 5000)
}
function localPage(sender?: chrome.runtime.MessageSender) {
  return sender?.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL(''))
}
function dispatch(m: Command, reply: (response: unknown) => void) {
  serial(async () => {
    try {
      const data = await handle(m)
      reply({ ok: true, data })
    } catch (e) {
      const error = (e as Error).message
      if (m.op === 'sync') await write('issue', error)
      reply({ ok: false, error })
    }
    if (m.op !== 'status') await badge()
    if (m.op === 'lock' || m.op === 'disconnect' || m.op === 'commitChange' || m.op === 'confirmInitial')
      notify({ op: m.op === 'lock' || m.op === 'disconnect' ? 'locked' : 'refresh' })
  })
}
chrome.runtime.onMessage.addListener((m: Command, sender, reply) => {
  if (!localPage(sender)) return
  dispatch(m, reply)
  return true
})
if (supportsPorts()) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== requestPort || !localPage(port.sender)) {
      port.disconnect()
      return
    }
    let open = true
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError
      open = false
    })
    const receive = (m: Command) => {
      port.onMessage.removeListener(receive)
      dispatch(m, (response) => {
        if (!open) return
        // The toolbar popup can disappear during the async bookmark scan.
        try {
          port.postMessage(response)
        } catch {
          port.disconnect()
        }
      })
    }
    port.onMessage.addListener(receive)
  })
}
globalThis.addEventListener('online', () => void serial(auto))
chrome.alarms?.onAlarm?.addListener((a) => {
  if (a.name === alarm) void serial(auto)
})
chrome.runtime.onInstalled.addListener(() => void serial(schedule))
chrome.runtime.onStartup?.addListener(
  () =>
    void serial(async () => {
      await schedule()
      await auto()
    }),
)
if (usesNative()) {
  const b = chrome.bookmarks
  for (const event of [
    b.onCreated,
    b.onChanged,
    b.onMoved,
    b.onChildrenReordered,
    b.onRemoved,
    b.onImportEnded,
  ])
    event?.addListener(() => void dirty())
}
void serial(schedule)
