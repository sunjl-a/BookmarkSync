import { afterEach, expect, it, vi } from 'vitest'
import { rpc, notify, requestPort } from '../apps/extension/src/transport'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function stub(steps: ('lost' | 'ok' | 'denied' | 'stall')[]) {
  const disconnect = vi.fn()
  const readError = vi.fn(() => ({ message: 'Receiving end does not exist.' }))
  const sendMessage = vi.fn()
  const connect = vi.fn(({ name }) => {
    expect(name).toBe(requestPort)
    let receive: (m: unknown) => void
    let closed: () => void
    return {
      onMessage: {
        addListener: (fn: typeof receive) => {
          receive = fn
        },
      },
      onDisconnect: {
        addListener: (fn: typeof closed) => {
          closed = fn
        },
      },
      disconnect,
      postMessage: () => {
        const step = steps.shift()
        if (step === 'lost') closed()
        if (step === 'ok') receive({ ok: true, data: 42 })
        if (step === 'denied') receive({ ok: false, error: '已暂停写入' })
      },
    }
  })
  vi.stubGlobal('chrome', {
    runtime: {
      onConnect: { addListener: vi.fn() },
      connect,
      sendMessage,
      get lastError() {
        return readError()
      },
    },
  })
  return { connect, readError, disconnect, sendMessage }
}
it('读取状态时连接断开仅重试一次并处理 lastError', async () => {
  vi.useFakeTimers()
  const s = stub(['lost', 'ok'])
  const result = rpc({ op: 'status' })
  await vi.advanceTimersByTimeAsync(300)
  expect(await result).toEqual(42)
  expect(s.readError).toHaveBeenCalledOnce()
  expect(s.connect).toHaveBeenCalledTimes(2)
  expect(s.sendMessage).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
it('业务拒绝不会触发连接重试', async () => {
  const s = stub(['denied'])
  await expect(rpc({ op: 'status' })).rejects.toThrow('已暂停写入')
  expect(s.connect).toHaveBeenCalledOnce()
})
it.each(['lost', 'stall'] as const)('合并确认失去响应时不重发 %s', async (reason) => {
  vi.useFakeTimers()
  const s = stub([reason])
  const result = expect(rpc({ op: 'sync', options: { mode: 'merge', approve: 'sample' } })).rejects.toThrow(
    '勿重复提交',
  )
  await vi.advanceTimersByTimeAsync(121000)
  await result
  expect(s.connect).toHaveBeenCalledOnce()
  expect(s.sendMessage).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
it('无页面时发送刷新通知不触发一次性请求', () => {
  const s = stub([])
  notify({ op: 'refresh' })
  expect(s.sendMessage).not.toHaveBeenCalled()
  expect(s.connect).not.toHaveBeenCalled()
})
it('无端口接口时沿用原命令通道', async () => {
  const sendMessage = vi.fn(async () => ({ ok: true, data: 'ready' }))
  vi.stubGlobal('chrome', { runtime: { getManifest: () => ({ name: 'BookmarkSync' }), sendMessage } })
  expect(await rpc({ op: 'status' })).toBe('ready')
  expect(sendMessage).toHaveBeenCalledOnce()
})
