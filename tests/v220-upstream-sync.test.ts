/**
 * v2.2.0 上游同步、防风控、requiresManual 每日去重与协议兼容性单测。
 * 所有网络调用均走 mock fetch，所有时间戳均相对 Date.now() 构造。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runScheduledProviderCheckins } from '../src/index.ts'
import { createAccountState, normalizeAccountState } from '../src/pool/state.ts'
import { cstDay } from '../src/upstream/travel.ts'
import {
  isRaccoonContentBlockedError,
  isRaccoonQuotaError,
  isRaccoonSessionDeadError,
  prepareRaccoonBody,
  raccoonChatHeaders,
  raccoonHeaders,
  raccoonProvider,
} from '../src/providers/raccoon.ts'
import {
  codeartsProvider,
  isCodeArtsParamErrorMessage,
  isCodeArtsWafBlockMessage,
  prepareCodeArtsChatBody,
} from '../src/providers/codearts.ts'
import {
  LOOMY_RETIRED_MODEL_IDS,
  isLoomyChatModel,
  resolveLoomyWireModel,
} from '../src/providers/loomy.ts'
import { canonicalKeyFor } from '../src/providers/canonical-models.ts'
import { ZCODE_APP_VERSION_FALLBACK } from '../src/providers/zcode.ts'
import { traeStreamErrorMessage, traeProvider } from '../src/providers/trae.ts'
import {
  LobsteraiProviderError,
  isLobsteraiAccountRestricted,
  lobsteraiProvider,
} from '../src/providers/lobsterai.ts'
import { ProviderError, type ProviderCredential } from '../src/providers/types.ts'
import { messagesToChatBody } from '../src/gateway/messages.ts'
import { scrubFingerprintText } from '../src/gateway/payload.ts'
import { isPrivateOrReservedHost } from '../src/upstream/media.ts'
import { isAllowedMediaProxyUrl } from '../src/gateway/media-router.ts'

async function withMockFetch<T>(mockFetch: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const prev = globalThis.fetch
  globalThis.fetch = mockFetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = prev
  }
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('requiresManual 每日去重：同日二次 cron 不重锤上游、不写 lastCheckinDay，次日恢复探测', async () => {
  const now = Date.now()
  const today = cstDay(now)
  const tomorrow = now + 86_400_000
  const cred: ProviderCredential = {
    provider: 'raccoon',
    uid: 'raccoon:rc_manual',
    nickname: 'manual-test',
    accessToken: 'fake-access-token',
    refreshToken: 'fake-refresh-token',
    expiresAt: now + 3_600_000,
    extras: { deviceId: 'dev-1', loginRewardClaimed: '1' },
  }

  const state = createAccountState({
    uid: cred.uid,
    nickname: cred.nickname,
    realm: 'cn',
    provider: 'raccoon',
  })
  state.lastCheckinDay = ''

  let checkinCalls = 0
  let manualNotifiedCalls = 0
  let noteCheckinDoneCalls = 0
  let noteSuccessCalls = 0

  const fakePool = {
    getCredential: async () => cred,
    putCredential: async () => {},
    noteCheckinDone: async () => {
      noteCheckinDoneCalls += 1
      state.lastCheckinDay = today
    },
    noteManualCheckinNotified: async (_uid: string, at: number) => {
      manualNotifiedCalls += 1
      state.lastManualCheckinDay = cstDay(at)
    },
    noteSuccess: async () => {
      noteSuccessCalls += 1
    },
    updateBalance: async () => {},
    clearHardIfRecovered: async () => {},
  }

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/office/v3/setting_info')) {
      checkinCalls += 1
      return jsonResp({
        code: 0,
        data: { daily_point_claim: { status: 'claimable', points: 300 } },
      })
    }
    return jsonResp({ code: 0, data: {} })
  }) as typeof fetch

  await withMockFetch(mockFetch, async () => {
    // 第一次触发：真正探测上游，返回 requiresManual → 记录 lastManualCheckinDay，但绝不记 lastCheckinDay / noteSuccess
    const s1 = await runScheduledProviderCheckins({} as never, now, [state], fakePool as never)
    assert.equal(s1.checked, 0)
    assert.equal(s1.skipped, 1)
    assert.equal(checkinCalls, 1)
    assert.equal(manualNotifiedCalls, 1)
    assert.equal(noteCheckinDoneCalls, 0)
    assert.equal(noteSuccessCalls, 0)
    assert.equal(state.lastCheckinDay, '')
    assert.equal(state.lastManualCheckinDay, today)

    // 同日第二次触发：取不跨北京午夜的时间点（防止 23:00-23:59 运行单测时误跨天）
    const sameDayNext = cstDay(now + 3_600_000) === today ? now + 3_600_000 : now + 1_000
    const s2 = await runScheduledProviderCheckins({} as never, sameDayNext, [state], fakePool as never)
    assert.equal(s2.checked, 0)
    assert.equal(s2.skipped, 1)
    assert.equal(checkinCalls, 1, '同日二次 cron 不得重复探测 requiresManual 账号')

    // 次日触发：重新探测
    const s3 = await runScheduledProviderCheckins({} as never, tomorrow, [state], fakePool as never)
    assert.equal(s3.skipped, 1)
    assert.equal(checkinCalls, 2, '次日应自动恢复探测')
    assert.equal(state.lastManualCheckinDay, cstDay(tomorrow))
  })

  // normalizeAccountState 兼容保留 lastManualCheckinDay
  const restored = normalizeAccountState({ ...state })
  assert.equal(restored?.lastManualCheckinDay, cstDay(tomorrow))
})

test('Raccoon v2.8.1 对齐：聊天头剥离 X-Client-Device-ID、Kimi-K3 采样约束、错误码与 0 分账单跳过', async () => {
  const cred: ProviderCredential = {
    provider: 'raccoon',
    uid: 'raccoon:u1',
    nickname: 'rc',
    accessToken: 'tok',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
    extras: { deviceId: 'dev-secret-1', loginRewardClaimed: '1' },
  }

  // 控制面带 X-Client-Device-ID，对话头必须剥离
  const ctrlHeaders = raccoonHeaders(cred)
  const chatHeaders = raccoonChatHeaders(cred)
  assert.equal(ctrlHeaders['X-Client-Device-ID'], 'dev-secret-1')
  assert.equal('X-Client-Device-ID' in chatHeaders, false)

  // Kimi-K3：仅修正显式传入的有限数字，未传不注入，其它模型不动
  const kimiCorrected = JSON.parse(
    prepareRaccoonBody(
      {
        messages: [{ role: 'user', content: 'hi' }],
        top_p: 0.7,
        presence_penalty: 0.4,
        frequency_penalty: -0.2,
      },
      'sn-kimi-k3-1-pro',
    ),
  ) as Record<string, unknown>
  assert.equal(kimiCorrected.top_p, 0.95)
  assert.equal(kimiCorrected.presence_penalty, 0)
  assert.equal(kimiCorrected.frequency_penalty, 0)

  const kimiMinimal = JSON.parse(
    prepareRaccoonBody({ messages: [{ role: 'user', content: 'hi' }] }, 'sn-kimi-k3-1-pro'),
  ) as Record<string, unknown>
  assert.equal('top_p' in kimiMinimal, false)
  assert.equal('presence_penalty' in kimiMinimal, false)
  assert.equal('frequency_penalty' in kimiMinimal, false)

  const otherModel = JSON.parse(
    prepareRaccoonBody({ messages: [{ role: 'user', content: 'hi' }], top_p: 0.7 }, 'sn-glm-5-4'),
  ) as Record<string, unknown>
  assert.equal(otherModel.top_p, 0.7)

  // 错误信号分类与 shouldRotate
  assert.equal(isRaccoonContentBlockedError('{"code":"100041","message":"common_sensitive_words"}'), true)
  assert.equal(isRaccoonContentBlockedError('code 1026 sensitive words'), true)
  assert.equal(isRaccoonContentBlockedError('order 1026 completed'), false)
  assert.equal(isRaccoonQuotaError('code=1000007 insufficient balance'), true)
  assert.equal(isRaccoonSessionDeadError('error code 200009'), true)

  assert.equal(raccoonProvider.shouldRotate?.(400, 'common_sensitive_words'), false)
  assert.equal(raccoonProvider.shouldRotate?.(500, 'code=1000007'), true)
  assert.equal(raccoonProvider.shouldRotate?.(500, 'error code 200009'), true)

  // 账单 points <= 0 不触发今日已入账假阳性
  const nowMs = Date.now()
  const mockBillsFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/office/v3/setting_info')) {
      return jsonResp({ code: 0, data: {} })
    }
    if (url.includes('/points/v2/bills')) {
      return jsonResp({
        code: 0,
        data: {
          items: [{ biz_type: 'daily_grant', points: 0, created_at: Math.floor(nowMs / 1000) }],
        },
      })
    }
    return jsonResp({ code: 0, data: {} })
  }) as typeof fetch
  const res = await withMockFetch(mockBillsFetch, () => raccoonProvider.checkin!(cred, new AbortController().signal))
  assert.equal(res.gained, 0)
  assert.equal(res.requiresManual, true)
})

test('CodeArts v2.8.1 对齐：CloudWAF / 参数错码不换号不冷却，top_p 非法前置 400', () => {
  assert.equal(
    isCodeArtsWafBlockMessage('{"error_code":"InferHub.MaaS.003002002.502","error_msg":"CloudWAF 访问被拦截"}'),
    true,
  )
  assert.equal(
    isCodeArtsWafBlockMessage('{"error_code":"InferHub.MaaS.003002002.502","error_msg":"backend timeout"}'),
    false,
  )
  assert.equal(isCodeArtsParamErrorMessage('InferHub.001001028 top_p cannot be zero'), true)
  assert.equal(isCodeArtsParamErrorMessage('InferHub.001001017 length over limit'), true)

  assert.equal(
    codeartsProvider.shouldRotate?.(403, '{"error_code":"InferHub.MaaS.003002002.502","error_msg":"CloudWAF 访问被拦截"}'),
    false,
  )
  assert.equal(
    codeartsProvider.shouldRotate?.(400, '{"error_code":"InferHub.001001028","error_msg":"top_p cannot be zero"}'),
    false,
  )

  for (const badTopP of [0, -0.5, 1.5, Number.NaN, '0.5']) {
    assert.throws(
      () => prepareCodeArtsChatBody('GLM-5.2', { messages: [{ role: 'user', content: 'hi' }], top_p: badTopP }),
      (err: unknown) => err instanceof ProviderError && err.httpStatus === 400 && err.retryable === false,
    )
  }
  const ok = prepareCodeArtsChatBody('GLM-5.2', { messages: [{ role: 'user', content: 'hi' }], top_p: 0.9 })
  assert.equal(ok.top_p, 0.9)
})

test('Loomy 1214 迁移、ZCode 4.2.1、TRAE 4011 与 LobsterAI 40302 + 续期 singleflight', async () => {
  // Loomy 1017 下线并迁至 1214
  assert.ok(LOOMY_RETIRED_MODEL_IDS.has('deepseek-v4.1-flash-1017'))
  assert.equal(isLoomyChatModel({ id: 'deepseek-v4.1-flash-1017', type: 'chat' }), false)
  assert.equal(resolveLoomyWireModel('deepseek-v4.1-flash'), 'deepseek-v4.1-flash-1214')
  assert.equal(canonicalKeyFor('loomy', 'deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash')?.key, 'deepseek-v4-1-flash')

  // ZCode 4.2.1
  assert.equal(ZCODE_APP_VERSION_FALLBACK, '4.2.1')

  // TRAE 4011
  assert.ok(traeStreamErrorMessage(4011, 'rate limit', 'test-model').includes('4011'))
  assert.equal(traeProvider.shouldRotate?.(200, '{"code":4011,"message":"too fast"}'), true)

  // LobsterAI 40302 账号受限
  assert.equal(isLobsteraiAccountRestricted(403, '{"code":40302,"data":{"accountAccess":{"restrictedUntil":"2099-01-01T00:00:00Z"}}}'), true)
  assert.equal(isLobsteraiAccountRestricted(403, '{"code":40100}'), false)
  assert.equal(lobsteraiProvider.shouldRotate?.(403, '{"code":40302}'), false)

  const cred: ProviderCredential = {
    provider: 'lobsterai',
    uid: 'lobsterai:lb-1',
    nickname: 'lb',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: Date.now() + 60_000,
    extras: { uuid: 'u-1', first_keyfrom: 'k1', latest_keyfrom: 'k2' },
  }

  // listModels 命中 40302 抛 LobsteraiProviderError
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/models')) {
      return jsonResp({ code: '40302', msg: 'restricted' }, 403)
    }
    return jsonResp({ latestVersion: '2026.9.4' })
  }) as typeof fetch, async () => {
    await assert.rejects(
      () => lobsteraiProvider.listModels(cred, new AbortController().signal),
      (err: unknown) => err instanceof LobsteraiProviderError && err.code === 'lobsterai_account_restricted',
    )
  })

  // refresh() 同 uid 并发 singleflight 仅触发 1 次上游刷新
  let refreshHits = 0
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/auth/refresh')) {
      refreshHits += 1
      await new Promise((r) => setTimeout(r, 30))
      return jsonResp({ access_token: 'new-access', refresh_token: 'new-refresh', user_id: 'lb-1', expires_in: 3600 })
    }
    return jsonResp({ latestVersion: '2026.9.4' })
  }) as typeof fetch, async () => {
    const [r1, r2] = await Promise.all([
      lobsteraiProvider.refresh!(cred, new AbortController().signal),
      lobsteraiProvider.refresh!(cred, new AbortController().signal),
    ])
    assert.equal(refreshHits, 1, '同 uid 并发 refresh 应合并为 1 次上游请求')
    assert.equal(r1.accessToken, 'new-access')
    assert.equal(r2.accessToken, 'new-access')
  })
})

test('/v1/messages 顶层 effort + thinking.type=adaptive 与 payload 裸 cch= 清洗', () => {
  const converted = messagesToChatBody({
    model: 'claude-sonnet-4',
    messages: [{ role: 'user', content: 'hi' }],
    effort: 'high',
    thinking: { type: 'adaptive' },
  })
  assert.deepEqual(converted.thinking, { type: 'enabled' })
  assert.equal(converted.reasoning_effort, 'high')

  const preferred = messagesToChatBody({
    model: 'claude-sonnet-4',
    messages: [{ role: 'user', content: 'hi' }],
    effort: 'low',
    output_config: { effort: 'xhigh' },
    thinking: { type: 'adaptive' },
  })
  assert.equal(preferred.reasoning_effort, 'xhigh', 'output_config.effort 应优先于顶层 effort')

  const cleaned = scrubFingerprintText('CCH=abcd1234; cc_version=1.2; cch=; Hello world')
  assert.equal(cleaned.includes('abcd1234'), false)
  assert.equal(/cch=/i.test(cleaned), false)
  assert.equal(cleaned.includes('Hello world'), true)
  // 边界防护：正文里无关的单词（如 approach=1 / cch=xyz 非 hex）不得被截断破坏
  const safe = scrubFingerprintText('approach=1 match=foo')
  assert.equal(safe, 'approach=1 match=foo')
})

test('红队回归：SSRF 拦截 NAT64/6to4/site-local、media proxy 禁 userinfo、LobsterAI 非 2xx 剥离压缩头', async () => {
  // SSRF IPv6 内嵌与保留段
  assert.equal(isPrivateOrReservedHost('[64:ff9b::127.0.0.1]'), true)
  assert.equal(isPrivateOrReservedHost('[2002:7f00:0001::]'), true)
  assert.equal(isPrivateOrReservedHost('[fec0::1]'), true)
  assert.equal(isPrivateOrReservedHost('[2606:2800:220:1:248:1893:25c8:1946]'), false)

  // media proxy 禁止 URL userinfo 欺骗
  assert.equal(isAllowedMediaProxyUrl('https://user:pass@foo.myqcloud.com/a.png'), false)
  assert.equal(isAllowedMediaProxyUrl('https://foo.myqcloud.com/a.png'), true)

  // LobsterAI 非 40302 的 403 响应重建时剥离 content-encoding / content-length
  const cred: ProviderCredential = {
    provider: 'lobsterai',
    uid: 'lobsterai:lb-2',
    nickname: 'lb',
    accessToken: 'tok',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3_600_000,
    extras: { uuid: 'u-2' },
  }
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/proxy/v1/chat/completions')) {
      return new Response('{"code":40301,"msg":"forbidden"}', {
        status: 403,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': '999',
        },
      })
    }
    return jsonResp({ latestVersion: '2026.9.4' })
  }) as typeof fetch, async () => {
    const res = await lobsteraiProvider.chat(cred, {
      model: 'deepseek-flash',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      signal: new AbortController().signal,
    })
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('content-encoding'), null)
    assert.equal(res.headers.get('content-length'), null)
    assert.ok((await res.text()).includes('40301'))
  })
})
