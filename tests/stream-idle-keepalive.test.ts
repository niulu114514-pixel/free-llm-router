/**
 * 流式连接保活回归测试。
 *
 * 背景（2026-12-21 生产排查）：
 * 用户报「思考 11 秒后 ECONNRESET」。生产日志证据表明该次断连来自客户端↔本地代理
 *（Caddy 侧为 `reading: context canceled`，Node 侧为 `clientGone=true`），并非服务端重置。
 * 但排查同时暴露了两个真实的健壮性缺口：
 * 1. `streamResponse` 在上游长时间静默（长思考 / 首帧前等待）期间不发任何字节，
 *    中间代理或客户端若有空闲超时就会切断连接；
 * 2. Node 适配层要等第一块数据才写出响应头，静默期客户端连 200 响应头都收不到。
 *
 * 本文件锁定这两项加固：
 * - 上游静默超过间隔时发射 SSE 注释帧 `: keepalive\n\n`（客户端忽略，不污染正文）；
 * - 活跃流不额外发心跳；流结束后停止心跳；
 * - SSE 响应立即 `flushHeaders()` + 关闭 Nagle；非 SSE 响应不受影响。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type http from 'node:http'
import {
  SSE_IDLE_KEEPALIVE_INTERVAL_MS,
  streamResponse,
} from '../src/gateway/server.js'
import { prepareSseResponse } from '../src/server/index.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function contentFrame(text: string): Uint8Array {
  return encoder.encode(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
  )
}

test('streamResponse：上游静默超过心跳间隔时发射 : keepalive，且不污染后续帧', async () => {
  assert.equal(SSE_IDLE_KEEPALIVE_INTERVAL_MS, 10_000)

  let upstreamController!: ReadableStreamDefaultController<Uint8Array>
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      upstreamController = controller
    },
  })

  const errors: string[] = []
  let firstChunkCalls = 0
  const response = await streamResponse(
    upstream,
    {
      onFirstChunk: () => {
        firstChunkCalls += 1
      },
      onError: (message) => errors.push(message),
    },
    undefined,
    { keepaliveIntervalMs: 25 },
  )

  assert.ok(response instanceof Response)
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  const reader = response.body!.getReader()

  // 上游什么都不发：等待第一条读到的数据必须是 keepalive 注释帧
  const first = await reader.read()
  assert.equal(first.done, false)
  const firstText = decoder.decode(first.value!, { stream: true })
  assert.equal(firstText, ': keepalive\n\n')
  assert.equal(firstChunkCalls, 0, '心跳不应触发 onFirstChunk（它不是上游内容帧）')

  // 之后上游正常输出 + 结束：心跳不得影响正文与 [DONE]
  upstreamController.enqueue(contentFrame('你好'))
  upstreamController.enqueue(encoder.encode('data: [DONE]\n\n'))
  upstreamController.close()

  let rest = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    rest += decoder.decode(value, { stream: true })
  }
  rest += decoder.decode()
  assert.equal(firstChunkCalls, 1, '真实内容帧应触发 onFirstChunk')
  assert.match(rest, /"content":"你好"/)
  assert.ok(rest.endsWith('data: [DONE]\n\n'), `[DONE] 必须是最后一帧，实际：${JSON.stringify(rest.slice(-80))}`)
  assert.deepEqual(errors, [])
})

test('streamResponse：持续有数据流动时不额外发射 keepalive', async () => {
  let upstreamController!: ReadableStreamDefaultController<Uint8Array>
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      upstreamController = controller
    },
  })

  const response = await streamResponse(
    upstream,
    { onFirstChunk: () => {}, onError: () => {} },
    undefined,
    // 间隔远大于下面的发送总时长，避免机器抖动造成假失败
    { keepaliveIntervalMs: 500 },
  )
  const reader = response.body!.getReader()

  const pushTimer = (async () => {
    for (let i = 0; i < 5; i++) {
      upstreamController.enqueue(contentFrame(`t${i}`))
      await new Promise((r) => setTimeout(r, 5))
    }
    upstreamController.enqueue(encoder.encode('data: [DONE]\n\n'))
    upstreamController.close()
  })()

  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  await pushTimer
  assert.ok(!out.includes(': keepalive'), '持续有字节流动时不应插入多余心跳')
  assert.match(out, /"content":"t4"/)
  assert.ok(out.endsWith('data: [DONE]\n\n'))
})

test('prepareSseResponse：仅对 text/event-stream 立即 flushHeaders 并关闭 Nagle', () => {
  const sseCalls: string[] = []
  const sseRes = {
    socket: {
      setNoDelay: (value: boolean) => {
        sseCalls.push(`nodelay:${String(value)}`)
      },
    },
    flushHeaders: () => {
      sseCalls.push('flush')
    },
  } as unknown as http.ServerResponse
  prepareSseResponse(sseRes, new Headers({ 'content-type': 'text/event-stream; charset=utf-8' }))
  assert.deepEqual(sseCalls, ['nodelay:true', 'flush'])

  const jsonCalls: string[] = []
  const jsonRes = {
    socket: {
      setNoDelay: () => {
        jsonCalls.push('nodelay')
      },
    },
    flushHeaders: () => {
      jsonCalls.push('flush')
    },
  } as unknown as http.ServerResponse
  prepareSseResponse(jsonRes, new Headers({ 'content-type': 'application/json' }))
  assert.deepEqual(jsonCalls, [], '非 SSE 响应不应被提前 flush')
})
