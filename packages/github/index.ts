import { read, write } from '../storage'
import { encode, parse, b64, bytes, type Envelope } from '../crypto'
export type Config = { client: string; repo: string }
type Token = { token: string; refresh?: string; expires: number }
type Auth = { client: string; code: string; deadline: number; next: number; interval: number; user: string }
export type File = { sha: string; env: Envelope; etag?: string }
export class HttpError extends Error {
  constructor(
    public status: number,
    msg: string,
    public retry = 0,
  ) {
    super(msg)
  }
}
export function checkConfig(c: Config) {
  if (
    !/^[\w.-]{1,80}\/[\w.-]{1,100}$/.test(c.repo) ||
    c.repo.split('/').some((x) => x === '.' || x === '..') ||
    !/^[a-zA-Z0-9_.-]{6,90}$/.test(c.client)
  )
    throw Error('请填写 GitHub App Client ID 及 用户名/仓库名')
}
async function request(url: string, init: RequestInit = {}) {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(24000),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    })
  } catch {
    throw Error('GitHub 连接超时或网络不可用。已保留本地数据。')
  }
}
async function auth(path: string, args: Record<string, string>) {
  const r = await request('https://github.com/login/' + path, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: new URLSearchParams(args),
  })
  if (!r.ok) throw Error('GitHub 授权请求失败 ' + r.status)
  return r.json()
}
async function saveToken(d: Record<string, unknown>) {
  if (typeof d.access_token !== 'string') throw Error('GitHub 授权已失效，请重新登录')
  const t: Token = {
    token: d.access_token,
    expires: d.expires_in ? Date.now() + Number(d.expires_in) * 1000 : 0,
    refresh: typeof d.refresh_token === 'string' ? d.refresh_token : undefined,
  }
  await write('token', t)
  return t
}
export async function begin(c: Config) {
  checkConfig(c)
  const v = await auth('device/code', { client_id: c.client })
  if (!v.device_code || !v.user_code) throw Error('请确认私有 GitHub App 已启用 Device Flow')
  const ms = (v.interval || 5) * 1000
  const a: Auth = {
    client: c.client,
    code: v.device_code,
    deadline: Date.now() + v.expires_in * 1000,
    next: Date.now() + ms,
    interval: ms,
    user: v.user_code,
  }
  await write('attempt', a)
  return a.user
}
export async function poll(c: Config) {
  const a = await read<Auth>('attempt')
  if (!a || a.client !== c.client || Date.now() >= a.deadline) throw Error('短码已失效，请重新登录')
  if (Date.now() < a.next) return false
  const v = await auth('oauth/access_token', {
    client_id: c.client,
    device_code: a.code,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  })
  if (v.error === 'slow_down') a.interval += 5000
  if (['authorization_pending', 'slow_down'].includes(v.error)) {
    a.next = Date.now() + a.interval
    await write('attempt', a)
    return false
  }
  await saveToken(v)
  await write('attempt', undefined)
  return true
}
async function token(c: Config, force = false) {
  const t = await read<Token>('token')
  if (!t) throw Error('请先使用 GitHub 登录')
  if (!force && (!t.expires || t.expires > Date.now() + 60000)) return t
  if (!t.refresh) throw Error('请重新授权 GitHub')
  return saveToken(
    await auth('oauth/access_token', {
      client_id: c.client,
      grant_type: 'refresh_token',
      refresh_token: t.refresh,
    }),
  )
}
export class Github {
  private base: string
  constructor(private cfg: Config) {
    checkConfig(cfg)
    this.base = 'https://api.github.com/repos/' + cfg.repo
  }
  private async api(
    path: string,
    options: { put?: unknown; tag?: string } = {},
    refresh = false,
  ): Promise<Response> {
    const t = await token(this.cfg, refresh)
    const headers: Record<string, string> = {
      Authorization: 'Bearer ' + t.token,
      Accept:
        !options.put && path.startsWith('/contents/')
          ? 'application/vnd.github.object+json'
          : 'application/vnd.github+json',
    }
    if (options.tag) headers['If-None-Match'] = options.tag
    if (options.put) headers['Content-Type'] = 'application/json'
    const r = await request(this.base + path, {
      method: options.put ? 'PUT' : 'GET',
      headers,
      body: options.put ? JSON.stringify(options.put) : undefined,
    })
    if (r.status === 401 && !refresh) return this.api(path, options, true)
    if (!r.ok && r.status !== 304) {
      const reset = Number(r.headers.get('x-ratelimit-reset')) * 1000
      const retry = Math.max(
        Date.now() + Number(r.headers.get('retry-after')) * 1000,
        r.headers.get('x-ratelimit-remaining') === '0' ? reset : 0,
      )
      if ((r.status === 403 || r.status === 429) && retry > Date.now()) await write('retry', retry)
      throw new HttpError(
        r.status,
        (
          {
            401: '请重新登录',
            403: '请检查应用权限或稍后重试',
            404: '仓库或文件不可访问，请核对授权',
            409: '远端版本已改变',
            422: '写入被拒绝，请检查版本、分支保护或文件大小',
            429: 'GitHub 限流，请稍后重试',
          } as Record<number, string>
        )[r.status] ?? 'GitHub 请求失败 ' + r.status,
        retry,
      )
    }
    return r
  }
  async verify() {
    const info = await (await this.api('')).json()
    if (!info.private || info.archived || !info.id) throw Error('请选择可写的私有仓库')
    return String(info.id)
  }
  async get(cached?: File): Promise<File> {
    const path = '/contents/data/vault.bin'
    const r = await this.api(path, { tag: cached?.etag })
    if (r.status === 304 && cached) return cached
    let data = await r.json()
    if (!data.sha || data.type !== 'file') throw Error('远端快照格式不正确')
    if (!data.content || data.encoding === 'none') {
      const blob = await (await this.api('/git/blobs/' + data.sha)).json()
      if (blob.sha !== data.sha || blob.encoding !== 'base64') throw Error('快照版本不一致')
      data = blob
    }
    const env: Envelope = parse(bytes(data.content))
    if (!env?.head?.id || !env?.payload) throw Error('远端数据损坏')
    return { env, sha: data.sha, etag: r.headers.get('etag') ?? undefined }
  }
  async put(env: Envelope, sha?: string) {
    const content = b64(encode(env))
    const d = await (
      await this.api('/contents/data/vault.bin', {
        put: { message: 'Sync encrypted bookmarks', content, sha },
      })
    ).json()
    if (!d.content?.sha) throw Error('提交结果未知，下次同步将核对')
    return { env, sha: d.content.sha } as File
  }
}
