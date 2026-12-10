/**
 * Node.js 零外部依赖 HTTP CONNECT 代理客户端（供 VPS 单文件 `dist/server.mjs` 使用）。
 *
 * ## 为什么手写而不是引入第三方 npm 代理包
 * 1. 本项目单文件构建坚持零外部 npm 运行时依赖，全部复用 Node 22+ 原生内置模块
 *    （`node:http`、`node:https`、`node:tls`、`node:zlib`）。
 * 2. 严格保留 Croli 协议的 `redirect: 'error'` 防令牌重定向泄漏红线。
 * 3. 原生零缓冲流式转发（`ReadableStream<Uint8Array>`），完整透传 OpenAI SSE 与 `: PING` 心跳，
 *    支持 `AbortSignal` 随时断开底层 TCP/TLS 套接字防止句柄泄漏。
 */

import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { Readable } from 'node:stream'

function headersToNodeRecord(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k] = v
    })
    return out
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[k] = v
    return out
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) out[k] = String(v)
  }
  return out
}

async function bodyToBuffer(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  const ab = await new Response(body).arrayBuffer()
  return Buffer.from(ab)
}

function createAbortError(): Error {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

/**
 * 经由 HTTP CONNECT 代理发起 HTTPS 请求并返回标准 Web `Response`。
 */
export async function nodeProxyFetch(
  targetUrlStr: string,
  init: RequestInit | undefined,
  proxyUrlStr: string,
): Promise<Response> {
  const targetUrl = new URL(targetUrlStr)
  const proxyUrl = new URL(proxyUrlStr)
  const signal = init?.signal ?? undefined
  if (signal?.aborted) throw createAbortError()

  if (targetUrl.protocol !== 'https:') {
    throw new Error(`nodeProxyFetch 仅支持 HTTPS 目标（收到 ${targetUrl.protocol}）`)
  }

  const targetPort = Number(targetUrl.port) || 443
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
  const proxyHeaders: Record<string, string> = {
    Host: `${targetUrl.hostname}:${targetPort}`,
  }
  if (proxyUrl.username || proxyUrl.password) {
    const auth = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
    proxyHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(auth, 'utf8').toString('base64')}`
  }

  const bodyBuf = await bodyToBuffer(init?.body)
  const reqHeaders = headersToNodeRecord(init?.headers)
  if (bodyBuf !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    reqHeaders['Content-Length'] = String(bodyBuf.byteLength)
  }
  if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'accept-encoding')) {
    reqHeaders['Accept-Encoding'] = 'gzip, deflate, br'
  }

  // Step 1: 向本地/远端 HTTP 代理发送 CONNECT 建立隧道
  const rawSocket = await new Promise<import('node:net').Socket>((resolve, reject) => {
    const onAbort = (): void => {
      connectReq.destroy(createAbortError())
    }
    const connectReq = (proxyUrl.protocol === 'https:' ? https : http).request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`,
      headers: proxyHeaders,
    })

    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    const cleanup = (): void => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    connectReq.once('connect', (res, socket) => {
      cleanup()
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`HTTP 代理 CONNECT 失败（HTTP ${res.statusCode ?? 0}）`))
        return
      }
      resolve(socket)
    })
    connectReq.once('error', (err) => {
      cleanup()
      reject(err)
    })
    connectReq.end()
  })

  // Step 2: 在隧道上升级 TLS 1.3 并发送 HTTPS 请求
  const tlsSocket = tls.connect({
    socket: rawSocket,
    servername: targetUrl.hostname,
    rejectUnauthorized: true,
  })

  return new Promise<Response>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      const err = createAbortError()
      req.destroy(err)
      tlsSocket.destroy(err)
      if (!settled) {
        settled = true
        reject(err)
      }
    }
    if (signal) {
      if (signal.aborted) {
        tlsSocket.destroy()
        reject(createAbortError())
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    const req = https.request(
      {
        host: targetUrl.hostname,
        port: targetPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: (init?.method ?? 'GET').toUpperCase(),
        headers: reqHeaders,
        createConnection: () => tlsSocket,
      },
      (res) => {
        const status = res.statusCode ?? 502
        // 严格遵守 redirect: 'error' 契约，拦截 3xx 跳转防 Authorization 头外泄
        if (init?.redirect === 'error' && status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          tlsSocket.destroy()
          if (signal) signal.removeEventListener('abort', onAbort)
          if (!settled) {
            settled = true
            reject(new TypeError(`Unexpected redirect (${status}) blocked by redirect='error'`))
          }
          return
        }

        const respHeaders = new Headers()
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item)
          } else {
            respHeaders.set(k, v)
          }
        }

        // 自动透明解压非流式压缩响应（SSE 流通常不压缩或原样透传）
        const ce = (res.headers['content-encoding'] ?? '').toLowerCase().trim()
        let streamOut: Readable = res
        if (ce === 'gzip' || ce === 'x-gzip') {
          streamOut = res.pipe(zlib.createGunzip())
          respHeaders.delete('content-encoding')
          respHeaders.delete('content-length')
        } else if (ce === 'deflate') {
          streamOut = res.pipe(zlib.createInflate())
          respHeaders.delete('content-encoding')
          respHeaders.delete('content-length')
        } else if (ce === 'br') {
          streamOut = res.pipe(zlib.createBrotliDecompress())
          respHeaders.delete('content-encoding')
          respHeaders.delete('content-length')
        }

        const webStream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamOut.on('data', (chunk: Buffer | Uint8Array) => {
              controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
            })
            streamOut.once('end', () => {
              if (signal) signal.removeEventListener('abort', onAbort)
              controller.close()
            })
            streamOut.once('error', (err) => {
              if (signal) signal.removeEventListener('abort', onAbort)
              controller.error(err)
            })
          },
          cancel() {
            if (signal) signal.removeEventListener('abort', onAbort)
            streamOut.destroy()
            res.destroy()
            tlsSocket.destroy()
          },
        })

        // 204/304 等空体状态码在 Fetch 规范下禁止传 body
        const hasBody = status !== 204 && status !== 205 && status !== 304 && (init?.method ?? 'GET').toUpperCase() !== 'HEAD'
        if (!hasBody) {
          streamOut.resume()
          if (signal) signal.removeEventListener('abort', onAbort)
        }

        if (!settled) {
          settled = true
          resolve(
            new Response(hasBody ? webStream : null, {
              status,
              statusText: res.statusMessage ?? '',
              headers: respHeaders,
            }),
          )
        }
      },
    )

    req.once('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort)
      tlsSocket.destroy()
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    tlsSocket.once('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort)
      if (!settled) {
        settled = true
        reject(err)
      }
    })

    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}
