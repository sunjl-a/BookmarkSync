import { supportsPorts, rpc, subscribe } from './transport'
import { SaveRecovery, Security } from './Security'
import { useState, useEffect, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  list,
  path,
  validURL,
  type Item,
  type Mode,
  type Tree,
  type Rule,
} from '../../../packages/core/model'
import type { Command, View } from './background'
import type { SyncOptions, Settings } from '../../../packages/sync/engine'
import './style.css'

const popup = location.search === '?popup'
if (popup) document.body.classList.add('popup')
const clock = (ms?: number) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '尚未同步')
const modes = { merge: '合并书签', push: '本地覆盖云端', pull: '云端覆盖本地' }
const labels: Record<string, string> = {
  bar: '书签栏',
  other: '其他书签',
  mobile: '移动书签',
  barAccount: '账号书签栏',
  otherAccount: '账号其他书签',
  mobileAccount: '账号移动书签',
}
const formatRoute = (segments: string[]) =>
  segments.map((x, i) => (i ? x : (labels[x] ?? x))).join(' / ')
const route = (t: Tree, n: Item) => formatRoute(path(t, n))
const roots = ['bar', 'other']
function Logo() {
  return (
    <div className="logo">
      <svg width="32" height="34" viewBox="0 0 32 34" fill="none" aria-hidden="true">
        <path d="M5 5Q5 2 8 2H24Q27 2 27 5V31L16 24L5 31Z" fill="#127963" />
        <path
          d="M11 16a5.4 5.4 0 0 1 9-6l2 2M22 8v4h-4m3 3a5.4 5.4 0 0 1-9 5l-2-2m0 4v-4h4"
          stroke="white"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      BookmarkSync
    </div>
  )
}
function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  )
}
function Download(data: unknown) {
  if (!data) throw Error('未找到备份')
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/octet-stream' }))
  const a = document.createElement('a')
  a.href = url
  a.download = 'BookmarkSync-' + Date.now() + '.bin'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
}
const tabs = ['同步概览', '书签管理', '排除文件夹', '冲突与恢复', '同步设置']
function App() {
  const [v, set] = useState<View>(),
    [error, fail] = useState(''),
    [busy, wait] = useState(false),
    [tab, go] = useState(0),
    [code, show] = useState(''),
    [recovery, save] = useState(''),
    [secret, secretSet] = useState(''),
    [recoveryMode, useCode] = useState(false),
    [keep, keepSet] = useState(false),
    [mode, choose] = useState<Mode>('merge'),
    [next, stage] = useState<SyncOptions>({}),
    [notice, say] = useState('')
  const refresh = async () => set(await rpc<View>({ op: 'status' }))
  useEffect(() => {
    const load = () => void refresh().catch((e) => fail(e.message))
    const onUpdate = (m: { op: string }) => {
      if (m.op === 'locked') {
        save('')
        secretSet('')
        stage({})
        go(0)
      }
      if (m.op === 'refresh' || m.op === 'locked') load()
    }
    load()
    window.addEventListener('focus', load)
    const unsubscribe = subscribe(onUpdate)
    return () => {
      window.removeEventListener('focus', load)
      unsubscribe()
    }
  }, [])
  async function act(fn: () => Promise<unknown>, ok = '') {
    wait(true)
    fail('')
    say('')
    try {
      await fn()
      say(ok)
    } catch (e) {
      fail((e as Error).message)
    } finally {
      await refresh().catch((e) => fail(e.message))
      wait(false)
    }
  }
  useEffect(() => {
    if (!code) return
    let stopped = false,
      checking = false
    const t = setInterval(async () => {
      if (checking) return
      checking = true
      try {
        if ((await rpc({ op: 'poll' })) && !stopped) {
          show('')
          await refresh()
        }
      } catch (e) {
        if (!stopped) {
          show('')
          fail((e as Error).message)
        }
      } finally {
        checking = false
      }
    }, 2000)
    return () => {
      stopped = true
      clearInterval(t)
    }
  }, [code])
  const cmd = (m: Command, ok = '') => act(() => rpc(m), ok)
  const doSync = (options: SyncOptions = {}) => {
    stage(options)
    return cmd({ op: 'sync', options })
  }
  const sync = () => doSync()
  function screen() {
    if (!v && error)
      return (
        <section role="alert">
          <Logo />
          <p className="warn">{error}</p>
          <button onClick={() => location.reload()}>重新读取</button>
          {supportsPorts() && (
            <p>
              <a href="check.html" target="_blank" rel="noreferrer">
                打开静态对照页
              </a>
            </p>
          )}
        </section>
      )
    if (!v) return <p>正在读取本地配置…</p>
    if (!v.supportsRootMapping || v.workerVersion !== chrome.runtime.getManifest().version)
      return (
        <p className="warn">
          扩展后台仍在运行旧版。请前往浏览器的扩展管理页，点击 BookmarkSync
          的「重新加载」，然后重新打开插件。请勿卸载。
        </p>
      )
    const { config, settings: s, unlocked, authorized, preview, tree, issue } = v
    const count = tree ? list(tree).filter((n) => n.url).length : undefined
    const status = !authorized
      ? '尚未连接'
      : !unlocked
        ? '书签库已锁定'
        : v.interrupted
          ? '写入待核对'
          : preview
            ? '待确认'
            : issue || v.mobileReview
              ? '需要处理'
              : s.paused
                ? '已暂停'
                : !v.hasState
                  ? '等待首次同步'
                  : v.dirty
                    ? '本地有变化'
                    : '已连接'
    const open = () => chrome.tabs.create({ url: chrome.runtime.getURL('index.html') })
    if (popup)
      return (
        <>
          <div className="row">
            <Logo />
            <span className="tag">{status}</span>
          </div>
          <p>{config?.repo ?? '通过你的 GitHub 私有仓库，在电脑间同步加密书签。'}</p>
          {unlocked && (
            <p>
              {count === undefined ? '本机书签读取失败' : count + ' 条书签'} · {clock(v.time)}
            </p>
          )}
          {issue && <p className="warn">{issue}</p>}
          <div className="row">
            <button onClick={open}>{!authorized ? '开始设置' : !unlocked ? '解锁书签库' : '管理书签'}</button>
            {unlocked && tree && v.hasState && !preview && (
              <button className="minor" onClick={sync}>
                {v.mobileReview && !preview ? '预览同步' : '立即同步'}
              </button>
            )}
            {s.library && unlocked && count !== undefined && (
              <button
                className="minor"
                onClick={() =>
                  act(async () => {
                    const t = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]
                    if (!t.url || !validURL(t.url)) throw Error('当前页面不支持收藏')
                    await rpc({
                      op: 'edit',
                      item: { id: '', title: t.title ?? t.url, url: t.url, parent: 'bar', pos: count },
                    })
                  }, '已收藏当前页')
                }
              >
                收藏此页
              </button>
            )}
          </div>
        </>
      )
    const nav = (
      <aside>
        <Logo />
        <div className="nav">
          {tabs.map((name, i) => (
            <button
              key={name}
              className={i === tab ? 'active' : 'navbtn'}
              disabled={(!unlocked || v.awaitingSave) && i > 0}
              onClick={() => {
                go(i)
                fail('')
                say('')
              }}
            >
              {name}
              {i === 3 && Object.keys(v.conflicts).length ? ' · ' + Object.keys(v.conflicts).length : ''}
            </button>
          ))}
        </div>
        <div className="foot">
          个人版 · {chrome.runtime.getManifest().version}
          <br />
          {s.library ? '插件书签库' : '浏览器收藏夹'}
        </div>
      </aside>
    )
    const login = (
      <Card title="连接 GitHub 私有仓库">
        <p>
          在自己的 GitHub 账号下注册私有 GitHub App，启用 Device
          Flow，安装时仅选择专用私有仓库并授予内容读写权限。
        </p>
        <p>
          <a href="https://github.com/settings/apps" target="_blank" rel="noreferrer">
            管理 GitHub App ↗
          </a>
          　
          <a href="https://github.com/new" target="_blank" rel="noreferrer">
            新建私有仓库 ↗
          </a>
        </p>
        {code ? (
          <>
            <p>只在 GitHub 官方页面输入本窗口显示的短码。请保留本页等待授权完成。</p>
            <h1>{code}</h1>
            <a href="https://github.com/login/device" target="_blank" rel="noreferrer">
              打开 GitHub 设备授权页 ↗
            </a>
            <button className="minor" onClick={() => show('')}>
              取消
            </button>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const f = new FormData(e.currentTarget)
              void act(async () =>
                show(
                  await rpc<string>({
                    op: 'login',
                    config: { client: String(f.get('client')).trim(), repo: String(f.get('repo')).trim() },
                    library: !v.native || f.has('lib'),
                  }),
                ),
              )
            }}
          >
            <label>
              应用 Client ID
              <input name="client" required defaultValue={config?.client} placeholder="不是 Client Secret" />
            </label>
            <label>
              仓库路径
              <input
                name="repo"
                required
                defaultValue={config?.repo}
                placeholder="GitHub 用户名 / 仓库名（不含空格）"
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                name="lib"
                defaultChecked={s.library || !v.native}
                disabled={!v.native}
              />
              使用插件内书签库{!v.native ? '（未检测到原生书签接口）' : ''}
            </label>
            <button>使用 GitHub 登录</button>
          </form>
        )}
      </Card>
    )
    const unlock = (
      <Card title={v.configured ? '解锁书签库' : '接入加密书签库'}>
        <p>{config?.repo} · 同步密码独立于 GitHub 密码。初始化仅适用于还没有快照的私有仓库。</p>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const create = (e.nativeEvent as SubmitEvent).submitter?.id === 'new'
            void act(async () => {
              const result = await rpc<string>({
                op: 'unlock',
                password: secret,
                keep,
                recovery: recoveryMode,
                create,
              })
              save(result)
              secretSet('')
              go(0)
            })
          }}
        >
          <label>
            {recoveryMode ? '恢复码' : '同步密码'}
            <input
              required
              type="password"
              autoComplete="off"
              value={secret}
              onChange={(e) => secretSet(e.target.value)}
              placeholder={recoveryMode ? '输入保存的恢复码' : '新密码至少 10 个字符'}
            />
          </label>
          <label className="check">
            <input type="checkbox" checked={recoveryMode} onChange={(e) => useCode(e.target.checked)} />
            使用恢复码
          </label>
          <label className="check">
            <input type="checkbox" checked={keep} onChange={(e) => keepSet(e.target.checked)} />
            在此浏览器记住解锁状态（仅限可信设备）
          </label>
          <div className="row">
            <button>解锁已有书签库</button>
            {!v.configured && !recoveryMode && (
              <button id="new" className="minor">
                初始化新库
              </button>
            )}
          </div>
        </form>
        <button className="text" onClick={() => cmd({ op: 'disconnect' })}>
          重新连接 GitHub
        </button>
      </Card>
    )
    const previewCard = tree && preview && (
      <Card title={preview.danger ? '大量删除，等待确认' : '请核对同步预览'}>
        <p>{preview.restoring ? '恢复备份并覆盖同步数据' : modes[preview.mode]} · 仅操作同步范围内的书签</p>
        <div className="tiles">
          {(
            [
              ['当前浏览器', preview.local],
              ['GitHub 私有仓库', preview.changes],
            ] as const
          ).map(([name, c]) => (
            <div key={name}>
              <strong>{name}</strong>
              <p>
                新增 {c.add}　移除 {c.remove}　修改 {c.edit}
              </p>
            </div>
          ))}
        </div>
        {preview.mobileReview && (
          <p className="warn">
            {preview.mobileReview === 'hidden'
              ? '浏览器不再显示原移动书签目录。请核对下方移除清单，尤其是其他设备仍需要的移动书签。'
              : '原移动书签目录重新出现。请核对新增、移除和目录位置。'}
            确认后才会应用本次变化，取消预览不会恢复已删除的书签。
          </p>
        )}
        {preview.folders?.map(({ root, title, inBar }) => (
          <p className="warn" key={root}>
            本机未直接使用「{labels[root]}」。确认后将在「{inBar ? '收藏栏' : '其他收藏夹'}」下新建「{title}
            」，其中的书签仍与原目录同步。请保留此文件夹的位置和名称。
          </p>
        ))}
        {preview.retained && preview.retained.length > 0 && (
          <div className="warn">
            <p>
              以下本机目录包含不支持同步或受保护的项目，确认后将保留在本机以免丢失这些项目，且不会回传云端：
            </p>
            {preview.retained.map((folder, i) => (
              <div key={i} className="retainedEntry">
                <strong>{formatRoute(folder.path)}</strong>
                {folder.items.length > 0 ? (
                  folder.items.map((item, j) => (
                    <small key={j}>
                      {formatRoute(item.path)} · {item.title || '未命名'}
                      {item.url ? ' · ' + item.url : ''}（
                      {item.reason === 'unmodifiable' ? '受管项目' : '不支持的网址'}）
                    </small>
                  ))
                ) : (
                  <small>包含本机保留子目录</small>
                )}
              </div>
            ))}
          </div>
        )}
        {preview.names.length > 0 && (
          <details open={preview.mobileReview ? true : undefined}>
            <summary>查看将移除的书签（{preview.names.length}）</summary>
            {preview.names.map((n, i) => (
              <p key={i}>{n}</p>
            ))}
          </details>
        )}
        <div className="row">
          <button
            onClick={() => {
              if (
                preview.mode !== 'merge' &&
                !confirm(
                  '再次确认：覆盖前将自动备份。' +
                    (preview.mode === 'push'
                      ? '其他已接入设备也将采用新版本。'
                      : '本地独有的同步内容将被移除。'),
                )
              )
                return
              void doSync({
                ...(preview.restoring ? next : {}),
                mode: preview.mode,
                decision: preview.decision,
                approve: preview.hash,
              })
            }}
          >
            确认{modes[preview.mode]}
          </button>
          {preview.danger && !preview.decision && (
            <button className="minor" onClick={() => doSync({ decision: { kind: 'undo' } })}>
              撤销本次删除
            </button>
          )}
          <button className="minor" onClick={() => cmd({ op: 'cancel' })}>
            取消预览
          </button>
        </div>
      </Card>
    )
    const home = (
      <>
        <Card title="当前书签库">
          <div className="tiles">
            <div>
              本机书签<b>{count ?? '读取失败'}</b>
            </div>
            <div>
              待解决冲突<b>{Object.keys(v.conflicts).length}</b>
            </div>
            <div>
              回收站批次<b>{Object.keys(v.trash).length}</b>
            </div>
          </div>
          <p>
            上次成功同步　{clock(v.time)}　·　每 {s.minutes} 分钟检查
          </p>
          <p>仓库　{config?.repo}　·　本地加密</p>
          {v.mobileReview && !preview && (
            <p className="warn">
              {v.mobileReview === 'hidden' ? '浏览器已隐藏移动书签目录。' : '原移动书签目录重新出现。'}
              本次同步需要确认。点击「预览同步」查看两端变化，确认前不会改动书签或上传删除。
            </p>
          )}
          {v.barOnly && (
            <p>当前兼容模式仅同步收藏栏。另一个未标明用途的空目录保持不变，若其中出现内容将暂停同步。</p>
          )}
          {(!!v.skipped || v.retainedFolders.length > 0) && (
            <div className="warn">
              {!!v.skipped && <p>已跳过 {v.skipped} 个不支持的网址或受管节点，不参与同步。</p>}
              {v.retainedFolders.length > 0 && (
                <p>
                  已在本机保留 {v.retainedFolders.length}{' '}
                  个含未同步项目的目录，未删除且不回传云端；若需移除，请先在浏览器收藏夹中处理对应条目。
                </p>
              )}
              <details>
                <summary>
                  查看明细（
                  {v.skippedItems.length + v.retainedFolders.filter((f) => f.skippedCount === 0).length}）
                </summary>
                {v.skippedItems.map((item, i) => (
                  <p key={'s-' + i}>
                    {formatRoute(item.path)} · {item.title || '未命名'}
                    {item.url ? ' · ' + item.url : ''}（
                    {item.reason === 'unmodifiable' ? '受管项目' : '不支持的网址'}
                    {item.inRetained ? ' · 本机保留目录' : ''}）
                  </p>
                ))}
                {v.retainedFolders
                  .filter((f) => f.skippedCount === 0)
                  .map((folder, i) => (
                    <p key={'r-' + i}>
                      {formatRoute(folder.path)}
                      （本机保留目录已空，可在浏览器收藏夹中删除，或加入新书签恢复同步）
                    </p>
                  ))}
              </details>
            </div>
          )}
          {!tree ? (
            <p className="warn">无法统计本机书签，已停用同步和备份。请核对上方提示，保留原有收藏。</p>
          ) : v.hasState ? (
            <div className="row">
              <button disabled={!!preview} onClick={sync}>
                {v.mobileReview && !preview ? '预览同步' : '立即同步'}
              </button>
              <button
                className="minor"
                onClick={() => cmd({ op: 'settings', value: { ...s, paused: !s.paused } })}
              >
                {s.paused ? '继续自动同步' : '暂停自动同步'}
              </button>
            </div>
          ) : (
            <>
              <p>先设置要排除的目录，再预览两端差异。首次同步完成前不会自动上传。</p>
              <div className="row">
                <button className="minor" onClick={() => go(2)}>
                  选择排除目录
                </button>
                <select
                  aria-label="首次同步方式"
                  value={mode}
                  onChange={(e) => choose(e.target.value as Mode)}
                >
                  {Object.entries(modes).map(([k, t]) => (
                    <option key={k} value={k}>
                      {t}
                    </option>
                  ))}
                </select>
                <button disabled={!!preview} onClick={() => doSync({ mode })}>
                  预览同步
                </button>
              </div>
            </>
          )}
        </Card>
        <Card title="数据保护">
          <p>已排除的文件夹保留本地副本。浏览器自带的账号同步独立运行，也可能把变更传到其他设备。</p>
          <button
            disabled={!tree}
            className="minor"
            onClick={() => cmd({ op: 'backup' }, '已验证并保存本地快照')}
          >
            备份本地书签
          </button>
        </Card>
      </>
    )
    const rules = (rs: Rule[], global: boolean) =>
      rs.map((r) => (
        <div className="entry" key={r.id}>
          <span>
            {tree?.[r.id]?.title ?? '已排除目录 ' + r.id.slice(0, 6)} · {global ? '全局' : '本机'}
          </span>
          <button
            className="minor"
            onClick={() => doSync({ decision: { kind: 'include', id: r.id, global } })}
          >
            重新纳入
          </button>
        </div>
      ))
    const excluded = (
      <Card title="排除文件夹">
        <p>全局排除会移除当前云端副本，各浏览器保留本地内容。仅本机排除时其他设备不受影响。</p>
        {rules(v.globalRules, true)}
        {rules(v.localRules, false)}
        {tree &&
          list(tree)
            .filter((n) => !n.url && ![...v.globalRules, ...v.localRules].some((r) => r.id === n.id))
            .map((n) => (
              <div className="entry" key={n.id}>
                <span>{route(tree, n)}</span>
                {[true, false].map((global) => (
                  <button
                    key={String(global)}
                    className="minor"
                    onClick={() => {
                      if (global && !confirm('要让所有设备停止同步这个目录吗？各设备已有内容将保留。')) return
                      void doSync({ decision: { kind: 'exclude', id: n.id, global } })
                    }}
                  >
                    {global ? '全局排除' : '仅本机'}
                  </button>
                ))}
              </div>
            ))}
        {tree && !list(tree).some((n) => !n.url) && <p>当前没有自定义文件夹。</p>}
      </Card>
    )
    const describe = (n?: Item | null) =>
      n
        ? n.title +
          ' · ' +
          (n.url ?? '目录') +
          ' · ' +
          (tree?.[n.parent]?.title ?? labels[n.parent] ?? n.parent)
        : '删除此书签'
    const recoveryTab = (
      <>
        <Card title="需要你决定的冲突">
          {!Object.keys(v.conflicts).length && <p>没有待处理的冲突。</p>}
          {Object.entries(v.conflicts).map(([id, c]) => (
            <article key={id}>
              <p>原始版本　{describe(c.base)}</p>
              {(['a', 'b'] as const).map((side) => (
                <div className="entry" key={side}>
                  <span>{describe(c[side])}</span>
                  <button onClick={() => doSync({ decision: { kind: 'resolve', id, choice: side } })}>
                    采用此操作
                  </button>
                </div>
              ))}
              {c.a?.url && c.b?.url && (
                <button
                  className="minor"
                  onClick={() => doSync({ decision: { kind: 'resolve', id, choice: 'both' } })}
                >
                  两个都保留
                </button>
              )}
            </article>
          ))}
        </Card>
        <Card title="回收站">
          <p>保留时间按删除时的设置计算。清理后，历史密文仍可能存在于 Git 提交中。</p>
          {Object.entries(v.trash)
            .filter(([, b]) => !b.until || b.until > Date.now())
            .map(([id, b]) => (
              <div className="entry" key={id}>
                <span>
                  {list(b.items)[0]?.title} · {list(b.items).length} 项<br />
                  {clock(b.at)}
                </span>
                <button
                  className="minor"
                  onClick={() =>
                    doSync({
                      decision: {
                        kind: 'restore',
                        id,
                        parent: list(b.items).some(
                          (n) => !b.items[n.parent] && !labels[n.parent] && !tree?.[n.parent],
                        )
                          ? 'other'
                          : undefined,
                      },
                    })
                  }
                >
                  恢复
                </button>
              </div>
            ))}
        </Card>
        <Card title="本机备份">
          <p>备份仅存于当前浏览器。卸载前请导出。整库恢复会预览并覆盖同步数据。</p>
          <div className="row">
            <button onClick={() => cmd({ op: 'backup' }, '已备份')}>立即备份</button>
            <label className="minor">
              导入加密备份
              <input
                hidden
                type="file"
                accept=".bin"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file)
                    void act(async () => {
                      const options: SyncOptions = { imported: JSON.parse(await file.text()), mode: 'push' }
                      stage(options)
                      await rpc({ op: 'sync', options })
                    })
                }}
              />
            </label>
          </div>
          {v.backups.map((b, i) => (
            <div key={b.at + '-' + i} className="entry">
              <span>
                {b.side} · {clock(b.at)}
              </span>
              <button
                className="minor"
                onClick={() => act(async () => Download(await rpc({ op: 'export', at: b.at })))}
              >
                导出
              </button>
              <button className="minor" onClick={() => doSync({ mode: 'push', backup: b.at })}>
                恢复预览
              </button>
            </div>
          ))}
        </Card>
      </>
    )
    return (
      <div className="layout">
        {nav}
        <main>
          <header>
            <h1>{unlocked ? tabs[tab] : '欢迎使用'}</h1>
            <span className="tag">{status}</span>
            {unlocked && (
              <button
                className="minor"
                onClick={() => {
                  save('')
                  go(0)
                  void cmd({ op: 'lock' })
                }}
              >
                锁定
              </button>
            )}
          </header>
          {issue && issue !== error && <p className="warn">{issue}</p>}
          {tree && v.interrupted && (
            <Card title="上次写入尚未核对">
              <p>请先重试同步。如多次失败，可保留本地备份后重新预览合并。</p>
              <div className="row">
                <button onClick={sync}>重试核对</button>
                <button
                  className="minor"
                  onClick={() => {
                    if (confirm('备份当前本地书签，放弃中断任务并重新接入？')) void cmd({ op: 'reset' })
                  }}
                >
                  备份并重新接入
                </button>
              </div>
            </Card>
          )}
          {!authorized ? (
            login
          ) : !unlocked ? (
            unlock
          ) : v.awaitingSave ? (
            <SaveRecovery
              key={recovery ? 'fresh' : 'resume'}
              code={recovery}
              initial
              confirm={(value) =>
                void act(async () => {
                  await rpc({ op: 'confirmInitial', code: value })
                  save('')
                  go(0)
                }, '恢复码已验证')
              }
              retry={(password) =>
                void act(async () => save(await rpc<string>({ op: 'retryInitial', password })))
              }
            />
          ) : (
            <>
              {previewCard}
              {tab === 0 ? (
                home
              ) : !tree && tab !== 4 ? (
                <p>本机书签读取失败，请先在同步概览核对提示。</p>
              ) : tab === 1 ? (
                <Library tree={tree!} send={cmd} />
              ) : tab === 2 ? (
                excluded
              ) : tab === 3 ? (
                recoveryTab
              ) : (
                <>
                  {' '}
                  {v.hasState && <Security act={act} rpc={rpc} />}
                  <Preferences value={s} send={cmd} canPreview={!!tree} />
                </>
              )}
            </>
          )}
        </main>
      </div>
    )
  }
  return (
    <>
      <fieldset disabled={busy}>{screen()}</fieldset>
      {(busy || notice || (v && error)) && (
        <div role="status" className={error ? 'toast red' : 'toast'}>
          {busy ? '正在处理…' : error || notice}
          <button
            aria-label="关闭提示"
            onClick={() => {
              fail('')
              say('')
            }}
          >
            ×
          </button>
        </div>
      )}
    </>
  )
}
type Send = (cmd: Command, msg?: string) => Promise<void>
function Library({ tree, send }: { tree: Tree; send: Send }) {
  const [q, search] = useState(''),
    [editing, edit] = useState<Item>(),
    [parent, folder] = useState('bar')
  const all = list(tree)
  const found = all
    .filter((n) =>
      q ? (n.title + ' ' + (n.url ?? '')).toLowerCase().includes(q.toLowerCase()) : n.parent === parent,
    )
    .sort((a, b) => a.pos - b.pos)
  const options = (
    <>
      {[...new Set([...roots, ...all.filter((n) => labels[n.parent]).map((n) => n.parent)])].map((k) => (
        <option value={k} key={k}>
          {labels[k]}
        </option>
      ))}
      {all
        .filter((n) => !n.url)
        .map((n) => (
          <option key={n.id} value={n.id}>
            {route(tree, n)}
          </option>
        ))}
    </>
  )
  return (
    <Card title="我的书签">
      <div className="row">
        <input
          aria-label="搜索书签"
          placeholder="搜索标题或网址"
          value={q}
          onChange={(e) => search(e.target.value)}
        />
        <select
          aria-label="浏览目录"
          value={parent}
          onChange={(e) => {
            folder(e.target.value)
            search('')
          }}
        >
          {options}
        </select>
        <button onClick={() => edit({ title: '', url: '', id: '', parent, pos: all.length })}>
          添加书签
        </button>
        <button className="minor" onClick={() => edit({ title: '', id: '', parent, pos: all.length })}>
          新建目录
        </button>
      </div>
      {editing && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void send({ op: 'edit', item: editing }, '已保存到本机')
            edit(undefined)
          }}
        >
          <label>
            名称
            <input
              required
              value={editing.title}
              onChange={(e) => edit({ ...editing, title: e.target.value })}
            />
          </label>
          {editing.url !== undefined && (
            <label>
              网址
              <input
                type="url"
                required
                value={editing.url}
                onChange={(e) => edit({ ...editing, url: e.target.value })}
              />
            </label>
          )}
          <label>
            所在目录
            <select value={editing.parent} onChange={(e) => edit({ ...editing, parent: e.target.value })}>
              {options}
            </select>
          </label>
          <div className="row">
            <button>保存</button>
            <button type="button" className="minor" onClick={() => edit(undefined)}>
              取消
            </button>
          </div>
        </form>
      )}
      {!found.length && <p>没有匹配的书签。</p>}
      {found.map((n) => (
        <div className="entry" key={n.id}>
          <span>
            {n.url ? (
              <a href={n.url} target="_blank" rel="noreferrer">
                {n.title || n.url}
              </a>
            ) : (
              <button
                className="text"
                onClick={() => {
                  folder(n.id)
                  search('')
                }}
              >
                ▸ {n.title}
              </button>
            )}
            <small>{q ? route(tree, n) : n.url}</small>
          </span>
          <button className="minor" onClick={() => edit(n)}>
            编辑
          </button>
          <button
            className="text"
            onClick={() => {
              if (confirm('从本机删除「' + n.title + '」' + (n.url ? '' : '及其子项') + '？'))
                void send({ op: 'edit', item: n, remove: true })
            }}
          >
            删除
          </button>
        </div>
      ))}
    </Card>
  )
}
function Preferences({ value, send, canPreview }: { value: Settings; send: Send; canPreview: boolean }) {
  const [s, set] = useState(value)
  const field = (name: string, k: 'minutes' | 'percent' | 'count' | 'min', max = 100000) => (
    <label>
      {name}
      <input
        type="number"
        min={1}
        max={max}
        required
        value={s[k]}
        onChange={(e) => set({ ...s, [k]: +e.target.value })}
      />
    </label>
  )
  return (
    <>
      <Card title="当前浏览器">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void send({ op: 'settings', value: s }, '已更新设置')
          }}
        >
          {field('云端检查间隔（分钟）', 'minutes', 1440)}
          {field('单批删除确认条数', 'count')}
          {field('删除比例阈值（%）', 'percent', 100)}
          {field('按比例触发的最低条数', 'min')}
          <p>达到单批条数，或同时达到比例及最低条数时确认。清空全部始终确认。</p>
          <label>
            新删除记录的回收站期限
            <select value={s.days} onChange={(e) => set({ ...s, days: +e.target.value })}>
              {[7, 15, 30, 90, 0].map((d) => (
                <option key={d} value={d}>
                  {d ? d + ' 天' : '永久'}
                </option>
              ))}
            </select>
          </label>
          <button>保存设置</button>
        </form>
      </Card>
      <Card title="手动覆盖">
        <p>
          用于有意替换一端的全部同步内容。正常使用请选择同步概览中的「立即同步」。覆盖云端后，其他已接入的浏览器会先备份，再自动采用新版。
        </p>
        <div className="row">
          {(['push', 'pull'] as const).map((mode) => (
            <button
              key={mode}
              disabled={!canPreview}
              className="minor"
              onClick={() => send({ op: 'sync', options: { mode } })}
            >
              预览{modes[mode]}
            </button>
          ))}
        </div>
      </Card>
      {supportsPorts() && (
        <Card title="通信检查">
          <p>
            此页面已通过独立通道收到扩展后台的响应。若扩展管理仍记录连接错误，可用不运行脚本的页面对照检查。
          </p>
          <a href="check.html" target="_blank" rel="noreferrer">
            打开静态对照页
          </a>
        </Card>
      )}
      <Card title="本机授权">
        <p>锁定后再次解锁即可更改记住解锁状态的偏好。断开连接将清除本机登录凭据，云端书签保留。</p>
        <button className="minor" onClick={() => send({ op: 'disconnect' })}>
          断开 GitHub
        </button>
      </Card>
    </>
  )
}
createRoot(document.getElementById('app')!).render(<App />)
