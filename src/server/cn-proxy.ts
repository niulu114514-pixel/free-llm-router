/**
 * Node.js 运行时专属：国内上游分流出口代理（`CN_UPSTREAM_PROXY`）。
 *
 * ## 为什么需要分流而不是全局 `HTTPS_PROXY`
 * - 海外 VPS 跑国际版 `workbuddy.ai` 天经地义，但国内版 `workbuddy.cn` / `copilot.tencent.com`
 *   挂在海外机房 IP 上容易触发同 IP 多号批量风控踢会话；
 * - 本模块仅对**国内 WorkBuddy / CodeBuddy 域名**走指定的 HTTP CONNECT 代理（如经 SSH 隧道
 *   连到国内阿里云 VPS 的本地端口 `http://127.0.0.1:18118`），国际版与本机回环流量一律直连。
 * - 零外部依赖（仅用 `node:http` / `node:https` / `node:tls` / `node:stream`），完美支持 SSE 流式透传与 `AbortSignal`。
 */

import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { Readable } from 'node:stream'

const CN_UPSTREAM_SUFFIXES = [
  'workbuddy.cn',
  'codebuddy.cn',
  'copilot.tencent.com',
  'acc.tencent.com',
] as const

/** 判断目标主机名是否属于国内 WorkBuddy / CodeBuddy 上游域名。 */
export function isCnUpstreamHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (host === '') return false
  for (const suffix of CN_UPSTREAM_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return true
  }
  return false
}

/** 脱敏代理 URL（隐藏 Basic Auth 密码，仅保留协议与 host:port 供日志展示）。 */
export function redactProxyUrl(raw: string): string {
  try {
    const u = new URL(raw)
    const auth = u.username ? `${u.username}:***@` : ''
    return `${u.protocol}//${auth}${u.host}`
  } catch {
    return '***'
  }
}

async function bodyToBuffer(body: RequestInit['body']): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (typeof (body as Blob).arrayBuffer === 'function') {
    return Buffer.from(await (body as Blob).arrayBuffer())
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) chunks.push(value)
    }
    return Buffer.concat(chunks)
  }
  return Buffer.from(String(body), 'utf8')
}

function openConnectTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    }
    if (proxy.username || proxy.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
      ).toString('base64')
      headers['Proxy-Authorization'] = `Basic ${creds}`
    }

    const reqFn = proxy.protocol === 'https:' ? https.request : http.request
    const connectReq = reqFn({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
    })

    const onAbort = () => {
      connectReq.destroy()
      reject(signal?.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    connectReq.on('connect', (res, socket, head) => {
      signal?.removeEventListener('abort', onAbort)
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`CN proxy CONNECT failed: HTTP ${res.statusCode ?? 0}`))
        return
      }
      if (head.length > 0) socket.unshift(head)
      const tlsSocket = tls.connect({
        socket,
        servername: targetHost,
      })
      tlsSocket.once('error', reject)
      tlsSocket.once('secureConnect', () => {
        tlsSocket.off('error', reject)
        resolve(tlsSocket)
      })
    })

    connectReq.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })

    connectReq.end()
  })
}

async function fetchViaHttpConnectProxy(
  proxy: URL,
  url: URL,
  init: RequestInit,
): Promise<Response> {
  const targetPort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  const method = (init.method ?? 'GET').toUpperCase()
  const reqHeaders = new Headers(init.headers)
  const payload = await bodyToBuffer(init.body)
  if (payload !== undefined && !reqHeaders.has('content-length')) {
    reqHeaders.set('content-length', String(payload.byteLength))
  }
  if (!reqHeaders.has('host')) {
    reqHeaders.set('host', url.host)
  }
  // 隧道复用不跨请求，显式关闭连接避免代理侧长驻泄露
  reqHeaders.set('connection', 'close')

  const rawHeaders: Record<string, string> = {}
  reqHeaders.forEach((v, k) => {
    rawHeaders[k] = v
  })

  if (url.protocol === 'https:') {
    const tlsSocket = await openConnectTunnel(proxy, url.hostname, targetPort, init.signal)
    return await new Promise<Response>((resolve, reject) => {
      const req = https.request(
        {
          host: url.hostname,
          port: targetPort,
          path: `${url.pathname}${url.search}`,
          method,
          headers: rawHeaders,
          createConnection: () => tlsSocket,
        },
        (res) => {
          const resHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item)
            } else {
              resHeaders.set(k, v)
            }
          }
          const status = res.statusCode ?? 502
          const noBody = status === 204 || status === 304 || method === 'HEAD'
          const webBody = noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>)
          resolve(
            new Response(webBody, {
              status,
              statusText: res.statusMessage ?? '',
              headers: resHeaders,
            }),
          )
        },
      )

      const onAbort = () => {
        req.destroy()
        tlsSocket.destroy()
        reject(init.signal?.reason ?? new Error('Aborted'))
      }
      init.signal?.addEventListener('abort', onAbort, { once: true })
      req.on('close', () => init.signal?.removeEventListener('abort', onAbort))
      req.on('error', (err) => {
        init.signal?.removeEventListener('abort', onAbort)
        reject(err)
      })
      if (payload !== undefined) req.write(payload)
      req.end()
    })
  }

  // 明文 HTTP 目标：标准正向代理请求
  const proxyPort = proxy.port ? Number(proxy.port) : 80
  if (proxy.username || proxy.password) {
    const creds = Buffer.from(
      `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
    ).toString('base64')
    rawHeaders['proxy-authorization'] = `Basic ${creds}`
  }
  return await new Promise<Response>((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: proxyPort,
        path: url.toString(),
        method,
        headers: rawHeaders,
      },
      (res) => {
        const resHeaders = new Headers()
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item)
          } else {
            resHeaders.set(k, v)
          }
        }
        const status = res.statusCode ?? 502
        const noBody = status === 204 || status === 304 || method === 'HEAD'
        const webBody = noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>)
        resolve(
          new Response(webBody, {
            status,
            statusText: res.statusMessage ?? '',
            headers: resHeaders,
          }),
        )
      },
    )
    const onAbort = () => {
      req.destroy()
      reject(init.signal?.reason ?? new Error('Aborted'))
    }
    init.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('close', () => init.signal?.removeEventListener('abort', onAbort))
    req.on('error', (err) => {
      init.signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

/**
 * 安装国内上游分流代理拦截器到 `globalThis.fetch`（仅拦截国内 WorkBuddy/CodeBuddy 域）。
 *
 * @returns 卸载函数（恢复原 `globalThis.fetch`，供测试或停机清理使用）。
 */
export function installCnUpstreamProxy(proxyUrl: string): () => void {
  const proxy = new URL(proxyUrl.trim())
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new Error(`CN_UPSTREAM_PROXY 仅支持 http:// 或 https:// 协议，当前：${proxy.protocol}`)
  }

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    let targetUrl: URL
    let mergedInit: RequestInit = init ?? {}
    if (input instanceof Request) {
      targetUrl = new URL(input.url)
      if (!isCnUpstreamHost(targetUrl.hostname)) {
        return originalFetch(input, init)
      }
      const headers = new Headers(input.headers)
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => headers.set(k, v))
      }
      const body = init?.body !== undefined
        ? init.body
        : input.method !== 'GET' && input.method !== 'HEAD'
          ? await input.arrayBuffer()
          : undefined
      mergedInit = {
        method: init?.method ?? input.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: init?.signal ?? input.signal,
      }
    } else {
      targetUrl = input instanceof URL ? input : new URL(String(input))
      if (!isCnUpstreamHost(targetUrl.hostname)) {
        return originalFetch(input, init)
      }
    }

    return fetchViaHttpConnectProxy(proxy, targetUrl, mergedInit)
  }) as typeof fetch

  return () => {
    globalThis.fetch = originalFetch
  }
}
