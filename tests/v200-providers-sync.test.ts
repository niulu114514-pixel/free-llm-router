/**
 * v2.0.0 既有供应商上游实证同步升级单测（全部走 mock fetch，零真实网络请求）。
 *
 * 覆盖 12 个供应商与核心归一化模块的实证升级点：
 * raccoon / zcode / qoder / codearts / trae / minimax / modelscope /
 * meoo / cline / opencode / loomy / canonical-models。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  RACCOON_API_BASE,
  RACCOON_CLIENT_CHANNEL,
  RACCOON_CLIENT_NAME,
  RACCOON_CLIENT_PLATFORM,
  RACCOON_CLIENT_VERSION,
  RACCOON_IAM_PREFIX,
  RACCOON_QR_APPNAME,
  RACCOON_REFRESH_MAX_LEAD_MS,
  RACCOON_REFRESH_MIN_LEAD_MS,
  computeRaccoonRefreshLeadMs,
  encodeRaccoonTitleHeader,
  enrichRaccoonCredential,
  ensureRaccoonIamConfirm,
  fetchLoginRewardStatus,
  isRaccoonSessionCapped,
  parseRaccoonCatalog,
  parseRaccoonMaxTokensRange,
  pollRaccoonQrLogin,
  prepareRaccoonBody,
  raccoonHeaders,
  raccoonProvider,
  refreshRaccoonCredential,
  resetRaccoonIamConfirmCacheForTest,
  shouldRefreshRaccoonCredential,
  startRaccoonQrLogin,
} from '../src/providers/raccoon.ts'

import {
  OFFICIAL_CLI_PREFIX,
  OFFICIAL_STABLE_SECTIONS,
  ZCODE_APP_VERSION_FALLBACK,
  ZCODE_FALLBACK_MODELS,
  buildZcodeHeaders,
  buildZcodeInferPayload,
  buildZcodeSystemBlocks,
  classifyZcodeError,
  isAllowedZcodeCdnUrl,
  isZcodeSuspended,
  normalizeZcodeSemver,
  resolveZcodeAppVersion,
  resolveZcodeWireModel,
  zcodeProvider,
} from '../src/providers/zcode.ts'

import {
  DEFAULT_COSY_MACHINE_OS,
  DEFAULT_COSY_VERSION,
  buildQoderHistory,
  buildQoderProduct,
  fetchQoderModelCatalog,
  isQoderAppSceneModel,
  parseQoderModelCatalog,
  qoderProvider,
  resetQoderCatalogCache,
  resolveQoderInferMetadata,
  sanitizeQoderSystemPrompt,
} from '../src/providers/qoder.ts'

import {
  CODEARTS_DPOP_IAT_SKEW_SECONDS,
  CODEARTS_MAX_IMAGE_BASE64_BYTES,
  CODEARTS_USER_AGENT,
  FALLBACK_MODELS as CODEARTS_FALLBACK_MODELS,
  classifyCodeArtsError,
  codeartsProvider,
  normalizeModelId as normalizeCodeArtsModelId,
  prepareCodeArtsChatBody,
  resetCodeArtsModelCacheForTest,
  resetCodeArtsRetryDelayMsForTest,
  resolveCodeArtsContextWindow,
  setCodeArtsRetryDelayMsForTest,
  signDpopJws,
} from '../src/providers/codearts.ts'

import {
  TRAE_CHANNELS,
  parseBatchModelList,
  transformToSOLOBody,
} from '../src/providers/trae.ts'

import {
  MINIMAX_CREDIT_DETAILS_PAGE_SIZE,
  MINIMAX_DESKTOP_USER_AGENT,
  MINIMAX_SIGN_SALT,
  minimaxProvider,
} from '../src/providers/minimax.ts'
import { md5Hex } from '../src/providers/md5.ts'

import {
  MODELSCOPE_BASE_URL,
  MODELSCOPE_INTL_BASE_URL,
  MODELSCOPE_RETIRED_MODEL_IDS,
  buildModelscopeChatPayload,
  modelscopeProvider,
  resolveModelscopeBaseUrl,
} from '../src/providers/modelscope.ts'

import {
  MEOO_ENTITLEMENT_INIT_URL,
  MEOO_MODELS,
  MEOO_POINTS_URL,
  meooProvider,
} from '../src/providers/meoo.ts'

import { CLINE_FALLBACK_MODELS } from '../src/providers/cline.ts'

import {
  OPENCODE,
  OPENCODE_FALLBACK_MODELS,
  opencodeHeaders,
} from '../src/providers/opencode.ts'

import {
  LOOMY_RETIRED_MODEL_IDS,
  isLoomyChatModel,
  parseLoomyModels,
  prepareLoomyBody,
  resolveLoomyWireModel,
} from '../src/providers/loomy.ts'

import {
  CANONICAL_NAMES,
  aggregateAliasForBareModel,
  canonicalDisplayName,
  canonicalKeyFor,
} from '../src/providers/canonical-models.ts'

import { ProviderError } from '../src/providers/types.ts'

/** 构造测试用无签名 JWT（仅用于解析 payload 字段，不作为真实安全凭据）。 */
function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const toB64Url = (obj: unknown): string =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  return `${toB64Url({ alg: 'HS256', typ: 'JWT' })}.${toB64Url(payload)}.test-sig`
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function withMockFetch<T>(
  impl: typeof fetch,
  run: () => Promise<T>,
): Promise<T> {
  const prev = globalThis.fetch
  globalThis.fetch = impl
  try {
    return await run()
  } finally {
    globalThis.fetch = prev
  }
}

// ─────────────────── 0. 纯 Web Standard API 红线检验 ───────────────────

test('红线校验：本次升级的 12 个供应商源码零 node:* 导入且零 Buffer 使用', () => {
  const files = [
    'src/providers/raccoon.ts',
    'src/providers/zcode.ts',
    'src/providers/qoder.ts',
    'src/providers/codearts.ts',
    'src/providers/trae.ts',
    'src/providers/minimax.ts',
    'src/providers/modelscope.ts',
    'src/providers/meoo.ts',
    'src/providers/cline.ts',
    'src/providers/opencode.ts',
    'src/providers/loomy.ts',
    'src/providers/canonical-models.ts',
  ]
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
    assert.ok(!/from\s+['"]node:/.test(codeOnly), `${file} 禁止导入 node:* 模块`)
    assert.ok(!/\bBuffer\./.test(codeOnly), `${file} 禁止使用 Node Buffer`)
  }
})

// ─────────────────── 1. Raccoon 升级验证 ───────────────────

test('raccoon：升级桌面客户端头为 v1.3.0 + desktop-windows-x64 + @raccoon/office-desktop + official', () => {
  assert.equal(RACCOON_CLIENT_PLATFORM, 'desktop-windows-x64')
  assert.equal(RACCOON_CLIENT_VERSION, 'v1.3.0')
  assert.equal(RACCOON_CLIENT_NAME, '@raccoon/office-desktop')
  assert.equal(RACCOON_CLIENT_CHANNEL, 'official')

  const headers = raccoonHeaders({ accessToken: 'tok-1', extras: { orgCode: 'org-1', deviceId: 'dev-1' } })
  assert.equal(headers['X-Client-Platform'], 'desktop-windows-x64')
  assert.equal(headers['X-Client-Version'], 'v1.3.0')
  assert.equal(headers['X-Client-Name'], '@raccoon/office-desktop')
  assert.equal(headers['X-Client-Channel'], 'official')
  assert.equal(headers['X-Client-OS-Version'], '10.0.26100')
  assert.ok(headers['User-Agent']?.includes('Raccoon/1.3.0'))
  assert.ok(!headers['User-Agent']?.toLowerCase().includes('undici'))
  assert.equal(headers['X-Client-Device-ID'], 'dev-1')
})

test('raccoon：ensureRaccoonIamConfirm 仅对 iss 以 /iam 结尾的 JWT 触发且幂等缓存', async () => {
  resetRaccoonIamConfirmCacheForTest()
  const ac = new AbortController()
  const calls: Array<{ url: string; body: string }> = []
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body ?? '') })
    return jsonResponse({ code: 0, data: {} })
  }) as unknown as typeof fetch

  // ① 普通签发 JWT → 直接跳过不发请求
  const normalJwt = makeUnsignedJwt({ sub: 'u1', iss: 'https://xiaohuanxiong.com/auth', exp: 2_000_000_000 })
  const r0 = await ensureRaccoonIamConfirm({ accessToken: normalJwt, extras: {} }, ac.signal, { fetcher: mockFetch })
  assert.equal(r0.skipped, true)
  assert.equal(calls.length, 0)

  // ② iss 以 /iam 结尾 → 首次调用 POST /api/web/auth/v1/iam/confirm，二次命中幂等缓存
  const iamJwt = makeUnsignedJwt({ sub: 'u2', iss: 'https://xiaohuanxiong.com/iam', exp: 2_000_000_000 })
  const r1 = await ensureRaccoonIamConfirm({ accessToken: iamJwt, extras: {} }, ac.signal, { fetcher: mockFetch })
  assert.equal(r1.confirmed, true)
  assert.equal(r1.requested, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, `${RACCOON_API_BASE}/api/web/auth/v1/iam/confirm`)
  assert.equal(calls[0]?.body, '{}')

  const r2 = await ensureRaccoonIamConfirm({ accessToken: iamJwt, extras: {} }, ac.signal, { fetcher: mockFetch })
  assert.equal(r2.confirmed, true)
  assert.equal(r2.cached, true)
  assert.equal(calls.length, 1, '同一 token 二次确认必须幂等缓存不再发请求')

  // ③ chat() 遇 200901 iam_confirm_required 自动强制确认并原地重发一次成功
  resetRaccoonIamConfirmCacheForTest()
  const normalCred = raccoonProvider.parseCredential({ access_token: normalJwt, user_id: '10009' })
  const chatFlow: string[] = []
  let chatCalls = 0
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    chatFlow.push(url)
    if (url.endsWith('/iam/confirm')) {
      return jsonResponse({ code: 0, data: {} })
    }
    chatCalls += 1
    if (chatCalls === 1) {
      return jsonResponse({ code: 200901, message: 'iam_confirm_required' }, 403)
    }
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch, async () => {
    const res = await raccoonProvider.chat(normalCred, {
      model: 'sn-deepseek-v4-1-flash-1017',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      signal: ac.signal,
    })
    assert.equal(res.status, 200)
    assert.equal(chatCalls, 2)
    assert.ok(chatFlow.some((u) => u.endsWith('/api/web/auth/v1/iam/confirm')))
  })
})

test('raccoon：打通每日 300 积分签到（setting_info + points/v2/bills?type=income）', async () => {
  resetRaccoonIamConfirmCacheForTest()
  assert.equal(raccoonProvider.capabilities.checkin, true)
  assert.equal(typeof raccoonProvider.checkin, 'function')

  const jwt = makeUnsignedJwt({ sub: 'u-checkin', iss: 'https://xiaohuanxiong.com/auth', exp: 2_000_000_000 })
  const cred = raccoonProvider.parseCredential({ access_token: jwt, user_id: '10086', phone: '13800138000' })
  const seenUrls: string[] = []
  let settingHeaders: Record<string, string> = {}

  await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    seenUrls.push(url)
    if (url.includes('/api/web/office/v3/setting_info')) {
      settingHeaders = Object.fromEntries(new Headers(init?.headers).entries())
      return jsonResponse({ code: 0, data: { daily_points: 300 } })
    }
    if (url.includes('/api/web/points/v2/bills')) {
      return jsonResponse({
        code: 0,
        data: {
          items: [
            { biz_type: 'daily_grant', event_name: '每日积分', points: 300, created_at: Date.now() },
            { biz_type: 'reward_grant', event_name: '桌面端登录奖励', points: 3000 },
          ],
        },
      })
    }
    return jsonResponse({ code: 0, data: {} })
  }) as unknown as typeof fetch, async () => {
    const res = await raccoonProvider.checkin!(cred, new AbortController().signal)
    assert.equal(res.alreadyDone, false)
    assert.equal(res.gained, 300)
    assert.ok(seenUrls.some((u) => u.endsWith('/api/web/office/v3/setting_info')))
    assert.ok(seenUrls.some((u) => u.includes('/api/web/points/v2/bills?type=income')))
    assert.equal(settingHeaders['x-client-platform'], 'desktop-windows-x64')
    assert.equal(settingHeaders['x-client-version'], 'v1.3.0')

    const rewardStatus = await fetchLoginRewardStatus(cred, new AbortController().signal)
    assert.equal(rewardStatus.claimed, true)
    assert.equal(rewardStatus.points, 3000)
  })
})

test('raccoon：自动补领一次性桌面端 +3000 登录奖励且 daily_point_claim=claimable 不虚报 +300', async () => {
  resetRaccoonIamConfirmCacheForTest()
  const jwt = makeUnsignedJwt({ sub: 'u-grant-3000', iss: 'https://xiaohuanxiong.com/auth', exp: 2_000_000_000 })
  const cred = raccoonProvider.parseCredential({
    access_token: jwt,
    user_id: '8359829',
    office_identity: 'personal',
  })

  let grantCalls = 0
  let grantOrgHeader = ''
  let claimStatus = 'claimable'

  await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/web/desktop/v1/login/points/grant')) {
      grantCalls += 1
      grantOrgHeader = new Headers(init?.headers).get('x-org-code') ?? ''
      return jsonResponse({
        code: 0,
        data: {
          granted: grantCalls === 1,
          popup: grantCalls === 1 ? { points: 3000 } : undefined,
        },
      })
    }
    if (url.includes('/api/web/office/v3/setting_info')) {
      return jsonResponse({
        code: 0,
        data: {
          daily_point_claim: {
            enabled: true,
            status: claimStatus,
            points: 300,
            business_date_timestamp: Date.now(),
          },
        },
      })
    }
    return jsonResponse({ code: 0, data: {} })
  }) as unknown as typeof fetch, async () => {
    // 1. 首次签到：成功领到桌面端 +3000，且识别出每日 300 待官网滑块领取（绝不虚报 3300）
    const first = await raccoonProvider.checkin!(cred, new AbortController().signal)
    assert.equal(grantCalls, 1)
    assert.equal(grantOrgHeader, '', '个人账号不得发送 X-Org-Code: personal')
    assert.equal(cred.extras['loginRewardClaimed'], 'true')
    assert.equal(first.alreadyDone, false)
    assert.equal(first.gained, 3000)
    assert.ok(first.detail.includes('3000'))
    assert.ok(first.detail.includes('滑块'))

    // 2. 再次签到：已打标不再重打 login/points/grant，且 claimable 时如实返回 gained=0（零假阳性）
    const second = await raccoonProvider.checkin!(cred, new AbortController().signal)
    assert.equal(grantCalls, 1, '已打标 loginRewardClaimed 后不得重复调用写端点')
    assert.equal(second.alreadyDone, false)
    assert.equal(second.gained, 0)
    assert.ok(second.detail.includes('滑块'))

    // 3. 用户在官网手动过滑块领完后（status=claimed）：如实返回 alreadyDone=true, gained=0
    claimStatus = 'claimed'
    const third = await raccoonProvider.checkin!(cred, new AbortController().signal)
    assert.equal(third.alreadyDone, true)
    assert.equal(third.gained, 0)
    assert.ok(third.detail.includes('已领取'))
  })
})

test('raccoon：chat() 完整携带 v1.3.0 box-agent 防风控头族并在命中 200109 时抛出结构化隔离错误', async () => {
  resetRaccoonIamConfirmCacheForTest()
  const jwt = makeUnsignedJwt({ sub: 'u-risk-200109', iss: 'https://xiaohuanxiong.com/auth', exp: 2_000_000_000 })
  const cred = raccoonProvider.parseCredential({ access_token: jwt, user_id: '8359829', office_identity: 'personal' })
  let capturedHeaders: Record<string, string> = {}

  await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/web/llm/v2/chat/completions')) {
      capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries())
      return new Response(
        JSON.stringify({
          code: 200109,
          message: '检测到异常调用或非官方客户端访问，账号已临时限制使用，限制将在几小时后自动解除',
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      )
    }
    return jsonResponse({ code: 0, data: {} })
  }) as unknown as typeof fetch, async () => {
    let caught: unknown = null
    try {
      await raccoonProvider.chat(cred, {
        model: 'sn-glm-5-3',
        body: { model: 'sn-glm-5-3', messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
    } catch (err) {
      caught = err
    }
    assert.equal(capturedHeaders['user-agent'], 'AsyncOpenAI/Python 2.8.0')
    assert.equal(capturedHeaders['x-stainless-lang'], 'python')
    assert.equal(capturedHeaders['x-stainless-package-version'], '2.8.0')
    assert.equal(capturedHeaders['x-stainless-os'], 'Windows')
    assert.equal(capturedHeaders['x-stainless-arch'], 'x64')
    assert.equal(capturedHeaders['x-stainless-runtime'], 'CPython')
    assert.equal(capturedHeaders['x-stainless-runtime-version'], '3.12.13')
    assert.equal(capturedHeaders['x-client-version'], 'v1.3.0')
    assert.equal(capturedHeaders['x-client-os-version'], '10.0.26100')
    assert.equal(capturedHeaders['x-org-code'], '')
    assert.ok(caught instanceof Error)
    assert.equal((caught as { code?: string }).code, 'raccoon_risk_restricted')
    assert.equal((caught as { httpStatus?: number }).httpStatus, 429)
  })
})

test('raccoon：续期判据 20% 夹逼 [30min, 7d] 与 session_capped (<300s) 防风暴', async () => {
  const nowSec = Math.floor(Date.now() / 1000)

  // 30 天（720h）生命周期 → 20% = 6 天（落在 [30min, 7d] 内）
  const token30d = makeUnsignedJwt({ iat: nowSec, exp: nowSec + 30 * 86400 })
  assert.equal(computeRaccoonRefreshLeadMs(token30d), 6 * 86400 * 1000)

  // 1 小时短票 → 20% = 12min → 夹逼到下限 30min
  const token1h = makeUnsignedJwt({ iat: nowSec, exp: nowSec + 3600 })
  assert.equal(computeRaccoonRefreshLeadMs(token1h), RACCOON_REFRESH_MIN_LEAD_MS)

  // 60 天超长票 → 20% = 12d → 夹逼到上限 7d
  const token60d = makeUnsignedJwt({ iat: nowSec, exp: nowSec + 60 * 86400 })
  assert.equal(computeRaccoonRefreshLeadMs(token60d), RACCOON_REFRESH_MAX_LEAD_MS)

  // 刷新后新票剩余 < 300s ⇒ 标记 session_capped 避免无限续期风暴
  const cappedJwt = makeUnsignedJwt({ iat: nowSec, exp: nowSec + 120 })
  assert.equal(isRaccoonSessionCapped(cappedJwt, nowSec * 1000), true)

  const cred = raccoonProvider.parseCredential({
    access_token: token30d,
    refresh_token: 'rt-1',
    user_id: '20001',
  })

  await withMockFetch((async () => jsonResponse({
    code: 0,
    data: { access_token: cappedJwt, refresh_token: 'rt-2' },
  })) as unknown as typeof fetch, async () => {
    const refreshed = await refreshRaccoonCredential(cred, new AbortController().signal)
    assert.equal(refreshed.extras['session_capped'], 'true')
    assert.equal(shouldRefreshRaccoonCredential(refreshed), false, '已标记 session_capped 不应再次触发自动续期')
  })
})

test('raccoon：请求体归一化、X-RACCOON-Title 编码、max_tokens 夹紧重发与目录解析', async () => {
  resetRaccoonIamConfirmCacheForTest()

  // ① title 移出 body + 安全编码 + 思考模型剥离 temperature + 扁平 tools/tool_choice 归一
  const encodedTitle = encodeRaccoonTitleHeader('中文标题\r\nInject: bad')
  assert.ok(!encodedTitle.includes('\r') && !encodedTitle.includes('\n'))
  assert.ok(/^[\x20-\x7e]+$/.test(encodedTitle), '中文标题必须安全编码为纯 ASCII Header 值')

  const preparedThinking = JSON.parse(prepareRaccoonBody({
    title: '对话标题',
    temperature: 0.7,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', name: 'get_weather', description: '查天气', parameters: { type: 'object' } }],
    tool_choice: { type: 'function', name: 'get_weather' },
  }, 'sn-deepseek-v4-1-flash-1017')) as Record<string, unknown>
  assert.equal('title' in preparedThinking, false, 'title 必须移出请求体')
  assert.equal('temperature' in preparedThinking, false, '思考模型必须剥离 temperature')
  assert.deepEqual(preparedThinking.tools, [{
    type: 'function',
    function: { name: 'get_weather', description: '查天气', parameters: { type: 'object' } },
  }])
  assert.deepEqual(preparedThinking.tool_choice, { type: 'function', function: { name: 'get_weather' } })

  // ② 无 tools 时必须删除 tool_choice；显式关闭思考时保留 temperature
  const preparedNoTools = JSON.parse(prepareRaccoonBody({
    temperature: 0.5,
    reasoning_effort: 'disabled',
    tool_choice: 'auto',
    messages: [{ role: 'user', content: 'hi' }],
  }, 'sn-deepseek-v4-1-flash-1017')) as Record<string, unknown>
  assert.equal('tool_choice' in preparedNoTools, false, '无 tools 时必须删除 tool_choice')
  assert.equal(preparedNoTools.temperature, 0.5, '显式关闭思考时应保留 temperature')

  // ③ max_tokens 范围错正则提取与自动夹紧重发一次
  assert.deepEqual(parseRaccoonMaxTokensRange('invalid param: max_tokens must be in [1, 8192]'), [1, 8192])
  assert.deepEqual(parseRaccoonMaxTokensRange('max_tokens must be between 16 and 4096'), [16, 4096])

  const jwt = makeUnsignedJwt({ sub: 'u-chat', iss: 'https://xiaohuanxiong.com/auth', exp: 2_000_000_000 })
  const cred = raccoonProvider.parseCredential({ access_token: jwt, user_id: '30001' })
  const sentBodies: Array<Record<string, unknown>> = []
  let capturedTitleHeader: string | null = null

  await withMockFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    capturedTitleHeader = h.get('x-raccoon-title')
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    sentBodies.push(parsed)
    if (sentBodies.length === 1) {
      return jsonResponse({ error: { message: 'max_tokens must be in [1, 8192]' } }, 400)
    }
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch, async () => {
    const res = await raccoonProvider.chat(cred, {
      model: 'sn-deepseek-v4-1-flash-1017',
      body: { title: '测试会话', max_tokens: 65536, messages: [{ role: 'user', content: 'hello' }] },
      signal: new AbortController().signal,
    })
    assert.equal(res.status, 200)
    assert.equal(sentBodies.length, 2, '遇 max_tokens 范围错应自动夹紧重发一次')
    assert.equal(sentBodies[1]?.max_tokens, 8192)
    assert.equal(capturedTitleHeader, encodeRaccoonTitleHeader('测试会话'))
  })

  // ④ 目录解析优先 display_description 并提取 default_model
  const catalog = parseRaccoonCatalog({
    code: 0,
    data: {
      categories: [{
        type: 'chat',
        default_model: 'sn-deepseek-v4-1-flash-1017',
        models: [{
          name: 'sn-deepseek-v4-1-flash-1017',
          description: 'Old Desc',
          display_description: 'DeepSeek V4.1 Flash 新版',
          billing_effective_multiplier: 0.5,
          billing_multiplier: 1,
          params: { context_window: 131072, max_tokens: 16384 },
        }],
      }],
    },
  })
  assert.equal(catalog.defaultModel, 'sn-deepseek-v4-1-flash-1017')
  assert.ok(catalog.models[0]?.name.includes('DeepSeek V4.1 Flash 新版'))
})

// ─────────────────── 2. ZCode 升级验证 ───────────────────

test('zcode：默认版本 4.2.1 严格三段 semver、4.2.1 身份块（35 字符前缀 + 2 块结构）、GLM-5.4 映射与 SSRF 防护', async () => {
  assert.equal(ZCODE_APP_VERSION_FALLBACK, '4.2.1')
  assert.equal(normalizeZcodeSemver('4.2.1.9876'), '4.2.1', '四段 PE 版本必须截断为三段 semver')
  assert.equal(resolveZcodeAppVersion('3.14.3'), '4.2.1', '旧版凭据必须升至 max(凭据版本, 4.2.1)')
  assert.equal(resolveZcodeAppVersion('4.3.0.12'), '4.3.0')

  // 4.2.1 身份块：35 字符 CLI 前缀 + 精确 1 段 stable + 严格 2 块
  assert.equal(OFFICIAL_CLI_PREFIX.length, 35)
  assert.equal(OFFICIAL_CLI_PREFIX, 'You are ZCode, an interactive agent')
  assert.equal(OFFICIAL_STABLE_SECTIONS.length, 1)
  const stableText = OFFICIAL_STABLE_SECTIONS[0]!
  assert.ok(stableText.startsWith('\nYou are an agent working with the user'))
  assert.ok(stableText.includes('# Harness'))
  const systemBlocks = buildZcodeSystemBlocks('caller prompt', { cwd: '/workspace' })
  assert.equal(systemBlocks.length, 2)
  assert.equal(systemBlocks[0]!.text, OFFICIAL_CLI_PREFIX)
  assert.ok(systemBlocks[1]!.text.includes(stableText))
  assert.ok(systemBlocks[1]!.text.includes('caller prompt'))
  assert.deepEqual(systemBlocks[1]!.cache_control, { type: 'ephemeral' })

  // 兜底目录含 GLM-5.4（512K / 128K / 视觉 / low|high|max）
  const glm54 = ZCODE_FALLBACK_MODELS.find((m) => m.id === 'GLM-5.4')
  assert.ok(glm54 !== undefined)
  assert.equal(glm54.contextWindow, 512_000)
  assert.equal(glm54.maxTokens, 128_000)
  assert.equal(glm54.supportsImage, true)
  assert.deepEqual(glm54.reasoningLevels, ['low', 'high', 'max'])

  // GLM-5.3 → GLM-5.4 兼容映射，不影响 GLM-5.3-Flash
  assert.equal(resolveZcodeWireModel('GLM-5.3'), 'GLM-5.4')
  assert.equal(resolveZcodeWireModel('glm-5.3'), 'GLM-5.4')
  assert.equal(resolveZcodeWireModel('GLM-5.3-Flash'), 'GLM-5.3-Flash')

  const jwt = makeUnsignedJwt({ user_id: 'zc-u1' })
  const cred = zcodeProvider.parseCredential({ zcode_jwt: jwt, app_version: '3.17.1.99', device_mid: 'mid-1' })
  assert.equal(cred.extras['appVersion'], '3.17.1')
  const hdrs = buildZcodeHeaders(cred)
  assert.equal(hdrs['X-ZCode-App-Version'], '4.2.1')

  const infer = buildZcodeInferPayload(cred, 'GLM-5.3', {
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'high',
  })
  assert.equal(infer.body.model, 'GLM-5.4')
  assert.deepEqual(infer.body.output_config, { effort: 'high' })

  // SSRF URL 白名单校验
  assert.equal(isAllowedZcodeCdnUrl('https://cdn.z.ai/config/models.json'), true)
  assert.equal(isAllowedZcodeCdnUrl('https://static.assets.z.ai/a.json'), true)
  assert.equal(isAllowedZcodeCdnUrl('http://cdn.z.ai/a.json'), false)
  assert.equal(isAllowedZcodeCdnUrl('https://evil-z.ai/a.json'), false)
  assert.equal(isAllowedZcodeCdnUrl('https://z.ai.evil.com/a.json'), false)
  assert.equal(isAllowedZcodeCdnUrl('https://127.0.0.1/a.json'), false)

  // CDN JSON 拉取（合法 URL 会拉取，非法 URL 绝不发请求）
  const fetchedUrls: string[] = []
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    fetchedUrls.push(url)
    if (url.includes('/api/v1/client/configs')) {
      return jsonResponse({
        data: {
          configs: {
            builtin_provider_config_json: 'https://cdn.z.ai/v4/builtin.json',
          },
        },
      })
    }
    return jsonResponse({
      builtinModels: {
        '0': {
          modelId: 'GLM-5.4',
          name: 'GLM-5.4',
          contextWindow: 512000,
          maxCompletionTokens: 128000,
          capabilities: { vision: true },
          reasoning: { levels: { low: {}, max: {}, high: {} }, defaultLevel: 'max' },
        },
      },
    })
  }) as unknown as typeof fetch, async () => {
    const models = await zcodeProvider.listModels(cred, new AbortController().signal)
    assert.ok(fetchedUrls[0]?.includes('app_version=4.2.1'))
    assert.ok(fetchedUrls.includes('https://cdn.z.ai/v4/builtin.json'))
    assert.equal(models[0]?.id, 'GLM-5.4')
    assert.equal(models[0]?.contextWindow, 512_000)
    assert.equal(models[0]?.supportsImage, true)
  })

  // 非白名单 CDN URL 绝不被 fetch
  const blockedUrls: string[] = []
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    blockedUrls.push(url)
    return jsonResponse({
      data: {
        configs: { builtin_provider_config_json: 'https://169.254.169.254/latest/meta-data' },
      },
    })
  }) as unknown as typeof fetch, async () => {
    await zcodeProvider.listModels(cred, new AbortController().signal)
    assert.equal(blockedUrls.length, 1, '非 https://*.z.ai 域名绝不能发起二次 fetch')
  })
})

test('zcode：3012 suspended 明确归类不重试，且零额度桶不再构造 0/0 假包', async () => {
  const errBody = JSON.stringify({ code: 3012, msg: 'account suspended due to unusual activity' })
  assert.equal(isZcodeSuspended(errBody), true)
  const classified = classifyZcodeError(405, errBody)
  assert.equal(classified.category, 'suspended')
  assert.equal(classified.retryable, false)
  assert.equal(classified.shouldRotate, false)

  const jwt = makeUnsignedJwt({ user_id: 'zc-u2' })
  const cred = zcodeProvider.parseCredential({ zcode_jwt: jwt, device_mid: 'mid-2' })
  await withMockFetch((async () => jsonResponse({
    balances: [
      { show_name: '过期空桶', unit_type: 'token', total_units: 0, available_units: 0, remaining_units: 0 },
    ],
    plans: [],
  })) as unknown as typeof fetch, async () => {
    const bal = await zcodeProvider.balance!(cred, new AbortController().signal)
    assert.equal(bal.total, 0)
    assert.deepEqual(bal.packages, [], '零额度桶不应构造 0/0 假包')
  })
})

// ─────────────────── 3. Qoder 升级验证 ───────────────────

test('qoder：DEFAULT_COSY_VERSION=1.1.79、合并 chat+app 场景、HungerG 桌面身份隔离与 system 清洗', () => {
  assert.equal(DEFAULT_COSY_VERSION, '1.1.79')
  assert.equal(DEFAULT_COSY_MACHINE_OS, 'win32')

  // ① chat + app 场景合并去重，解锁 QoDuck 与 HungerG
  const parsed = parseQoderModelCatalog({
    chat: [
      { key: 'qfmodel', display_name: 'Qwen3.8-Flash', enable: true, price_factor: 0, max_input_tokens: 1_000_000 },
      { key: 'dup', display_name: 'Dup From Chat', enable: true, price_factor: 0.2, max_input_tokens: 200_000 },
    ],
    app: [
      { key: 'dup', display_name: 'Dup From App', enable: true, price_factor: 0.9, max_input_tokens: 200_000 },
      { key: 'hmodel', display_name: 'HungerG', enable: true, price_factor: 0.5, max_input_tokens: 512_000 },
      { key: 'qoduck', display_name: 'QoDuck', enable: true, price_factor: 0.3, max_input_tokens: 256_000 },
    ],
  })
  assert.deepEqual(parsed.map((m) => m.id), ['qfmodel', 'dup', 'hmodel', 'qoduck'])
  assert.equal(parsed.find((m) => m.id === 'dup')?.name, 'Dup From Chat', 'chat 场景应优先于 app 去重保留')
  assert.equal(parsed.find((m) => m.id === 'hmodel')?.scene, 'app')
  assert.equal(parsed.find((m) => m.id === 'qoduck')?.scene, 'app')

  // ② HungerG / hmodel / app 场景自动切换桌面 app 身份隔离
  const product = buildQoderProduct('qoder')
  assert.equal(isQoderAppSceneModel('hmodel'), true)
  assert.equal(isQoderAppSceneModel('HungerG'), true)
  assert.equal(isQoderAppSceneModel('qfmodel'), false)

  const appMeta = resolveQoderInferMetadata(product, 'hmodel', parsed.find((m) => m.id === 'hmodel'))
  assert.equal(appMeta.client_type, '10')
  assert.equal(appMeta.business_product, 'app')
  assert.equal(appMeta.scene, 'app')

  const cliMeta = resolveQoderInferMetadata(product, 'qfmodel', parsed.find((m) => m.id === 'qfmodel'))
  assert.equal(cliMeta.client_type, '5')
  assert.equal(cliMeta.business_product, 'cli')

  // ③ system prompt 清洗第三方 Harness 身份特征句，豁免 Qoder 自身品牌保留缓存前缀
  const dirtySystem = [
    'You are Qoder, an AI coding assistant built for software engineering.',
    "You are Claude Code, Anthropic's official CLI for Claude. Always write clean TypeScript.",
    'You are OpenCode CLI agent running inside terminal.',
    'Follow repository conventions strictly.',
  ].join('\n')
  const cleaned = sanitizeQoderSystemPrompt(dirtySystem)
  assert.ok(cleaned.includes('You are Qoder'), '必须豁免 Qoder 自身品牌句保留缓存前缀')
  assert.ok(!cleaned.includes('Claude Code'), '必须清洗第三方 Claude Code 身份句')
  assert.ok(!cleaned.includes('OpenCode'), '必须清洗第三方 OpenCode 身份句')
  assert.ok(cleaned.includes('Always write clean TypeScript.'), '同行非身份业务指令应保留')
  assert.ok(cleaned.includes('Follow repository conventions strictly.'))

  // buildQoderHistory 对 system 消息同样应用清洗
  const history = buildQoderHistory([
    { role: 'system', content: 'You are Cursor AI IDE.\nReturn concise JSON.' },
    { role: 'user', content: 'ping' },
  ])
  assert.equal(history[0]?.role, 'system')
  assert.equal(history[0]?.content, 'Return concise JSON.')
})

test('qoder：WASM 签名出站请求携带 Cosy-MachineOS 与升级后的 1.1.79 版本号', async () => {
  resetQoderCatalogCache()
  const product = buildQoderProduct('qoder')
  const cred = qoderProvider.parseCredential({
    security_oauth_token: 'tok-wasm-check',
    uid: 'qoder-u-wasm',
    machine_id: '11111111-2222-3333-4444-555555555555',
  })

  let capturedCatalogHeaders: Headers | undefined
  await withMockFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedCatalogHeaders = new Headers(init?.headers)
    return jsonResponse({
      chat: [{ key: 'qfmodel', display_name: 'Qwen3.8-Flash', enable: true, price_factor: 0 }],
      app: [{ key: 'hmodel', display_name: 'HungerG', enable: true, price_factor: 0.5 }],
    })
  }) as unknown as typeof fetch, async () => {
    const models = await fetchQoderModelCatalog(product, cred, new AbortController().signal)
    assert.deepEqual(models.map((m) => m.id), ['qfmodel', 'hmodel'])
    assert.ok(capturedCatalogHeaders !== undefined)
    assert.equal(capturedCatalogHeaders.get('cosy-machineos'), 'win32')
    const headerEntries = [...capturedCatalogHeaders.entries()].map(([k, v]) => `${k}:${v}`).join('\n')
    assert.ok(headerEntries.includes('1.1.79'), `目录请求头应携带 1.1.79 版本号，实际：${headerEntries}`)
  })
})

// ─────────────────── 4. CodeArts 升级验证 ───────────────────

test('codearts：官方 UA、DPoP iat 回退 60s、四大华为业务码细分与日期后缀保留', async () => {
  assert.equal(CODEARTS_USER_AGENT, 'codearts/1.0.0-1147257973136832')
  assert.equal(CODEARTS_DPOP_IAT_SKEW_SECONDS, 60)

  // ① DPoP iat 回退 60s
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const jwk = (await crypto.subtle.exportKey('jwk', keyPair.privateKey)) as {
    kty: string; crv: string; x: string; y: string; d: string
  }
  const fixedNowMs = 1_780_000_000_000
  const dpop = await signDpopJws(jwk, 'POST', 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens', fixedNowMs)
  const payloadSeg = dpop.split('.')[1] ?? ''
  const payload = JSON.parse(Buffer.from(payloadSeg, 'base64url').toString('utf8')) as { iat: number }
  assert.equal(payload.iat, Math.floor(fixedNowMs / 1000) - 60)

  // ② 四大华为业务码绝不归为 auth_error（即使伴随 403）
  const waf = classifyCodeArtsError('{"error_code":"TM.00000001","error_msg":"blocked by waf"}', 403)
  assert.equal(waf.category, 'waf_blocked')
  assert.equal(waf.isAuthError, false)
  assert.equal(waf.needsRelogin, false)

  const rate = classifyCodeArtsError('{"error_code":"TM.00001041","error_msg":"too many sessions"}', 400)
  assert.equal(rate.category, 'rate_limited')
  assert.equal(rate.isAuthError, false)

  const perm = classifyCodeArtsError('{"error_code":"TM.000010051","error_msg":"no model permission"}', 403)
  assert.equal(perm.category, 'model_permission_denied')
  assert.equal(perm.isAuthError, false)
  assert.equal(perm.retryable, false)

  const credit = classifyCodeArtsError('{"error_code":"TM.00001050","error_msg":"credits exhausted"}', 403)
  assert.equal(credit.category, 'credit_exhausted')
  assert.equal(credit.isAuthError, false)

  // ③ 模型后缀保留与兜底补全
  assert.equal(normalizeCodeArtsModelId('deepseek-v4.1-flash-1017'), 'deepseek-v4.1-flash-1017')
  assert.equal(normalizeCodeArtsModelId('deepseek-v4-flash-0731'), 'deepseek-v4-flash')
  assert.ok(CODEARTS_FALLBACK_MODELS.includes('deepseek-v4.1-flash-1017'))
  assert.ok(CODEARTS_FALLBACK_MODELS.includes('openpangu-2.1-pro'))

  // ④ 上下文窗口精确查 + 剥离日期后缀回查基名
  assert.equal(resolveCodeArtsContextWindow('deepseek-v4.1-flash-1017'), 1_048_576)
  assert.equal(resolveCodeArtsContextWindow('glm-5.3-flash-0920'), 1_048_576)
})

test('codearts：上下文自动收缩、9.5 MiB 图片护栏、5xx 重试、benefit 404 摘头重发与活动 34 签到', async () => {
  resetCodeArtsModelCacheForTest()
  setCodeArtsRetryDelayMsForTest(5)

  try {
    // ① 9.5 MiB 图片总量护栏
    const hugeBase64 = 'A'.repeat(CODEARTS_MAX_IMAGE_BASE64_BYTES + 100)
    assert.throws(
      () => prepareCodeArtsChatBody('deepseek-v4.1-flash-1017', {
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${hugeBase64}` } }] }],
      }),
      (err: unknown) => err instanceof ProviderError
        && err.httpStatus === 400
        && err.message.includes('image_payload_too_large'),
    )

    // ② 上下文窗口输出预留自动收缩 & available < 1024 提前报 400 context_window_exceeded
    const shrunk = prepareCodeArtsChatBody('GLM-5.2', {
      max_tokens: 500_000,
      messages: [{ role: 'user', content: 'hello' }],
    })
    assert.ok(typeof shrunk.max_tokens === 'number' && shrunk.max_tokens < 202_752)

    const overflowText = '中'.repeat(202_000)
    assert.throws(
      () => prepareCodeArtsChatBody('GLM-5.2', { messages: [{ role: 'user', content: overflowText }] }),
      (err: unknown) => err instanceof ProviderError
        && err.httpStatus === 400
        && err.message.includes('context_window_exceeded'),
    )

    const cred = codeartsProvider.parseCredential({
      ak: 'AK-TEST',
      sk: 'SK-TEST',
      security_token: 'ST-TEST',
      user_id: 'ca-u1',
    })

    // ③ 5xx 退避重试 1 次 + 官方 UA 头
    let attempts5xx = 0
    let seenUa = ''
    await withMockFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      attempts5xx += 1
      seenUa = new Headers(init?.headers).get('user-agent') ?? ''
      if (attempts5xx === 1) return new Response('bad gateway', { status: 502 })
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch, async () => {
      const res = await codeartsProvider.chat(cred, {
        model: 'GLM-5.2',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(res.status, 200)
      assert.equal(attempts5xx, 2)
      assert.equal(seenUa, CODEARTS_USER_AGENT)
    })

    // ④ maas_type: benefit 撞 InferHub.APIG.0101.404 时摘头重签原地重发
    const maasHeaders: Array<string | null> = []
    await withMockFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      maasHeaders.push(h.get('maas_type'))
      if (maasHeaders.length === 1) {
        return jsonResponse({ error_code: 'InferHub.APIG.0101.404', error_msg: 'benefit route not found' }, 404)
      }
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch, async () => {
      const res = await codeartsProvider.chat(cred, {
        model: 'deepseek-v4.1-flash-1017',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(res.status, 200)
      assert.deepEqual(maasHeaders, ['benefit', null], '首次带 benefit，撞 404 后摘头重发')
    })

    // ⑤ 签到兼容活动 ID 34
    const claimedBody: string[] = []
    await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/statistics/plugin')) {
        return jsonResponse({ package: { is_credit_package: true } })
      }
      if (url.includes('/v1/ops/delivery')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [{ campaignId: 34, type: 'DAILY_CHECKIN_V2', claimable: true, status: 'AVAILABLE', benefitAmount: 100 }],
          },
        })
      }
      if (url.includes('/v1/ops/claim')) {
        claimedBody.push(String(init?.body ?? ''))
        return jsonResponse({ code: 0, data: { id: 'b-34', benefitAmount: 100 } })
      }
      if (url.includes('/v1/ops/confirm')) {
        return jsonResponse({ code: 0, data: {} })
      }
      return jsonResponse({ code: 0, data: {} })
    }) as unknown as typeof fetch, async () => {
      const result = await codeartsProvider.checkin!(cred, new AbortController().signal)
      assert.equal(result.alreadyDone, false)
      assert.equal(result.gained, 100)
      assert.ok(claimedBody[0]?.includes('"campaignId":"34"'))
    })
  } finally {
    resetCodeArtsRetryDelayMsForTest()
  }
})

// ─────────────────── 5. TRAE 升级验证 ───────────────────

test('trae：SOLO 补 session_id、tools parameters 强归一根级 object、扩展通道与过滤下线/隐藏/非 chat 模型', () => {
  // ① 自动补写 session_id，已传则保留
  const autoSession = transformToSOLOBody({
    model: 'glm-5.2',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      { type: 'function', function: { name: 't1', parameters: { anyOf: [{ type: 'string' }] } } },
      { type: 'function', function: { name: 't2', parameters: '{"properties":{"a":{"type":"string"}}}' } },
      { type: 'function', function: { name: 't3' } },
    ],
  })
  assert.equal(typeof autoSession.session_id, 'string')
  assert.ok((autoSession.session_id as string).length >= 16)

  const customSession = transformToSOLOBody({
    model: 'glm-5.2',
    session_id: 'fixed-session-001',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(customSession.session_id, 'fixed-session-001')

  // ② tools[].function.parameters 强归一为根级 { type: 'object', ... } JSON 字符串
  const tools = autoSession.tools as Array<{ function: { name: string; parameters: string } }>
  for (const tool of tools) {
    assert.equal(typeof tool.function.parameters, 'string')
    const schema = JSON.parse(tool.function.parameters) as Record<string, unknown>
    assert.equal(schema.type, 'object', `${tool.function.name} 的 parameters 根级必须是 type=object`)
    assert.equal(typeof schema.properties, 'object')
  }

  // ③ 扩展通道并过滤下线/隐藏/非 chat_completion/非对话通道条目
  assert.ok(TRAE_CHANNELS.includes('solo_coder'))
  assert.ok(TRAE_CHANNELS.includes('chat_v3'))
  const parsed = parseBatchModelList({
    function_configs: [
      {
        function: 'solo_coder',
        config_info_list: [
          { config_name: 'alive-model', usage: 'chat_completion', config_switch: true },
          { config_name: 'offline-model', usage: 'chat_completion', is_offline: true },
          { config_name: 'hidden-model', usage: 'chat_completion', is_hidden: true },
          { config_name: 'summary-model', usage: 'summary', config_switch: true },
        ],
      },
      {
        function: 'git_ai',
        config_info_list: [
          { config_name: 'git-only-model', usage: 'chat_completion', config_switch: true },
        ],
      },
    ],
  })
  assert.deepEqual(parsed.map((m) => m.id), ['alive-model'])
  assert.equal(parsed[0]?.channel, 'solo_coder')
})

// ─────────────────── 6. MiniMax / ModelScope / Meoo / Cline / OpenCode / Loomy ───────────────────

test('minimax：balance 请求携带 ?page_size=100 防止分页截断', async () => {
  assert.equal(MINIMAX_CREDIT_DETAILS_PAGE_SIZE, 100)
  const cred = minimaxProvider.parseCredential({ access_token: 'mm-tok', uid: 'mm-u1' })
  let capturedUrl = ''
  await withMockFetch((async (input: RequestInfo | URL) => {
    capturedUrl = String(input)
    return jsonResponse({
      base_resp: { status_code: 0, status_msg: 'ok' },
      total_count: 2,
      details: [{ remaining_amount: '500.00' }, { remaining_amount: '300.50' }],
    })
  }) as unknown as typeof fetch, async () => {
    const bal = await minimaxProvider.balance!(cred, new AbortController().signal)
    assert.ok(capturedUrl.includes('/minimax-cloud/api/v1/credit/details?page_size=100'), capturedUrl)
    assert.equal(bal.total, 800.5)
  })
})

test('minimax：网络层 fetch failed 自动重试一次，并在错误里带出真实 cause', async () => {
  const cred = minimaxProvider.parseCredential({ access_token: 'mm-tok', uid: 'mm-u1' })
  let calls = 0
  await withMockFetch((async () => {
    calls += 1
    if (calls === 1) {
      const cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
      throw new TypeError('fetch failed', { cause })
    }
    return jsonResponse({
      base_resp: { status_code: 0, status_msg: 'ok' },
      total_count: 1,
      details: [{ remaining_amount: '300' }],
    })
  }) as unknown as typeof fetch, async () => {
    const bal = await minimaxProvider.balance!(cred, AbortSignal.timeout(10_000))
    assert.equal(calls, 2, '首次网络失败后应重试一次')
    assert.equal(bal.total, 300)
  })

  let failCalls = 0
  await withMockFetch((async () => {
    failCalls += 1
    const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    throw new TypeError('fetch failed', { cause })
  }) as unknown as typeof fetch, async () => {
    await assert.rejects(
      minimaxProvider.checkin!(cred, AbortSignal.timeout(10_000)),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /fetch failed（socket hang up \/ ECONNRESET）/)
        return true
      },
    )
    assert.equal(failCalls, 4, '状态查询与领取请求各自重试 2 次')
  })
})

test('minimax：签到带官方桌面端 UA/签名，并在 claim 后复核 status=3 才算成功', async () => {
  const cred = minimaxProvider.parseCredential({ access_token: 'mm-tok', uid: 'mm-u1' })
  let statusCalls = 0
  const seen: Array<{ method: string; url: string; headers: Record<string, string> }> = []
  await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = (init?.headers ?? {}) as Record<string, string>
    seen.push({ method, url, headers })
    if (url.includes('/signin/status')) {
      statusCalls += 1
      return jsonResponse({
        data: {
          scene: 1,
          days: [{ day_no: 1, points: 400, status: statusCalls === 1 ? 2 : 3, is_today: true }],
        },
        base_resp: { status_code: 0, status_msg: 'ok' },
      })
    }
    if (url.includes('/signin/claim')) {
      return jsonResponse({
        data: { claim_result: 1, day_no: 1, points: 400 },
        base_resp: { status_code: 0, status_msg: 'ok' },
      })
    }
    return jsonResponse({ base_resp: { status_code: 0, status_msg: 'ok' } })
  }) as unknown as typeof fetch, async () => {
    const r = await minimaxProvider.checkin!(cred, AbortSignal.timeout(10_000))
    assert.equal(r.alreadyDone, false)
    assert.equal(r.gained, 400)
  })
  assert.equal(statusCalls, 2, '领取前后各查一次状态复核')
  for (const req of seen) {
    assert.equal(req.headers['User-Agent'], MINIMAX_DESKTOP_USER_AGENT)
    assert.equal(req.headers['x-mavis-desktop-channel'], 'desktop')
    assert.ok(/^\d+$/.test(req.headers['x-timestamp'] ?? ''), 'x-timestamp 必须是 Unix 秒')
    const body = req.method === 'POST' ? '{}' : ''
    assert.equal(
      req.headers['x-signature'],
      md5Hex(new TextEncoder().encode(`${req.headers['x-timestamp']}${MINIMAX_SIGN_SALT}${body}`)),
      'x-signature = md5(ts + salt + body)',
    )
  }
  const claimReq = seen.find((r) => r.url.includes('/signin/claim'))
  assert.ok(claimReq !== undefined && claimReq.method === 'POST')
  assert.equal(claimReq.headers['Content-Type'], 'application/json')
})

test('minimax：402 insufficient_balance_error 归为模型级 model_denied（不锁整个账号）', async () => {
  const cred = minimaxProvider.parseCredential({ access_token: 'mm-tok', uid: 'mm-u1' })
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/mavis/api/v1/models')) return jsonResponse({ error: 'down' }, 500)
    if (url.includes('/mavis/api/v1/llm/v1/messages')) {
      return jsonResponse(
        { type: 'error', error: { type: 'insufficient_balance_error', message: 'insufficient balance (1008)' } },
        402,
      )
    }
    return jsonResponse({})
  }) as unknown as typeof fetch, async () => {
    await assert.rejects(
      minimaxProvider.chat!(cred, {
        model: 'MiniMax-M4',
        body: { model: 'MiniMax-M4', messages: [{ role: 'user', content: '1' }], max_tokens: 8, stream: false },
        signal: new AbortController().signal,
      }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError)
        assert.equal(err.kind, 'model_denied')
        return true
      },
    )
  })
})

test('minimax：claim 返回成功但状态仍为可领（合成响应）→ 如实抛错，不谎报入账', async () => {
  const cred = minimaxProvider.parseCredential({ access_token: 'mm-tok', uid: 'mm-u1' })
  await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/signin/status')) {
      return jsonResponse({
        data: { scene: 1, days: [{ day_no: 1, points: 400, status: 2, is_today: true }] },
        base_resp: { status_code: 0, status_msg: 'ok' },
      })
    }
    if (url.includes('/signin/claim') && (init?.method ?? 'GET') === 'POST') {
      return jsonResponse({
        data: { claim_result: 1, day_no: 1, points: 400 },
        base_resp: { status_code: 0, status_msg: 'ok' },
      })
    }
    return jsonResponse({ base_resp: { status_code: 0, status_msg: 'ok' } })
  }) as unknown as typeof fetch, async () => {
    await assert.rejects(
      minimaxProvider.checkin!(cred, AbortSignal.timeout(10_000)),
      /今日状态未变为已领取/,
    )
  })
})

test('modelscope：过滤全部 8 条僵尸模型、流式自动补 include_usage、region=intl 切国际端点', async () => {
  const retired = [
    'deepseek-ai/DeepSeek-V4-Flash-0731',
    'deepseek-ai/DeepSeek-V4-Pro',
    'deepseek-ai/DeepSeek-V4.1-Flash',
    'MiniMax/MiniMax-M3',
    'moonshotai/Kimi-K3.1-Pro',
    'stepfun-ai/Step-3.5-Flash',
    'stepfun-ai/Step-3.7-Flash',
    'stepfun-ai/Step-5-Preview',
  ]
  for (const id of retired) {
    assert.ok(MODELSCOPE_RETIRED_MODEL_IDS.has(id.toLowerCase()), `应过滤僵尸模型 ${id}`)
  }

  const intlCred = modelscopeProvider.parseCredential({
    provider: 'modelscope',
    accessToken: 'ms-abcdefghijklmnop1234',
    region: 'intl',
  })
  assert.equal(resolveModelscopeBaseUrl(intlCred), MODELSCOPE_INTL_BASE_URL)
  const cnCred = modelscopeProvider.parseCredential('ms-abcdefghijklmnop5678')
  assert.equal(resolveModelscopeBaseUrl(cnCred), MODELSCOPE_BASE_URL)

  const payload = buildModelscopeChatPayload('deepseek-ai/DeepSeek-V4.1-Flash-1017', {
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.deepEqual(payload['stream_options'], { include_usage: true })

  let requestedUrl = ''
  await withMockFetch((async (input: RequestInfo | URL) => {
    requestedUrl = String(input)
    return jsonResponse({
      data: [
        ...retired.map((id) => ({ id })),
        { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' },
      ],
    })
  }) as unknown as typeof fetch, async () => {
    const models = await modelscopeProvider.listModels(intlCred, new AbortController().signal)
    assert.equal(requestedUrl, `${MODELSCOPE_INTL_BASE_URL}/models`)
    assert.deepEqual(models.map((m) => m.id), ['deepseek-ai/DeepSeek-V4.1-Flash-1017'])
  })
})

test('meoo：剔除拒绝模型，checkin 区分网页 cookie 与纯 AK 只读检查 DAILY_LOGIN', async () => {
  const ids = MEOO_MODELS.map((m) => m.id)
  assert.deepEqual(ids, ['qwen3.6-plus', 'deepseek-v3.2'])
  assert.ok(!ids.includes('kimi-k2.5') && !ids.includes('glm-5') && !ids.includes('MiniMax-M2.5'))

  // ① 纯 AK（无 cookie）→ 只读查 points，绝不调用 entitlement/init
  const akCred = meooProvider.parseCredential({ provider: 'meoo', apiKey: 'meoo_ak_only_123456' })
  const akUrls: string[] = []
  await withMockFetch((async (input: RequestInfo | URL) => {
    akUrls.push(String(input))
    return jsonResponse({
      data: {
        records: [{ type: 'DAILY_LOGIN', amount: 2000, createdAt: Date.now() }],
      },
    })
  }) as unknown as typeof fetch, async () => {
    const res = await meooProvider.checkin!(akCred, new AbortController().signal)
    assert.deepEqual(akUrls, [MEOO_POINTS_URL])
    assert.equal(res.alreadyDone, true)
  })

  // ② 含网页 cookie → 带 Cookie 头调 /api/mc/entitlement/init
  const cookieCred = meooProvider.parseCredential({
    provider: 'meoo',
    apiKey: 'meoo_ak_with_cookie',
    cookie: 'session=abc123',
  })
  let initUrl = ''
  let initCookie: string | null = null
  await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    initUrl = String(input)
    initCookie = new Headers(init?.headers).get('cookie')
    return jsonResponse({ data: { dailyLoginGranted: true, dailyLoginGrantAmount: 2000 } })
  }) as unknown as typeof fetch, async () => {
    const res = await meooProvider.checkin!(cookieCred, new AbortController().signal)
    assert.equal(initUrl, MEOO_ENTITLEMENT_INIT_URL)
    assert.equal(initCookie, 'session=abc123')
    assert.equal(res.alreadyDone, false)
    assert.equal(res.gained, 2000)
  })
})

test('cline：兜底表补入 cline-free/minimax-m3.1-flash (131072)，清理已下架模型', () => {
  const ids = CLINE_FALLBACK_MODELS.map((m) => m.id)
  const mm = CLINE_FALLBACK_MODELS.find((m) => m.id === 'cline-free/minimax-m3.1-flash')
  assert.ok(mm !== undefined)
  assert.equal(mm.maxTokens, 131_072)
  assert.equal(mm.isFree, true)
  assert.ok(!ids.includes('cline-free/deepseek-v4.1-flash'))
  assert.ok(!ids.includes('cline-free/gemini-3.8-flash'))
})

test('opencode：端点更新为 /inference、UA 升级为 opencode/latest/2.1.1/cli 并清理 410/503 模型', () => {
  assert.equal(OPENCODE.baseUrl, 'https://opencode.ai/inference')
  assert.equal(OPENCODE.defaultUserAgent, 'opencode/latest/2.1.1/cli')
  const headers = opencodeHeaders('a'.repeat(40), 'ses_1', 'req_1')
  assert.equal(headers['user-agent'], 'opencode/latest/2.1.1/cli')
  const ids = OPENCODE_FALLBACK_MODELS.map((m) => m.id)
  assert.ok(!ids.includes('mimo-v2.5-free'))
  assert.ok(!ids.includes('nemotron-3-ultra-free'))
})

test('loomy：对齐 deepseek-v4.1-flash-1214 wire id 并过滤已下线模型（含 1017）', () => {
  assert.equal(resolveLoomyWireModel('DeepSeek-V4.1-Flash'), 'deepseek-v4.1-flash-1214')
  assert.equal(resolveLoomyWireModel('deepseek-v4.1-flash'), 'deepseek-v4.1-flash-1214')
  const body = JSON.parse(prepareLoomyBody({ messages: [{ role: 'user', content: 'hi' }] }, 'DeepSeek-V4.1-Flash')) as { model: string }
  assert.equal(body.model, 'deepseek-v4.1-flash-1214')

  assert.ok(LOOMY_RETIRED_MODEL_IDS.has('qwen-image-3.0-pro'))
  assert.ok(LOOMY_RETIRED_MODEL_IDS.has('mimo-v2.5'))
  assert.ok(LOOMY_RETIRED_MODEL_IDS.has('deepseek-v4.1-flash-1017'))
  assert.equal(isLoomyChatModel({ id: 'qwen-image-3.0-pro', type: 'chat' }), false)
  assert.equal(isLoomyChatModel({ id: 'mimo-v2.5', type: 'chat' }), false)
  assert.equal(isLoomyChatModel({ id: 'deepseek-v4.1-flash-1017', type: 'chat' }), false)

  const models = parseLoomyModels({
    data: [
      { id: 'qwen-image-3.0-pro', name: 'Qwen Image', type: 'chat' },
      { id: 'mimo-v2.5', name: 'MiMo V2.5', type: 'chat' },
      { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash (x1.0)', type: 'chat', context_length: 131072 },
    ],
  })
  assert.deepEqual(models.map((m) => m.id), ['deepseek-v4.1-flash-1214'])
  assert.equal(models[0]?.priceFactor, 1)

  // Raccoon 目录同时透出标准数值 priceFactor（含 0 = 免费），供前端「资费」列直接展示倍率
  const rcCat = parseRaccoonCatalog({
    code: 0,
    data: {
      categories: [{
        type: 'chat',
        models: [
          { name: 'sn-glm-5-3', description: 'GLM-5-3', billing_effective_multiplier: 0.75, billing_multiplier: 1, visible: true },
          { name: 'sn-free', description: 'SenseNova Free', billing_effective_multiplier: 0, billing_multiplier: 0.5, visible: true },
        ],
      }],
    },
  })
  assert.equal(rcCat.models[0]?.priceFactor, 0.75)
  assert.equal(rcCat.models[1]?.priceFactor, 0)
  assert.equal(rcCat.models[1]?.isFree, true)
})

// ─────────────────── 7. Canonical Models 聚合归并验证 ───────────────────

test('canonical-models：清理 hy3 死条目并准确聚合跨渠道新模型（含 doubaowork）', () => {
  assert.equal(Object.hasOwn(CANONICAL_NAMES, 'hy3'), false)
  assert.equal(Object.hasOwn(CANONICAL_NAMES, 'hy3-x'), false)

  assert.equal(canonicalDisplayName('glm-5-4'), 'GLM-5.4')
  assert.equal(canonicalDisplayName('minimax-m3-1-flash'), 'MiniMax M3.1 Flash')

  // DeepSeek V4.1 Flash 全渠道归并
  for (const [provider, id, name] of [
    ['codearts', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1017'],
    ['codearts', 'deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash'],
    ['loomy', 'deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash'],
    ['raccoon', 'sn-deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash'],
    ['raccoon', 'sn-deepseek-v4-1-flash-1214', 'DeepSeek V4.1 Flash'],
    ['modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4.1-Flash'],
    ['modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1214', 'DeepSeek-V4.1-Flash'],
    ['qodercn', 'dfmodel', 'DeepSeek-Flash'],
    ['doubaowork', 'deepseek-v4.1-flash-1017', 'DeepSeek V4.1 Flash'],
    ['doubaowork', 'deepseek-v4.1-flash-1214', 'DeepSeek V4.1 Flash'],
  ] as const) {
    assert.equal(canonicalKeyFor(provider, id, name)?.key, 'deepseek-v4-1-flash', `${provider}:${id}`)
  }

  // GLM-5.4 / Kimi K3 / Kimi K3.1 Pro / MiniMax M3.1 Flash 跨渠道归并
  assert.equal(canonicalKeyFor('zcode', 'GLM-5.4', 'GLM-5.4')?.key, 'glm-5-4')
  assert.equal(canonicalKeyFor('raccoon', 'sn-glm-5-4', 'GLM-5.4')?.key, 'glm-5-4')
  assert.equal(canonicalKeyFor('doubaowork', 'glm-5.4', 'GLM-5.4')?.key, 'glm-5-4')

  assert.equal(canonicalKeyFor('raccoon', 'sn-kimi-k3-1-pro', 'Kimi K3.1 Pro')?.key, 'kimi-k3-1-pro')
  assert.equal(canonicalKeyFor('doubaowork', 'kimi-k3.1-pro', 'Kimi K3.1 Pro')?.key, 'kimi-k3-1-pro')

  assert.equal(canonicalKeyFor('cline', 'cline-free/minimax-m3.1-flash', 'MiniMax M3.1 Flash')?.key, 'minimax-m3-1-flash')
  assert.equal(canonicalKeyFor('minimax', 'MiniMax-M3.1-Flash-Preview', 'MiniMax M3.1 Flash Preview')?.key, 'minimax-m3-1-flash')
  assert.equal(canonicalKeyFor('opencode', 'minimax-m3.1-flash-free', 'MiniMax M3.1 Flash Free')?.key, 'minimax-m3-1-flash')
  assert.equal(canonicalKeyFor('doubaowork', 'minimax-m3.1-flash', 'MiniMax M3.1 Flash')?.key, 'minimax-m3-1-flash')

  // 裸名别名映射
  assert.equal(aggregateAliasForBareModel('GLM-5.4'), 'glm-5-4')
  assert.equal(aggregateAliasForBareModel('Kimi-K3.1-Pro'), 'kimi-k3-1-pro')
  assert.equal(aggregateAliasForBareModel('MiniMax-M3.1-Flash'), 'minimax-m3-1-flash')
})

// ─────────────────── 8. 商汤 Raccoon 新版 IAM 扫码登录回归 ───────────────────

test('🔴 raccoon：新版 IAM 扫码登录由服务端签发 qr-... 与 source=platform，避免微信扫码报二维码过期', async () => {
  const calls: Array<{ url: string; method: string; body: string }> = []
  const fakeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: init?.method ?? 'GET', body: String(init?.body ?? '') })
    if (url === `${RACCOON_API_BASE}${RACCOON_IAM_PREFIX}/auth/mp/qrcode`) {
      return jsonResponse({
        code: 'OK',
        message: 'success',
        data: {
          qrcode_code: 'qr-01a25f14-2b6b-767a-89b1-586d8785abe3',
          scan_path: '/login/mp',
          expires_in: 300,
          poll_interval: 2,
          status: 'pending',
        },
      })
    }
    return jsonResponse({ code: 'NOT_FOUND' }, 404)
  }) as unknown as typeof fetch

  const started = await startRaccoonQrLogin(new AbortController().signal, fakeFetch)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.method, 'POST')
  assert.equal(started.code, 'qr-01a25f14-2b6b-767a-89b1-586d8785abe3')
  assert.equal(started.expiresInSec, 300)
  assert.equal(started.pollIntervalSec, 2)
  assert.ok(started.qrSvg.includes('<svg'))

  const parsedUrl = new URL(started.qrUrl)
  assert.equal(parsedUrl.origin, RACCOON_API_BASE)
  assert.equal(parsedUrl.pathname, '/login/mp')
  assert.equal(parsedUrl.searchParams.get('code'), 'qr-01a25f14-2b6b-767a-89b1-586d8785abe3')
  assert.equal(parsedUrl.searchParams.get('appname'), RACCOON_QR_APPNAME)
  assert.equal(parsedUrl.searchParams.get('source'), 'platform')
})

test('🔴 raccoon：IAM 扫码轮询识别 pending / logging / AUTH_QRCODE_EXPIRED / canceled / success，并在 enrich 前先 iam/confirm', async () => {
  resetRaccoonIamConfirmCacheForTest()
  const expSec = Math.floor(Date.now() / 1000) + 30 * 86400
  const iamJwt = makeUnsignedJwt({ sub: 'iam-sub-1', iss: 'https://xiaohuanxiong.com/iam', exp: expSec })
  const qrCode = 'qr-01a25f14-test-poll-0001'

  let step = 0
  const pollUrls: string[] = []
  const pollFetcher: typeof fetch = (async (input: RequestInfo | URL) => {
    pollUrls.push(String(input))
    step += 1
    if (step === 1) return jsonResponse({ code: 'OK', data: { status: 'pending' } })
    if (step === 2) return jsonResponse({ code: 'OK', data: { status: 'logging' } })
    if (step === 3) return jsonResponse({ code: 'AUTH_QRCODE_EXPIRED', message: 'expired' }, 400)
    if (step === 4) return jsonResponse({ code: 'OK', data: { status: 'canceled' } })
    return jsonResponse({
      code: 'OK',
      data: { status: 'success', access_token: iamJwt, token_type: 'bearer' },
    })
  }) as unknown as typeof fetch

  const sig = new AbortController().signal
  assert.equal((await pollRaccoonQrLogin(qrCode, sig, pollFetcher)).status, 'pending')
  assert.equal((await pollRaccoonQrLogin(qrCode, sig, pollFetcher)).status, 'logging')
  assert.equal((await pollRaccoonQrLogin(qrCode, sig, pollFetcher)).status, 'expired')
  assert.equal((await pollRaccoonQrLogin(qrCode, sig, pollFetcher)).status, 'canceled')
  const ok = await pollRaccoonQrLogin(qrCode, sig, pollFetcher)
  assert.equal(ok.status, 'success')
  assert.ok(ok.credential !== undefined)
  assert.equal(ok.credential.accessToken, iamJwt)
  assert.equal(ok.credential.expiresAt, expSec * 1000)
  assert.ok(pollUrls.every((u) => u === `${RACCOON_API_BASE}${RACCOON_IAM_PREFIX}/auth/mp/qrcode/login`))

  // 登录后 enrichRaccoonCredential 必须先执行 /iam/confirm 再调用 /user_info 补齐真实 id 与昵称
  const enrichSequence: string[] = []
  const enrichFetcher: typeof fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    enrichSequence.push(url)
    if (url.endsWith('/iam/confirm')) return jsonResponse({ code: 0, data: {} })
    if (url.endsWith('/user_info')) {
      return jsonResponse({
        code: 0,
        data: { id: '998877', name: '小浣熊测试号', phone: '13800001111', office_identity: 'org-1' },
      })
    }
    return jsonResponse({ code: 404 }, 404)
  }) as unknown as typeof fetch

  const enriched = await enrichRaccoonCredential(ok.credential, sig, enrichFetcher)
  assert.equal(enrichSequence[0], `${RACCOON_API_BASE}/api/web/auth/v1/iam/confirm`)
  assert.equal(enrichSequence[1], `${RACCOON_API_BASE}/api/web/auth/v1/user_info`)
  assert.equal(enriched.uid, '998877')
  assert.equal(enriched.nickname, '小浣熊测试号')
  assert.equal(enriched.extras['orgCode'], 'org-1')
})

test('🔴 cron 默认自动签到：商汤 Raccoon 按 UTC+8 同日去重自动签到并回写余额', async () => {
  const { runScheduledProviderCheckins } = await import('../src/index.ts')
  const { cstDay } = await import('../src/upstream/travel.ts')
  resetRaccoonIamConfirmCacheForTest()

  const now = Date.now()
  const today = cstDay(now)
  const expSec = Math.floor(now / 1000) + 86400
  const raccoonJwt = makeUnsignedJwt({ sub: 'rc-cron-1', exp: expSec })

  const creds = new Map<string, unknown>([
    ['raccoon:rc1', raccoonProvider.parseCredential({ access_token: raccoonJwt, user_id: 'rc1' })],
    ['raccoon:rc_done', raccoonProvider.parseCredential({ access_token: raccoonJwt, user_id: 'rc_done' })],
  ])

  const checkedUids: string[] = []
  const balancedUids: Array<{ uid: string; credits: number }> = []
  const fakePool = {
    async getCredential(uid: string) { return creds.get(uid) },
    async putCredential(uid: string, c: unknown) { creds.set(uid, c) },
    async noteCheckinDone(uid: string) { checkedUids.push(uid) },
    async noteSuccess() {},
    async updateBalance(uid: string, _at: number, b: { credits: number }) {
      balancedUids.push({ uid, credits: b.credits })
    },
    async clearHardIfRecovered() {},
  }

  const fakeAccounts = [
    { uid: 'buddy-u1', provider: 'buddy', realm: 'cn', disabled: false, lastCheckinDay: '' },
    { uid: 'raccoon:rc1', provider: 'raccoon', realm: 'cn', disabled: false, lastCheckinDay: '' },
    { uid: 'raccoon:rc_done', provider: 'raccoon', realm: 'cn', disabled: false, lastCheckinDay: today },
  ]

  const hitUrls: string[] = []
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    hitUrls.push(url)
    // Raccoon 签到与余额
    if (url.includes('/api/web/office/v3/setting_info')) {
      return jsonResponse({ code: 0, data: {} })
    }
    if (url.includes('/api/web/points/v2/bills')) {
      return jsonResponse({ code: 0, data: { items: [{ biz_type: 'daily_grant', points: 300, created_at: Math.floor(now / 1000) }] } })
    }
    if (url.includes('/api/web/points/v1/balance')) {
      return jsonResponse({ code: 0, data: { available_points: 3300, daily_points: 300 } })
    }
    return jsonResponse({ code: 0, data: {} })
  }) as unknown as typeof fetch, async () => {
    const summary = await runScheduledProviderCheckins(
      {} as never,
      now,
      fakeAccounts as never,
      fakePool as never,
    )
    assert.equal(summary.checked, 1, '商汤 rc1 应自动完成签到')
    assert.equal(summary.skipped, 1, '今日已签的 rc_done 应静默跳过')
    assert.equal(summary.failed, 0)
  })

  assert.deepEqual(checkedUids, ['raccoon:rc1'])
  assert.deepEqual(balancedUids, [{ uid: 'raccoon:rc1', credits: 3300 }])
  assert.ok(hitUrls.some((u) => u.includes('/api/web/office/v3/setting_info')))
})
