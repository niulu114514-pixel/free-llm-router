/**
 * Loomy 429「模型服务当前繁忙」修复回归。
 *
 * 覆盖：
 * 1. 追踪头（traceparent / loomy-version / chatid / msgid / invokeorigin）形态与逐次唯一；
 * 2. 429 繁忙就地短退避（2s / 4s，最多 2 次），两次仍繁忙后成功恢复；
 * 3. 重试用尽后的 ProviderError 文案含 provider_name 与短冷却 resetAt，
 *    且网关 `refineModelScoped` 判为模型级短冷却（不锁整个账号）；
 * 4. 退避期间 AbortSignal 中断立即停止，不再打上游；
 * 5. provider_name 为嵌套对象 / metadata 缺失 / error 为字符串或缺失 / 非 JSON 均不抛错；
 * 6. 非 429（以及 429 但带登录失效码 100002）不重试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  LOOMY_BUSY_COOLDOWN_MS,
  LOOMY_BUSY_RETRY_DELAYS_MS,
  LOOMY_CLIENT_VERSION,
  describeLoomyBusyError,
  formatLoomyResetAtUtc8,
  loomyChatHeaders,
  loomyProvider,
  parseLoomyBusyErrorBody,
  resetLoomyBusyRetryDelaysForTest,
  setLoomyBusyRetryDelaysForTest,
} from '../src/providers/loomy.js'
import { parseResetAt, refineModelScoped } from '../src/gateway/server.js'
import { ProviderError } from '../src/providers/types.js'

const BUSY_BODY = JSON.stringify({
  error: {
    message: '模型服务当前繁忙，请稍候',
    type: 'rate_limit_error',
    param: null,
    code: 429,
    metadata: { provider_name: 'iflytek-spark-loomy-2' },
  },
})

const CRED = {
  provider: 'loomy',
  uid: 'loomy-test',
  accessToken: 'test-session-token',
  refreshToken: '',
  expiresAt: 0,
  nickname: 'Loomy Test',
  extras: {},
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function sseResponse(): Response {
  return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function requestWith(signal: AbortSignal) {
  return {
    model: 'deepseek-v4.1-flash-1214',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    signal,
  }
}

async function withMockFetch<T>(impl: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers === undefined) return out
  if (headers instanceof Headers) {
    headers.forEach((value, key) => { out[key.toLowerCase()] = value })
    return out
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key.toLowerCase()] = value
    return out
  }
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = String(value)
  return out
}

test('loomyChatHeaders 追踪头齐全、形态正确且每次请求唯一', () => {
  const first = loomyChatHeaders('test-session-token')
  const second = loomyChatHeaders('test-session-token')

  assert.equal(first.Authorization, 'Bearer test-session-token')
  assert.equal(first.token, 'test-session-token')
  assert.equal(first.Accept, 'text/event-stream')
  assert.equal(first['Content-Type'], 'application/json')
  assert.equal(first['loomy-version'], LOOMY_CLIENT_VERSION)
  assert.equal(LOOMY_CLIENT_VERSION, '0.9.39')
  assert.equal(first.invokeorigin, 'user')

  assert.match(first.traceparent ?? '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
  assert.match(first.chatid ?? '', new RegExp(`^chat-${uuid}$`))
  assert.match(first.msgid ?? '', new RegExp(`^msg-${uuid}$`))

  assert.notEqual(first.traceparent, second.traceparent)
  assert.notEqual(first.chatid, second.chatid)
  assert.notEqual(first.msgid, second.msgid)
})

test('429 繁忙就地短退避 2s/4s 最多重试 2 次，随后成功恢复（每次重试带新追踪头）', async () => {
  assert.deepEqual([...LOOMY_BUSY_RETRY_DELAYS_MS], [2_000, 4_000])

  const capturedHeaders: Array<Record<string, string>> = []
  setLoomyBusyRetryDelaysForTest([0, 0])
  try {
    await withMockFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders.push(headersToRecord(init?.headers))
      // 前两次 429 繁忙，第三次成功
      if (capturedHeaders.length < 3) return jsonResponse(BUSY_BODY, 429)
      return sseResponse()
    }) as typeof fetch, async () => {
      const response = await loomyProvider.chat(CRED, requestWith(new AbortController().signal))
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'text/event-stream')
    })
  } finally {
    resetLoomyBusyRetryDelaysForTest()
  }

  assert.equal(capturedHeaders.length, 3, '应是 1 次初始请求 + 2 次重试')
  for (const headers of capturedHeaders) {
    assert.match(headers.traceparent ?? '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    assert.equal(headers['loomy-version'], LOOMY_CLIENT_VERSION)
    assert.ok((headers.chatid ?? '').startsWith('chat-'))
    assert.ok((headers.msgid ?? '').startsWith('msg-'))
    assert.equal(headers.invokeorigin, 'user')
  }
  assert.notEqual(capturedHeaders[0]?.traceparent, capturedHeaders[1]?.traceparent)
  assert.notEqual(capturedHeaders[1]?.traceparent, capturedHeaders[2]?.traceparent)
})

test('重试用尽：ProviderError 带 provider_name、非账号额度提示与 resetAt=now+5s，网关判为模型级短冷却', async () => {
  setLoomyBusyRetryDelaysForTest([0, 0])
  let fetchCalls = 0
  const before = Date.now()
  let caught: unknown
  try {
    await withMockFetch((async () => {
      fetchCalls += 1
      return jsonResponse(BUSY_BODY, 429)
    }) as typeof fetch, async () => {
      try {
        await loomyProvider.chat(CRED, requestWith(new AbortController().signal))
      } catch (error) {
        caught = error
      }
    })
  } finally {
    resetLoomyBusyRetryDelaysForTest()
  }

  assert.equal(fetchCalls, 3, '最多 1 + 2 次重试')
  assert.ok(caught instanceof ProviderError, '必须抛出 ProviderError')
  assert.equal(caught.httpStatus, 429)
  assert.equal(caught.kind, 'rate_limited')
  assert.equal(caught.retryable, true)

  const message = caught.message
  assert.match(message, /模型服务当前繁忙，请稍候/)
  assert.match(message, /provider_name=iflytek-spark-loomy-2/)
  assert.match(message, /属上游集群繁忙，非本账号额度问题/)
  assert.match(message, /已就地重试 2 次/)

  const resetAt = parseResetAt(message)
  assert.ok(resetAt !== undefined, '文案必须带网关可解析的 resetAt 墙钟')
  assert.ok(
    resetAt >= before + 3_000 && resetAt <= Date.now() + LOOMY_BUSY_COOLDOWN_MS,
    `resetAt 应约为抛出时刻 + 5s（实际 ${resetAt - before}ms）`,
  )
  const refined = refineModelScoped('rate_limited', message)
  assert.equal(refined.dimension, 'model', '繁忙 429 应只冷却模型，不锁整个账号')
  assert.equal(refined.resetAt, resetAt, '网关解析出的 resetAt 必须与文案一致')
})

test('退避期间 AbortSignal 中断：立即中止且不再发后续请求', async () => {
  setLoomyBusyRetryDelaysForTest([5_000, 5_000])
  const controller = new AbortController()
  let fetchCalls = 0
  const startedAt = Date.now()
  let caught: unknown
  try {
    await withMockFetch((async () => {
      fetchCalls += 1
      return jsonResponse(BUSY_BODY, 429)
    }) as typeof fetch, async () => {
      const pending = loomyProvider.chat(CRED, requestWith(controller.signal))
      setTimeout(() => controller.abort(new Error('client gone')), 30)
      try {
        await pending
      } catch (error) {
        caught = error
      }
    })
  } finally {
    resetLoomyBusyRetryDelaysForTest()
  }

  assert.equal(fetchCalls, 1, '退避被中断后不得继续重试')
  assert.ok(caught instanceof ProviderError)
  assert.match(caught.message, /取消|abort/i)
  assert.ok(Date.now() - startedAt < 1_000, '必须在 abort 时立即结束，而不是等满 5 秒')
})

test('429 响应体解析逐层容错：provider_name 嵌套对象 / 缺失 / error 字符串或缺失都不抛错', () => {
  const nested = parseLoomyBusyErrorBody(JSON.stringify({
    error: {
      message: '模型服务当前繁忙，请稍候',
      metadata: { provider_name: { name: 'iflytek-spark-loomy-2' } },
    },
  }))
  assert.equal(nested.message, '模型服务当前繁忙，请稍候')
  assert.equal(nested.providerName, undefined, 'provider_name 非字符串一律当没拿到')

  const missingMeta = parseLoomyBusyErrorBody(JSON.stringify({
    error: { message: '模型服务当前繁忙，请稍候' },
  }))
  assert.equal(missingMeta.message, '模型服务当前繁忙，请稍候')
  assert.equal(missingMeta.providerName, undefined)

  const badMeta = parseLoomyBusyErrorBody(JSON.stringify({
    error: { message: '模型服务当前繁忙，请稍候', metadata: 'oops' },
  }))
  assert.equal(badMeta.providerName, undefined)

  const numericProvider = parseLoomyBusyErrorBody(JSON.stringify({
    error: { message: '模型服务当前繁忙，请稍候', metadata: { provider_name: 123 } },
  }))
  assert.equal(numericProvider.providerName, undefined)

  const stringError = parseLoomyBusyErrorBody(JSON.stringify({ error: '模型服务当前繁忙，请稍候' }))
  assert.equal(stringError.message, '模型服务当前繁忙，请稍候')

  assert.deepEqual(parseLoomyBusyErrorBody(JSON.stringify({ error: null })), {})
  assert.deepEqual(parseLoomyBusyErrorBody(JSON.stringify({})), {})
  assert.deepEqual(parseLoomyBusyErrorBody('完全不是 JSON'), {})
  assert.deepEqual(parseLoomyBusyErrorBody('{"error":'), {})

  // 嵌套对象不污染文案，缺失 provider_name 时文案仍含「非本账号额度问题」与 resetAt 提示
  const nestedMessage = describeLoomyBusyError(JSON.stringify({
    error: { message: '模型服务当前繁忙，请稍候', metadata: { provider_name: { nested: true } } },
  }), 2)
  assert.match(nestedMessage, /模型服务当前繁忙，请稍候/)
  assert.match(nestedMessage, /属上游集群繁忙，非本账号额度问题/)
  assert.doesNotMatch(nestedMessage, /\[object Object\]/)
  assert.doesNotMatch(nestedMessage, /provider_name=/)
  assert.ok(parseResetAt(nestedMessage) !== undefined)

  // 固定时刻格式化：UTC+8 日期时间可被 parseResetAt 精确解析回来（秒级）
  const fixedMs = Date.UTC(2026, 9, 20, 13, 16, 46)
  const formatted = formatLoomyResetAtUtc8(fixedMs)
  assert.equal(formatted, '2026-10-20 21:16:46 UTC+8')
  const reparsed = parseResetAt(`将在 ${formatted} 重置`)
  assert.equal(reparsed, fixedMs)
})

test('非 429 不重试（500 / 400 / 429 带登录失效码 100002 / 200 非繁忙业务错误）', async () => {
  setLoomyBusyRetryDelaysForTest([0, 0])
  try {
    // 500：不重试
    let calls = 0
    let caught: unknown
    await withMockFetch((async () => {
      calls += 1
      return jsonResponse({ error: { message: 'internal error' } }, 500)
    }) as typeof fetch, async () => {
      try {
        await loomyProvider.chat(CRED, requestWith(new AbortController().signal))
      } catch (error) {
        caught = error
      }
    })
    assert.equal(calls, 1, 'HTTP 500 不得重试')
    assert.ok(caught instanceof ProviderError)
    assert.equal(caught.httpStatus, 500)
    assert.match(caught.message, /HTTP 500/)

    // 429 但带登录失效码 100002：不重试
    calls = 0
    caught = undefined
    await withMockFetch((async () => {
      calls += 1
      return jsonResponse({ code: '100002', desc: 'session expired' }, 429)
    }) as typeof fetch, async () => {
      try {
        await loomyProvider.chat(CRED, requestWith(new AbortController().signal))
      } catch (error) {
        caught = error
      }
    })
    assert.equal(calls, 1, '登录失效不得当繁忙重试')
    assert.ok(caught instanceof ProviderError)
    assert.equal(caught.httpStatus, 429)

    // 200 非繁忙业务错误：不重试，报 401 + 100002
    calls = 0
    caught = undefined
    await withMockFetch((async () => {
      calls += 1
      return jsonResponse({ code: '100002', desc: 'session expired' }, 200)
    }) as typeof fetch, async () => {
      try {
        await loomyProvider.chat(CRED, requestWith(new AbortController().signal))
      } catch (error) {
        caught = error
      }
    })
    assert.equal(calls, 1, '200 非繁忙业务错误不得重试')
    assert.ok(caught instanceof ProviderError)
    assert.equal(caught.httpStatus, 401)
    assert.match(caught.message, /100002/)
  } finally {
    resetLoomyBusyRetryDelaysForTest()
  }
})

test('HTTP 200 包裹的繁忙错误同样短退避重试，用尽后抛 rate_limited 短冷却', async () => {
  setLoomyBusyRetryDelaysForTest([0, 0])
  let calls = 0
  let caught: unknown
  try {
    await withMockFetch((async () => {
      calls += 1
      return jsonResponse(BUSY_BODY, 200)
    }) as typeof fetch, async () => {
      try {
        await loomyProvider.chat(CRED, requestWith(new AbortController().signal))
      } catch (error) {
        caught = error
      }
    })
  } finally {
    resetLoomyBusyRetryDelaysForTest()
  }

  assert.equal(calls, 3)
  assert.ok(caught instanceof ProviderError)
  assert.equal(caught.httpStatus, 429)
  assert.equal(caught.kind, 'rate_limited')
  assert.match(caught.message, /provider_name=iflytek-spark-loomy-2/)
  assert.match(caught.message, /属上游集群繁忙，非本账号额度问题/)
  const refined = refineModelScoped('rate_limited', caught.message)
  assert.equal(refined.dimension, 'model')
  assert.ok(refined.resetAt !== undefined)
})
