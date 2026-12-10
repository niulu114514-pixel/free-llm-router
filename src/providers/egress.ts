/**
 * 多出口 IP 代理池与按账号固定出口粘性绑定（100% 纯 Web Standard API，零 `node:*`）。
 *
 * ## 设计目标
 * 1. **一号一固定出口 IP**：避免多账号集中在单机房 IP 触发批量风控，同时防止同一账号
 *    在美/韩/日等出口之间频繁漂移（跨国异地登录风险）。
 * 2. **老号不漂移**：已注册过设备但尚未写 `egressProxy` 的存量账号默认维持 `direct`（原机 IP）；
 *    新登录账号按当前池内各节点负载自动挑选人数最少的出口并固化至 `credential.extras.egressProxy`。
 * 3. **双运行时零分叉**：Cloudflare Workers 下无 Node 代理钩子时平滑回落原生 `fetch`；
 *    Node VPS 运行时由 `src/server/index.ts` 启动时注入零依赖 HTTP CONNECT `proxyFetch`。
 */

import type { ProviderCredential } from './types.js'

export interface EgressNode {
  /** `'direct'` 表示本机直连，其余为 `http://host:port`（可含 Basic 鉴权）。 */
  url: string
  /** 面板与日志展示用标签（如 `AMD-VPS1`、`VPS-KR`）。 */
  label: string
}

export type ProxyFetchHandler = (
  url: string,
  init: RequestInit | undefined,
  proxyUrl: string,
) => Promise<Response>

let proxyFetchHandler: ProxyFetchHandler | null = null
let croliEgressPool: EgressNode[] = []

/** 注册运行时代理 fetch 实现（由 `src/server/index.ts` 在 Node 启动时注入）。 */
export function setProxyFetchHandler(handler: ProxyFetchHandler | null): void {
  proxyFetchHandler = handler
}

/** 仅允许合法的 `direct` 或 `http(s)://...` 代理地址。 */
export function normalizeEgressUrl(raw: string): string {
  const s = raw.trim()
  if (!s) return ''
  if (s.toLowerCase() === 'direct') return 'direct'
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return s
  } catch {
    return ''
  }
}

/**
 * 解析出口代理池配置串（逗号 / 分号 / 换行分隔）：
 * 示例：`direct|AMD-VPS1,http://172.17.0.1:18102|AMD-VPS2,http://172.17.0.1:18103|ARM-VPS1,http://172.17.0.1:18104|VPS-KR`
 */
export function parseEgressPool(raw: string | undefined): EgressNode[] {
  if (!raw || !raw.trim()) return []
  const seen = new Set<string>()
  const out: EgressNode[] = []
  for (const piece of raw.split(/[\r\n,;]+/)) {
    const trimmed = piece.trim()
    if (!trimmed) continue
    const pipeIdx = trimmed.indexOf('|')
    const urlPart = pipeIdx >= 0 ? trimmed.slice(0, pipeIdx).trim() : trimmed
    const labelPart = pipeIdx >= 0 ? trimmed.slice(pipeIdx + 1).trim() : ''
    const url = normalizeEgressUrl(urlPart)
    if (!url || seen.has(url)) continue
    seen.add(url)
    const fallbackLabel = url === 'direct' ? '本机直连' : safeProxyLabel(url)
    out.push({ url, label: labelPart || fallbackLabel })
  }
  return out
}

function safeProxyLabel(proxyUrl: string): string {
  try {
    const u = new URL(proxyUrl)
    return u.port ? `${u.hostname}:${u.port}` : u.hostname
  } catch {
    return '代理出口'
  }
}

/** 配置全局 Croli 出口池（由服务启动或环境更新时调用）。 */
export function configureCroliEgressPool(raw: string | undefined): EgressNode[] {
  croliEgressPool = parseEgressPool(raw)
  return croliEgressPool
}

/** 返回当前生效的 Croli 出口池副本（脱敏掉代理 URL 里的账密后可供前端展示）。 */
export function getCroliEgressPool(): EgressNode[] {
  return croliEgressPool.map((n) => ({ ...n }))
}

/** 对前端展示隐藏代理 URL 中可能存在的 user:pass。 */
export function maskEgressUrl(url: string): string {
  if (!url || url === 'direct') return 'direct'
  try {
    const u = new URL(url)
    if (u.username || u.password) {
      u.username = '***'
      u.password = ''
    }
    return u.toString().replace(/\/$/, '')
  } catch {
    return 'proxy'
  }
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** 查找某个出口 URL 在当前池中的友好名称。 */
export function findEgressLabel(proxyUrl: string): string {
  const norm = normalizeEgressUrl(proxyUrl)
  if (!norm || norm === 'direct') {
    const directNode = croliEgressPool.find((n) => n.url === 'direct')
    return directNode?.label ?? '本机直连'
  }
  const hit = croliEgressPool.find((n) => n.url === norm)
  return hit?.label ?? safeProxyLabel(norm)
}

/**
 * 解析某个 Croli 账号应使用的固定出口：
 * 1. 优先使用已固化在 `credential.extras.egressProxy` 中的节点（即使池子后续扩容也不漂移）；
 * 2. 若未固化且账号已绑定过旧设备（存量老号），稳妥锁定 `'direct'`，防止突然跨国跳 IP；
 * 3. 若为全新未绑定账号且配置了多出口池，按 `uid` 确定性分配一个出口。
 */
export function resolveCroliEgress(credential: ProviderCredential | undefined): EgressNode {
  if (!credential) {
    return { url: 'direct', label: findEgressLabel('direct') }
  }
  const explicit = normalizeEgressUrl(String(credential.extras?.['egressProxy'] ?? ''))
  if (explicit) {
    const label = String(credential.extras?.['egressLabel'] ?? '').trim() || findEgressLabel(explicit)
    return { url: explicit, label }
  }
  if (croliEgressPool.length === 0) {
    return { url: 'direct', label: '本机直连' }
  }
  // 已注册过设备的存量老号维持原机直连，避免升级后老号瞬间跨区换 IP
  if (credential.extras?.['deviceRegistered'] === 'true' || credential.extras?.['deviceId']) {
    return { url: 'direct', label: findEgressLabel('direct') }
  }
  const idx = fnv1a32(credential.uid || credential.accessToken || 'default') % croliEgressPool.length
  return croliEgressPool[idx] ?? { url: 'direct', label: '本机直连' }
}

/**
 * 新账号入库时按最少负载挑选出口节点（把新号均匀摊到 4 台不同 VPS 出口）。
 */
export function pickLeastLoadedCroliEgress(existingUrls: readonly string[]): EgressNode | null {
  if (croliEgressPool.length === 0) return null
  const counts = new Map<string, number>()
  for (const n of croliEgressPool) counts.set(n.url, 0)
  for (const raw of existingUrls) {
    const norm = normalizeEgressUrl(raw) || 'direct'
    if (counts.has(norm)) counts.set(norm, (counts.get(norm) ?? 0) + 1)
  }
  let best = croliEgressPool[0]!
  let bestCount = counts.get(best.url) ?? 0
  for (const node of croliEgressPool) {
    const c = counts.get(node.url) ?? 0
    if (c < bestCount) {
      best = node
      bestCount = c
    }
  }
  return { ...best }
}

/**
 * 统一出口请求入口：
 * - 单测传自定义 `fetchImpl`（非 `globalThis.fetch`）时直接走该 mock，不破坏单测隔离；
 * - 指定了非 `direct` 代理且运行时注入了 Node 代理钩子时走指定 VPS 出口；
 * - 其余情况直接走 `fetchImpl`。
 */
export function egressFetch(
  url: string,
  init: RequestInit | undefined,
  proxyUrl: string | undefined,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const normProxy = proxyUrl ? normalizeEgressUrl(proxyUrl) : ''
  if (
    normProxy
    && normProxy !== 'direct'
    && proxyFetchHandler !== null
    && fetchImpl === globalThis.fetch
  ) {
    return proxyFetchHandler(url, init, normProxy)
  }
  return fetchImpl(url, init)
}
