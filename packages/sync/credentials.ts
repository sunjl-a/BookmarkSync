import { digest, pack, rotate, unlock, unpack, type Header } from '../crypto'
import { currentKey, read, remember, write } from '../storage'
import { remote, snapshot, type Setup, type State } from './engine'
import { HttpError, type File } from '../github'
import { uid } from '../core/model'

// Staged headers contain wrapped keys only. Tab closure, worker suspension,
// and cancelled downloads cannot replace a working remote credential.
type Pending = { head: Header; source: string; expires: number }
async function ready() {
  const raw = await currentKey(),
    setup = await read<Setup>('setup'),
    state = await read<State>('state')
  if (!raw || !setup || !state || setup.initial) throw Error('请解锁并完成首次同步')
  if ((await read('journal')) || (await read('preview'))) throw Error('请先完成同步或取消预览')
  if ((await digest(setup.head)) !== (await digest(state.file.env.head))) throw Error('请先同步最新书签库')
  return { raw, state, head: setup.head }
}

export async function prepareChange(password: string, newPassword?: string) {
  const { raw, state, head } = await ready()
  if (!password || (await unlock(head, password)) !== raw) throw Error('当前同步密码验证失败')
  if (newPassword === password) throw Error('新密码与当前密码相同')
  const next = await rotate(head, raw, newPassword ?? password)
  await write('pendingChange', {
    head: next.head,
    source: state.file.sha,
    expires: Date.now() + 15 * 60 * 1000,
  } satisfies Pending)
  return next.recovery
}

export async function commitChange(code: string) {
  const { raw, state, head } = await ready()
  const pending = await read<Pending>('pendingChange')
  if (!pending || pending.expires <= Date.now() || pending.source !== state.file.sha)
    throw Error('本次预览已过期或书签库已更新，请重新生成并保存')
  const key = await unlock(pending.head, code, true).catch(() => {
    throw Error('恢复码不匹配，请从刚保存的副本中重新读取')
  })
  const permanent = !!(await read('unlock'))
  const gh = await remote()
  const file = await gh.get()
  if (file.sha !== pending.source || (await digest(file.env.head)) !== (await digest(head)))
    throw Error('云端已更新，未提交更改。请先同步再重新生成')
  const vault = await unpack(file.env, raw)
  if (
    vault.id !== head.id ||
    vault.rev !== state.base.rev ||
    vault.writeId !== state.base.writeId ||
    (await digest(file.env)) !== (await digest(state.file.env))
  )
    throw Error('本机与云端不一致，请先同步')
  await snapshot(head, raw, vault, '凭据变更前云端')
  // Rotate only the encryption and revision, never apply a bookmark diff.
  const next = { ...vault, rev: vault.rev + 1, writeId: uid() }
  const env = await pack(pending.head, key, next)
  if ((await digest(await unpack(env, key))) !== (await digest(next))) throw Error('重新加密校验失败')
  let uploaded: File | undefined
  try {
    uploaded = await gh.put(env, file.sha)
  } catch (e) {
    if (e instanceof HttpError && e.status >= 400 && e.status < 500) throw e
    // Unknown response: read back the exact envelope before acknowledging.
  }
  try {
    const verified = await gh.get()
    if (
      (uploaded && verified.sha !== uploaded.sha) ||
      (await digest(verified.env)) !== (await digest(env)) ||
      (await digest(await unpack(verified.env, key))) !== (await digest(next))
    )
      throw Error('提交未核实')
    await remember(key, permanent)
    await write('setup', { head: verified.env.head })
    await write('state', { ...state, base: next, file: verified })
    await write('pendingChange', undefined)
    await write('issue', undefined)
  } catch {
    await remember()
    throw Error('提交结果待核对。请保留新旧凭据，联网后先用新恢复码解锁，若失败再试原密码。')
  }
}
