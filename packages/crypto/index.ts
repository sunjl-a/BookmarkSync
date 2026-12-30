import { validate, type Vault } from '../core/model'
const utf = new TextEncoder()
export const random = (n = 32) => crypto.getRandomValues(new Uint8Array(n))
export function b64(a: ArrayBuffer | Uint8Array) {
  const v = new Uint8Array(a)
  let out = ''
  for (let i = 0; i < v.length; i += 8192) out += String.fromCharCode(...v.subarray(i, i + 8192))
  return btoa(out)
}
export const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
export const encode = (x: unknown) => utf.encode(JSON.stringify(x))
export const parse = (b: ArrayBuffer | Uint8Array) => JSON.parse(new TextDecoder().decode(b))
export async function digest(x: unknown) {
  return b64(await crypto.subtle.digest('SHA-256', encode(x)))
}
export type Box = { iv: string; data: string }
export type Header = {
  format: 1
  id: string
  salt: string
  rounds: number
  password: Box
  recovery: Box
  archive?: Box
}
export type Envelope = { head: Header; payload: Box }
export const aes = (raw: string) =>
  crypto.subtle.importKey('raw', bytes(raw), 'AES-GCM', false, ['encrypt', 'decrypt'])
export async function seal(key: CryptoKey, domain: string, data: unknown): Promise<Box> {
  const iv = random(12)
  return {
    iv: b64(iv),
    data: b64(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: utf.encode(domain) },
        key,
        encode(data),
      ),
    ),
  }
}
export async function open<T>(key: CryptoKey, domain: string, box: Box): Promise<T> {
  try {
    return parse(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bytes(box.iv), additionalData: utf.encode(domain) },
        key,
        bytes(box.data),
      ),
    )
  } catch {
    throw Error('解锁失败或密文损坏，已停止写入')
  }
}
async function derived(s: string, salt: string, iterations: number) {
  if (iterations < 600000 || iterations > 2000000 || !Number.isInteger(iterations))
    throw Error('密钥参数异常')
  const k = await crypto.subtle.importKey('raw', utf.encode(s), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: bytes(salt), iterations },
    k,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
export async function provision(id: string, password: string) {
  if (password.length < 10) throw Error('请设置至少 10 个字符的独立密码')
  const raw = b64(random()),
    recovery = b64(random()),
    salt = b64(random(16)),
    rounds = 600000
  const head: Header = {
    format: 1,
    id,
    salt,
    rounds,
    password: await seal(await derived(password, salt, rounds), 'password:' + id, raw),
    recovery: await seal(await aes(recovery), 'recovery:' + id, raw),
  }
  return { head, raw, recovery }
}
export async function unlock(h: Header, secret: string, recovery = false) {
  if (h.format !== 1) throw Error('未知密文格式')
  if (recovery && !/^[A-Za-z0-9+/]{43}=$/.test(secret)) throw Error('恢复码格式无效')
  const key = recovery ? await aes(secret) : await derived(secret, h.salt, h.rounds)
  return open<string>(key, (recovery ? 'recovery:' : 'password:') + h.id, recovery ? h.recovery : h.password)
}
export async function pack(head: Header, raw: string, v: Vault): Promise<Envelope> {
  if (head.id !== v.id) throw Error('书签库不匹配')
  return { head, payload: await seal(await aes(raw), 'vault:' + JSON.stringify(head), validate(v)) }
}
export async function unpack(e: Envelope, raw: string) {
  if (e.head.format !== 1) throw Error('请升级插件后再接入')
  const v = validate(await open<Vault>(await aes(raw), 'vault:' + JSON.stringify(e.head), e.payload))
  if (v.id !== e.head.id) throw Error('书签库识别失败')
  return v
}

// Only the new key can open this archive. An old snapshot in Git history
// cannot unlock future payloads. Never use archived keys for live sync.
async function archive(head: Header, raw: string): Promise<Record<string, string>> {
  return head.archive ? open(await aes(raw), 'backup-keys:' + head.id, head.archive) : {}
}
export async function rotate(head: Header, raw: string, password: string) {
  const next = await provision(head.id, password)
  const keys = await archive(head, raw)
  keys[await digest(head)] = raw
  next.head.archive = await seal(await aes(next.raw), 'backup-keys:' + head.id, keys)
  if (
    (await unlock(next.head, password)) !== next.raw ||
    (await unlock(next.head, next.recovery, true)) !== next.raw
  )
    throw Error('新凭据校验未通过')
  return next
}
export async function unpackBackup(data: Envelope, head: Header, raw: string) {
  if (data.head.id !== head.id) throw Error('备份与当前书签库不匹配')
  const id = await digest(data.head)
  const key = id === (await digest(head)) ? raw : (await archive(head, raw))[id]
  if (!key) throw Error('当前书签库无法解锁此备份，请核对来源')
  return unpack(data, key)
}

export async function replaceInitialRecovery(head: Header, raw: string) {
  const recovery = b64(random())
  return {
    head: { ...head, recovery: await seal(await aes(recovery), 'recovery:' + head.id, raw) },
    recovery,
  }
}
