/**
 * ZCode OAuth 设备授权登录单测（**全部走注入的 mock fetch，零真实网络请求**）。
 *
 * 覆盖：
 * 1. `POST /api/v1/oauth/cli/init` 的请求头/请求体（`X-Platform: win32-x64`、
 *    appVersion、`Authorization: Bearer <64 hex 会话密钥>`）；
 * 2. `GET /api/v1/oauth/cli/poll/{flow_id}` 的 pending / ready / failed / 4xx / 5xx；
 * 3. `user_id` / `id` / JWT `user_id` / `sub` 的**字符串与数字两种形态**；
 * 4. bigmodel / zai `access_token` 可选但记录进 extras；
 * 5. 缺失关键字段（token / user_id / authorize_url / flow_id）时的可读 ProviderError。
 *
 * 运行：`npm test`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ZCODE_INVALID_FLOW_CODE,
  ZCODE_LOGIN_PLATFORM,
  ZCODE_OAUTH_BRIDGE_URL,
  ZCODE_OAUTH_CLI_INIT_URL,
  ZCODE_OAUTH_TOKEN_URL,
  ZCODE_ORIGIN,
  buildZcodeHeaders,
  decodeZcodeJwtPayload,
  normalizeZcodeAuthProvider,
  parseCredential,
  pollZcodeLogin,
  rewriteZcodeAuthorizeUrl,
  startZcodeLogin,
  zcodeOauthCliPollUrl,
  type ZcodeLoginFlow,
} from '../src/providers/zcode.ts'
import { ProviderError } from '../src/providers/types.ts'

interface CapturedCall {
  url: string
  method: string
  headers: Headers
  body: string
}

/** 造一个只回固定响应的 mock fetch，并记录收到的调用。 */
function mockFetch(
  handler: (call: CapturedCall, index: number) => Response | Promise<Response>,
): { fetcher: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    const call: CapturedCall = {
      url,
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? init.body : '',
    }
    calls.push(call)
    return await handler(call, calls.length - 1)
  }) as unknown as typeof fetch
  return { fetcher, calls }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function textResponse(text: string, status: number): Response {
  return new Response(text, { status, headers: { 'content-type': 'text/plain' } })
}

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const toB64Url = (obj: unknown): string =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  return `${toB64Url({ alg: 'HS256', typ: 'JWT' })}.${toB64Url(payload)}.test-sig`
}

const INIT_OK = {
  code: 0,
  msg: 'ok',
  data: {
    flow_id: 'flow-abc-123',
    poll_token: 'poll-token-xyz',
    authorize_url: 'https://bigmodel.cn/login?appId=zcode&redirect=x&state=y',
    expires_at: 1893456000,
    poll_interval_sec: 2,
  },
}

const BASE_FLOW: ZcodeLoginFlow = {
  flowId: 'flow-abc-123',
  authorizeUrl: 'https://bigmodel.cn/login?appId=zcode',
  flowSecret: 'a'.repeat(64),
  pollIntervalSec: 2,
  deviceMid: 'device-mid-fixed',
  appVersion: '4.2.1',
}

// ─────────────────────────── init ───────────────────────────

test('init：POST /api/v1/oauth/cli/init，带 X-Platform: win32-x64 与 appVersion', async () => {
  const { fetcher, calls } = mockFetch(() => jsonResponse(INIT_OK))
  const flow = await startZcodeLogin(AbortSignal.timeout(5_000), { fetcher })
  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.url, ZCODE_OAUTH_CLI_INIT_URL)
  assert.equal(call.method, 'POST')
  assert.equal(call.headers.get('content-type'), 'application/json')
  assert.equal(call.headers.get('x-platform'), 'win32-x64', '⚠️ 必须是 win32-x64，不是 win32')
  assert.notEqual(call.headers.get('x-platform'), 'win32')
  assert.equal(call.headers.get('x-zcode-app-version'), '4.2.1')
  assert.equal(call.headers.get('user-agent'), 'ZCode/4.2.1')
  assert.equal(call.headers.get('http-referer'), ZCODE_ORIGIN)
  assert.equal(call.headers.get('authorization'), `Bearer ${flow.flowSecret}`)
  assert.match(flow.flowSecret, /^[0-9a-f]{64}$/, '会话密钥应为 32 字节 hex')
  assert.deepEqual(JSON.parse(call.body), { provider: 'bigmodel' })
  assert.equal(ZCODE_LOGIN_PLATFORM, 'win32-x64')

  // 4.2.1 新增官方 GUI 头
  assert.match(call.headers.get('x-device-mid') ?? '', /^[0-9a-f-]{36}$/i)
  assert.equal(call.headers.get('x-release-channel'), 'production')
  assert.equal(call.headers.get('x-title'), 'Z Code@electron')
  assert.match(call.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/i)

  assert.equal(flow.flowId, 'flow-abc-123')
  const rewritten = new URL(flow.authorizeUrl)
  assert.equal(rewritten.searchParams.get('state'), 'y')
  assert.ok(
    (rewritten.searchParams.get('redirect') ?? '').startsWith(ZCODE_OAUTH_BRIDGE_URL),
    'bigmodel 桌面桥接：redirect 必须指向 /app/oauth/login',
  )
  assert.equal(flow.authorizeUrl, rewriteZcodeAuthorizeUrl(INIT_OK.data.authorize_url, 'bigmodel', '4.2.1'))
  assert.equal(flow.pollIntervalSec, 2)
  assert.equal(flow.pollToken, 'poll-token-xyz')
  assert.equal(flow.expiresAt, 1893456000)
  assert.equal(flow.appVersion, '4.2.1')
  assert.equal(flow.authProvider, 'bigmodel')
  assert.match(flow.deviceMid ?? '', /^[0-9a-f-]{36}$/i, 'deviceMid 应在 init 生成并持久化在 flow 里')
})

test('init：authProvider 支持 zai / zai_cn，请求体与 flow 同步', async () => {
  for (const provider of ['zai', 'zai_cn'] as const) {
    const { fetcher, calls } = mockFetch(() => jsonResponse(INIT_OK))
    const flow = await startZcodeLogin(AbortSignal.timeout(5_000), { fetcher, authProvider: provider })
    assert.deepEqual(JSON.parse(calls[0]!.body), { provider })
    assert.equal(flow.authProvider, provider)
    if (provider === 'zai') {
      assert.equal(flow.authorizeUrl, INIT_OK.data.authorize_url, 'zai 不重写 authorizeUrl')
    } else {
      const u = new URL(flow.authorizeUrl)
      assert.ok((u.searchParams.get('redirect_uri') ?? '').includes('provider=zai_cn'))
    }
  }
  assert.equal(normalizeZcodeAuthProvider(' ZAI_CN '), 'zai_cn')
  assert.equal(normalizeZcodeAuthProvider('unknown'), 'bigmodel')
  assert.equal(normalizeZcodeAuthProvider(undefined), 'bigmodel')
})

test('init：rewriteBridge=false 时保留上游原始 authorizeUrl', async () => {
  const { fetcher } = mockFetch(() => jsonResponse(INIT_OK))
  const flow = await startZcodeLogin(AbortSignal.timeout(5_000), {
    fetcher,
    authProvider: 'bigmodel',
    rewriteBridge: false,
  })
  assert.equal(flow.authorizeUrl, INIT_OK.data.authorize_url)
})

test('init：appVersion 选项可覆盖（仍规范化为严格三段 semver）', async () => {
  const { fetcher, calls } = mockFetch(() => jsonResponse(INIT_OK))
  const flow = await startZcodeLogin(AbortSignal.timeout(5_000), { fetcher, appVersion: '4.3.0.99' })
  assert.equal(calls[0]!.headers.get('x-zcode-app-version'), '4.3.0')
  assert.equal(calls[0]!.headers.get('user-agent'), 'ZCode/4.3.0')
  assert.equal(flow.appVersion, '4.3.0')
})

test('init：非 2xx 抛可读 ProviderError（5xx retryable=true，4xx=false）', async () => {
  const { fetcher: f500 } = mockFetch(() => textResponse('upstream boom', 502))
  await assert.rejects(
    () => startZcodeLogin(AbortSignal.timeout(5_000), { fetcher: f500 }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.equal(err.provider, 'zcode')
      assert.equal(err.httpStatus, 502)
      assert.equal(err.retryable, true)
      assert.match(err.message, /HTTP 502/)
      assert.match(err.message, /upstream boom/)
      return true
    },
  )

  const { fetcher: f400 } = mockFetch(() => textResponse('bad platform', 400))
  await assert.rejects(
    () => startZcodeLogin(AbortSignal.timeout(5_000), { fetcher: f400 }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.equal(err.httpStatus, 400)
      assert.equal(err.retryable, false)
      assert.match(err.message, /bad platform/)
      return true
    },
  )
})

test('init：网络异常抛可读 ProviderError', async () => {
  const fetcher = (async () => {
    throw new Error('connect ECONNREFUSED')
  }) as unknown as typeof fetch
  await assert.rejects(
    () => startZcodeLogin(AbortSignal.timeout(5_000), { fetcher }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.equal(err.retryable, true)
      assert.match(err.message, /无法连接 ZCode 授权服务/)
      assert.match(err.message, /ECONNREFUSED/)
      return true
    },
  )
})

test('init：响应非 JSON / 缺 flow_id / 非法 authorize_url 都抛明确 ProviderError', async () => {
  const { fetcher: fHtml } = mockFetch(() => textResponse('<html>bad gateway</html>', 200))
  await assert.rejects(
    () => startZcodeLogin(AbortSignal.timeout(5_000), { fetcher: fHtml }),
    (err: unknown) => err instanceof ProviderError && /不是 JSON/.test(err.message),
  )

  const { fetcher: fNoFlow } = mockFetch(() => jsonResponse({ code: 2007, msg: 'flow create failed', data: {} }))
  await assert.rejects(
    () => startZcodeLogin(AbortSignal.timeout(5_000), { fetcher: fNoFlow }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.match(err.message, /缺 flow_id/)
      assert.match(err.message, /flow create failed/)
      return true
    },
  )

  const { fetcher: fBadUrl } = mockFetch(() => jsonResponse({
    code: 0,
    data: { flow_id: 'f1', authorize_url: 'http://insecure.example/login' },
  }))
  await assert.rejects(
    () => startZcodeLogin(AbortSignal.timeout(5_000), { fetcher: fBadUrl }),
    (err: unknown) => err instanceof ProviderError && /authorize_url/.test(err.message),
  )
})

// ─────────────────────────── poll：pending / 重试态 ───────────────────────────

test('poll：请求 URL / 方法与 Bearer 会话密钥正确', async () => {
  const { fetcher, calls } = mockFetch(() => jsonResponse({ code: 0, data: { status: 'pending' } }))
  const out = await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher })
  assert.equal(out, undefined)
  const call = calls[0]!
  assert.equal(call.url, zcodeOauthCliPollUrl('flow-abc-123'))
  assert.equal(call.method, 'GET')
  assert.equal(call.headers.get('authorization'), `Bearer ${BASE_FLOW.flowSecret}`)
  assert.equal(call.headers.get('x-zcode-app-version'), '4.2.1')
  assert.equal(call.headers.get('user-agent'), 'ZCode/4.2.1')
  assert.equal(call.headers.get('http-referer'), ZCODE_ORIGIN)
  assert.equal(call.headers.get('x-platform'), 'win32-x64')
  assert.equal(call.headers.get('x-release-channel'), 'production')
  assert.equal(call.headers.get('x-title'), 'Z Code@electron')
  assert.equal(call.headers.get('x-device-mid'), 'device-mid-fixed')
  assert.match(call.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/i)
})

test('poll：pending / 408 / 429 / 5xx / 网络错 / 非 JSON / 业务码非 0 都返回 undefined 继续等', async () => {
  const cases: Array<{ name: string; handler: () => Response | Promise<Response> }> = [
    { name: 'pending', handler: () => jsonResponse({ code: 0, data: { status: 'pending' } }) },
    { name: '408', handler: () => textResponse('timeout', 408) },
    { name: '429', handler: () => textResponse('slow down', 429) },
    { name: '500', handler: () => textResponse('server error', 500) },
    { name: 'network', handler: () => { throw new Error('socket hang up') } },
    { name: 'non-json', handler: () => textResponse('<html>gateway</html>', 200) },
    { name: 'code-nonzero', handler: () => jsonResponse({ code: 1, msg: 'not ready', data: {} }) },
    { name: 'no-data', handler: () => jsonResponse({ code: 0 }) },
  ]
  for (const c of cases) {
    const { fetcher } = mockFetch(c.handler)
    const out = await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher })
    assert.equal(out, undefined, `${c.name} 应返回 undefined 继续轮询`)
  }
})

// ─────────────────────────── poll：ready ───────────────────────────

test('poll：业务码为字符串 "0" 也能正常 ready，且持久化 flow.authProvider', async () => {
  const jwt = makeUnsignedJwt({ user_id: 'u-str0' })
  const { fetcher } = mockFetch(() => jsonResponse({
    code: '0',
    data: { status: 'ready', token: jwt, user: { user_id: 'u-str0' } },
  }))
  const flow: ZcodeLoginFlow = { ...BASE_FLOW, authProvider: 'zai_cn' }
  const cred = await pollZcodeLogin(flow, AbortSignal.timeout(5_000), { fetcher })
  assert.ok(cred !== undefined)
  assert.equal(cred.uid, 'u-str0')
  assert.equal(cred.extras['authProvider'], 'zai_cn')
})

test('poll：flow 无 deviceMid 时不发 X-Device-Mid；有则带上', async () => {
  const jwt = makeUnsignedJwt({ user_id: 'u-hdr' })
  const { fetcher: f1, calls: c1 } = mockFetch(() => jsonResponse({ code: 0, data: { status: 'pending' } }))
  const noMidFlow: ZcodeLoginFlow = { ...BASE_FLOW, deviceMid: undefined }
  await pollZcodeLogin(noMidFlow, AbortSignal.timeout(5_000), { fetcher: f1 })
  assert.equal(c1[0]!.headers.get('x-device-mid'), null)
  assert.equal(c1[0]!.headers.get('x-platform'), 'win32-x64')
  assert.equal(c1[0]!.headers.get('x-release-channel'), 'production')
  assert.equal(c1[0]!.headers.get('x-title'), 'Z Code@electron')
  assert.match(c1[0]!.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/i)
  const { fetcher: f2, calls: c2 } = mockFetch(() => jsonResponse({ code: 0, data: { status: 'ready', token: jwt, user: { user_id: 'u-hdr' } } }))
  await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher: f2 })
  assert.equal(c2[0]!.headers.get('x-device-mid'), 'device-mid-fixed')
})

test('poll ready：字符串 user_id + bigmodel token → 正确凭据与 extras', async () => {
  const jwt = makeUnsignedJwt({ user_id: 'jwt-u1', token_version: 1, iat: 1 })
  const { fetcher } = mockFetch(() => jsonResponse({
    code: 0,
    data: {
      status: 'ready',
      token: jwt,
      user: { user_id: 'u-123', name: '测试用户' },
      bigmodel: { access_token: 'bm-access', refresh_token: 'bm-refresh' },
    },
  }))
  const cred = await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher })
  assert.ok(cred !== undefined)
  assert.equal(cred.provider, 'zcode')
  assert.equal(cred.uid, 'u-123')
  assert.equal(cred.accessToken, jwt)
  assert.equal(cred.refreshToken, '')
  assert.equal(cred.expiresAt, 0)
  assert.equal(cred.nickname, '测试用户')
  assert.equal(cred.extras['deviceMid'], 'device-mid-fixed', '必须复用 flow 里的 deviceMid')
  assert.equal(cred.extras['appVersion'], '4.2.1')
  assert.equal(cred.extras['bigmodelAccessToken'], 'bm-access')
  assert.equal(cred.extras['bigmodelRefreshToken'], 'bm-refresh')
  assert.equal(cred.extras['zaiAccessToken'], undefined)
})

test('poll ready：zai access_token（camelCase）也记录，且没有 bigmodel 不报错', async () => {
  const jwt = makeUnsignedJwt({ sub: 'sub-1' })
  const { fetcher } = mockFetch(() => jsonResponse({
    code: 0,
    data: {
      status: 'ready',
      token: jwt,
      user: { id: 'u-zai', email: 'zai@example.com' },
      zai: { accessToken: 'zai-access', refreshToken: 'zai-refresh' },
    },
  }))
  const cred = await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher })
  assert.ok(cred !== undefined)
  assert.equal(cred.uid, 'u-zai')
  assert.equal(cred.nickname, 'zai@example.com')
  assert.equal(cred.extras['zaiAccessToken'], 'zai-access')
  assert.equal(cred.extras['zaiRefreshToken'], 'zai-refresh')
  assert.equal(cred.extras['bigmodelAccessToken'], undefined)
})

test('poll ready：bigmodel / zai access_token 都缺失时仍成功（可选，不拒绝整轮登录）', async () => {
  const jwt = makeUnsignedJwt({ user_id: 'jwt-u2' })
  const { fetcher } = mockFetch(() => jsonResponse({
    code: 0,
    data: { status: 'ready', token: jwt, user: { user_id: 'u-2' } },
  }))
  const cred = await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher })
  assert.ok(cred !== undefined)
  assert.equal(cred.uid, 'u-2')
  assert.equal(cred.accessToken, jwt)
  assert.equal(cred.extras['bigmodelAccessToken'], undefined)
  assert.equal(cred.extras['zaiAccessToken'], undefined)
})

test('poll ready：数字 user_id / 数字 id 被接受并转为字符串', async () => {
  const jwt = makeUnsignedJwt({ sub: 'fallback-should-not-win' })
  for (const user of [
    { user_id: 1234567890, name: '数字用户' },
    { id: 987654321 },
    { uid: 555 },
    { userId: 777 },
  ]) {
    const { fetcher } = mockFetch(() => jsonResponse({
      code: 0,
      data: { status: 'ready', token: jwt, user },
    }))
    const cred = await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher })
    assert.ok(cred !== undefined)
    const expected = String(
      (user as Record<string, unknown>).user_id
      ?? (user as Record<string, unknown>).id
      ?? (user as Record<string, unknown>).uid
      ?? (user as Record<string, unknown>).userId,
    )
    assert.equal(cred.uid, expected, `数字形态应转成字符串：${JSON.stringify(user)}`)
  }
})

test('poll ready：user 缺失时回落到 JWT payload（数字 user_id / sub 也认）', async () => {
  for (const payload of [
    { user_id: 20261021 },
    { sub: 314159 },
    { userId: 42 },
  ]) {
    const jwt = makeUnsignedJwt(payload)
    const { fetcher } = mockFetch(() => jsonResponse({
      code: 0,
      data: { status: 'ready', token: jwt },
    }))
    const cred = await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher })
    assert.ok(cred !== undefined, `JWT payload ${JSON.stringify(payload)} 应能解出 uid`)
    const expected = String(
      (payload as Record<string, unknown>).user_id
      ?? (payload as Record<string, unknown>).sub
      ?? (payload as Record<string, unknown>).userId,
    )
    assert.equal(cred.uid, expected)
    assert.equal(cred.nickname, expected)
  }
})

test('poll ready：没有 flow.deviceMid 时生成新的 UUID；appVersion 按 flow 沿用', async () => {
  const jwt = makeUnsignedJwt({ user_id: 'u-3' })
  const { fetcher } = mockFetch(() => jsonResponse({
    code: 0,
    data: { status: 'ready', token: jwt, user: { user_id: 'u-3' } },
  }))
  const flow: ZcodeLoginFlow = {
    flowId: 'flow-abc-123',
    authorizeUrl: 'https://bigmodel.cn/login',
    flowSecret: 'b'.repeat(64),
    pollIntervalSec: 2,
    appVersion: '4.3.0',
  }
  const cred = await pollZcodeLogin(flow, AbortSignal.timeout(5_000), { fetcher })
  assert.ok(cred !== undefined)
  assert.match(cred.extras['deviceMid'] ?? '', /^[0-9a-f-]{36}$/i)
  assert.equal(cred.extras['appVersion'], '4.3.0')
})

// ─────────────────────────── poll：终态失败 ───────────────────────────

test('poll：4xx（除 408/429）是终态失败，抛可读 ProviderError', async () => {
  for (const status of [400, 401, 403, 404, 410]) {
    const { fetcher } = mockFetch(() => textResponse('flow not found or forbidden', status))
    await assert.rejects(
      () => pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError, `HTTP ${status} 应抛 ProviderError`)
        assert.equal(err.provider, 'zcode')
        assert.equal(err.httpStatus, status)
        assert.match(err.message, new RegExp(`HTTP ${status}`))
        assert.match(err.message, /flow not found or forbidden/)
        return true
      },
    )
  }
})

test('poll：HTTP 400 + code 3004 抛 kind=zcode_invalid_flow（两步恢复信号）', async () => {
  const { fetcher } = mockFetch(() => jsonResponse({ code: ZCODE_INVALID_FLOW_CODE, msg: 'invalid flow' }, 400))
  await assert.rejects(
    () => pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.equal(err.httpStatus, 400)
      assert.equal(err.kind, 'zcode_invalid_flow')
      assert.match(err.message, /3004/)
      return true
    },
  )
})

test('poll：{code, state} 换票兜底 —— 校验 state 后 POST /oauth/token 用 token 建凭据', async () => {
  const jwt = makeUnsignedJwt({ user_id: 'u-exchange' })
  const flow: ZcodeLoginFlow = {
    ...BASE_FLOW,
    authProvider: 'bigmodel',
    authorizeUrl: 'https://bigmodel.cn/login?state=st-1&redirect=https%3A%2F%2Fzcode.z.ai%2Fapp%2Foauth%2Flogin',
  }
  const { fetcher, calls } = mockFetch((call, index) => {
    if (index === 0) {
      return jsonResponse({ code: 0, data: { status: 'ready', code: 'auth-code-1', state: 'st-1' } })
    }
    return jsonResponse({
      code: 0,
      data: { token: jwt, user: { user_id: 'u-exchange', name: '换票用户' } },
    })
  })
  const cred = await pollZcodeLogin(flow, AbortSignal.timeout(5_000), { fetcher })
  assert.ok(cred !== undefined)
  assert.equal(cred.uid, 'u-exchange')
  assert.equal(cred.accessToken, jwt)
  assert.equal(cred.extras['authProvider'], 'bigmodel')
  assert.equal(calls.length, 2)
  const tokenCall = calls[1]!
  assert.equal(tokenCall.url, ZCODE_OAUTH_TOKEN_URL)
  assert.equal(tokenCall.method, 'POST')
  assert.equal(tokenCall.headers.get('authorization'), `Bearer ${flow.flowSecret}`)
  assert.equal(tokenCall.headers.get('x-platform'), 'win32-x64')
  assert.equal(tokenCall.headers.get('x-device-mid'), 'device-mid-fixed')
  assert.deepEqual(JSON.parse(tokenCall.body), {
    provider: 'bigmodel',
    code: 'auth-code-1',
    redirect_uri: 'https://zcode.z.ai/app/oauth/login',
    state: 'st-1',
  })
})

test('poll：{code, state} 换票时 state 不匹配直接拦截（不发换票请求）', async () => {
  const flow: ZcodeLoginFlow = {
    ...BASE_FLOW,
    authProvider: 'bigmodel',
    authorizeUrl: 'https://bigmodel.cn/login?state=st-1&redirect=https%3A%2F%2Fzcode.z.ai%2Fapp%2Foauth%2Flogin',
  }
  const { fetcher, calls } = mockFetch(() => jsonResponse({
    code: 0,
    data: { status: 'ready', code: 'auth-code-1', state: 'wrong-state' },
  }))
  await assert.rejects(
    () => pollZcodeLogin(flow, AbortSignal.timeout(5_000), { fetcher }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.match(err.message, /state/)
      return true
    },
  )
  assert.equal(calls.length, 1, 'state 不匹配时不得发起换票请求')
})

test('poll：status=failed / expired / cancelled 都抛可读 ProviderError', async () => {
  const cases: Array<{ status: string; pattern: RegExp }> = [
    { status: 'failed', pattern: /拒绝|失败/ },
    { status: 'expired', pattern: /过期/ },
    { status: 'cancelled', pattern: /取消/ },
  ]
  for (const c of cases) {
    const { fetcher } = mockFetch(() => jsonResponse({
      code: 0,
      data: { status: c.status },
    }))
    await assert.rejects(
      () => pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError)
        assert.match(err.message, c.pattern)
        return true
      },
    )
  }
})

test('poll：无法识别的 status 抛可读 ProviderError', async () => {
  const { fetcher } = mockFetch(() => jsonResponse({ code: 0, data: { status: 'weird' } }))
  await assert.rejects(
    () => pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.match(err.message, /状态无法识别/)
      assert.match(err.message, /weird/)
      return true
    },
  )
})

test('poll ready：缺 token 抛明确 ProviderError', async () => {
  const { fetcher } = mockFetch(() => jsonResponse({
    code: 0,
    data: { status: 'ready', user: { user_id: 'u-1' } },
  }))
  await assert.rejects(
    () => pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.match(err.message, /ready.*token/)
      return true
    },
  )
})

test('poll ready：user 与 JWT 都没有可用 user_id 时抛明确 ProviderError', async () => {
  const jwt = makeUnsignedJwt({ token_version: 1, iat: 1 })
  const { fetcher } = mockFetch(() => jsonResponse({
    code: 0,
    data: { status: 'ready', token: jwt, user: { name: '无 id 用户' } },
  }))
  await assert.rejects(
    () => pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.match(err.message, /缺少账号标识/)
      assert.match(err.message, /user_id/)
      return true
    },
  )
})

// ─────────────────────────── 配套：解析 / 请求头 ───────────────────────────

test('parseCredential：数字 user_id（对象字段或 JWT payload）同样可解析', () => {
  const jwt = makeUnsignedJwt({ sub: 987654321 })
  const fromSource = parseCredential({ zcode_jwt: jwt, user_id: 1234567890, device_mid: 'mid-x' })
  assert.equal(fromSource.uid, '1234567890')
  const fromJwt = parseCredential({ zcode_jwt: jwt, device_mid: 'mid-x' })
  assert.equal(fromJwt.uid, '987654321')
  assert.deepEqual(decodeZcodeJwtPayload(jwt)?.['sub'], 987654321)
})

test('推理请求头 X-Platform 也对齐上游 win32-x64', () => {
  const jwt = makeUnsignedJwt({ user_id: 'u-h' })
  const cred = parseCredential({ zcode_jwt: jwt, device_mid: 'mid-h' })
  const headers = buildZcodeHeaders(cred)
  assert.equal(headers['X-Platform'], 'win32-x64')
})
