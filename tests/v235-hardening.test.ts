/**
 * v2.3.5 综合回归测试（buddy/workbuddy 续期锁、容灾、loomy 聚合与限流、raccoon 思考链与任务加固）。
 * 全程 mock fetch，零外网依赖。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createNodeRuntime } from '../src/server/env.js'
import { createAccountState } from '../src/pool/state.js'
import {
  buddyProvider,
  resetBuddyRefreshStateForTest,
  workbuddyProvider,
} from '../src/providers/buddy.js'
import {
  loomyProvider,
  parseLoomyModels,
  prepareLoomyBody,
  resolveLoomyWireModel,
} from '../src/providers/loomy.js'
import {
  parseRaccoonCatalog,
  prepareRaccoonBody,
  raccoonProvider,
  refreshRaccoonCredential,
  resetRaccoonRefreshStateForTest,
} from '../src/providers/raccoon.js'
import { isRefreshRevokedError } from '../src/upstream/auth.js'
import { cliChatHeaders } from '../src/upstream/headers.js'
import { runWebDailyChat } from '../src/upstream/webagent.js'
import { mirrorReasoningContent } from '../src/gateway/payload.js'
import { aggregateSse, detectErrorFrame } from '../src/gateway/stream.js'
import { toAnthropicSse } from '../src/gateway/messages.js'
import { toResponsesSse } from '../src/gateway/responses.js'
import { refineModelScoped, resetAggregateCatalogCacheForTest } from '../src/gateway/server.js'
import { resetAuthLimiter } from '../src/gateway/inbound-limit.js'
import worker, { resetCorsConfigCache } from '../src/index.js'

const TEST_CRED_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const MASTER_KEY = 'sk-master-v235-test-secret'

function tmpDbPath(label: string): string {
  return path.join(os.tmpdir(), `flr-v235-${label}-${process.pid}-${Date.now()}.db`)
}

function cleanupDb(dbPath: string): void {
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    fs.rmSync(file, { force: true })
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

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeJwt(expSec: number): string {
  const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const p = Buffer.from(JSON.stringify({ sub: 'u-1', iss: 'https://xiaohuanxiong.com/auth', exp: expSec })).toString('base64url')
  return `${h}.${p}.sig`
}

test('buddy/workbuddy refresh：并发 singleflight 合并 + 15s 旧令牌短路复用 + 保留 domain 与剥离前缀', async () => {
  resetBuddyRefreshStateForTest()
  let refreshCalls = 0
  let capturedDomain = ''
  let capturedOrigin = ''
  let capturedUserId = ''

  await withMockFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    refreshCalls += 1
    const h = new Headers(init?.headers)
    capturedDomain = h.get('x-domain') ?? ''
    capturedOrigin = h.get('origin') ?? ''
    capturedUserId = h.get('x-user-id') ?? ''
    await new Promise((r) => setTimeout(r, 30))
    return jsonResp({
      code: 0,
      data: {
        accessToken: 'at-new',
        refreshToken: 'rt-new',
        expiresIn: 3600,
        // 刻意不返回 domain，验证不清空原有 www.workbuddy.ai
      },
    })
  }) as unknown as typeof fetch, async () => {
    const cred = {
      provider: 'workbuddy',
      uid: 'workbuddy:abc-123',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: 1,
      nickname: 'WB',
      // 空串 realm 必须按 workbuddy 变体兜底到 global
      extras: { realm: '', domain: 'www.workbuddy.ai', enterpriseId: '' },
    }
    const [r1, r2, r3] = await Promise.all([
      workbuddyProvider.refresh!(cred, new AbortController().signal),
      workbuddyProvider.refresh!(cred, new AbortController().signal),
      workbuddyProvider.refresh!(cred, new AbortController().signal),
    ])
    assert.equal(refreshCalls, 1, '3 并发 refresh 应合并为 1 次上游调用')
    assert.equal(capturedDomain, 'www.workbuddy.ai', '空 realm 应按 workbuddy 兜底到国际域 X-Domain')
    assert.equal(capturedOrigin, '', '桌面 RPC 续期不发浏览器 Origin')
    assert.equal(capturedUserId, 'abc-123', 'X-User-Id 应剥离 workbuddy: 前缀')
    assert.equal(r1.accessToken, 'at-new')
    assert.equal(r2.refreshToken, 'rt-new')
    assert.equal(r3.extras['domain'], 'www.workbuddy.ai', '响应缺 domain 时应保留原 domain')

    // 15s 内持旧令牌再刷应直接短路复用
    const r4 = await workbuddyProvider.refresh!(cred, new AbortController().signal)
    assert.equal(refreshCalls, 1, '15s 内持旧令牌再刷必须短路复用')
    assert.equal(r4.accessToken, 'at-new')
  })

  resetBuddyRefreshStateForTest()
})

test('cliChatHeaders(workbuddy)：剥离 X-User-Id 前缀且不同时发 X-Trace-ID 与 X-B3-TraceId', () => {
  const h = cliChatHeaders({
    uid: 'workbuddy:uid-99',
    machineId: 'm1',
    sessionId: 's1',
    accessToken: 'tok',
    conversationRequestId: 'a'.repeat(32),
    variant: 'workbuddy',
  })
  assert.equal(h['X-User-Id'], 'uid-99')
  if ('X-B3-TraceId' in h) {
    assert.equal(h['X-Trace-ID'], undefined, '国际服带 b3 时不得并存 X-Trace-ID')
  }
})

test('raccoon refresh：并发 singleflight 合并 + 蛇形 refresh_token 已失效被 isRefreshRevokedError 识别', async () => {
  resetRaccoonRefreshStateForTest()
  assert.equal(isRefreshRevokedError(new Error('Raccoon 登录态已过期（refresh_token 已失效），请重新登录（微信扫码）')), true)
  assert.equal(isRefreshRevokedError(new Error('refresh_revoked: invalid_grant')), true)

  let refreshCalls = 0
  let capturedUa = ''
  const newJwt = makeJwt(Math.floor(Date.now() / 1000) + 86400)
  await withMockFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    refreshCalls += 1
    capturedUa = new Headers(init?.headers).get('user-agent') ?? ''
    await new Promise((r) => setTimeout(r, 25))
    return jsonResp({ code: 0, data: { access_token: newJwt, refresh_token: 'rt-r2' } })
  }) as unknown as typeof fetch, async () => {
    const cred = raccoonProvider.parseCredential({
      access_token: makeJwt(Math.floor(Date.now() / 1000) + 60),
      refresh_token: 'rt-r1',
      user_id: '88001',
    })
    const [a, b] = await Promise.all([
      refreshRaccoonCredential(cred, new AbortController().signal),
      refreshRaccoonCredential(cred, new AbortController().signal),
    ])
    assert.equal(refreshCalls, 1)
    assert.ok(capturedUa.length > 0 && !/undici/i.test(capturedUa), 'refresh 不应裸发 undici UA')
    assert.equal(a.refreshToken, 'rt-r2')
    assert.equal(b.accessToken, a.accessToken)
  })
  resetRaccoonRefreshStateForTest()
})

test('loomy：1017→1214 别名、models 透出思考字段、100002 报 401、balance 每日池到期时间与繁忙模型级分类', async () => {
  assert.equal(resolveLoomyWireModel('deepseek-v4.1-flash-1017'), 'deepseek-v4.1-flash-1214')
  assert.equal(resolveLoomyWireModel('DeepSeek-V4.1-Flash-1214'), 'deepseek-v4.1-flash-1214')
  assert.equal(resolveLoomyWireModel('deepseek-v4-1-flash-1214'), 'deepseek-v4.1-flash-1214')

  const parsedModels = parseLoomyModels({
    data: [{
      id: 'deepseek-v4.1-flash-1214',
      type: 'chat',
      name: 'DeepSeek V4.1 Flash x1.0',
      context_length: 131072,
      max_output_tokens: 16384,
      reasoning_efforts: ['low', 'high'],
      default_reasoning_effort: 'high',
    }],
  })
  assert.equal(parsedModels[0]?.maxOutput, 16384)
  assert.deepEqual(parsedModels[0]?.reasoningEfforts, ['low', 'high'])
  assert.equal(parsedModels[0]?.defaultEffort, 'high')
  assert.equal(parsedModels[0]?.isFree, false)

  const bodyObj = JSON.parse(prepareLoomyBody({
    max_completion_tokens: 512,
    messages: [{ role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }],
  }, 'deepseek-v4.1-flash-1017')) as Record<string, unknown>
  assert.equal(bodyObj.model, 'deepseek-v4.1-flash-1214')
  assert.equal(bodyObj.max_tokens, 512)
  assert.equal(bodyObj.max_completion_tokens, undefined)
  assert.equal((bodyObj.messages as Array<Record<string, unknown>>)[0]?.reasoning_content, '')

  assert.equal(
    refineModelScoped('rate_limited', '{"code":429,"msg":"模型服务当前繁忙，请稍候"}').dimension,
    'model',
  )
  assert.match(
    detectErrorFrame({ code: '100002', desc: '登录已失效' }) ?? '',
    /100002.*登录已失效/,
  )

  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/models')) {
      return jsonResp({ code: '100002', desc: 'session expired' })
    }
    return jsonResp({ code: '000000', data: { balance: 5000, dailyBalance: 4000, availableBalance: 9000 } })
  }) as unknown as typeof fetch, async () => {
    const cred = {
      provider: 'loomy',
      uid: 'u-loomy',
      accessToken: 'sess',
      refreshToken: '',
      expiresAt: 0,
      nickname: 'Loomy',
      extras: {},
    }
    await assert.rejects(
      () => loomyProvider.listModels(cred, new AbortController().signal),
      (err: unknown) => {
        const pe = err as { httpStatus?: number; message?: string }
        return pe.httpStatus === 401 && String(pe.message).includes('100002')
      },
    )
    const bal = await loomyProvider.balance!(cred, new AbortController().signal)
    assert.equal(bal.total, 9000)
    assert.equal(bal.expiring, 4000)
    assert.ok(bal.earliestExpiry > Date.now(), '有每日赠送余额时 earliestExpiry 应指向次日 UTC+8 零点')
  })
})

test('raccoon 思考链全链路：catalog 声明、多入参归一、sn- 前缀镜像与三协议 delta.reasoning 透出', async () => {
  const cat = parseRaccoonCatalog({
    code: 0,
    data: {
      categories: [{
        type: 'chat',
        models: [{ name: 'sn-kimi-k3-1-pro', params: { context_window: 128000, max_tokens: 8192 }, billing_effective_multiplier: 1 }],
      }],
    },
  })
  assert.deepEqual(cat.models[0]?.reasoningEfforts, ['low', 'medium', 'high'])
  assert.equal(cat.models[0]?.defaultEffort, 'high')
  assert.equal(cat.models[0]?.canDisableThinking, true)

  const body = JSON.parse(prepareRaccoonBody({
    max_completion_tokens: 2048,
    reasoning: { effort: 'high' },
    extra_body: { keep_me: true },
    messages: [{ role: 'user', content: 'hi' }],
  }, 'sn-kimi-k3-1-pro')) as Record<string, unknown>
  assert.equal(body.max_tokens, 2048)
  assert.deepEqual(body.thinking, { type: 'enabled' })
  assert.deepEqual(body.extra_body, { keep_me: true, thinking: { type: 'enabled' } })
  assert.equal(body.reasoning, undefined)

  const mirrored = mirrorReasoningContent(
    [{ role: 'assistant', reasoning_content: 'step 1', content: 'ans' }],
    'raccoon/sn-kimi-k3-1-pro',
  ) as Array<Record<string, unknown>>
  assert.equal(mirrored[0]?.reasoning, 'step 1')

  const sseChunk =
    'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{"role":"assistant","reasoning":"think-abc"}}]}\n\n'
    + 'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{"content":"hello"}}]}\n\n'
    + 'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
    + 'data: [DONE]\n\n'
  const toStream = () => new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(sseChunk))
      c.close()
    },
  })
  const agg = aggregateSse(sseChunk, { model: 'm1', now: 1700000000000 })
  assert.equal(agg.choices[0]?.message.reasoning_content, 'think-abc')

  const anthText = await new Response(toAnthropicSse(toStream(), 'm1')).text()
  assert.ok(anthText.includes('think-abc'), '/v1/messages 流式应透出 delta.reasoning')

  const respText = await new Response(toResponsesSse(toStream(), 'm1')).text()
  assert.ok(respText.includes('think-abc'), '/v1/responses 流式应透出 delta.reasoning')
})

test('webagent 沙箱查询失败必须 DELETE 释放会话配额 & AccountPoolDO.revive 清除 nonRenewable', async () => {
  let deleted = false
  const res = await runWebDailyChat(
    { uid: 'workbuddy:u-web', accessToken: 'tok' },
    {
      pollMs: 0,
      sleep: async () => {},
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'POST' && url.endsWith('/conversations/')) {
          return jsonResp({ code: 0, data: { id: 'conv-1' } })
        }
        if (method === 'GET' && url.includes('/conv-1/session')) {
          return jsonResp({ code: 0, data: {} })
        }
        if (method === 'DELETE' && url.includes('/conv-1')) {
          deleted = true
          return new Response('', { status: 204 })
        }
        return jsonResp({}, 404)
      }) as unknown as typeof fetch,
    },
  )
  assert.equal(res.ok, false)
  assert.equal(deleted, true, '沙箱未就绪提前退出时必须调用 DELETE 释放活跃会话配额')

  const dbPath = tmpDbPath('revive')
  cleanupDb(dbPath)
  const rt = createNodeRuntime(dbPath)
  try {
    const pool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    const st = createAccountState({ uid: 'u-rev', nickname: 'R', realm: 'cn', provider: 'buddy' })
    await pool.upsertAccount(st, now)
    await pool.markNeedsRelogin('u-rev', 'refresh_revoked', now, { nonRenewable: true, refreshRevoked: true })
    await pool.revive('u-rev', now + 1000)
    const after = (await pool.listAccounts('cn', now + 1000)).find((a) => a.uid === 'u-rev')
    assert.equal(after?.needsRelogin, undefined)
    assert.equal(after?.nonRenewable, undefined)
    assert.equal(after?.refreshRevoked, undefined)
  } finally {
    rt.db.close()
    cleanupDb(dbPath)
  }
})

test('workbuddy 403(11140) 不触发 OAuth 刷新；workbuddy→buddy 容灾不被 bareAlias 劫持进聚合', async () => {
  const dbPath = tmpDbPath('failover-403')
  cleanupDb(dbPath)
  resetAuthLimiter()
  resetCorsConfigCache()
  resetAggregateCatalogCacheForTest()
  resetBuddyRefreshStateForTest()
  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = MASTER_KEY
  rt.env.CREDENTIAL_KEY = TEST_CRED_KEY

  let refreshCalled = false
  let cnChatCalled = false
  let cnCatalogCalled = false

  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/token/refresh')) {
      refreshCalled = true
      return jsonResp({ code: 0, data: { accessToken: 'new-tok', refreshToken: 'new-rt', expiresIn: 3600 } })
    }
    if (url.includes('www.workbuddy.cn/v3/config') || url.includes('copilot.tencent.com/v3/config')) {
      cnCatalogCalled = true
      return jsonResp({ data: { models: [{ id: 'deepseek-v4.1-flash', name: 'DS' }] } })
    }
    if (url.includes('www.workbuddy.ai/v2/chat/completions')) {
      return jsonResp({ code: 11140, msg: 'account restricted' }, 403)
    }
    if (url.includes('www.workbuddy.cn/v2/chat/completions') || url.includes('copilot.tencent.com/v2/chat/completions')) {
      cnChatCalled = true
      return new Response(
        'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n'
        + 'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
        + 'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    return jsonResp({ error: 'unexpected ' + url }, 500)
  }) as unknown as typeof fetch, async () => {
    const now = Date.now()
    const gPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    const cPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const wb = createAccountState({ uid: 'workbuddy:wb1', nickname: 'WB1', realm: 'global', provider: 'workbuddy' })
    wb.credits = 500
    await gPool.upsertAccount(wb, now)
    await gPool.putCredential('workbuddy:wb1', {
      provider: 'workbuddy', uid: 'wb1', accessToken: 'tok-wb', refreshToken: 'rt-wb',
      expiresAt: now + 3_600_000, nickname: 'WB1', extras: { realm: 'global', domain: 'www.workbuddy.ai' },
    }, now)
    const cn = createAccountState({ uid: 'cn1', nickname: 'CN1', realm: 'cn', provider: 'buddy' })
    cn.credits = 500
    await cPool.upsertAccount(cn, now)
    await cPool.putCredential('cn1', {
      provider: 'buddy', uid: 'cn1', accessToken: 'tok-cn', refreshToken: 'rt-cn',
      expiresAt: now + 3_600_000, nickname: 'CN1', extras: { realm: 'cn', domain: 'www.codebuddy.cn' },
    }, now)

    const res = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${MASTER_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'workbuddy/deepseek-v4.1-flash',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
      rt.env,
      { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
    )
    assert.equal(res.status, 502, '默认关闭国际版→国内版容灾，不再把国际服限流压到国服')
    assert.equal(refreshCalled, false, 'workbuddy 403/11140 不得误触发 OAuth refresh')
    assert.equal(cnChatCalled, false, '默认不得容灾至国内版 buddy')
    assert.equal(cnCatalogCalled, false, '容灾重入不得被 bareAlias 劫持进聚合拉目录')

    // 显式打开开关后，容灾链路仍完整可用（与默认关闭形成正反对照）
    await cPool.setRoutingConfig({ intlToCnFailover: true })
    const res2 = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${MASTER_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'workbuddy/deepseek-v4.1-flash',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
      rt.env,
      { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
    )
    assert.equal(res2.status, 200, '显式开启 intlToCnFailover 后应恢复容灾')
    assert.ok((await res2.text()).includes('OK'))
    assert.equal(cnChatCalled, true, '打开开关后应容灾至国内版 buddy')
    assert.equal(cnCatalogCalled, false, '容灾重入不得被 bareAlias 劫持进聚合拉目录')
  })

  buddyProvider.id
  rt.db.close()
  cleanupDb(dbPath)
})
