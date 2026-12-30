import type { Command } from './background'

// Never resend a write when
// the page closes before getting its reply: it may already have committed.
export const supportsPorts = () =>
  typeof chrome.runtime.connect === 'function' && typeof chrome.runtime.onConnect?.addListener === 'function'
export const requestPort = 'bookmarksync-request-v1'
export const notices = 'bookmarksync-notice-v1'
export type Notice = { op: 'refresh' | 'locked' }
type Reply<T> = { ok: true; data: T } | { ok: false; error: string }

class LinkError extends Error {
  constructor(m: Command) {
    super(
      m.op === 'status'
        ? '无法连接扩展后台，请重试读取。'
        : '没有收到后台确认，请先核对当前状态，勿重复提交。',
    )
  }
}

function request<T>(m: Command): Promise<Reply<T>> {
  return new Promise((resolve, reject) => {
    let port: chrome.runtime.Port
    try {
      port = chrome.runtime.connect({ name: requestPort })
    } catch {
      reject(new LinkError(m))
      return
    }
    const timer = setTimeout(
      () => {
        reject(new LinkError(m))
        port.disconnect()
      },
      m.op === 'status' ? 12000 : 120000,
    )
    port.onDisconnect.addListener(() => {
      // lastError is scoped to the disconnect callback.
      void chrome.runtime.lastError
      clearTimeout(timer)
      reject(new LinkError(m))
    })
    port.onMessage.addListener((reply: Reply<T>) => {
      clearTimeout(timer)
      resolve(reply)
      port.disconnect()
    })
    try {
      port.postMessage(m)
    } catch {
      clearTimeout(timer)
      reject(new LinkError(m))
      port.disconnect()
    }
  })
}

export async function rpc<T>(m: Command): Promise<T> {
  let r: Reply<T>
  if (supportsPorts()) {
    try {
      r = await request<T>(m)
    } catch (e) {
      if (m.op !== 'status' || !(e instanceof LinkError)) throw e
      await new Promise((resolve) => setTimeout(resolve, 250))
      r = await request<T>(m)
    }
  } else r = await chrome.runtime.sendMessage(m)
  if (!r?.ok) throw Error(r?.error ?? '后台不可用，请重新加载插件')
  return r.data
}

// Notifications contain no account, bookmark or key data. They do not require
// a response or an open extension page.
export function notify(m: Notice) {
  if (typeof BroadcastChannel !== 'function') {
    void chrome.runtime.sendMessage(m).catch(() => {})
    return
  }
  const channel = new BroadcastChannel(notices)
  channel.postMessage(m)
  channel.close()
}
export function subscribe(listener: (m: Notice) => void) {
  if (typeof BroadcastChannel !== 'function') {
    chrome.runtime.onMessage.addListener(listener)
    return () => chrome.runtime.onMessage.removeListener(listener)
  }
  const channel = new BroadcastChannel(notices)
  channel.onmessage = ({ data }) => listener(data)
  return () => channel.close()
}
