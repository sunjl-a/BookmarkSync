import { seal, open, type Box } from '../crypto'
let db: Promise<IDBDatabase> | undefined
function database() {
  return (db ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('BookmarkSync', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('state')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }))
}
async function op<T>(key: string, method: 'get' | 'put' | 'delete', data?: unknown) {
  const tx = (await database()).transaction('state', method === 'get' ? 'readonly' : 'readwrite')
  const s = tx.objectStore('state'),
    q = method === 'get' ? s.get(key) : method === 'put' ? s.put(data, key) : s.delete(key)
  return new Promise<T>((resolve, reject) => {
    tx.oncomplete = () => resolve(q.result as T)
    tx.onabort = () => reject(Error('本地存储写入失败，请检查剩余空间'))
  })
}
let keyPromise: Promise<CryptoKey> | undefined
function deviceKey() {
  return (keyPromise ??= (async () => {
    const k = await op<CryptoKey>('device', 'get')
    if (k) return k
    const next = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])
    await op('device', 'put', next)
    return op<CryptoKey>('device', 'get')
  })())
}
export async function read<T>(id: string): Promise<T | undefined> {
  const box = await op<Box | undefined>(id, 'get')
  if (box) return open<T>(await deviceKey(), 'local:' + id, box)
}
export async function write(id: string, data: unknown) {
  if (data === undefined) return op<void>(id, 'delete')
  return op<void>(id, 'put', await seal(await deviceKey(), 'local:' + id, data))
}
// Session-only unlocks never persist the vault key in IndexedDB.
let fallback: string | undefined
export async function remember(raw?: string, permanent = false) {
  const session = chrome.storage?.session
  fallback = undefined
  if (session) await session.remove('sessionKey')
  await write('unlock', permanent && raw ? { raw } : undefined)
  if (raw && !permanent) {
    if (session) await session.set({ sessionKey: raw })
    else fallback = raw
  }
}
export async function currentKey(): Promise<string | undefined> {
  if (fallback) return fallback
  const session = chrome.storage?.session
  if (session) {
    const key = (await session.get('sessionKey')).sessionKey
    if (typeof key === 'string') return key
  }
  return (await read<{ raw: string }>('unlock'))?.raw
}
