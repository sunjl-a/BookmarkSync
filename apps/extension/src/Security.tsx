import { useState } from 'react'
import type { Command } from './background'

type Action = (fn: () => Promise<unknown>, ok?: string) => Promise<void>
type Rpc = <T>(m: Command) => Promise<T>
type Props = { act: Action; rpc: Rpc }
function downloadCode(code: string) {
  const url = URL.createObjectURL(new Blob([code + '\n'], { type: 'text/plain;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = 'BookmarkSync-recovery-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

export function SaveRecovery({
  code,
  initial = false,
  confirm,
  cancel,
  retry,
}: {
  code: string
  initial?: boolean
  confirm: (value: string) => void
  cancel?: () => void
  retry?: (password: string) => void
}) {
  const [show, reveal] = useState(false),
    [proof, setProof] = useState(''),
    [saved, mark] = useState(false)
  const [problem, warn] = useState('')
  const valid = /^[a-zA-Z0-9+/]{43}=$/.test(proof) && (!code || proof === code)
  return (
    <section className="security">
      <h2>{initial ? '保存并验证恢复码' : '保存新的恢复码'}</h2>
      <p>
        {initial
          ? '验证通过后才可开始首次同步。'
          : '新码尚未生效。请在 15 分钟内完成验证，取消或关闭页面会保留原凭据。'}
      </p>
      {code && (
        <>
          <h3>1　保存到安全位置</h3>
          <p>下载的是明文文件。请单独保管，不要发送给他人或上传到书签仓库。</p>
          <div className="row">
            <button onClick={() => downloadCode(code)}>下载恢复码文件</button>
            <button className="minor" onClick={() => reveal(!show)}>
              {show ? '隐藏恢复码' : '显示恢复码'}
            </button>
          </div>
          {show && <code dir="ltr">{code}</code>}
        </>
      )}
      <h3>{code ? '2　' : ''}核对已保存的副本</h3>
      <p>选择刚保存的 TXT 文件，或粘贴完整恢复码。文件仅在本机读取。</p>
      <label className="fileCheck">
        选择恢复码文件
        <input
          type="file"
          accept=".txt,text/plain"
          onChange={async (e) => {
            const file = e.currentTarget.files?.[0]
            if (!file) return
            setProof('')
            mark(false)
            warn('')
            try {
              if (file.size > 256) throw Error()
              const value = (await file.text()).trim()
              if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw Error()
              setProof(value)
            } catch {
              warn('无法读取有效恢复码，请选择插件下载的 TXT 文件。')
            }
          }}
        />
      </label>
      <label>
        完整恢复码
        <input
          type="password"
          autoComplete="off"
          placeholder="也可以从安全保存的副本粘贴"
          value={proof}
          onChange={(e) => {
            setProof(e.target.value.trim())
            mark(false)
            warn('')
          }}
        />
      </label>
      {problem && (
        <p role="alert" className="warn">
          {problem}
        </p>
      )}
      {proof && (
        <p className={valid ? 'success' : 'warn'}>
          {!valid
            ? '恢复码不匹配，请核对本次保存的副本。'
            : code
              ? '副本与本次恢复码一致。'
              : '已读取副本，请提交验证。'}
        </p>
      )}
      <label className="check">
        <input type="checkbox" checked={saved} disabled={!valid} onChange={(e) => mark(e.target.checked)} />
        我已将恢复码单独保存在安全位置
      </label>
      <div className="row">
        <button disabled={!valid || !saved} onClick={() => confirm(proof)}>
          {initial ? '验证并继续' : '验证并更新书签库'}
        </button>
        {cancel && (
          <button className="minor" onClick={cancel}>
            取消更改
          </button>
        )}
      </div>
      {!code && retry && (
        <details>
          <summary>还没有保存恢复码？</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const pass = String(new FormData(e.currentTarget).get('password'))
              e.currentTarget.reset()
              retry(pass)
            }}
          >
            <label>
              当前同步密码
              <input type="password" name="password" required autoComplete="off" />
            </label>
            <button className="minor">重新生成初始恢复码</button>
          </form>
        </details>
      )}
    </section>
  )
}

export function Security({ act, rpc }: Props) {
  const [mode, choose] = useState<'reset' | 'password'>(),
    [code, setCode] = useState('')
  function clear() {
    setCode('')
    choose(undefined)
  }
  if (code)
    return (
      <SaveRecovery
        code={code}
        cancel={() => {
          clear()
          void act(() => rpc({ op: 'cancelChange' }), '已取消，原凭据仍有效')
        }}
        confirm={(value) =>
          void act(
            async () => {
              await rpc({ op: 'commitChange', code: value })
              clear()
            },
            mode === 'password'
              ? '已核验云端快照，新密码和新恢复码已生效'
              : '已核验云端快照，新恢复码已生效，原密码不变',
          )
        }
      />
    )
  return (
    <section className="security">
      <h2>同步密码与恢复码</h2>
      {!mode ? (
        <>
          <p>忘记密码时，可以使用恢复码解锁。丢失恢复码时，请验证当前同步密码后生成新码。</p>
          <div className="row">
            <button onClick={() => choose('reset')}>重新生成恢复码</button>
            <button className="minor" onClick={() => choose('password')}>
              修改同步密码
            </button>
          </div>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const data = new FormData(e.currentTarget)
            const password = String(data.get('current'))
            const next = mode === 'password' ? String(data.get('next')) : undefined
            e.currentTarget.reset()
            void act(async () => {
              if (next !== undefined && next !== data.get('again'))
                throw Error('两次输入的新密码不一致，请重新输入')
              setCode(await rpc<string>({ op: 'prepareChange', password, newPassword: next }))
            })
          }}
        >
          <h3>{mode === 'password' ? '修改同步密码' : '重新生成恢复码'}</h3>
          <p>
            {mode === 'password' ? '修改密码会同时生成新的恢复码，请保存新码。' : '当前同步密码保持不变。'}
            书签、目录及同步设置都会保留。
          </p>
          <p>更新后其他设备需重新解锁，旧恢复码只适用于更换前的历史快照。Git 历史中的旧密文会保留。</p>
          <label>
            当前同步密码
            <input required type="password" name="current" autoComplete="off" />
          </label>
          {mode === 'password' && (
            <>
              <label>
                新同步密码
                <input
                  required
                  type="password"
                  name="next"
                  minLength={10}
                  placeholder="至少 10 个字符"
                  autoComplete="new-password"
                />
              </label>
              <label>
                再次输入新密码
                <input required type="password" name="again" minLength={10} autoComplete="new-password" />
              </label>
            </>
          )}
          <div className="row">
            <button>验证密码并生成新码</button>
            <button type="button" className="minor" onClick={clear}>
              取消
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
