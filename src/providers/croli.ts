/**
 * Croli AI（鳄鱼头）供应商适配器。
 *
 * ## 协议速览（对齐 `croli-bridge` v0.1.7 / `magpie-croli-free` v0.6.3 / `magpie-croli` v0.1.18）
 *
 * | 用途 | 端点 | 认证与签名 |
 * |---|---|---|
 * | Clerk OAuth 授权 | `https://clerk.croli.net/oauth/authorize` | PKCE S256 (`client_id=znV4SkcUsY1AektQ`) |
 * | Clerk 令牌/续期 | `POST https://clerk.croli.net/oauth/token` | `refresh_token` 一次性轮换 + single-flight |
 * | 设备注册挑战 | `POST https://api.croli.net/relay/api/device/challenge` | `Authorization: Bearer <Clerk JWT>` |
 * | 设备注册绑定 | `POST https://api.croli.net/relay/api/device/register` | ECDSA P-256 DER 签名 (`croli-device-register\n<challenge>\n<machineHash>`) |
 * | 换取网关 Key | `GET https://api.croli.net/relay/api/relay/search` | `Authorization: Bearer <Clerk JWT>` → `csk_...` |
 * | 模型目录 | `GET https://ds.croli.net/v1/models` | `Bearer csk_...` + 4 个 `x-croli-*` 设备签名头 |
 * | 流式对话 | `POST https://ds.croli.net/v1/chat/completions` | `Bearer csk_...` + 4 个 `x-croli-*` 设备签名头 |
 * | 余额与自动开户 | `GET /credits/v1/account/balance` (+ 404 → `POST /account/bootstrap`) | `Authorization: Bearer <Clerk JWT>` |
 * | 每日签到与首聊 | `GET /ops/home` → `POST /ops/checkin` (+100) → `POST /ops/events` → `POST /ops/tasks/{id}/claim` (+200) | `Authorization: Bearer <Clerk JWT>` |
 *
 * ## 安全与纯 Web Standard 红线
 *
 * 1. **100% 纯 Web Standard API**：仅使用 `fetch`、`Request`、`Response`、`crypto.subtle`、
 *    `crypto.getRandomValues`、`TextEncoder`、`Uint8Array`；零 `node:*`、零 `Buffer`。
 * 2. **严格域名锁与禁跳转**：所有发往 Croli 的请求强校验 `https:` + `/(^|\.)croli\.net$/i` + `redirect: 'error'`，
 *    防止 `Authorization` / `csk_` / 设备签名头泄漏到任何外部主机。
 * 3. **设备签错绝不清会话**：`x-croli-device-auth` 返回 403 表示设备签名门槛问题，
 *    绝不误判为 401 会话失效清凭据。
 */

import {
  ProviderError,
  type ChatRequest,
  type CheckinResult,
  type Provider,
  type ProviderBalance,
  type ProviderCredential,
  type ProviderModel,
} from './types.js'
import { egressFetch, findEgressLabel, normalizeEgressUrl, resolveCroliEgress } from './egress.js'

// ─────────────────────────── 协议常量 ───────────────────────────

export const CROLI_PROVIDER_ID = 'croli'
export const CROLI_PROVIDER_NAME = 'Croli AI (鳄鱼头)'

export const CROLI_CLERK_AUTHORIZE_URL = 'https://clerk.croli.net/oauth/authorize'
export const CROLI_CLERK_TOKEN_URL = 'https://clerk.croli.net/oauth/token'
export const CROLI_CLERK_USERINFO_URL = 'https://clerk.croli.net/oauth/userinfo'

export const CROLI_API_BASE = 'https://api.croli.net'
export const CROLI_DS_BASE = 'https://ds.croli.net'

export const CROLI_DEVICE_CHALLENGE_URL = 'https://api.croli.net/relay/api/device/challenge'
export const CROLI_DEVICE_REGISTER_URL = 'https://api.croli.net/relay/api/device/register'
export const CROLI_DEVICE_LIST_URL = 'https://api.croli.net/relay/api/device/list'
export const CROLI_DEVICE_REMOVE_URL = 'https://api.croli.net/relay/api/device/remove'
export const CROLI_RELAY_SEARCH_URL = 'https://api.croli.net/relay/api/relay/search'

export const CROLI_MODELS_URL = 'https://ds.croli.net/v1/models'
export const CROLI_CHAT_COMPLETIONS_URL = 'https://ds.croli.net/v1/chat/completions'
export const CROLI_BALANCE_URL = 'https://ds.croli.net/credits/v1/account/balance'
export const CROLI_BOOTSTRAP_URL = 'https://ds.croli.net/credits/v1/account/bootstrap'
export const CROLI_OPS_HOME_URL = 'https://ds.croli.net/credits/v1/ops/home'
export const CROLI_OPS_CHECKIN_URL = 'https://ds.croli.net/credits/v1/ops/checkin'
export const CROLI_OPS_EVENTS_URL = 'https://ds.croli.net/credits/v1/ops/events'
export const CROLI_OPS_TASKS_URL = 'https://ds.croli.net/credits/v1/ops/tasks'

export const CROLI_OAUTH_CLIENT_ID = 'znV4SkcUsY1AektQ'
export const CROLI_OAUTH_SCOPE = 'profile email offline_access'
export const CROLI_DEFAULT_REDIRECT_URI = 'http://127.0.0.1:18616/callback'

/** 与官方桌面端一致的 Electron UA（含 `Croli/0.0.22`）。 */
export const CROLI_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Croli/0.0.22 Chrome/152.0.7977.54 Electron/44.0.0 Safari/537.36'

/** Clerk 24h 会话提前 6 小时刷新窗口。 */
export const CROLI_REFRESH_LEAD_MS = 6 * 60 * 60 * 1000
export const CROLI_API_TIMEOUT_MS = 20_000
export const CROLI_CHAT_TIMEOUT_MS = 180_000
export const CROLI_DEFAULT_MODEL = 'DeepSeek-V4.1-Flash'

export const CROLI_CHECKIN_TASK_KEY = 'daily-checkin'
export const CROLI_FIRST_CHAT_TASK_KEY = 'daily-first-chat'
export const CROLI_FIRST_CHAT_EVENT_KEY = 'agent_turn_completed'

/** 已知下架/不可用或非对话（生图）模型黑名单（拉取在线目录时主动过滤）。 */
export const CROLI_EXCLUDED_MODEL_IDS: ReadonlySet<string> = new Set([
  'grok-4.6',
  'gpt-5.6-luna',
  'bytedance-seed/seedream-5-5',
])

/** 兜底核心稳定模型列表。 */
export const CROLI_FALLBACK_MODELS: readonly ProviderModel[] = Object.freeze([
  {
    id: 'gpt-6.1-sol',
    name: 'GPT-6.1 Sol',
    contextWindow: 1_050_000,
    maxOutput: 128_000,
    supportsImage: true,
    isFree: false,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  {
    id: 'DeepSeek-V4.1-Flash',
    name: 'DeepSeek V4.1 Flash',
    contextWindow: 1_048_576,
    maxOutput: 64_000,
    supportsImage: true,
    isFree: false,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  {
    id: 'claude-opus-5.5',
    name: 'Claude Opus 5.5',
    contextWindow: 1_000_000,
    maxOutput: 128_000,
    supportsImage: true,
    isFree: false,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  {
    id: 'gpt-5.6-sol',
    name: 'GPT-5.6 Sol',
    contextWindow: 1_000_000,
    maxOutput: 128_000,
    supportsImage: true,
    isFree: false,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    contextWindow: 1_000_000,
    maxOutput: 128_000,
    supportsImage: true,
    isFree: false,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    contextWindow: 1_000_000,
    maxOutput: 65_536,
    supportsImage: true,
    isFree: false,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
])

export type CroliErrorCategory =
  | 'auth'
  | 'banned'
  | 'device_auth'
  | 'device_limit'
  | 'quota'
  | 'rate_limit'
  | 'model_not_found'
  | 'bad_request'
  | 'timeout'
  | 'temporary_unavailable'
  | 'upstream'

/** Croli 专用 ProviderError，明确区分设备签错与会话失效，避免误清凭据。 */
export class CroliProviderError extends ProviderError {
  readonly code: string
  readonly category: CroliErrorCategory
  /** 是否属于 `x-croli-device-auth` / 客户端设备门槛错误。 */
  readonly isDeviceAuthError: boolean
  /** 网关是否可以安全清理/标废会话凭据（设备签错时恒为 `false`）。 */
  readonly shouldClearSession: boolean
  /** 原始上游状态码（语义改写前）。 */
  readonly vendorStatus: number

  constructor(input: {
    message: string
    httpStatus: number
    retryable: boolean
    code: string
    category: CroliErrorCategory
    isDeviceAuthError?: boolean
    shouldClearSession?: boolean
    vendorStatus?: number
  }) {
    super({
      provider: CROLI_PROVIDER_ID,
      message: input.message,
      httpStatus: input.httpStatus,
      retryable: input.retryable,
    })
    this.name = 'CroliProviderError'
    this.code = input.code
    this.category = input.category
    this.isDeviceAuthError = input.isDeviceAuthError === true
    this.shouldClearSession = input.shouldClearSession ?? (input.category === 'auth')
    this.vendorStatus = input.vendorStatus ?? input.httpStatus
  }
}

// ─────────────────────────── 安全主机校验与纯 Web 编码工具 ───────────────────────────

const CROLI_HOST_RE = /(^|\.)croli\.net$/i

/**
 * 强校验目标 URL 必须是 `https://*.croli.net`（禁止 userinfo 与非 HTTPS），防凭据外泄。
 */
export function assertSafeCroliUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new CroliProviderError({
      message: `非法的 Croli 请求地址：${rawUrl}`,
      httpStatus: 400,
      retryable: false,
      code: 'croli_bad_url',
      category: 'bad_request',
    })
  }
  if (url.protocol !== 'https:' || !CROLI_HOST_RE.test(url.hostname)) {
    throw new CroliProviderError({
      message: `拒绝向非 https://*.croli.net 主机发送 Croli 凭据：${url.origin}`,
      httpStatus: 400,
      retryable: false,
      code: 'croli_unsafe_host',
      category: 'bad_request',
    })
  }
  if (url.username !== '' || url.password !== '') {
    throw new CroliProviderError({
      message: 'Croli 请求地址不允许包含用户名或密码',
      httpStatus: 400,
      retryable: false,
      code: 'croli_unsafe_url',
      category: 'bad_request',
    })
  }
  return url
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0')
  }
  return out
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.trim().replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export async function sha256Bytes(data: Uint8Array | string): Promise<Uint8Array> {
  const raw = typeof data === 'string' ? new TextEncoder().encode(data) : data
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(raw))
  return new Uint8Array(digest)
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  return bytesToHex(await sha256Bytes(data))
}

function fnv1a64Hex(input: string): string {
  const FNV_PRIME = 0x100000001b3n
  const FNV_MASK = 0xffffffffffffffffn
  const bytes = new TextEncoder().encode(input)
  let h1 = 0xcbf29ce484222325n
  let h2 = 0x84222325cbf29ce4n
  for (const byte of bytes) {
    h1 = ((h1 ^ BigInt(byte)) * FNV_PRIME) & FNV_MASK
    h2 = ((h2 ^ BigInt(byte ^ 0x3c)) * FNV_PRIME) & FNV_MASK
  }
  return `${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`
}

/** 按账号 uid 确定性派生原生 Windows 计算机名风格设备名（`DESKTOP-XXXXXXX`），绝不暴露第三方代理/路由器字样防风控封号。 */
export function deriveCroliDeviceName(uid: string): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const hex = fnv1a64Hex(`croli-win-host:${uid || 'default'}`)
  let suffix = ''
  for (let i = 0; i < 7; i += 1) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    suffix += alphabet[byte % alphabet.length]
  }
  return `DESKTOP-${suffix}`
}

/**
 * 真实 Windows PC 注册表 `HARDWARE\DESCRIPTION\System\BIOS\SystemProductName` 机型池。
 * 官方 Windows `croli-server.exe` 直接读取该注册表键值作为 `deviceModel` 上报，
 * 而非 `Windows 11 (x64)` 这类手工拼接 OS 字符串。
 */
export const CROLI_REAL_DEVICE_MODELS: readonly string[] = Object.freeze([
  'ThinkBook 16 G6+ IRL',
  'XPS 13 9340',
  'HP EliteBook 840 G10',
  'ROG Strix G614JV',
  '21KHCTO1WW',
  'MS-7D75',
  'B650M MORTAR WIFI',
  'Precision 5680',
  'Zenbook UX3405MA',
  'Surface Laptop 5',
  'Latitude 7440',
  'System Product Name',
])

/** 兜底默认硬件型号（与 Windows 常见 OEM 主板注册表原值一致）。 */
export const CROLI_DEFAULT_DEVICE_MODEL = 'System Product Name'

/** 按账号 `uid` 确定性派生真实 Windows PC `SystemProductName` 硬件型号，做到多号异机、与官方客户端一致。 */
export function deriveCroliDeviceModel(uid: string): string {
  const hex = fnv1a64Hex(`croli-win-model:${uid || 'default'}`)
  const idx = Number.parseInt(hex.slice(0, 8), 16) % CROLI_REAL_DEVICE_MODELS.length
  return CROLI_REAL_DEVICE_MODELS[idx] ?? CROLI_DEFAULT_DEVICE_MODEL
}

function cleanSecret(value: unknown): string {
  const str = typeof value === 'string' ? value.trim() : ''
  if (!str || str.length > 8192 || /[\u0000-\u001f\u007f]/.test(str)) return ''
  return str
}

function redactCsk(text: string): string {
  return text.replace(/csk_[A-Za-z0-9_-]+/g, 'csk_***')
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  if (typeof token !== 'string') return null
  const parts = token.trim().split('.')
  if (parts.length < 3 || !parts[1]) return null
  try {
    const bytes = base64UrlToBytes(parts[1])
    const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes)) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function jwtSub(token: string): string {
  const payload = decodeJwtPayload(token)
  return cleanSecret(payload?.['sub'])
}

export function jwtExpiresAt(token: string): number {
  const payload = decodeJwtPayload(token)
  const exp = Number(payload?.['exp'])
  return Number.isFinite(exp) && exp > 0 ? Math.floor(exp * 1000) : 0
}

function isJwtString(token: string): boolean {
  return /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token.trim())
}

function isCskKey(token: string): boolean {
  return /^csk_[A-Za-z0-9_-]{8,}$/.test(token.trim())
}

function buildTimedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

// ─────────────────────────── 纯 Web Crypto ECDSA P-256 设备签名 ───────────────────────────

export interface CroliDeviceIdentity {
  /** `hex(SHA-256(65B 未压缩公钥点 0x04||X||Y))`。 */
  deviceId: string
  /** 65B 未压缩公钥点的 `base64url` 编码（无 `=`）。 */
  publicKey: string
  /** 可序列化存库的 P-256 私钥 JWK。 */
  privateJwk: JsonWebKey
  /** 用于设备注册的稳定机器哈希（64 位小写 hex）。 */
  machineHash: string
  /** 是否已完成云端设备注册。 */
  registered?: boolean
}

function encodeAsn1Integer(raw: Uint8Array): Uint8Array {
  let start = 0
  while (start < raw.length - 1 && raw[start] === 0) {
    start += 1
  }
  const trimmed = raw.slice(start)
  const needsZeroPrefix = ((trimmed[0] ?? 0) & 0x80) !== 0
  const len = trimmed.length + (needsZeroPrefix ? 1 : 0)
  const out = new Uint8Array(2 + len)
  out[0] = 0x02
  out[1] = len
  if (needsZeroPrefix) {
    out[2] = 0x00
    out.set(trimmed, 3)
  } else {
    out.set(trimmed, 2)
  }
  return out
}

/**
 * 将 Web Crypto ECDSA P-256 输出的 64 字节 IEEE P1363 签名 (`r || s`)
 * 严格编码为 ASN.1 DER 序列（去前导 0、高位 >= 0x80 补 0x00、`0x02` 整数、`0x30` 序列）。
 */
export function p1363ToDer(sig64: Uint8Array): Uint8Array {
  if (!(sig64 instanceof Uint8Array) || sig64.length !== 64) {
    throw new CroliProviderError({
      message: `ECDSA P-256 P1363 签名长度必须为 64 字节，实际为 ${sig64?.length ?? 0}`,
      httpStatus: 500,
      retryable: false,
      code: 'croli_bad_signature_len',
      category: 'upstream',
    })
  }
  const r = encodeAsn1Integer(sig64.slice(0, 32))
  const s = encodeAsn1Integer(sig64.slice(32, 64))
  const seqLen = r.length + s.length
  const der = new Uint8Array(2 + seqLen)
  der[0] = 0x30
  der[1] = seqLen
  der.set(r, 2)
  der.set(s, 2 + r.length)
  return der
}

function uncompressedPointFromJwk(jwk: JsonWebKey): Uint8Array {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new CroliProviderError({
      message: 'Croli 设备密钥必须是 EC P-256 JWK（缺少 x / y 坐标）',
      httpStatus: 400,
      retryable: false,
      code: 'croli_bad_device_key',
      category: 'bad_request',
    })
  }
  const x = base64UrlToBytes(jwk.x)
  const y = base64UrlToBytes(jwk.y)
  const point = new Uint8Array(65)
  point[0] = 0x04
  // 坐标不足 32B 时左侧补 0，确保固定 65B 未压缩点
  point.set(x.slice(-32), 1 + (32 - Math.min(32, x.length)))
  point.set(y.slice(-32), 33 + (32 - Math.min(32, y.length)))
  return point
}

/**
 * 纯 Web Crypto 生成 Croli ECDSA P-256 设备身份（导出 JWK、65B 未压缩公钥点 base64url、
 * `deviceId = hex(SHA-256(rawPub))` 与确定性 `machineHash`）。
 */
export async function generateCroliDeviceIdentity(stableSeed?: string): Promise<CroliDeviceIdentity> {
  const generated = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const keyPair = generated as CryptoKeyPair
  const privateJwk = (await crypto.subtle.exportKey('jwk', keyPair.privateKey)) as JsonWebKey
  const rawPub = new Uint8Array((await crypto.subtle.exportKey('raw', keyPair.publicKey)) as ArrayBuffer)
  if (rawPub.length !== 65 || rawPub[0] !== 0x04) {
    throw new CroliProviderError({
      message: `生成 P-256 公钥点格式异常（len=${rawPub.length}）`,
      httpStatus: 500,
      retryable: false,
      code: 'croli_keygen_failed',
      category: 'upstream',
    })
  }
  const publicKey = bytesToBase64Url(rawPub)
  const deviceId = await sha256Hex(rawPub)
  const seed = (stableSeed ?? '').trim()
  const machineHash = await sha256Hex(seed ? `croli-machine|${seed}` : `croli-machine|${publicKey}`)
  return {
    deviceId,
    publicKey,
    privateJwk,
    machineHash,
    registered: false,
  }
}

/**
 * 从 JWK（对象或 JSON 字符串）或 PKCS#8（PEM 或 base64/base64url）导入 ECDSA P-256 设备私钥，
 * 并自动还原 65B 未压缩公钥点与 `deviceId`。
 */
export async function importCroliDeviceIdentity(
  keyInput: string | JsonWebKey,
  stableSeed?: string,
): Promise<CroliDeviceIdentity> {
  let privateJwk: JsonWebKey

  if (typeof keyInput === 'object' && keyInput !== null) {
    privateJwk = keyInput
  } else {
    const raw = String(keyInput ?? '').trim()
    if (!raw) {
      throw new CroliProviderError({
        message: 'Croli 设备私钥为空',
        httpStatus: 400,
        retryable: false,
        code: 'croli_no_device_key',
        category: 'bad_request',
      })
    }
    if (raw.startsWith('{')) {
      try {
        privateJwk = JSON.parse(raw) as JsonWebKey
      } catch (err) {
        throw new CroliProviderError({
          message: `Croli 设备私钥 JWK 解析失败：${err instanceof Error ? err.message : String(err)}`,
          httpStatus: 400,
          retryable: false,
          code: 'croli_bad_device_key',
          category: 'bad_request',
        })
      }
    } else {
      // PKCS#8 PEM 或裸 base64/base64url DER
      const stripped = raw
        .replace(/-----BEGIN [^-]+-----/g, '')
        .replace(/-----END [^-]+-----/g, '')
        .replace(/\s+/g, '')
      let pkcs8Bytes: Uint8Array
      try {
        pkcs8Bytes = base64UrlToBytes(stripped)
      } catch (err) {
        throw new CroliProviderError({
          message: `Croli PKCS#8 设备私钥解码失败：${err instanceof Error ? err.message : String(err)}`,
          httpStatus: 400,
          retryable: false,
          code: 'croli_bad_device_key',
          category: 'bad_request',
        })
      }
      let imported: CryptoKey
      try {
        imported = await crypto.subtle.importKey(
          'pkcs8',
          toArrayBuffer(pkcs8Bytes),
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['sign'],
        )
      } catch (err) {
        throw new CroliProviderError({
          message: `Croli PKCS#8 私钥不是有效的 P-256 EC 密钥：${err instanceof Error ? err.message : String(err)}`,
          httpStatus: 400,
          retryable: false,
          code: 'croli_bad_device_key',
          category: 'bad_request',
        })
      }
      privateJwk = (await crypto.subtle.exportKey('jwk', imported)) as JsonWebKey
    }
  }

  if (!privateJwk.d) {
    throw new CroliProviderError({
      message: 'Croli 设备 JWK 缺少私钥分量 d',
      httpStatus: 400,
      retryable: false,
      code: 'croli_bad_device_key',
      category: 'bad_request',
    })
  }

  // 验证可正常导入为 ECDSA P-256 签名密钥
  await crypto.subtle.importKey(
    'jwk',
    privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )

  const rawPub = uncompressedPointFromJwk(privateJwk)
  const publicKey = bytesToBase64Url(rawPub)
  const deviceId = await sha256Hex(rawPub)
  const seed = (stableSeed ?? '').trim()
  const machineHash = await sha256Hex(seed ? `croli-machine|${seed}` : `croli-machine|${publicKey}`)

  return {
    deviceId,
    publicKey,
    privateJwk,
    machineHash,
    registered: true,
  }
}

async function signDerBase64Url(privateJwk: JsonWebKey, message: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    'jwk',
    privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const payload = typeof message === 'string' ? new TextEncoder().encode(message) : message
  const sigP1363 = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, toArrayBuffer(payload)),
  )
  const der = p1363ToDer(sigP1363)
  return bytesToBase64Url(der)
}

/** 构造 Croli 严格 6 行请求签名 canonical 串（`\n` 连接，末尾无换行）。 */
export async function buildCroliCanonicalString(params: {
  method: string
  pathname: string
  timestamp: string
  nonce: string
  bodyBytes?: Uint8Array | string
  gatewayKey: string
}): Promise<string> {
  const rawBody =
    params.bodyBytes === undefined
      ? new Uint8Array(0)
      : (typeof params.bodyBytes === 'string' ? new TextEncoder().encode(params.bodyBytes) : params.bodyBytes)
  const [bodyHash, keyHash] = await Promise.all([
    sha256Hex(rawBody),
    sha256Hex(params.gatewayKey),
  ])
  return [
    params.method.toUpperCase(),
    params.pathname,
    params.timestamp,
    params.nonce,
    bodyHash,
    keyHash,
  ].join('\n')
}

export interface CroliSignedHeaders {
  'x-croli-device-id': string
  'x-croli-timestamp': string
  'x-croli-nonce': string
  'x-croli-signature': string
}

/** 清除任何外部传入的旧 `x-croli-*` 头，防止污染重签请求。 */
export function stripCroliSignHeaders(headers: Headers | Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries(headers)
  for (const [k, v] of entries) {
    if (k.toLowerCase().startsWith('x-croli-')) continue
    out[k] = v
  }
  return out
}

/**
 * 使用纯 Web Crypto ECDSA P-256 对 Croli 请求生成 4 个设备签名头。
 */
export async function signCroliRequest(params: {
  method: string
  pathname: string
  bodyBytes?: Uint8Array | string
  gatewayKey: string
  device: Pick<CroliDeviceIdentity, 'deviceId' | 'privateJwk'>
  timestamp?: string
  nonce?: string
}): Promise<CroliSignedHeaders> {
  if (!params.gatewayKey) {
    throw new CroliProviderError({
      message: '缺少 Croli 网关 Key (csk_...)，无法计算请求签名',
      httpStatus: 401,
      retryable: false,
      code: 'croli_gateway_key_missing',
      category: 'auth',
    })
  }
  const timestamp = params.timestamp ?? String(Math.floor(Date.now() / 1000))
  const nonce = params.nonce ?? bytesToHex(crypto.getRandomValues(new Uint8Array(16)))
  const canonical = await buildCroliCanonicalString({
    method: params.method,
    pathname: params.pathname,
    timestamp,
    nonce,
    bodyBytes: params.bodyBytes,
    gatewayKey: params.gatewayKey,
  })
  const signature = await signDerBase64Url(params.device.privateJwk, canonical)
  return {
    'x-croli-device-id': params.device.deviceId,
    'x-croli-timestamp': timestamp,
    'x-croli-nonce': nonce,
    'x-croli-signature': signature,
  }
}

// ─────────────────────────── 凭据识别、解析与 Clerk OAuth PKCE ───────────────────────────

export const CROLI_BARE_KEY_PATTERN = /^csk_[A-Za-z0-9_-]{8,}$/

function looksLikeClerkCroliJwt(token: string): boolean {
  const payload = decodeJwtPayload(token)
  if (!payload) return false
  const iss = typeof payload['iss'] === 'string' ? payload['iss'].toLowerCase() : ''
  const clientId = typeof payload['client_id'] === 'string' ? payload['client_id'] : ''
  const azp = typeof payload['azp'] === 'string' ? payload['azp'].toLowerCase() : ''
  return iss.includes('croli.net') || azp.includes('croli.net') || clientId === CROLI_OAUTH_CLIENT_ID
}

/**
 * 判别对象凭据是否属于 Croli（绝不误抢通用 `{ apiKey }` 或其他供应商 JWT）。
 */
export function looksLikeCroliCredential(input: Record<string, unknown>): boolean {
  if (input['provider'] === CROLI_PROVIDER_ID) return true

  for (const wrap of ['credential', 'credentials', 'auth', 'metadata', 'croli']) {
    const inner = input[wrap]
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      if (looksLikeCroliCredential(inner as Record<string, unknown>)) return true
    }
  }

  for (const key of ['gatewayKey', 'gateway_key', 'apiKey', 'api_key', 'sk', 'accessToken', 'access_token', 'access', 'key']) {
    const val = input[key]
    if (typeof val === 'string' && isCskKey(val)) return true
    if (typeof val === 'string' && isJwtString(val) && looksLikeClerkCroliJwt(val)) return true
  }

  for (const marker of ['croliAccessToken', 'croliUserId', 'croliExpiresAt', 'deviceJwk', 'croliDeviceKey']) {
    const val = input[marker]
    if (typeof val === 'string' && val.trim() !== '') return true
    if (val !== null && typeof val === 'object') return true
  }

  const kind = typeof input['kind'] === 'string' ? input['kind'] : ''
  if (kind.toLowerCase().includes('croli')) return true

  return false
}

/**
 * 解析 Croli 凭据，支持三种形态：
 * 1. Clerk OAuth 结果或桌面 `auth.json`（`{ access_token, refresh_token, expires_at }`）；
 * 2. 直接导入 `csk_`（裸串或 JSON）+ 可选 PKCS#8 / JWK 设备私钥；
 * 3. 本网关完整持久化 `ProviderCredential` JSON。
 */
export function parseCroliCredential(raw: unknown): ProviderCredential {
  const fail = (message: string): never => {
    throw new ProviderError({ provider: CROLI_PROVIDER_ID, message })
  }

  let source: Record<string, unknown> = {}
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) fail('Croli 凭据不能为空')
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail('Croli 凭据 JSON 必须为对象')
        }
        source = parsed as Record<string, unknown>
      } catch (err) {
        if (err instanceof ProviderError) throw err
        fail(`Croli 凭据 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } else if (isCskKey(trimmed)) {
      source = { gatewayKey: trimmed }
    } else if (isJwtString(trimmed)) {
      source = { access_token: trimmed }
    } else {
      fail('Croli 裸字符串凭据必须是 `csk_` 网关 Key 或 Clerk JWT')
    }
  } else if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    source = { ...(raw as Record<string, unknown>) }
  } else {
    fail('Croli 凭据必须是 `csk_` 字符串、auth.json 或凭据 JSON 对象')
  }

  // 合并常见嵌套包装层（extras / metadata / auth / credential）
  for (const wrap of ['credential', 'credentials', 'auth', 'data', 'croli']) {
    const inner = source[wrap]
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      source = { ...source, ...(inner as Record<string, unknown>) }
      break
    }
  }
  const metaObj =
    source['metadata'] !== null && typeof source['metadata'] === 'object' && !Array.isArray(source['metadata'])
      ? (source['metadata'] as Record<string, unknown>)
      : {}
  const extrasObj =
    source['extras'] !== null && typeof source['extras'] === 'object' && !Array.isArray(source['extras'])
      ? (source['extras'] as Record<string, unknown>)
      : {}
  const merged: Record<string, unknown> = { ...metaObj, ...extrasObj, ...source }

  const pickSecret = (...keys: string[]): string => {
    for (const k of keys) {
      const s = cleanSecret(merged[k])
      if (s) return s
    }
    return ''
  }

  // 分离提取 Clerk JWT 与 csk_ 网关 Key
  let gatewayKey = ''
  let clerkJwt = ''

  for (const k of ['gatewayKey', 'gateway_key', 'sk', 'apiKey', 'api_key', 'key', 'access', 'accessToken', 'access_token']) {
    const val = cleanSecret(merged[k])
    if (!val) continue
    if (!gatewayKey && isCskKey(val)) gatewayKey = val
    if (!clerkJwt && isJwtString(val)) clerkJwt = val
  }
  const explicitClerkJwt = pickSecret('croliAccessToken', 'croli_access_token', 'clerkAccessToken')
  if (explicitClerkJwt) clerkJwt = explicitClerkJwt

  if (!gatewayKey && !clerkJwt) {
    fail('Croli 凭据缺少有效的 `csk_` 网关 Key 或 Clerk `access_token` (JWT)')
  }

  const refreshToken = pickSecret('refreshToken', 'refresh_token', 'refresh')
  const rawExp = merged['expiresAt'] ?? merged['expires_at'] ?? merged['expires'] ?? merged['croliExpiresAt']
  let expiresAt = 0
  if (typeof rawExp === 'number' && Number.isFinite(rawExp) && rawExp > 0) {
    expiresAt = rawExp < 1e12 ? Math.floor(rawExp * 1000) : Math.floor(rawExp)
  } else if (typeof rawExp === 'string' && rawExp.trim() !== '') {
    const asNum = Number(rawExp)
    if (Number.isFinite(asNum) && asNum > 0) {
      expiresAt = asNum < 1e12 ? Math.floor(asNum * 1000) : Math.floor(asNum)
    } else {
      const parsedDate = Date.parse(rawExp)
      if (Number.isFinite(parsedDate) && parsedDate > 0) expiresAt = parsedDate
    }
  }
  if (expiresAt === 0 && clerkJwt) {
    expiresAt = jwtExpiresAt(clerkJwt)
  }

  const sub = clerkJwt ? jwtSub(clerkJwt) : ''
  const uid =
    sub
    || pickSecret('croliUserId', 'userId', 'user_id', 'uid')
    || `croli-${fnv1a64Hex(gatewayKey || clerkJwt).slice(0, 16)}`

  const email = pickSecret('email', 'email_address')
  const nickname =
    pickSecret('nickname', 'accountName', 'name', 'accountLabel')
    || email
    || `Croli · ${uid.slice(-6)}`

  const extras: Record<string, string> = {}
  if (gatewayKey) extras['gatewayKey'] = gatewayKey
  if (clerkJwt) extras['croliAccessToken'] = clerkJwt
  if (email) extras['email'] = email

  // 设备私钥支持 JWK 对象 / JWK JSON 串 / PKCS#8 PEM 或 base64
  const rawDeviceJwk = merged['devicePrivateJwk'] ?? merged['privateJwk'] ?? merged['deviceJwk']
  if (rawDeviceJwk !== null && typeof rawDeviceJwk === 'object' && !Array.isArray(rawDeviceJwk)) {
    extras['devicePrivateJwk'] = JSON.stringify(rawDeviceJwk)
  } else if (typeof rawDeviceJwk === 'string' && rawDeviceJwk.trim() !== '') {
    extras['devicePrivateJwk'] = rawDeviceJwk.trim()
  }

  const rawDeviceKey = pickSecret('deviceKey', 'device_key', 'privateKey', 'private_key', 'privateKeyPem', 'pkcs8', 'croliDeviceKey')
  if (rawDeviceKey) {
    extras['deviceKey'] = rawDeviceKey
  }

  const deviceId = pickSecret('deviceId', 'device_id')
  if (deviceId) extras['deviceId'] = deviceId

  const devicePublicKey = pickSecret('devicePublicKey', 'publicKey', 'public_key')
  if (devicePublicKey) extras['devicePublicKey'] = devicePublicKey

  const machineHash = pickSecret('machineHash', 'machine_hash')
  if (machineHash) extras['machineHash'] = machineHash

  if (merged['deviceRegistered'] === true || merged['deviceRegistered'] === 'true' || merged['registered'] === true) {
    extras['deviceRegistered'] = 'true'
  }

  const freeTrialOnly = merged['freeTrialOnly'] ?? merged['free_trial_only']
  if (freeTrialOnly === true || freeTrialOnly === 'true' || freeTrialOnly === '1') {
    extras['freeTrialOnly'] = 'true'
  }

  const rawEgressProxy = pickSecret('egressProxy', 'egress_proxy')
  const normEgressProxy = normalizeEgressUrl(rawEgressProxy)
  if (normEgressProxy) {
    extras['egressProxy'] = normEgressProxy
    const rawEgressLabel = pickSecret('egressLabel', 'egress_label')
    extras['egressLabel'] = rawEgressLabel || findEgressLabel(normEgressProxy)
  }

  return {
    provider: CROLI_PROVIDER_ID,
    uid,
    // 主访问令牌优先放网关 Key（已就绪时），否则放 Clerk JWT（后续自动换取 csk_）
    accessToken: gatewayKey || clerkJwt,
    refreshToken,
    expiresAt,
    nickname,
    extras,
  }
}

export interface CroliOAuthStartResult {
  url: string
  state: string
  verifier: string
  redirectUri: string
  clientId: string
}

/**
 * 发起 Clerk OAuth 2.0 + PKCE (S256) 网页授权（纯 Web Standard，无本地 socket 依赖，支持粘贴回调 URL / code）。
 */
export async function startCroliOAuthLogin(options: {
  redirectUri?: string
  clientId?: string
} = {}): Promise<CroliOAuthStartResult> {
  const clientId = cleanSecret(options.clientId) || CROLI_OAUTH_CLIENT_ID
  const redirectUri = (options.redirectUri ?? '').trim() || CROLI_DEFAULT_REDIRECT_URI
  const verifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(48)))
  const challenge = bytesToBase64Url(await sha256Bytes(verifier))
  const state = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)))

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: CROLI_OAUTH_SCOPE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  })
  return {
    url: `${CROLI_CLERK_AUTHORIZE_URL}?${params.toString()}`,
    state,
    verifier,
    redirectUri,
    clientId,
  }
}

/** 解析用户粘贴的回调 URL、`code=...&state=...`、`code|state` 或裸 `code`。 */
export function parseCroliOAuthCallbackInput(
  input: string,
  expectedState?: string,
): { code: string; state: string } {
  const raw = String(input ?? '').trim()
  if (!raw) {
    throw new ProviderError({ provider: CROLI_PROVIDER_ID, message: '回调地址或授权码不能为空' })
  }

  let code = ''
  let gotState = ''
  let error = ''

  if (/^https?:\/\//i.test(raw) || raw.includes('code=') || raw.includes('error=')) {
    let params: URLSearchParams
    try {
      params = /^https?:\/\//i.test(raw)
        ? new URL(raw).searchParams
        : new URLSearchParams(raw.replace(/^[^?]*\?/, ''))
    } catch {
      throw new ProviderError({ provider: CROLI_PROVIDER_ID, message: '回调 URL 格式无效' })
    }
    code = (params.get('code') ?? '').trim()
    gotState = (params.get('state') ?? '').trim()
    error = (params.get('error') ?? '').trim()
  } else if (raw.includes('|')) {
    const parts = raw.split('|')
    code = (parts[0] ?? '').trim()
    gotState = (parts[1] ?? '').trim()
  } else {
    code = raw
  }

  if (error) {
    throw new ProviderError({
      provider: CROLI_PROVIDER_ID,
      message: error === 'access_denied' ? '用户取消了 Croli 网页授权' : `Croli 授权失败：${error}`,
    })
  }
  if (expectedState && gotState && gotState !== expectedState) {
    throw new ProviderError({
      provider: CROLI_PROVIDER_ID,
      message: 'Croli 授权回调 state 不匹配，请使用本次生成的链接重新授权',
    })
  }
  if (!code || /[\s\u0000-\u001f]/.test(code)) {
    throw new ProviderError({ provider: CROLI_PROVIDER_ID, message: '回调输入中缺少有效的授权码 code' })
  }
  return { code, state: gotState }
}

/**
 * 用粘贴的回调 URL / `code` 向 Clerk 换取令牌并返回标准 `ProviderCredential`。
 */
export async function completeCroliOAuthLogin(
  params: {
    callbackInput: string
    verifier: string
    state?: string
    redirectUri?: string
    clientId?: string
    /** 可选固定出口代理 URL（新号登录全程走所分配 VPS 出口并持久化至 credential.extras）。 */
    egressProxy?: string
    egressLabel?: string
  },
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ProviderCredential> {
  const { code } = parseCroliOAuthCallbackInput(params.callbackInput, params.state)
  const clientId = cleanSecret(params.clientId) || CROLI_OAUTH_CLIENT_ID
  const redirectUri = (params.redirectUri ?? '').trim() || CROLI_DEFAULT_REDIRECT_URI
  const tokenUrl = assertSafeCroliUrl(CROLI_CLERK_TOKEN_URL)
  const normProxy = params.egressProxy ? normalizeEgressUrl(params.egressProxy) : ''

  const res = await egressFetch(
    tokenUrl.toString(),
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': CROLI_USER_AGENT,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: params.verifier,
        redirect_uri: redirectUri,
      }).toString(),
      signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
    },
    normProxy || undefined,
    fetchImpl,
  )

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok) {
    const reason = cleanSecret(data?.['error_description']) || cleanSecret(data?.['error']) || `HTTP ${res.status}`
    throw new CroliProviderError({
      message: `Croli 授权码换取令牌失败：${reason}`,
      httpStatus: res.status,
      retryable: false,
      code: cleanSecret(data?.['error']) || 'oauth_exchange_failed',
      category: 'auth',
    })
  }

  const accessToken = cleanSecret(data?.['access_token'])
  if (!accessToken) {
    throw new CroliProviderError({
      message: 'Croli 授权响应缺少 access_token',
      httpStatus: 502,
      retryable: false,
      code: 'oauth_missing_token',
      category: 'upstream',
    })
  }
  const refreshToken = cleanSecret(data?.['refresh_token'])
  const expiresIn = Number(data?.['expires_in'])
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + Math.floor(expiresIn * 1000)
      : jwtExpiresAt(accessToken)

  let email = ''
  let name = ''
  try {
    const infoUrl = assertSafeCroliUrl(CROLI_CLERK_USERINFO_URL)
    const infoRes = await egressFetch(
      infoUrl.toString(),
      {
        method: 'GET',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'User-Agent': CROLI_USER_AGENT,
        },
        signal: buildTimedSignal(signal, 8_000),
      },
      normProxy || undefined,
      fetchImpl,
    )
    if (infoRes.ok) {
      const info = (await infoRes.json().catch(() => null)) as Record<string, unknown> | null
      email = cleanSecret(info?.['email']) || cleanSecret(info?.['email_address'])
      name = cleanSecret(info?.['name'])
    }
  } catch {
    // 资料接口仅影响展示名，不阻断登录
  }

  return parseCroliCredential({
    provider: CROLI_PROVIDER_ID,
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: expiresAt,
    ...(email ? { email } : {}),
    ...(name ? { nickname: name } : {}),
    ...(normProxy ? { egressProxy: normProxy, egressLabel: params.egressLabel || findEgressLabel(normProxy) } : {}),
  })
}

// ─────────────────────────── 云端设备自注册与 Key 换取 ───────────────────────────

export interface CroliResolvedDeviceAndKey {
  gatewayKey: string
  device: CroliDeviceIdentity
  registered: boolean
  models?: string[]
}

const resolvedDeviceCache = new Map<string, CroliResolvedDeviceAndKey>()
const deviceRegisterInFlight = new Map<string, Promise<CroliResolvedDeviceAndKey>>()
const trialBalanceCache = new Map<
  string,
  {
    fetchedAt: number
    balance: number
    trial: CroliBalanceDetail['trial']
    nextResetMs: number
  }
>()

/** 免费试用额度保护的正常短时缓存（30s）；剩余不足低水位时改为每次实时核验，防偷扣永久积分。 */
export const CROLI_TRIAL_CACHE_TTL_MS = 30_000
export const CROLI_TRIAL_EXHAUSTED_CACHE_TTL_MS = 15_000
export const CROLI_TRIAL_LOW_WATERMARK = 150

/** 清空进程内 Croli 设备/网关 Key/试用额度缓存（供测试或凭据变更后调用）。 */
export function resetCroliRuntimeCaches(): void {
  resolvedDeviceCache.clear()
  deviceRegisterInFlight.clear()
  refreshInFlight.clear()
  trialBalanceCache.clear()
}

function applyResolvedDeviceToCredential(
  credential: ProviderCredential,
  device: CroliDeviceIdentity,
  gatewayKey?: string,
): void {
  if (gatewayKey) credential.extras['gatewayKey'] = gatewayKey
  credential.extras['deviceId'] = device.deviceId
  credential.extras['devicePublicKey'] = device.publicKey
  credential.extras['devicePrivateJwk'] = JSON.stringify(device.privateJwk)
  credential.extras['machineHash'] = device.machineHash
  credential.extras['deviceRegistered'] = 'true'
}

function getClerkJwt(credential: ProviderCredential): string {
  const fromExtras = cleanSecret(credential.extras['croliAccessToken'])
  if (fromExtras) return fromExtras
  if (isJwtString(credential.accessToken)) return credential.accessToken.trim()
  return ''
}

function getStoredGatewayKey(credential: ProviderCredential): string {
  const fromExtras = cleanSecret(credential.extras['gatewayKey'])
  if (fromExtras && isCskKey(fromExtras)) return fromExtras
  if (isCskKey(credential.accessToken)) return credential.accessToken.trim()
  return ''
}

async function resolveDeviceFromCredential(credential: ProviderCredential): Promise<CroliDeviceIdentity | null> {
  const jwkRaw = credential.extras['devicePrivateJwk']
  if (jwkRaw) {
    const imported = await importCroliDeviceIdentity(jwkRaw, credential.uid)
    return {
      ...imported,
      ...(credential.extras['machineHash'] ? { machineHash: credential.extras['machineHash'] } : {}),
      registered: credential.extras['deviceRegistered'] === 'true',
    }
  }
  const keyRaw = credential.extras['deviceKey']
  if (keyRaw) {
    const imported = await importCroliDeviceIdentity(keyRaw, credential.uid)
    return {
      ...imported,
      ...(credential.extras['machineHash'] ? { machineHash: credential.extras['machineHash'] } : {}),
      registered: credential.extras['deviceRegistered'] === 'true',
    }
  }
  return null
}

async function croliSafeFetch(
  rawUrl: string,
  init: RequestInit,
  fetchImpl: typeof fetch = globalThis.fetch,
  proxyUrl?: string,
): Promise<Response> {
  const safeUrl = assertSafeCroliUrl(rawUrl)
  return egressFetch(
    safeUrl.toString(),
    {
      ...init,
      redirect: 'error',
    },
    proxyUrl,
    fetchImpl,
  )
}

async function fetchRelaySearchKey(
  clerkJwt: string,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
  proxyUrl?: string,
): Promise<{ gatewayKey: string; models: string[] }> {
  let res: Response
  try {
    res = await croliSafeFetch(
      CROLI_RELAY_SEARCH_URL,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${clerkJwt}`,
          Accept: 'application/json',
          'User-Agent': CROLI_USER_AGENT,
        },
        signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
      },
      fetchImpl,
      proxyUrl,
    )
  } catch (err) {
    if (err instanceof ProviderError) throw err
    throw new CroliProviderError({
      message: `连接 Croli relay/search 失败：${err instanceof Error ? err.message : String(err)}`,
      httpStatus: 503,
      retryable: true,
      code: 'croli_relay_network',
      category: 'temporary_unavailable',
    })
  }

  const text = await res.text().catch(() => '')
  if (!res.ok) {
    if (res.status === 401) {
      throw new CroliProviderError({
        message: 'Croli 网页登录令牌已失效，无法换取 csk_ 网关 Key，请刷新或重新登录',
        httpStatus: 401,
        retryable: false,
        code: 'croli_relay_401',
        category: 'auth',
      })
    }
    throw new CroliProviderError({
      message: `Croli relay/search 失败（HTTP ${res.status}）：${redactCsk(text).slice(0, 240)}`,
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      code: 'croli_relay_error',
      category: res.status === 403 ? 'device_auth' : 'upstream',
      isDeviceAuthError: res.status === 403,
      shouldClearSession: false,
    })
  }

  let data: Record<string, unknown> | null = null
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>
    }
  } catch {
    data = null
  }

  const rows = Array.isArray(data?.['resources'])
    ? data['resources']
    : (Array.isArray(data?.['data']) ? data['data'] : [])

  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    const sk = cleanSecret(rec['sk'] ?? rec['apiKey'] ?? rec['api_key'])
    if (sk && (isCskKey(sk) || sk.length >= 16)) {
      const models = Array.isArray(rec['models'])
        ? rec['models'].filter((m): m is string => typeof m === 'string')
        : []
      return { gatewayKey: sk, models }
    }
  }

  throw new CroliProviderError({
    message: 'Croli relay/search 成功返回，但该账号下没有可用的 csk_ 免费池 Key',
    httpStatus: 404,
    retryable: false,
    code: 'croli_relay_no_key',
    category: 'model_not_found',
  })
}

/**
 * 云端设备自注册与 `csk_` 网关 Key 换取：
 * 1. `POST https://api.croli.net/relay/api/device/challenge`
 * 2. 使用设备 P-256 私钥签 `croli-device-register\n<challenge>\n<machineHash>`
 * 3. `POST https://api.croli.net/relay/api/device/register`（严格识别 `account_device_limit` / `device_account_limit`）
 * 4. `GET https://api.croli.net/relay/api/relay/search` 换取 `csk_`。
 */
export async function ensureCroliDeviceAndKey(
  credential: ProviderCredential,
  signal?: AbortSignal,
  options: {
    fetchImpl?: typeof fetch
    forceRegister?: boolean
    deviceName?: string
    deviceModel?: string
  } = {},
): Promise<CroliResolvedDeviceAndKey> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const existingKey = getStoredGatewayKey(credential)
  const existingDevice = await resolveDeviceFromCredential(credential)

  // 已同时拥有 csk_ 与已注册设备私钥（直接导入模式）
  if (existingKey && existingDevice && existingDevice.registered !== false && !options.forceRegister) {
    return {
      gatewayKey: existingKey,
      device: existingDevice,
      registered: true,
    }
  }

  const cacheKey = `${credential.uid}:${fnv1a64Hex(credential.accessToken).slice(0, 12)}`
  const cached = resolvedDeviceCache.get(cacheKey)
  if (cached && !options.forceRegister) {
    // 同步回写到当前 credential.extras，便于外层在老号首次迁移时把设备身份加密落盘到 SQLite
    applyResolvedDeviceToCredential(credential, cached.device, cached.gatewayKey)
    return cached
  }

  const clerkJwt = getClerkJwt(credential)
  if (!clerkJwt) {
    if (existingKey && existingDevice) {
      return { gatewayKey: existingKey, device: existingDevice, registered: true }
    }
    throw new CroliProviderError({
      message: 'Croli 凭据缺少 Clerk 登录 JWT 或设备私钥，无法完成云端设备注册与签名',
      httpStatus: 400,
      retryable: false,
      code: 'croli_missing_device_or_jwt',
      category: 'device_auth',
      isDeviceAuthError: true,
      shouldClearSession: false,
    })
  }

  // 同账号并发 single-flight 锁：防止重启/冷启动瞬间并发来的 chat + balance + listModels
  // 同时生成多把随机 ECDSA 私钥并反复调用 /device/register，瞬间烧爆 3 台设备上限。
  const inFlightKey = `${credential.uid || fnv1a64Hex(clerkJwt).slice(0, 16)}:${options.forceRegister ? 'force' : 'normal'}`
  const existingTask = !options.fetchImpl ? deviceRegisterInFlight.get(inFlightKey) : undefined
  if (existingTask) {
    const shared = await existingTask
    applyResolvedDeviceToCredential(credential, shared.device, shared.gatewayKey)
    return shared
  }

  const runEnsure = async (): Promise<CroliResolvedDeviceAndKey> => {
    const egress = resolveCroliEgress(credential)
    let registeredDevice: CroliDeviceIdentity

    // 若设备私钥已成功注册但仅缺 gatewayKey（例如上次 Step 4 relay/search 偶发超时），
    // 直接跳过 Step 1-3 设备注册，避免白白多烧一个设备名额。
    if (existingDevice && existingDevice.registered !== false && !options.forceRegister) {
      registeredDevice = existingDevice
    } else {
      const device = existingDevice ?? (await generateCroliDeviceIdentity(credential.uid))

      // Step 1: POST /relay/api/device/challenge
      const challengeRes = await croliSafeFetch(
        CROLI_DEVICE_CHALLENGE_URL,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${clerkJwt}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': CROLI_USER_AGENT,
          },
          body: '{}',
          signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
        },
        fetchImpl,
        egress.url,
      )
      const challengeData = (await challengeRes.json().catch(() => null)) as Record<string, unknown> | null
      const challenge = cleanSecret(challengeData?.['challenge'])
      if (!challengeRes.ok || !challenge) {
        const errText = cleanSecret(challengeData?.['error']) || cleanSecret(challengeData?.['message']) || `HTTP ${challengeRes.status}`
        throw new CroliProviderError({
          message: `Croli 设备注册挑战失败：${errText}`,
          httpStatus: challengeRes.status || 502,
          retryable: challengeRes.status >= 500 || challengeRes.status === 429,
          code: challengeRes.status === 401 ? 'croli_device_401' : 'croli_device_challenge_failed',
          category: challengeRes.status === 401 ? 'auth' : 'device_auth',
          isDeviceAuthError: challengeRes.status !== 401,
          shouldClearSession: challengeRes.status === 401,
        })
      }

      // Step 2: 签 croli-device-register\n<challenge>\n<machineHash>
      const registerCanonical = `croli-device-register\n${challenge}\n${device.machineHash}`
      const registerSignature = await signDerBase64Url(device.privateJwk, registerCanonical)

      // Step 3: POST /relay/api/device/register
      const registerRes = await croliSafeFetch(
        CROLI_DEVICE_REGISTER_URL,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${clerkJwt}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': CROLI_USER_AGENT,
          },
          body: JSON.stringify({
            deviceId: device.deviceId,
            publicKey: device.publicKey,
            challenge,
            signature: registerSignature,
            keyStorage: 'keychain',
            machineHash: device.machineHash,
            // 防风控红线（croli-bridge #3）：严禁上报第三方路由器/插件名称，按账号稳定派生原生 Windows 主机名与真实 BIOS 机型
            deviceName: options.deviceName ?? deriveCroliDeviceName(credential.uid),
            deviceModel: options.deviceModel ?? deriveCroliDeviceModel(credential.uid),
          }),
          signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
        },
        fetchImpl,
        egress.url,
      )
      const registerData = (await registerRes.json().catch(() => null)) as Record<string, unknown> | null

      if (!registerRes.ok || registerData?.['success'] !== true) {
        const errCode = cleanSecret(registerData?.['error']) || cleanSecret(registerData?.['code']) || `http_${registerRes.status}`
        if (errCode === 'account_device_limit') {
          throw new CroliProviderError({
            message: '该 Croli 账号已达到 3 台设备上限（account_device_limit），请先在 Croli 设置中移除旧设备后重试',
            httpStatus: registerRes.status || 403,
            retryable: true,
            code: 'account_device_limit',
            category: 'device_limit',
            isDeviceAuthError: true,
            shouldClearSession: false,
          })
        }
        if (errCode === 'device_account_limit') {
          throw new CroliProviderError({
            message: '当前设备已绑定过多 Croli 账号（device_account_limit），请更换设备种子或清理旧账号后重试',
            httpStatus: registerRes.status || 403,
            retryable: true,
            code: 'device_account_limit',
            category: 'device_limit',
            isDeviceAuthError: true,
            shouldClearSession: false,
          })
        }
        throw new CroliProviderError({
          message: `Croli 设备注册被拒（${errCode}）`,
          httpStatus: registerRes.status || 403,
          retryable: registerRes.status >= 500,
          code: errCode,
          category: registerRes.status === 401 ? 'auth' : 'device_auth',
          isDeviceAuthError: registerRes.status !== 401,
          shouldClearSession: registerRes.status === 401,
        })
      }

      registeredDevice = {
        ...device,
        deviceId: cleanSecret(registerData?.['deviceId']) || device.deviceId,
        registered: true,
      }

      // 🔴 Step 3 一旦成功立即写入 credential.extras：即使紧接着的 Step 4 relay/search 临时超时，
      // 外层 finally 也会把已注册成功的设备私钥与固定出口落盘到 SQLite，绝不白烧设备名额或飘移 IP。
      applyResolvedDeviceToCredential(credential, registeredDevice)
      if (!credential.extras['egressProxy'] && egress.url !== 'direct') {
        credential.extras['egressProxy'] = egress.url
        credential.extras['egressLabel'] = egress.label
      }
    }

    // Step 4: GET /relay/api/relay/search 换取 csk_
    const relay = existingKey
      ? { gatewayKey: existingKey, models: [] as string[] }
      : await fetchRelaySearchKey(clerkJwt, signal, fetchImpl, egress.url)

    applyResolvedDeviceToCredential(credential, registeredDevice, relay.gatewayKey)

    const resolved: CroliResolvedDeviceAndKey = {
      gatewayKey: relay.gatewayKey,
      device: registeredDevice,
      registered: true,
      models: relay.models,
    }
    resolvedDeviceCache.set(cacheKey, resolved)
    return resolved
  }

  if (options.fetchImpl) {
    return runEnsure()
  }

  const task = runEnsure()
  deviceRegisterInFlight.set(inFlightKey, task)
  try {
    return await task
  } finally {
    if (deviceRegisterInFlight.get(inFlightKey) === task) {
      deviceRegisterInFlight.delete(inFlightKey)
    }
  }
}

// ─────────────────────────── 我的设备管理（列表与解绑） ───────────────────────────

export interface CroliDeviceItem {
  deviceId: string
  deviceName: string
  deviceModel: string
  keyStorage: string
  boundTime: string
  lastSeenTime: string
  isCurrent: boolean
}

export interface CroliDeviceListResult {
  devices: CroliDeviceItem[]
  currentDeviceId: string
  limit: number
}

function normalizeDeviceItem(raw: unknown, currentDeviceId: string): CroliDeviceItem | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const deviceId = cleanSecret(r['deviceId'] ?? r['device_id'] ?? r['id'])
  if (!deviceId) return null
  const pickStr = (...keys: string[]): string => {
    for (const k of keys) {
      const v = r[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        const ms = v > 1e12 ? v : v * 1000
        return new Date(ms).toISOString()
      }
    }
    return ''
  }
  return {
    deviceId,
    deviceName: pickStr('deviceName', 'device_name', 'name'),
    deviceModel: pickStr('deviceModel', 'device_model', 'model'),
    keyStorage: pickStr('keyStorage', 'key_storage'),
    boundTime: pickStr('boundTime', 'bound_time', 'createdAt', 'created_at'),
    lastSeenTime: pickStr('lastSeenTime', 'last_seen_time', 'lastSeenAt', 'last_seen_at', 'updatedAt'),
    isCurrent: currentDeviceId !== '' && deviceId === currentDeviceId,
  }
}

/**
 * 查询当前 Croli 账号名下已绑定的全部设备（`POST https://api.croli.net/relay/api/device/list`）。
 * 用于在控制面板直接查看 3 台设备配额占用并移除失效旧设备，无需开启桌面端。
 */
export async function listCroliDevices(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<CroliDeviceListResult> {
  const clerkJwt = getClerkJwt(credential)
  if (!clerkJwt) {
    throw new CroliProviderError({
      message: '查看 Croli 绑定设备需要 Clerk 登录 JWT（纯 csk_ 模式无法调用设备管理接口）',
      httpStatus: 400,
      retryable: false,
      code: 'croli_no_jwt_for_devices',
      category: 'bad_request',
      shouldClearSession: false,
    })
  }

  const egress = resolveCroliEgress(credential)
  const res = await croliSafeFetch(
    CROLI_DEVICE_LIST_URL,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${clerkJwt}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': CROLI_USER_AGENT,
      },
      body: '{}',
      signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
    },
    fetchImpl,
    egress.url,
  )

  const text = await res.text().catch(() => '')
  if (!res.ok) {
    throw classifyCroliHttpError(res.status, text, res.headers)
  }

  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }

  let rawList: unknown[] = []
  if (Array.isArray(parsed)) {
    rawList = parsed
  } else if (parsed !== null && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>
    const data = rec['data']
    if (Array.isArray(rec['devices'])) {
      rawList = rec['devices']
    } else if (Array.isArray(data)) {
      rawList = data
    } else if (data !== null && typeof data === 'object' && Array.isArray((data as Record<string, unknown>)['devices'])) {
      rawList = (data as Record<string, unknown>)['devices'] as unknown[]
    }
  }

  const currentDeviceId = cleanSecret(credential.extras['deviceId'])
  const devices: CroliDeviceItem[] = []
  for (const item of rawList) {
    const norm = normalizeDeviceItem(item, currentDeviceId)
    if (norm) devices.push(norm)
  }

  return {
    devices,
    currentDeviceId,
    limit: 3,
  }
}

/**
 * 移除 Croli 账号名下的指定设备（`POST https://api.croli.net/relay/api/device/remove`）。
 * 若移除的恰好是本路由器当前持有的设备，同步清除本地旧设备记录以便下次对话重新绑定。
 */
export async function removeCroliDevice(
  credential: ProviderCredential,
  deviceId: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ removed: boolean; clearedLocal: boolean }> {
  const cleanId = cleanSecret(deviceId)
  if (!cleanId) {
    throw new CroliProviderError({
      message: '请提供要移除的设备 ID（deviceId）',
      httpStatus: 400,
      retryable: false,
      code: 'croli_invalid_device_id',
      category: 'bad_request',
      shouldClearSession: false,
    })
  }

  const clerkJwt = getClerkJwt(credential)
  if (!clerkJwt) {
    throw new CroliProviderError({
      message: '移除 Croli 绑定设备需要 Clerk 登录 JWT',
      httpStatus: 400,
      retryable: false,
      code: 'croli_no_jwt_for_devices',
      category: 'bad_request',
      shouldClearSession: false,
    })
  }

  const egress = resolveCroliEgress(credential)
  const res = await croliSafeFetch(
    CROLI_DEVICE_REMOVE_URL,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${clerkJwt}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': CROLI_USER_AGENT,
      },
      body: JSON.stringify({ deviceId: cleanId }),
      signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
    },
    fetchImpl,
    egress.url,
  )

  const text = await res.text().catch(() => '')
  let parsed: Record<string, unknown> | null = null
  try {
    const j = text ? JSON.parse(text) : null
    if (j !== null && typeof j === 'object' && !Array.isArray(j)) parsed = j as Record<string, unknown>
  } catch {
    parsed = null
  }

  if (!res.ok || parsed?.['success'] === false) {
    const errCode = cleanSecret(parsed?.['error'] ?? parsed?.['code'])
    if (res.status === 404 || errCode === 'device_not_found') {
      throw new CroliProviderError({
        message: '该设备已不在账号绑定列表中，请刷新设备列表',
        httpStatus: 404,
        retryable: false,
        code: 'device_not_found',
        category: 'bad_request',
        shouldClearSession: false,
      })
    }
    throw classifyCroliHttpError(res.status || 400, text, res.headers)
  }

  let clearedLocal = false
  if (cleanSecret(credential.extras['deviceId']) === cleanId) {
    delete credential.extras['deviceId']
    delete credential.extras['devicePublicKey']
    delete credential.extras['devicePrivateJwk']
    delete credential.extras['machineHash']
    delete credential.extras['deviceRegistered']
    delete credential.extras['gatewayKey']
    const cacheKey = `${credential.uid}:${fnv1a64Hex(credential.accessToken).slice(0, 12)}`
    resolvedDeviceCache.delete(cacheKey)
    clearedLocal = true
  }

  return { removed: true, clearedLocal }
}

// ─────────────────────────── Clerk 一次性 Refresh Token 续期 ───────────────────────────

const refreshInFlight = new Map<string, Promise<ProviderCredential>>()

/** 判断 Croli 凭据是否已进入 6 小时提前续期窗口。 */
export function needsCroliRefresh(credential: ProviderCredential, nowMs = Date.now()): boolean {
  if (!credential.expiresAt || credential.expiresAt <= 0) return true
  return credential.expiresAt <= nowMs + CROLI_REFRESH_LEAD_MS
}

/**
 * Clerk 一次性 Refresh Token 续期：
 * - 提前 6 小时刷新窗口（超过 6 小时且未 `force` 时直接复用，避免消耗一次性 refresh_token）；
 * - 进程内按 `uid` single-flight 防并发重复消费同一一次性令牌；
 * - 强断言新 JWT `sub === credential.uid`，防跨账号污染。
 */
export async function refreshCroliCredential(
  credential: ProviderCredential,
  signal: AbortSignal,
  options: { force?: boolean; now?: number; fetchImpl?: typeof fetch } = {},
): Promise<ProviderCredential> {
  const now = options.now ?? Date.now()
  const fetchImpl = options.fetchImpl ?? globalThis.fetch

  if (!options.force && credential.expiresAt > now + CROLI_REFRESH_LEAD_MS && getClerkJwt(credential)) {
    return credential
  }

  if (!credential.refreshToken) {
    throw new CroliProviderError({
      message: 'Croli 凭据缺少 refresh_token，无法执行 Clerk 续期，请重新登录',
      httpStatus: 401,
      retryable: false,
      code: 'croli_no_refresh_token',
      category: 'auth',
    })
  }

  const lockKey = credential.uid || `anon:${fnv1a64Hex(credential.refreshToken).slice(0, 12)}`
  const existing = refreshInFlight.get(lockKey)
  if (existing) return existing

  const task = (async (): Promise<ProviderCredential> => {
    const oldJwt = getClerkJwt(credential)
    const oldPayload = oldJwt ? decodeJwtPayload(oldJwt) : null
    const clientId = cleanSecret(oldPayload?.['client_id']) || CROLI_OAUTH_CLIENT_ID

    const egress = resolveCroliEgress(credential)
    let res: Response
    try {
      res = await croliSafeFetch(
        CROLI_CLERK_TOKEN_URL,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': CROLI_USER_AGENT,
          },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: clientId,
            refresh_token: credential.refreshToken,
          }).toString(),
          signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
        },
        fetchImpl,
        egress.url,
      )
    } catch (err) {
      if (err instanceof ProviderError) throw err
      throw new CroliProviderError({
        message: `Croli Clerk 续期网络失败：${err instanceof Error ? err.message : String(err)}`,
        httpStatus: 503,
        retryable: true,
        code: 'croli_refresh_network',
        category: 'temporary_unavailable',
      })
    }

    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!res.ok) {
      const reason = cleanSecret(data?.['error_description']) || cleanSecret(data?.['error']) || `HTTP ${res.status}`
      throw new CroliProviderError({
        message: `Croli Clerk 续期被拒（HTTP ${res.status}）：${reason}`,
        httpStatus: res.status,
        retryable: res.status >= 500,
        code: cleanSecret(data?.['error']) || 'croli_refresh_failed',
        category: res.status >= 500 ? 'temporary_unavailable' : 'auth',
      })
    }

    const newAccessToken = cleanSecret(data?.['access_token'])
    const newRefreshToken = cleanSecret(data?.['refresh_token']) || credential.refreshToken
    const expiresIn = Number(data?.['expires_in'])
    if (!newAccessToken) {
      throw new CroliProviderError({
        message: 'Croli 续期响应缺少 access_token',
        httpStatus: 502,
        retryable: false,
        code: 'croli_refresh_empty',
        category: 'upstream',
      })
    }

    // 断言新 JWT 的 sub 必须与当前账号 uid 一致
    const newSub = jwtSub(newAccessToken)
    if (newSub && credential.uid && !credential.uid.startsWith('croli-') && newSub !== credential.uid) {
      throw new CroliProviderError({
        message: `Croli 续期返回的账号不匹配（期望 sub=${credential.uid}，实际 sub=${newSub}），已拒绝覆盖`,
        httpStatus: 401,
        retryable: false,
        code: 'croli_refresh_sub_mismatch',
        category: 'auth',
      })
    }

    const expiresAt =
      Number.isFinite(expiresIn) && expiresIn > 0
        ? now + Math.floor(expiresIn * 1000)
        : jwtExpiresAt(newAccessToken)

    const existingGatewayKey = getStoredGatewayKey(credential)
    return {
      ...credential,
      uid: newSub || credential.uid,
      accessToken: existingGatewayKey || newAccessToken,
      refreshToken: newRefreshToken,
      expiresAt,
      extras: {
        ...credential.extras,
        croliAccessToken: newAccessToken,
      },
    }
  })()

  refreshInFlight.set(lockKey, task)
  try {
    return await task
  } finally {
    if (refreshInFlight.get(lockKey) === task) {
      refreshInFlight.delete(lockKey)
    }
  }
}

export async function refresh(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderCredential> {
  return refreshCroliCredential(credential, signal)
}

// ─────────────────────────── 错误码重写规则 ───────────────────────────

const RE_TOO_LONG =
  /max_tokens|max_output_tokens|max_completion_tokens|context[_ ](?:length|window|limit)|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|maximum\s+context|too\s+many\s+(?:input\s+|prompt\s+)?tokens|token\s+limit\s+exceeded|reduce\s+the\s+length\s+of\s+the\s+messages|上下文(?:长度)?(?:超|过长)|超(?:过|出)(?:了)?(?:模型)?(?:的)?(?:最大)?上下文/i

const RE_MONEY =
  /(?:积分|点数|余额|额度|配额|钱包)[^。．!！\n]{0,10}(?:不足|用尽|耗尽|不够|已用完|为零|为 ?0)|(?:不足|用尽|耗尽|不够)[^。．!！\n]{0,6}(?:积分|点数|余额|额度)|欠费|请充值|需要充值|insufficient\s+(?:credit|credits|balance|funds?|points?|quota)|(?:credit|credits|balance|funds?|points?|quota)\s+(?:is\s+|are\s+)?(?:insufficient|exhausted|empty|zero|too\s+low)|out\s+of\s+(?:credits?|funds?|points?|balance|quota)|no\s+(?:credits?|balance|quota)(?:\s+(?:left|remaining))?|insufficient_quota|exceeded\s+your\s+current\s+quota/i

const RE_UPSTREAM_TIMEOUT = /\btimeout\b|\btimed?\s*out\b|超时/i

const RE_UPSTREAM_UNAVAILABLE =
  /temporarily\s+unavailable|暂时(?:不可用|无法使用)|临时(?:不可用|无法使用)|上游(?:服务)?不可用|服务(?:暂时|临时)?不可用|(?:upstream|service|gateway)(?:\s+is)?\s+(?:temporarily\s+)?unavailable/i

const RE_CHANNEL_DOWN =
  /bad[_ ]response[_ ]status[_ ]code|bad\s+response\s+status\s+code|no\s+available\s+channels?|无可用渠道|所有渠道|上游(?:服务)?(?:错误|异常|失败)|网关(?:错误|异常)|upstream\s+(?:error|failure)/i

const RE_MODEL_UNSERVED =
  /(?:模型|该模型|此模型)[^。．!！\n]{0,60}(?:不存在|不支持|不可用|无权|未开通|未授权|已下线|已停用)|无权(?:访问|使用)(?:该|此)?模型|(?:no such|unknown|invalid|unsupported)\s+model|model[^。\n]{0,80}(?:not\s+(?:supported|accessible|available|found|enabled|allowed|permitted|exist)|does\s?n[o']?t\s+exist)|model_not_found|not\s+(?:authorized|permitted)\s+to\s+(?:use|access)\s+(?:this\s+)?model/i

const RE_RATE_LIMIT =
  /每分钟|每秒|一分钟内|频率限制|请求(?:数|频率)限制|rate.?limit|too many requests|per\s+(?:second|sec|minute|min)\b|\b[rt]p[ms]\b|throttl/i

const RE_CLIENT_GATE =
  /(?:请将\s*Croli\s*(?:升级|更新)|update\s+Croli\s+to\s+(?:the\s+)?latest|当前设备无法使用\s*Croli|device\s+(?:is\s+)?(?:not\s+allowed|unable|cannot|can't)\s+to?\s*use\s+Croli)/i

const RE_BANNED = /\bbanned\b|\bsuspended\b|account\s+(?:is\s+)?(?:banned|disabled|suspended)|封禁|已被禁用/i

const RE_CF_1033 = /\berror\s*1033\b|argo\s+tunnel|"code"\s*:\s*1033|\b1033\b.*tunnel/i

function extractUpstreamSummary(text: string, status: number): string {
  const trimmed = redactCsk(text).trim()
  if (!trimmed) return `HTTP ${status}`
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      const errObj =
        obj['error'] !== null && typeof obj['error'] === 'object'
          ? (obj['error'] as Record<string, unknown>)
          : undefined
      for (const cand of [errObj?.['message'], obj['message'], obj['msg'], obj['detail'], obj['error']]) {
        if (typeof cand === 'string' && cand.trim() !== '') return redactCsk(cand.trim()).slice(0, 260)
      }
    } catch {
      // 截取原文
    }
  }
  if (trimmed.startsWith('<')) {
    const title = trimmed.match(/<title[^>]*>([^<]{0,80})<\/title>/i)?.[1]?.trim() ?? ''
    return title ? `上游返回 HTML 错误页（${title}，HTTP ${status}）` : `上游返回 HTML 错误页（HTTP ${status}）`
  }
  return trimmed.slice(0, 260)
}

/**
 * 精确分类并改写 Croli 上游 HTTP 响应错误：
 * - `x-croli-device-auth` 头或客户端设备门槛 → `isDeviceAuthError: true`, `shouldClearSession: false`（**绝不误判为 401 会话失效清凭据**）；
 * - `403 banned` → `category: 'banned'`, `retryable: true`；
 * - `530` / Cloudflare `1033` → 重写为临时 `503`, `retryable: true`；
 * - `400/422` 按语义优先级映射为 `400 / 402 / 404 / 429 / 502 / 503 / 504`。
 */
export function classifyCroliHttpError(
  status: number,
  bodyText: string,
  headers?: Headers | Record<string, string>,
): CroliProviderError {
  const getHeader = (name: string): string => {
    if (!headers) return ''
    if (headers instanceof Headers) return (headers.get(name) ?? '').trim()
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === name.toLowerCase()) return v.trim()
    }
    return ''
  }

  const deviceAuthHeader = getHeader('x-croli-device-auth')
  const summary = extractUpstreamSummary(bodyText, status)

  // 1. Cloudflare 530 / 1033 隧道临时不可用 → 映射为 503
  if (status === 530 || RE_CF_1033.test(bodyText)) {
    return new CroliProviderError({
      message: `Croli 网关隧道临时不可用（原始 HTTP ${status}，已映射 503）：${summary}`,
      httpStatus: 503,
      retryable: true,
      code: 'croli_tunnel_unavailable',
      category: 'temporary_unavailable',
      vendorStatus: status,
      shouldClearSession: false,
    })
  }

  // 2. x-croli-device-auth 设备签名错误或客户端门槛（绝不误判成会话失效清凭据！）
  if (deviceAuthHeader !== '' || (status === 403 && RE_CLIENT_GATE.test(bodyText))) {
    const reason = deviceAuthHeader ? `x-croli-device-auth=${deviceAuthHeader}` : 'client_gate'
    return new CroliProviderError({
      message: `Croli 拒绝了设备签名（${reason}，非账号会话失效，不清理登录凭据）：${summary}`,
      httpStatus: 403,
      retryable: true,
      code: deviceAuthHeader || 'croli_device_gate',
      category: 'device_auth',
      isDeviceAuthError: true,
      shouldClearSession: false,
      vendorStatus: status,
    })
  }

  // 3. 403 账号封禁
  if (status === 403 && RE_BANNED.test(bodyText)) {
    return new CroliProviderError({
      message: `Croli 账号已被封禁（HTTP 403）：${summary}`,
      httpStatus: 403,
      retryable: true,
      code: 'croli_account_banned',
      category: 'banned',
      shouldClearSession: false,
      vendorStatus: status,
    })
  }

  // 4. 401 鉴权失效
  if (status === 401) {
    return new CroliProviderError({
      message: `Croli 鉴权失效（HTTP 401）：${summary}`,
      httpStatus: 401,
      retryable: false,
      code: 'session_expired',
      category: 'auth',
      shouldClearSession: true,
      vendorStatus: status,
    })
  }

  // 5. 400 / 422 语义状态码重写
  if (status === 400 || status === 422) {
    if (RE_TOO_LONG.test(bodyText)) {
      return new CroliProviderError({
        message: `Croli 请求超出上下文长度限制（HTTP 400）：${summary}`,
        httpStatus: 400,
        retryable: false,
        code: 'context_length_exceeded',
        category: 'bad_request',
        vendorStatus: status,
      })
    }
    if (RE_MONEY.test(bodyText)) {
      return new CroliProviderError({
        message: `Croli 余额或额度不足（HTTP ${status} → 402）：${summary}`,
        httpStatus: 402,
        retryable: true,
        code: 'insufficient_credits',
        category: 'quota',
        vendorStatus: status,
      })
    }
    if (RE_UPSTREAM_TIMEOUT.test(bodyText)) {
      return new CroliProviderError({
        message: `Croli 上游响应超时（HTTP ${status} → 504）：${summary}`,
        httpStatus: 504,
        retryable: true,
        code: 'upstream_timeout',
        category: 'timeout',
        vendorStatus: status,
      })
    }
    if (RE_UPSTREAM_UNAVAILABLE.test(bodyText)) {
      return new CroliProviderError({
        message: `Croli 上游暂时不可用（HTTP ${status} → 503）：${summary}`,
        httpStatus: 503,
        retryable: true,
        code: 'upstream_unavailable',
        category: 'temporary_unavailable',
        vendorStatus: status,
      })
    }
    if (RE_CHANNEL_DOWN.test(bodyText)) {
      return new CroliProviderError({
        message: `Croli 上游渠道异常（HTTP ${status} → 502）：${summary}`,
        httpStatus: 502,
        retryable: true,
        code: 'upstream_channel_down',
        category: 'upstream',
        vendorStatus: status,
      })
    }
    if (RE_MODEL_UNSERVED.test(bodyText)) {
      return new CroliProviderError({
        message: `Croli 模型不可用或不存在（HTTP ${status} → 404）：${summary}`,
        httpStatus: 404,
        retryable: false,
        code: 'model_not_found',
        category: 'model_not_found',
        vendorStatus: status,
      })
    }
    if (RE_RATE_LIMIT.test(bodyText)) {
      return new CroliProviderError({
        message: `Croli 触发频率限制（HTTP ${status} → 429）：${summary}`,
        httpStatus: 429,
        retryable: true,
        code: 'rate_limited',
        category: 'rate_limit',
        vendorStatus: status,
      })
    }
    return new CroliProviderError({
      message: `Croli 请求参数错误（HTTP 400）：${summary}`,
      httpStatus: 400,
      retryable: false,
      code: 'invalid_request',
      category: 'bad_request',
      vendorStatus: status,
    })
  }

  // 6. 其它标准状态码
  if (status === 402) {
    return new CroliProviderError({
      message: `Croli 积分不足（HTTP 402）：${summary}`,
      httpStatus: 402,
      retryable: true,
      code: 'insufficient_credits',
      category: 'quota',
      vendorStatus: status,
    })
  }
  if (status === 429) {
    return new CroliProviderError({
      message: `Croli 触发限流（HTTP 429）：${summary}`,
      httpStatus: 429,
      retryable: true,
      code: 'rate_limited',
      category: 'rate_limit',
      vendorStatus: status,
    })
  }
  if (status === 404) {
    return new CroliProviderError({
      message: `Croli 模型不存在（HTTP 404）：${summary}`,
      httpStatus: 404,
      retryable: false,
      code: 'model_not_found',
      category: 'model_not_found',
      vendorStatus: status,
    })
  }

  return new CroliProviderError({
    message: `Croli 上游错误（HTTP ${status}）：${summary}`,
    httpStatus: status >= 400 ? status : 502,
    retryable: status >= 500 || status === 403,
    code: `http_${status}`,
    category: status >= 500 ? 'temporary_unavailable' : 'upstream',
    shouldClearSession: false,
    vendorStatus: status,
  })
}

// ─────────────────────────── 模型目录过滤与拉取 ───────────────────────────

/**
 * 过滤并规范化 `GET https://ds.croli.net/v1/models` 返回条目：
 * - 按 `supported_endpoint_types` 过滤不包含 `"openai"` 的条目（如 `bytedance-seed/seedream-5-5`）；
 * - 剔除已知下架/不可用模型（如 `grok-4.6`, `gpt-5.6-luna`）。
 */
export function filterAndNormalizeCroliModels(payload: unknown): ProviderModel[] {
  const knownById = new Map(CROLI_FALLBACK_MODELS.map((m, idx) => [m.id, { model: m, rank: idx }]))
  const rawList =
    Array.isArray(payload)
      ? payload
      : (payload !== null && typeof payload === 'object' && Array.isArray((payload as Record<string, unknown>)['data'])
        ? ((payload as Record<string, unknown>)['data'] as unknown[])
        : [])

  const rows: Array<{ model: ProviderModel; rank: number; index: number }> = []
  const seen = new Set<string>()

  for (const [index, entry] of rawList.entries()) {
    if (entry === null || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : ''
    if (!id || seen.has(id) || CROLI_EXCLUDED_MODEL_IDS.has(id)) continue

    // 关键过滤：若上游声明了 supported_endpoint_types，必须显式包含 "openai"
    const endpoints = rec['supported_endpoint_types']
    if (Array.isArray(endpoints) && !endpoints.map((e) => String(e).toLowerCase()).includes('openai')) {
      continue
    }

    seen.add(id)
    const fallback = knownById.get(id)
    const ctx =
      Number(rec['context_length'] ?? rec['context_window'] ?? (rec['limit'] as Record<string, unknown> | undefined)?.['context'])
      || fallback?.model.contextWindow
      || 200_000
    const maxOut =
      Number(rec['max_output_tokens'] ?? (rec['limit'] as Record<string, unknown> | undefined)?.['output'])
      || fallback?.model.maxOutput
      || 64_000

    const rawFactor =
      rec['price_factor']
      ?? rec['priceFactor']
      ?? rec['credit_multiplier']
      ?? rec['creditMultiplier']
      ?? rec['cost_multiplier']
      ?? rec['costMultiplier']
      ?? rec['multiplier']
      ?? rec['rate']
    let parsedFactor = typeof rawFactor === 'number' ? rawFactor : (typeof rawFactor === 'string' ? Number(rawFactor.replace(/^[x×]/i, '')) : Number.NaN)
    if (!Number.isFinite(parsedFactor) && typeof rec['credits'] === 'string') {
      const m = rec['credits'].match(/[x×]\s*([0-9.]+)/i)
      if (m?.[1]) parsedFactor = Number(m[1])
    }
    const priceFactor = Number.isFinite(parsedFactor) && parsedFactor >= 0 ? parsedFactor : undefined
    const isFree = rec['is_free'] === true || rec['isFree'] === true || priceFactor === 0

    rows.push({
      rank: fallback?.rank ?? 500,
      index,
      model: {
        id,
        name: fallback?.model.name ?? (typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : id),
        contextWindow: ctx,
        maxOutput: maxOut,
        supportsImage: fallback?.model.supportsImage ?? true,
        isFree,
        ...(priceFactor !== undefined ? { priceFactor } : {}),
        reasoningEfforts: fallback?.model.reasoningEfforts ?? ['low', 'medium', 'high'],
        defaultEffort: fallback?.model.defaultEffort ?? 'medium',
      },
    })
  }

  rows.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return rows.map((r) => r.model)
}

/**
 * 拉取 Croli 在线模型目录（带 `csk_` + 4 个设备签名头 + `Croli/0.0.22` UA）；
 * 非鉴权异常时优雅回落到 6 个核心稳定模型。
 */
export async function listModels(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderModel[]> {
  let resolved: CroliResolvedDeviceAndKey
  try {
    resolved = await ensureCroliDeviceAndKey(credential, signal)
  } catch (err) {
    if (err instanceof CroliProviderError && err.category === 'auth') throw err
    return CROLI_FALLBACK_MODELS.map((m) => ({ ...m }))
  }

  const url = assertSafeCroliUrl(CROLI_MODELS_URL)
  const signedHeaders = await signCroliRequest({
    method: 'GET',
    pathname: url.pathname,
    bodyBytes: new Uint8Array(0),
    gatewayKey: resolved.gatewayKey,
    device: resolved.device,
  })

  const egress = resolveCroliEgress(credential)
  try {
    const res = await croliSafeFetch(
      CROLI_MODELS_URL,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${resolved.gatewayKey}`,
          Accept: 'application/json',
          'User-Agent': CROLI_USER_AGENT,
          ...signedHeaders,
        },
        signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
      },
      globalThis.fetch,
      egress.url,
    )

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const err = classifyCroliHttpError(res.status, text, res.headers)
      if (err.category === 'auth') throw err
      return CROLI_FALLBACK_MODELS.map((m) => ({ ...m }))
    }

    const json = (await res.json().catch(() => null)) as unknown
    const filtered = filterAndNormalizeCroliModels(json)
    return filtered.length > 0 ? filtered : CROLI_FALLBACK_MODELS.map((m) => ({ ...m }))
  } catch (err) {
    if (err instanceof CroliProviderError && err.category === 'auth') throw err
    return CROLI_FALLBACK_MODELS.map((m) => ({ ...m }))
  }
}

// ─────────────────────────── 余额与 404 自动开户 ───────────────────────────

export interface CroliBalanceDetail {
  balance: number
  trial: {
    active: boolean
    dailyLimitCredits: number
    usedCredits: number
    remainingCredits: number
    remainingResets: number
    nextResetAt: string
    endsAt: string
  } | null
}

/**
 * 查询 Croli 积分与免费试用额度；遇 HTTP 404 时自动调用 `POST /credits/v1/account/bootstrap` 开户再重查。
 */
export async function fetchCroliBalanceDetail(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<CroliBalanceDetail> {
  const clerkJwt = getClerkJwt(credential)
  if (!clerkJwt) {
    throw new CroliProviderError({
      message: 'Croli 余额查询需要 Clerk 登录 JWT（纯 csk_ 模式不包含积分查询令牌）',
      httpStatus: 400,
      retryable: false,
      code: 'croli_no_jwt_for_credits',
      category: 'bad_request',
      shouldClearSession: false,
    })
  }

  const egress = resolveCroliEgress(credential)
  const doGet = (): Promise<Response> =>
    croliSafeFetch(
      CROLI_BALANCE_URL,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${clerkJwt}`,
          Accept: 'application/json',
          'User-Agent': CROLI_USER_AGENT,
        },
        signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
      },
      fetchImpl,
      egress.url,
    )

  let res: Response
  try {
    res = await doGet()
  } catch (err) {
    if (signal.aborted) {
      throw new ProviderError({ provider: CROLI_PROVIDER_ID, message: '请求已被客户端取消' })
    }
    throw new CroliProviderError({
      message: `Croli 余额查询网络异常：${err instanceof Error ? err.message : String(err)}`,
      httpStatus: 503,
      retryable: true,
      code: 'croli_balance_network',
      category: 'temporary_unavailable',
    })
  }

  if (res.status === 404) {
    await res.body?.cancel().catch(() => {})
    const doBootstrap = (): Promise<Response> =>
      croliSafeFetch(
        CROLI_BOOTSTRAP_URL,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${clerkJwt}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': CROLI_USER_AGENT,
          },
          body: '{}',
          signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
        },
        fetchImpl,
        egress.url,
      )

    let bootRes = await doBootstrap()
    let bootText = await bootRes.text().catch(() => '')

    // 新号仅完成了 Clerk 注册、尚未在 api.croli.net/relay 侧建档时，bootstrap 会回 404 account_not_found：
    // 先尝试完成一次原生设备注册 + relay/search 建档，再重试 bootstrap（并容忍后端异步建档延迟）。
    if (!bootRes.ok && bootRes.status === 404) {
      await ensureCroliDeviceAndKey(credential, signal, { fetchImpl }).catch(() => null)
      bootRes = await doBootstrap()
      bootText = await bootRes.text().catch(() => '')
      // 若 bootstrap 仍回 404 但 relay 建档可能已在后台触发了初始化，直接补查一次 balance 兜底
      if (!bootRes.ok && bootRes.status === 404) {
        const probeRes = await doGet()
        if (probeRes.ok) {
          res = probeRes
          bootRes = probeRes
        } else {
          await probeRes.body?.cancel().catch(() => {})
        }
      }
    }

    if (!bootRes.ok) {
      const isAccountNotFound = bootRes.status === 404 && /account_not_found|account not found/i.test(bootText)
      throw new CroliProviderError({
        message: isAccountNotFound
          ? '该 Croli 新账号尚未在官方积分服务建档（account_not_found）：请先用此账号在官方 Croli 客户端或官网登录一次完成首次初始化，随后回到这里刷新余额即可'
          : `Croli 账号未开通积分账户，自动 bootstrap 开户失败（HTTP ${bootRes.status}）：${bootText.slice(0, 200)}`,
        httpStatus: bootRes.status === 401 ? 401 : 404,
        retryable: bootRes.status >= 500,
        code: isAccountNotFound ? 'croli_account_not_found' : 'croli_bootstrap_failed',
        category: bootRes.status === 401 ? 'auth' : 'upstream',
      })
    }
    res = await doGet()
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw classifyCroliHttpError(res.status, text, res.headers)
  }

  const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null
  const data =
    raw?.['data'] !== null && typeof raw?.['data'] === 'object' && !Array.isArray(raw?.['data'])
      ? (raw['data'] as Record<string, unknown>)
      : raw

  const bal = Number(data?.['balance'])
  if (!Number.isFinite(bal)) {
    throw new CroliProviderError({
      message: 'Croli 余额响应缺少有效的 balance 字段',
      httpStatus: 502,
      retryable: false,
      code: 'croli_bad_balance_payload',
      category: 'upstream',
    })
  }

  const rawTrial = data?.['trial']
  let trial: CroliBalanceDetail['trial'] = null
  if (rawTrial !== null && typeof rawTrial === 'object' && !Array.isArray(rawTrial)) {
    const t = rawTrial as Record<string, unknown>
    if (t['active'] === true) {
      const remaining = Number(t['remainingCredits'] ?? t['remaining_credits'] ?? 0)
      const dailyLimit = Number(t['dailyLimitCredits'] ?? t['daily_limit_credits'] ?? 0)
      const used = Number(t['usedCredits'] ?? t['used_credits'] ?? 0)
      const remainingResets = Number(t['remainingResets'] ?? t['remaining_resets'] ?? 0)
      trial = {
        active: true,
        dailyLimitCredits: Number.isFinite(dailyLimit) ? dailyLimit : 0,
        usedCredits: Number.isFinite(used) ? used : 0,
        remainingCredits: Number.isFinite(remaining) ? remaining : 0,
        remainingResets: Number.isFinite(remainingResets) && remainingResets > 0 ? Math.floor(remainingResets) : 0,
        nextResetAt: typeof t['nextResetAt'] === 'string' ? t['nextResetAt'] : '',
        endsAt: typeof t['endsAt'] === 'string' ? t['endsAt'] : '',
      }
    }
  }

  return { balance: bal, trial }
}

/** 查询 Croli 账户余额，合并展示积分余额 `balance` 与今日免费试用 `trial.remainingCredits`。 */
export async function balance(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderBalance> {
  const detail = await fetchCroliBalanceDetail(credential, signal)
  const trialRemaining = detail.trial ? Math.max(0, detail.trial.remainingCredits) : 0
  const trialResetMs = detail.trial?.nextResetAt ? Date.parse(detail.trial.nextResetAt) : 0
  const validExpiry = Number.isFinite(trialResetMs) && trialResetMs > 0 ? trialResetMs : 0

  const packages: Array<{ name: string; amount: number; expiry: number }> = [
    { name: '积分余额', amount: detail.balance, expiry: 0 },
  ]
  if (detail.trial) {
    const resetSuffix = detail.trial.remainingResets > 0 ? ` · 还可重置 ${detail.trial.remainingResets} 次` : ''
    packages.push({
      name: `今日免费试用额度（已用 ${detail.trial.usedCredits}/${detail.trial.dailyLimitCredits}${resetSuffix}）`,
      amount: trialRemaining,
      expiry: validExpiry,
    })
  }

  return {
    total: detail.balance + trialRemaining,
    expiring: trialRemaining,
    earliestExpiry: validExpiry,
    packages,
  }
}

export interface CroliFreeTrialProbeResult {
  /** 今日免费试用额度是否仍有余额（true = 可继续派发；false = 今日已用完，需切号并锁永久积分）。 */
  allowed: boolean
  /** 合并余额（永久积分 + 今日免费剩余）。 */
  total: number
  /** 今日免费试用剩余额度。 */
  expiring: number
  /** 下次自动补满时间戳（ms；试用期结束无下次补满时为 0）。 */
  earliestExpiry: number
  /** 永久积分余额。 */
  balance: number
  trial: CroliBalanceDetail['trial']
  fromCache: boolean
}

/**
 * 检查 Croli 账号是否仍有「今日免费试用额度」（带短时防刷缓存）：
 * - 剩余 `>= 150` 时 30s 内直接复用缓存，避免每轮对话额外请求余额接口；
 * - 剩余 `< 150`（临近耗尽）时实时查询，防止越界静默扣除永久积分；
 * - 已到 `nextResetAt`（次日 08:00 补满时刻）自动失效缓存触发实查，实现隔天自动恢复可用。
 */
export async function probeCroliFreeTrial(
  credential: ProviderCredential,
  signal: AbortSignal,
  options: { fetchImpl?: typeof fetch; now?: number; bypassCache?: boolean } = {},
): Promise<CroliFreeTrialProbeResult> {
  const now = options.now ?? Date.now()
  const cacheKey = credential.uid || fnv1a64Hex(getClerkJwt(credential) || credential.accessToken).slice(0, 16)
  const cached = options.bypassCache ? undefined : trialBalanceCache.get(cacheKey)

  if (cached !== undefined) {
    const cachedRemaining = cached.trial ? Math.max(0, cached.trial.remainingCredits) : 0
    const resetArrived = cached.nextResetMs > 0 && now >= cached.nextResetMs
    const ttl = cachedRemaining >= CROLI_TRIAL_LOW_WATERMARK
      ? CROLI_TRIAL_CACHE_TTL_MS
      : cachedRemaining === 0
        ? CROLI_TRIAL_EXHAUSTED_CACHE_TTL_MS
        : 0
    if (!resetArrived && ttl > 0 && now - cached.fetchedAt < ttl) {
      return {
        allowed: cachedRemaining > 0,
        total: cached.balance + cachedRemaining,
        expiring: cachedRemaining,
        earliestExpiry: cached.nextResetMs,
        balance: cached.balance,
        trial: cached.trial,
        fromCache: true,
      }
    }
  }

  const detail = await fetchCroliBalanceDetail(credential, signal, options.fetchImpl ?? globalThis.fetch)
  const remaining = detail.trial ? Math.max(0, detail.trial.remainingCredits) : 0
  const parsedReset = detail.trial?.nextResetAt ? Date.parse(detail.trial.nextResetAt) : 0
  const hasFutureReset =
    Number.isFinite(parsedReset)
    && parsedReset > now
    && (detail.trial?.remainingResets ?? 0) > 0
  // 只有仍有剩余重置次数或尚未过期时保留 nextResetMs，体验期彻底结束后置 0 永久锁定
  const earliestExpiry =
    Number.isFinite(parsedReset) && parsedReset > 0 && (remaining > 0 || hasFutureReset)
      ? parsedReset
      : 0

  trialBalanceCache.set(cacheKey, {
    fetchedAt: now,
    balance: detail.balance,
    trial: detail.trial,
    nextResetMs: earliestExpiry,
  })

  return {
    allowed: remaining > 0,
    total: detail.balance + remaining,
    expiring: remaining,
    earliestExpiry,
    balance: detail.balance,
    trial: detail.trial,
    fromCache: false,
  }
}

/** 判断 Croli 凭据是否携带可用于查询积分/试用额度的 Clerk JWT。 */
export function hasCroliClerkJwt(credential: ProviderCredential): boolean {
  return getClerkJwt(credential) !== ''
}

// ─────────────────────────── 流式对话 ───────────────────────────

function prepareCroliChatBodyBytes(model: string, body: Record<string, unknown>): {
  bytes: Uint8Array
  cleanModel: string
} {
  const cleanModel = (model || CROLI_DEFAULT_MODEL).trim().replace(/^croli\//i, '')
  const out: Record<string, unknown> = { ...body, model: cleanModel }

  // 为什么强制发往上游 stream: true：
  // 1. 网关 server.ts 统一按 SSE 消费所有 provider 的 chat() 响应，客户端传 stream: false 时
  //    由网关层 aggregateSse 聚合成标准 JSON 并精准记录 usage；若向 Croli 透传 stream: false，
  //    上游返回 application/json 会被网关误判为「上游返回了空响应」。
  // 2. Croli 思考模型（如 gpt-6.1-sol / claude-opus-5.5）非流式首字节等待极长易超时，
  //    强制流式可享受上游 : PING 心跳保活。
  out['stream'] = true

  const existingStreamOpts =
    out['stream_options'] !== null && typeof out['stream_options'] === 'object' && !Array.isArray(out['stream_options'])
      ? (out['stream_options'] as Record<string, unknown>)
      : {}
  if (existingStreamOpts['include_usage'] === undefined) {
    out['stream_options'] = { ...existingStreamOpts, include_usage: true }
  }

  const serialized = JSON.stringify(out)
  return {
    bytes: new TextEncoder().encode(serialized),
    cleanModel,
  }
}

/**
 * 兜底转换：若上游在异常情况下忽略 `stream: true` 仍返回 200 `application/json`
 * 的非流式 `chat.completion` 对象，将其转为标准 OpenAI SSE 流供网关层统一消费与聚合。
 */
export function wrapCroliJsonCompletionAsSse(
  payload: Record<string, unknown>,
  fallbackModel: string,
): string | null {
  const choices = payload['choices']
  if (!Array.isArray(choices) || choices.length === 0) return null
  const first = choices[0]
  if (first === null || typeof first !== 'object' || Array.isArray(first)) return null
  const ch = first as Record<string, unknown>
  const msg =
    ch['message'] !== null && typeof ch['message'] === 'object' && !Array.isArray(ch['message'])
      ? (ch['message'] as Record<string, unknown>)
      : null
  if (msg === null) return null

  const id = typeof payload['id'] === 'string' && payload['id'] ? payload['id'] : `chatcmpl-croli-${Date.now()}`
  const created = typeof payload['created'] === 'number' ? payload['created'] : Math.floor(Date.now() / 1000)
  const model = typeof payload['model'] === 'string' && payload['model'] ? payload['model'] : fallbackModel

  const delta: Record<string, unknown> = { role: 'assistant' }
  let hasOutput = false

  if (typeof msg['reasoning_content'] === 'string' && msg['reasoning_content'] !== '') {
    delta['reasoning_content'] = msg['reasoning_content']
    hasOutput = true
  }
  if (typeof msg['content'] === 'string' && msg['content'] !== '') {
    delta['content'] = msg['content']
    hasOutput = true
  }
  if (typeof msg['refusal'] === 'string' && msg['refusal'] !== '') {
    delta['refusal'] = msg['refusal']
    hasOutput = true
  }
  if (msg['function_call'] !== null && typeof msg['function_call'] === 'object' && !Array.isArray(msg['function_call'])) {
    delta['function_call'] = msg['function_call']
    hasOutput = true
  }
  if (Array.isArray(msg['tool_calls']) && msg['tool_calls'].length > 0) {
    delta['tool_calls'] = msg['tool_calls'].map((tc, idx) => {
      if (tc !== null && typeof tc === 'object' && !Array.isArray(tc)) {
        const rec = tc as Record<string, unknown>
        return typeof rec['index'] === 'number' ? rec : { index: idx, ...rec }
      }
      return tc
    })
    hasOutput = true
  }

  const finishReason =
    typeof ch['finish_reason'] === 'string' && ch['finish_reason'] !== ''
      ? ch['finish_reason']
      : (Array.isArray(delta['tool_calls']) ? 'tool_calls' : 'stop')

  const lines: string[] = []
  if (hasOutput) {
    lines.push(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`,
    )
  }

  const finalFrame: Record<string, unknown> = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  }
  if (payload['usage'] !== undefined && payload['usage'] !== null) {
    finalFrame['usage'] = payload['usage']
  }
  lines.push(`data: ${JSON.stringify(finalFrame)}\n\n`)
  lines.push('data: [DONE]\n\n')
  return lines.join('')
}

/**
 * 发起 Croli 对话（`POST https://ds.croli.net/v1/chat/completions`）：
 * - 支持 `freeTrialOnly` 保护（免费试用耗尽时直接抛 429，防止误扣积分）；
 * - 强制上游 `stream: true` + `stream_options: { include_usage: true }`，确保网关非流式聚合与 `: PING` 保活一致；
 * - 严格按最终发送的字节串计算 SHA-256 与 4 个 ECDSA P-256 设备签名头；
 * - 兜底将上游偶发返回的 200 JSON `chat.completion` 转为标准 OpenAI SSE 帧，避免误判空响应；
 * - 严格改写错误状态码与设备签错语义。
 */
export async function chat(
  credential: ProviderCredential,
  request: ChatRequest,
): Promise<Response> {
  // 可选 freeTrialOnly 保护：试用额度耗尽时直接 429 拦截，防止静默扣费积分余额
  if (credential.extras['freeTrialOnly'] === 'true' || credential.extras['freeTrialOnly'] === '1') {
    const probe = await probeCroliFreeTrial(credential, request.signal)
    if (!probe.allowed) {
      throw new CroliProviderError({
        message: 'Croli freeTrialOnly 保护已拦截：该账号今日免费试用额度已用完（防自动扣除积分余额）',
        httpStatus: 429,
        retryable: true,
        code: 'croli_free_trial_exhausted',
        category: 'quota',
        shouldClearSession: false,
      })
    }
  }

  const resolved = await ensureCroliDeviceAndKey(credential, request.signal)
  const { bytes, cleanModel } = prepareCroliChatBodyBytes(request.model, request.body)
  const targetUrl = assertSafeCroliUrl(CROLI_CHAT_COMPLETIONS_URL)

  const signedHeaders = await signCroliRequest({
    method: 'POST',
    pathname: targetUrl.pathname,
    bodyBytes: bytes,
    gatewayKey: resolved.gatewayKey,
    device: resolved.device,
  })

  // 白名单出站头 + 4 个新签名的 x-croli-* 头（绝不透传外部旧 x-croli-* 头）
  const headers: Record<string, string> = {
    Authorization: `Bearer ${resolved.gatewayKey}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'User-Agent': CROLI_USER_AGENT,
    ...signedHeaders,
  }

  const egress = resolveCroliEgress(credential)
  let res: Response
  try {
    res = await croliSafeFetch(
      CROLI_CHAT_COMPLETIONS_URL,
      {
        method: 'POST',
        headers,
        body: bytes,
        signal: buildTimedSignal(request.signal, CROLI_CHAT_TIMEOUT_MS),
      },
      globalThis.fetch,
      egress.url,
    )
  } catch (err) {
    if (request.signal.aborted) {
      throw new ProviderError({ provider: CROLI_PROVIDER_ID, message: '请求已被客户端取消' })
    }
    if (err instanceof ProviderError) throw err
    throw new CroliProviderError({
      message: `Croli 对话网络失败：${err instanceof Error ? err.message : String(err)}`,
      httpStatus: 503,
      retryable: true,
      code: 'croli_chat_network',
      category: 'temporary_unavailable',
    })
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw classifyCroliHttpError(res.status, text, res.headers)
  }

  // 兜底：若上游仍回 200 application/json（而非 text/event-stream），转为标准 OpenAI SSE 帧
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const rawText = await res.text().catch(() => '')
    let parsed: unknown = null
    try {
      parsed = rawText ? JSON.parse(rawText) : null
    } catch {
      parsed = null
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (rec['error'] !== undefined && !Array.isArray(rec['choices'])) {
        throw classifyCroliHttpError(res.status, rawText, res.headers)
      }
      const sse = wrapCroliJsonCompletionAsSse(rec, cleanModel)
      if (sse !== null) {
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }
    }
    throw classifyCroliHttpError(502, rawText || 'Croli 上游返回了不可解析的 JSON 响应', res.headers)
  }

  // 直接返回上游响应流（原样透传 `: PING` 心跳、OpenAI SSE chunk 与 `reasoning_content`）
  return res
}

// ─────────────────────────── 每日任务签到（+100 签到 + +200 首聊 = +300） ───────────────────────────

const DONE_TASK_STATUSES = new Set(['claimed', 'completed', 'complete', 'done', 'received'])
const INACTIVE_TASK_STATUSES = new Set(['inactive', 'ended', 'expired', 'disabled', 'paused'])
const INELIGIBLE_TASK_STATUSES = new Set(['ineligible', 'not_eligible', 'not-eligible', 'blocked'])

function normStatus(v: unknown): string {
  return typeof v === 'string' ? v.trim().toLowerCase() : ''
}

function unwrapOpsData(payload: unknown): Record<string, unknown> {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const rec = payload as Record<string, unknown>
  const data = rec['data']
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : rec
}

function findOpsTask(
  home: Record<string, unknown>,
  taskKey: string,
): { task: Record<string, unknown>; program: Record<string, unknown> } | null {
  const data = unwrapOpsData(home)
  if (data['enabled'] === false) return null
  const programs = Array.isArray(data['programs']) ? data['programs'] : []
  for (const prog of programs) {
    if (prog === null || typeof prog !== 'object') continue
    const p = prog as Record<string, unknown>
    const tasks = Array.isArray(p['tasks']) ? p['tasks'] : []
    for (const task of tasks) {
      if (task !== null && typeof task === 'object' && String((task as Record<string, unknown>)['key'] ?? '').trim() === taskKey) {
        return { task: task as Record<string, unknown>, program: p }
      }
    }
  }
  return null
}

function isOpsTaskDone(task: Record<string, unknown>): boolean {
  const milestones = Array.isArray(task['milestones']) ? task['milestones'] : []
  // 若多里程碑任务中仍有待领取（claimable）项，不能因前面某个里程碑已领而误判整个任务完成
  if (
    milestones.some(
      (m) => m !== null && typeof m === 'object' && normStatus((m as Record<string, unknown>)['status']) === 'claimable',
    )
  ) {
    return false
  }
  if (DONE_TASK_STATUSES.has(normStatus(task['status']))) return true
  if (milestones.length === 0) return false
  return milestones.every(
    (m) => m !== null && typeof m === 'object' && DONE_TASK_STATUSES.has(normStatus((m as Record<string, unknown>)['status'])),
  )
}

function getClaimableMilestones(task: Record<string, unknown>): Array<{ milestoneIndex: number; periodKey: string }> {
  const periodKey = typeof task['periodKey'] === 'string' ? task['periodKey'].trim() : ''
  const milestones = Array.isArray(task['milestones']) ? task['milestones'] : []
  const list: Array<{ milestoneIndex: number; periodKey: string }> = []
  for (const m of milestones) {
    if (m === null || typeof m !== 'object') continue
    const rec = m as Record<string, unknown>
    if (normStatus(rec['status']) === 'claimable') {
      const idx = Number(rec['index'])
      list.push({ milestoneIndex: Number.isFinite(idx) ? idx : list.length, periodKey })
    }
  }
  if (list.length === 0 && normStatus(task['status']) === 'claimable') {
    list.push({ milestoneIndex: 0, periodKey })
  }
  return list
}

function getClaimableMilestone(task: Record<string, unknown>): { milestoneIndex: number; periodKey: string } | null {
  return getClaimableMilestones(task)[0] ?? null
}

function readOpsTaskTitle(task: Record<string, unknown>): string {
  const i18n = task['nameI18n']
  if (i18n !== null && typeof i18n === 'object' && !Array.isArray(i18n)) {
    const rec = i18n as Record<string, unknown>
    for (const k of ['zh-CN', 'zh', 'en']) {
      const v = rec[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
  }
  if (typeof task['name'] === 'string' && task['name'].trim()) return task['name'].trim()
  if (typeof task['key'] === 'string' && task['key'].trim()) return task['key'].trim()
  return '奖励任务'
}

function listAllOpsTasks(
  home: Record<string, unknown>,
): Array<{ task: Record<string, unknown>; program: Record<string, unknown> }> {
  const data = unwrapOpsData(home)
  if (data['enabled'] === false) return []
  const programs = Array.isArray(data['programs']) ? data['programs'] : []
  const out: Array<{ task: Record<string, unknown>; program: Record<string, unknown> }> = []
  for (const prog of programs) {
    if (prog === null || typeof prog !== 'object') continue
    const p = prog as Record<string, unknown>
    const tasks = Array.isArray(p['tasks']) ? p['tasks'] : []
    for (const task of tasks) {
      if (task !== null && typeof task === 'object') {
        out.push({ task: task as Record<string, unknown>, program: p })
      }
    }
  }
  return out
}

function readAwardedCredits(payload: Record<string, unknown>): number {
  for (const key of ['autoGrantedCredits', 'auto_granted_credits', 'creditsAwarded', 'credits_awarded']) {
    const n = Number(payload[key])
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

async function croliOpsJson(
  url: string,
  clerkJwt: string,
  method: 'GET' | 'POST',
  body: Record<string, unknown> | undefined,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  proxyUrl?: string,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${clerkJwt}`,
    Accept: 'application/json',
    'User-Agent': CROLI_USER_AGENT,
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const res = await croliSafeFetch(
    url,
    {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: buildTimedSignal(signal, CROLI_API_TIMEOUT_MS),
    },
    fetchImpl,
    proxyUrl,
  )

  const text = await res.text().catch(() => '')
  let parsed: Record<string, unknown> = {}
  try {
    const j = JSON.parse(text) as unknown
    if (j !== null && typeof j === 'object' && !Array.isArray(j)) parsed = j as Record<string, unknown>
  } catch {
    // 非 JSON
  }

  if (!res.ok && res.status !== 409) {
    throw classifyCroliHttpError(res.status, text, res.headers)
  }
  return { status: res.status, data: parsed }
}

/**
 * 执行 Croli 每日任务状态机（最高 `+300` 积分）：
 * 1. `GET /credits/v1/ops/home` 检查 `daily-checkin`；未签则 `POST /credits/v1/ops/checkin`（`+100`）；
 * 2. 检查 `daily-first-chat`：若未完成且非 `claimable`，调 `POST /credits/v1/ops/events` 上报 `agent_turn_completed`，
 *    再刷新 `/ops/home`，当任务变为 `claimable` 时调 `POST /credits/v1/ops/tasks/{id}/claim`（`+200`）。
 */
export async function checkin(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<CheckinResult> {
  const clerkJwt = getClerkJwt(credential)
  if (!clerkJwt) {
    throw new CroliProviderError({
      message: 'Croli 每日签到需要 Clerk 登录 JWT（纯 csk_ 模式无法访问积分任务中心）',
      httpStatus: 400,
      retryable: false,
      code: 'croli_no_jwt_for_checkin',
      category: 'bad_request',
      shouldClearSession: false,
    })
  }

  const egress = resolveCroliEgress(credential)
  const opsCall = (
    url: string,
    method: 'GET' | 'POST',
    body: Record<string, unknown> | undefined,
  ) => croliOpsJson(url, clerkJwt, method, body, signal, fetchImpl, egress.url)

  const fetchHome = async (): Promise<Record<string, unknown>> => {
    const { data } = await opsCall(CROLI_OPS_HOME_URL, 'GET', undefined)
    return data
  }

  const home = await fetchHome()
  let latestHome = home
  let gained = 0
  let checkinAlreadyDone = false
  let firstChatAlreadyDone = false
  const notes: string[] = []

  // ── 阶段 1：每日签到 (daily-checkin, +100) ──
  const checkinFound = findOpsTask(home, CROLI_CHECKIN_TASK_KEY)
  if (!checkinFound) {
    notes.push('当前无每日签到活动')
    checkinAlreadyDone = true
  } else {
    const { task, program } = checkinFound
    const progStatus = normStatus(program['status'])
    const taskStatus = normStatus(task['status'])
    if (isOpsTaskDone(task)) {
      checkinAlreadyDone = true
      notes.push('今日已签到')
    } else if (INACTIVE_TASK_STATUSES.has(progStatus) || INACTIVE_TASK_STATUSES.has(taskStatus)) {
      checkinAlreadyDone = true
      notes.push('每日签到未开放')
    } else if (INELIGIBLE_TASK_STATUSES.has(taskStatus)) {
      checkinAlreadyDone = true
      notes.push('暂不符合每日签到资格')
    } else {
      const rawTaskId = task['id']
      const taskIdStr = typeof rawTaskId === 'number' && Number.isFinite(rawTaskId)
        ? String(rawTaskId)
        : String(rawTaskId ?? '').trim()
      if (!taskIdStr) {
        throw new CroliProviderError({
          message: 'Croli daily-checkin 任务缺少 id',
          httpStatus: 502,
          retryable: false,
          code: 'croli_checkin_missing_id',
          category: 'upstream',
        })
      }
      // Rust 后端（serde）要求 taskId 为 i64 整数（如 1），严禁强转成字符串 "1" 否则报 HTTP 400
      const taskIdPayload: number | string = /^\d+$/.test(taskIdStr) ? Number(taskIdStr) : taskIdStr
      const res = await opsCall(CROLI_OPS_CHECKIN_URL, 'POST', { taskId: taskIdPayload })
      const payload = unwrapOpsData(res.data)
      if (res.status === 409 || payload['alreadyCheckedIn'] === true) {
        checkinAlreadyDone = true
        notes.push('今日已签到')
      } else {
        const awarded = readAwardedCredits(payload)
        gained += awarded
        notes.push(awarded > 0 ? `签到成功 +${awarded} 积分` : '签到成功')
      }
    }
  }

  // ── 阶段 2：每日首次对话任务 (daily-first-chat, +200) ──
  const firstChatFound = findOpsTask(home, CROLI_FIRST_CHAT_TASK_KEY)
  if (!firstChatFound) {
    firstChatAlreadyDone = true
  } else {
    const { task, program } = firstChatFound
    const progStatus = normStatus(program['status'])
    const taskStatus = normStatus(task['status'])
    if (isOpsTaskDone(task)) {
      firstChatAlreadyDone = true
      notes.push('今日首次对话奖励已领取')
    } else if (INACTIVE_TASK_STATUSES.has(progStatus) || INACTIVE_TASK_STATUSES.has(taskStatus)) {
      firstChatAlreadyDone = true
      notes.push('每日首次对话任务未开放')
    } else if (INELIGIBLE_TASK_STATUSES.has(taskStatus)) {
      firstChatAlreadyDone = true
      notes.push('暂不符合每日首次对话资格')
    } else {
      let currentTask = task
      let claimable = getClaimableMilestone(currentTask)

      if (!claimable) {
        // 上报 agent_turn_completed 事件触发任务完成
        const eventRes = await opsCall(CROLI_OPS_EVENTS_URL, 'POST', {
          eventKey: CROLI_FIRST_CHAT_EVENT_KEY,
          eventId: crypto.randomUUID(),
          metadata: { source: 'task_center' },
        })
        const evPayload = unwrapOpsData(eventRes.data)
        gained += readAwardedCredits(evPayload)

        // 重新拉取 /ops/home 检查是否变为 claimable 或已完成
        const updatedHome = await fetchHome()
        latestHome = updatedHome
        const updatedFound = findOpsTask(updatedHome, CROLI_FIRST_CHAT_TASK_KEY)
        if (updatedFound) {
          currentTask = updatedFound.task
          claimable = getClaimableMilestone(currentTask)
        }
      }

      if (claimable) {
        const taskId = String(currentTask['id'] ?? '').trim()
        if (taskId) {
          const claimBody: Record<string, unknown> = { milestoneIndex: claimable.milestoneIndex }
          if (claimable.periodKey) claimBody['periodKey'] = claimable.periodKey
          const claimRes = await opsCall(`${CROLI_OPS_TASKS_URL}/${encodeURIComponent(taskId)}/claim`, 'POST', claimBody)
          const claimPayload = unwrapOpsData(claimRes.data)
          const claimedCredits = readAwardedCredits(claimPayload)
          gained += claimedCredits
          notes.push(claimedCredits > 0 ? `每日首聊奖励 +${claimedCredits} 积分` : '每日首聊奖励已领取')
        }
      } else if (isOpsTaskDone(currentTask)) {
        notes.push('每日首聊奖励已到账')
      } else {
        notes.push('已上报首次对话事件，等待服务端确认')
      }
    }
  }

  // ── 阶段 3：扫描 ops/home 中所有其它可领（claimable）任务与连续签到/一次性里程碑（零风控） ──
  // 仅领取服务端明确标记为 claimable 的真实已达标奖励，绝不伪造安装或未发生事件，避免营销风控。
  for (const { task, program } of listAllOpsTasks(latestHome)) {
    const key = String(task['key'] ?? '').trim()
    if (key === CROLI_CHECKIN_TASK_KEY || key === CROLI_FIRST_CHAT_TASK_KEY) continue
    const progStatus = normStatus(program['status'])
    const taskStatus = normStatus(task['status'])
    if (INACTIVE_TASK_STATUSES.has(progStatus) || INACTIVE_TASK_STATUSES.has(taskStatus)) continue
    if (INELIGIBLE_TASK_STATUSES.has(taskStatus)) continue

    const claimables = getClaimableMilestones(task)
    if (claimables.length === 0) continue

    const taskId = String(task['id'] ?? '').trim()
    if (!taskId) continue
    const title = readOpsTaskTitle(task)

    for (const item of claimables) {
      try {
        const claimBody: Record<string, unknown> = { milestoneIndex: item.milestoneIndex }
        if (item.periodKey) claimBody['periodKey'] = item.periodKey
        const claimRes = await opsCall(`${CROLI_OPS_TASKS_URL}/${encodeURIComponent(taskId)}/claim`, 'POST', claimBody)
        const claimPayload = unwrapOpsData(claimRes.data)
        const awarded = readAwardedCredits(claimPayload)
        gained += awarded
        notes.push(awarded > 0 ? `任务「${title}」+${awarded} 积分` : `任务「${title}」已领取`)
      } catch {
        // 单个附加任务领取失败不阻断整体签到与其余任务结算
      }
    }
  }

  return {
    alreadyDone: gained === 0 && checkinAlreadyDone && firstChatAlreadyDone,
    gained,
    detail: notes.join('；') || '已完成 Croli 每日任务检查',
  }
}

// ─────────────────────────── 换号判据与 Provider 导出 ───────────────────────────

export function shouldRotate(status: number, bodyText: string): boolean {
  if (status === 429 || status === 402 || status === 503 || status === 530 || status === 502 || status === 504) {
    return true
  }
  if (
    status === 403
    && (RE_BANNED.test(bodyText)
      || RE_CLIENT_GATE.test(bodyText)
      || /x-croli-device-auth|missing_signature|bad_signature|device_not_found/i.test(bodyText))
  ) {
    return true
  }
  if (status === 400 || status === 422) {
    if (RE_TOO_LONG.test(bodyText)) return false
    return RE_MONEY.test(bodyText)
      || RE_RATE_LIMIT.test(bodyText)
      || RE_UPSTREAM_TIMEOUT.test(bodyText)
      || RE_UPSTREAM_UNAVAILABLE.test(bodyText)
      || RE_CHANNEL_DOWN.test(bodyText)
  }
  return RE_CF_1033.test(bodyText)
}

export const croliProvider: Provider = {
  id: CROLI_PROVIDER_ID,
  name: CROLI_PROVIDER_NAME,
  capabilities: {
    login: true,
    listModels: true,
    chat: true,
    balance: true,
    checkin: true,
  },
  matchesShape: looksLikeCroliCredential,
  bareStringPattern: CROLI_BARE_KEY_PATTERN,
  parseCredential: parseCroliCredential,
  listModels,
  chat,
  balance,
  checkin,
  refresh,
  shouldRotate,
}
