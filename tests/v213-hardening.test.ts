import test from 'node:test'
import assert from 'node:assert/strict'
import { executeMediaWithFailover } from '../src/gateway/media-router.js'
import { useMakeupCard } from '../src/upstream/travel.js'
import { refreshCredential } from '../src/upstream/auth.js'
import { isGatewayAuthRejection, UpstreamError } from '../src/upstream/client.js'
import type { Env } from '../src/env.js'

async function withMockFetch(impl: typeof fetch, fn: () => Promise<void>): Promise<void> {
  const prev = globalThis.fetch
  globalThis.fetch = impl
  try {
    await fn()
  } finally {
    globalThis.fetch = prev
  }
}

test('v2.1.3：TTS 限流（rate_limited）仅触发 hunyuan-tts-2.5 局部模型冷却，不拖垮整号聊天池且选号自动跳过', async () => {
  const penalties: Array<Record<string, unknown>> = []
  const now = Date.now()
  const fakePool = {
    async listAccounts() {
      return [
        {
          uid: 'u1',
          provider: 'buddy',
          disabled: false,
          until: 0,
          breakerUntil: 0,
          degradeUntil: 0,
          restrictedUntil: 0,
          credits: 1000,
          modelCooldowns: [],
        },
        {
          uid: 'u2',
          provider: 'buddy',
          disabled: false,
          until: 0,
          breakerUntil: 0,
          degradeUntil: 0,
          restrictedUntil: 0,
          credits: 1000,
          modelCooldowns: [{ model: 'hunyuan-tts-2.5', until: now + 60_000 }],
        },
        {
          uid: 'u3',
          provider: 'buddy',
          disabled: false,
          until: 0,
          breakerUntil: 0,
          degradeUntil: 0,
          restrictedUntil: 0,
          credits: 1000,
          modelCooldowns: [],
        },
      ]
    },
    async getCredential(uid: string) {
      return { provider: 'buddy', uid, accessToken: `tok-${uid}`, refreshToken: '', expiresAt: 0, nickname: uid, extras: {} }
    },
    async applyFailure(input: Record<string, unknown>) {
      penalties.push(input)
    },
    async noteSuccess() {},
  }
  const fakeEnv = {
    ACCOUNT_POOL: {
      idFromName: () => 'cn',
      get: () => fakePool,
    },
  } as unknown as Env

  const attempted: string[] = []
  const out = await executeMediaWithFailover(
    fakeEnv,
    [{ realm: 'cn', providerId: 'buddy' }],
    async (acc) => {
      attempted.push(acc.uid)
      if (acc.uid === 'u1') {
        throw new UpstreamError({
          kind: 'rate_limited',
          httpStatus: 429,
          message: '/v2/audio/speech 失败（rate_limited）：acquire quota failed',
          detail: 'acquire quota failed',
        })
      }
      return 'ok'
    },
    { now, modelForStats: 'hunyuan-tts-2.5' },
  )

  assert.equal(out.value, 'ok')
  // u2 正处于 hunyuan-tts-2.5 局部冷却期，必须被跳过，u1 撞限流后直接接力到 u3
  assert.deepEqual(attempted, ['u1', 'u3'])
  assert.equal(penalties.length, 1)
  assert.equal(penalties[0]?.uid, 'u1')
  assert.equal(penalties[0]?.kind, 'model', '语音限流必须走模型局部冷却，绝不能写入整号 soft 冷却')
  assert.equal(penalties[0]?.model, 'hunyuan-tts-2.5')
  assert.equal(penalties[0]?.cause, 'rate_limited')
})

test('v2.1.3：Buddy 断签补登接口请求体同时携带 target_date 与 date，避免 invalid target_date format', async () => {
  let capturedBody: Record<string, unknown> = {}
  const fakeEnv = {
    UPSTREAM_WEB_BASE: 'https://www.workbuddy.cn',
    UPSTREAM_BILLING_BASE: 'https://www.codebuddy.cn',
    UPSTREAM_CHAT_BASE: 'https://copilot.tencent.com',
  } as unknown as Env

  await withMockFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return new Response(JSON.stringify({ code: 0, msg: 'ok', data: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch, async () => {
    const res = await useMakeupCard({ uid: 'u-1', accessToken: 'tok-1' }, fakeEnv, '2026-12-12')
    assert.equal(res.used, true)
    assert.equal(capturedBody.target_date, '2026-12-12')
    assert.equal(capturedBody.date, '2026-12-12')
    assert.ok(typeof capturedBody.client_token === 'string' && capturedBody.client_token.length > 0)
  })
})

test('v2.1.3：Token 刷新遇边缘网关裸 HTML 401 不误杀为 refreshToken 吊销终态', async () => {
  const html401 = '<!DOCTYPE html><html><head><title>401 Authorization Required</title></head><body><h1>401</h1></body></html>'
  assert.equal(isGatewayAuthRejection(401, html401), true)
  assert.equal(isGatewayAuthRejection(401, '{"error":"invalid_grant"}'), false)

  await withMockFetch((async () => {
    return new Response(html401, { status: 401, headers: { 'content-type': 'text/html' } })
  }) as unknown as typeof fetch, async () => {
    let caught: unknown
    try {
      await refreshCredential({
        uid: 'u-1',
        accessToken: 'at-1',
        refreshToken: 'rt-1',
        enterpriseId: '',
        chatBase: 'https://copilot.tencent.com',
        realm: 'cn',
      })
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof UpstreamError)
    assert.equal(caught.kind, 'waf_blocked', '裸 HTML 401 必须判为临时 waf_blocked 而不是 auth_error')
    assert.ok(!caught.message.includes('refreshToken 已失效'))
  })
})
