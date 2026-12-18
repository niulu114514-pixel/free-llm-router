/**
 * DoubaoWork（豆包工作）与 Croli AI（鳄鱼头）供应商全面单元测试。
 *
 * 覆盖：
 * 1. 纯 Web Standard 零 node:* / 零 Buffer 红线校验 & DoubaoWork 绝不调用 Web 写签到接口红线；
 * 2. DoubaoWork：Cookie/凭据解析、纯 HTTP 扫码登录（含 *.doubao.com 跳链白名单）、
 *    动态模型目录与别名映射、SSE block_type 10040/10000 分离与尾部 usage 帧（带空 delta，不发 choices: []）、
 *    HTTP 200 正文额度墙前缀拦截与 UTC+8 恢复时间解析、错误码分流、余额聚合、只读签到查询；
 * 3. Croli：Web Crypto P-256 生成与 P1363→DER 编码交叉验签、严格 6 行 canonical 签名头、
 *    非 *.croli.net 主机拦截、三种凭据导入与 Clerk OAuth PKCE、single-flight 一次性 refresh_token 续期、
 *    云端设备自注册链（含设备上限识别）、模型目录 endpoint 过滤、freeTrialOnly 保护、
 *    400/422 语义重写、x-croli-device-auth 不误清凭据、530/1033 映射、404→bootstrap 开户、
 *    以及每日签到 (+100) + 首聊任务 (+200) 状态机。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash, createPublicKey, generateKeyPairSync, verify as nodeCryptoVerify } from 'node:crypto'

import {
  doubaoworkProvider,
  DOUBAOWORK_PROVIDER_ID,
  DOUBAOWORK_DEFAULT_APP_ID,
  DOUBAOWORK_DEFAULT_PC_VERSION,
  DOUBAOWORK_DEFAULT_WEB_PC_VERSION,
  DOUBAOWORK_FALLBACK_MODELS,
  DoubaoWorkProviderError,
  looksLikeDoubaoWorkCredential,
  parseDoubaoWorkCredential,
  isTrustedDoubaoUrl,
  startDoubaoWorkQrLogin,
  pollDoubaoWorkQrLogin,
  resolveDoubaoWorkModel,
  mapDoubaoWorkReasoningLevel,
  parseDoubaoWorkModels,
  parseDoubaoWorkSsrModels,
  decodeDoubaoWorkToolReply,
  DOUBAOWORK_TOOL_INSTRUCTION,
  parseDoubaoWorkResetAt,
  probeDoubaoWorkQuotaWall,
  classifyDoubaoWorkError,
  buildDoubaoWorkHeaders,
  buildDoubaoWorkQuery,
} from '../src/providers/doubaowork.ts'

import {
  croliProvider,
  CROLI_PROVIDER_ID,
  CROLI_FALLBACK_MODELS,
  CROLI_OAUTH_CLIENT_ID,
  CROLI_REFRESH_LEAD_MS,
  CroliProviderError,
  assertSafeCroliUrl,
  bytesToBase64Url,
  base64UrlToBytes,
  p1363ToDer,
  generateCroliDeviceIdentity,
  importCroliDeviceIdentity,
  buildCroliCanonicalString,
  signCroliRequest,
  stripCroliSignHeaders,
  looksLikeCroliCredential,
  parseCroliCredential,
  startCroliOAuthLogin,
  completeCroliOAuthLogin,
  ensureCroliDeviceAndKey,
  refreshCroliCredential,
  filterAndNormalizeCroliModels,
  classifyCroliHttpError,
  resetCroliRuntimeCaches,
} from '../src/providers/croli.ts'

import { ProviderError, type ProviderCredential } from '../src/providers/types.ts'

// ─────────────────────────── 测试工具 ───────────────────────────

function makeJwt(payload: Record<string, unknown>): string {
  const header = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))
  const body = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)))
  return `${header}.${body}.mock-signature`
}

async function withMockFetch<T>(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    return await handler(url, init)
  }) as typeof fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

function makeSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c))
      controller.close()
    },
  })
}

async function readStreamText(res: Response): Promise<string> {
  return await res.text()
}

// ─────────────────────────── 1. 静态红线检查 ───────────────────────────

test('🔴 纯 Web Standard 红线：doubaowork.ts 与 croli.ts 零 node:* 导入且零 Buffer 使用', () => {
  for (const file of ['src/providers/doubaowork.ts', 'src/providers/croli.ts']) {
    const src = readFileSync(file, 'utf8')
    const importLines = src.split('\n').filter((line) => /^\s*import\b/.test(line))
    for (const line of importLines) {
      assert.ok(!line.includes('node:'), `${file} 不得 import node:* 模块：${line}`)
    }
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n')
    assert.ok(!/\bBuffer\b/.test(stripped), `${file} 剥除注释后不得出现 Buffer 引用`)
  }
})

test('🔴 DoubaoWork 签到红线：代码中严禁出现 Web 写签到接口 /alice/ug/campaign/landing/checkin', () => {
  const src = readFileSync('src/providers/doubaowork.ts', 'utf8')
  const stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n')
  assert.ok(
    !stripped.includes('landing/checkin'),
    'doubaowork.ts 运行代码绝不允许包含 /alice/ug/campaign/landing/checkin 写签到路径',
  )
})

// ─────────────────────────── 2. DoubaoWork 测试 ───────────────────────────

test('DoubaoWork: 凭据解析（裸 Cookie / Cookie JSON / 完整 JSON）与防抢占识别', () => {
  // 1. 裸 Cookie 字符串
  const c1 = parseDoubaoWorkCredential(
    'Cookie: sessionid=sess_abc123; passport_csrf_token=csrf_999; s_v_web_id=verify_xyz; uid_tt=u888',
  )
  assert.equal(c1.provider, DOUBAOWORK_PROVIDER_ID)
  assert.ok(c1.accessToken.includes('sessionid=sess_abc123'))
  assert.equal(c1.extras['passport_csrf_token'], 'csrf_999')
  assert.equal(c1.extras['s_v_web_id'], 'verify_xyz')
  assert.equal(c1.extras['app_id'], DOUBAOWORK_DEFAULT_APP_ID)
  assert.equal(c1.extras['pc_version'], DOUBAOWORK_DEFAULT_WEB_PC_VERSION)
  assert.equal(c1.extras['client_profile'], 'web', '纯 Cookie 导入默认 web 档（aid=497858）')
  assert.ok(/^[1-9]\d{18}$/.test(c1.extras['device_id'] ?? ''))
  assert.ok(c1.uid.startsWith('doubaowork-'))
  assert.ok(!c1.uid.includes('sess_abc123'), 'uid 不得泄露原始 sessionid')

  // 2. Cookie JSON 数组（过滤非 doubao.com 域名）
  const c2 = parseDoubaoWorkCredential([
    { name: 'sessionid_ss', value: 'ss_only_val', domain: '.doubao.com' },
    { name: 'evil', value: 'drop_me', domain: '.evil.com' },
    { name: 'passport_csrf_token', value: 'csrf_arr', domain: 'www.doubao.com' },
  ])
  assert.ok(c2.accessToken.includes('sessionid_ss=ss_only_val'))
  assert.ok(!c2.accessToken.includes('evil=drop_me'))
  assert.equal(c2.extras['passport_csrf_token'], 'csrf_arr')

  // 3. 完整凭据 JSON（web profile + 显式字段）
  const c3 = parseDoubaoWorkCredential({
    provider: 'doubaowork',
    cookie: 'sessionid=s3; s_v_web_id=verify_3',
    user_id_str: '900123456',
    nickname: '测试豆包号',
    device_id: '7400000000000000001',
    web_id: '7400000000000000002',
    app_id: '497858',
    pc_version: '2.36.99',
    client_profile: 'web',
  })
  assert.equal(c3.uid, '900123456')
  assert.equal(c3.nickname, '测试豆包号')
  assert.equal(c3.extras['device_id'], '7400000000000000001')
  assert.equal(c3.extras['web_id'], '7400000000000000002')
  assert.equal(c3.extras['app_id'], '497858')
  assert.equal(c3.extras['pc_version'], '2.36.99')
  assert.equal(c3.extras['client_profile'], 'web')

  // 4. 缺少 sessionid / sessionid_ss 必须抛错
  assert.throws(
    () => parseDoubaoWorkCredential('passport_csrf_token=only_csrf'),
    (err: unknown) => err instanceof ProviderError && /sessionid/.test(err.message),
  )

  // 5. matchesShape 防误判
  assert.equal(looksLikeDoubaoWorkCredential({ cookie: 'sessionid=abc' }), true)
  assert.equal(looksLikeDoubaoWorkCredential({ apiKey: 'sk-generic-123' }), false)
  assert.equal(looksLikeDoubaoWorkCredential({ accessToken: 'csk_1234567890abcdef' }), false)
})

test('DoubaoWork: 纯 HTTP 扫码登录完整链路与非 *.doubao.com 跳链拦截', async () => {
  const seenUrls: string[] = []
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    seenUrls.push(url)

    if (url.includes('/passport/web/get_qrcode/')) {
      return new Response(
        JSON.stringify({
          data: {
            token: 'qr_tok_001',
            qrcode: 'iVBORw0KGgoAAAANSUhEUg==',
            qrcode_index_url: 'https://www.doubao.com/qr?t=1',
            expire_time: Math.floor(Date.now() / 1000) + 180,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'passport_csrf_token=csrf_qr; Path=/' } },
      )
    }

    if (url.includes('/passport/web/check_qrconnect/')) {
      const hdrs = new Headers(init?.headers)
      assert.equal(hdrs.get('x-tt-passport-csrf-token'), 'csrf_qr', 'check_qrconnect 必须携带 x-tt-passport-csrf-token 防 2035 非法请求')
      assert.equal(hdrs.get('origin'), 'https://www.doubao.com')
      assert.ok(!url.includes('service='), '对齐上游 QR_PARAMS：不携带多余 service 参数')
      return new Response(
        JSON.stringify({
          data: {
            error_code: 0,
            status: 'confirmed',
            redirect_url: 'https://www.doubao.com/passport/sso/callback?ticket=ok',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'sessionid=qr_sess_888; Path=/' } },
      )
    }

    if (url.includes('/passport/sso/callback')) {
      return new Response('', {
        status: 302,
        headers: {
          location: 'https://www.doubao.com/chat/',
          'set-cookie': 's_v_web_id=verify_qr_fp; Path=/',
        },
      })
    }

    if (url.includes('/passport/account/info/v2/')) {
      return new Response(
        JSON.stringify({ data: { user_id_str: '77889900', name: '扫码用户' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url === 'https://www.doubao.com/chat/') {
      const html = `<html><script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"aid":"1044603","pc_version":"2.36.11","launchCore":{"web_id":"7499887766554433221"}}}}};</script></html>`
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
    }

    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const started = await startDoubaoWorkQrLogin(undefined, mockFetch)
  assert.equal(started.token, 'qr_tok_001')
  assert.ok(started.qrcode.startsWith('data:image/png;base64,'))
  assert.equal(started.cookies['passport_csrf_token'], 'csrf_qr')

  const polled = await pollDoubaoWorkQrLogin(started, undefined, mockFetch)
  assert.equal(polled.status, 'confirmed')
  assert.equal(polled.userId, '77889900')
  assert.equal(polled.webId, '7499887766554433221')
  assert.equal(polled.credential?.uid, '77889900')
  assert.equal(polled.credential?.nickname, '扫码用户')
  assert.ok(polled.credential?.accessToken.includes('sessionid=qr_sess_888'))
  assert.equal(polled.credential?.extras['web_id'], '7499887766554433221')

  // 白名单防外泄校验
  assert.equal(isTrustedDoubaoUrl('https://accounts.doubao.com/passport/web/get_qrcode/'), true)
  assert.equal(isTrustedDoubaoUrl('https://evil.com/doubao.com'), false)
  assert.equal(isTrustedDoubaoUrl('http://www.doubao.com/'), false)

  // 恶意 redirect_url 必须立即拦截
  const evilFetch = (async () =>
    new Response(
      JSON.stringify({ data: { status: 'confirmed', redirect_url: 'https://evil.example.com/steal' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  await assert.rejects(
    () => pollDoubaoWorkQrLogin({ token: 'tok' }, undefined, evilFetch),
    (err: unknown) => err instanceof ProviderError && /白名单/.test(err.message),
  )

  // error_code=2035 等上游业务拒绝对话绝不可静默映射为 waiting 死转圈
  const err2035Fetch = (async () =>
    new Response(
      JSON.stringify({ data: { error_code: 2035, description: '非法请求' }, message: 'error' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  await assert.rejects(
    () => pollDoubaoWorkQrLogin({ token: 'tok', cookies: { passport_csrf_token: 'c1' } }, undefined, err2035Fetch),
    (err: unknown) => err instanceof ProviderError && /2035/.test(err.message) && err.retryable === false,
  )

  // 2156 是 Passport 短时频控：必须 retryable=true（保住登录会话），不能当终态销毁二维码
  const err2156Fetch = (async () =>
    new Response(
      JSON.stringify({ data: { error_code: 2156, description: '请求过于频繁' }, message: 'error' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  await assert.rejects(
    () => pollDoubaoWorkQrLogin({ token: 'tok', cookies: { passport_csrf_token: 'c1' } }, undefined, err2156Fetch),
    (err: unknown) => err instanceof ProviderError && /2156/.test(err.message) && err.retryable === true,
  )
})

test('DoubaoWork: 动态模型目录解析、8 模型兜底表、别名映射与思考档位映射', async () => {
  // 别名映射
  assert.equal(resolveDoubaoWorkModel('deepseek-v4.1-flash'), 'person-deepseek-v4-1-flash-261017')
  assert.equal(resolveDoubaoWorkModel('doubao-2.1-lite'), 'seed-lite-7b')
  assert.equal(resolveDoubaoWorkModel('glm-5.3-flash'), 'person-glm-5-3-flash-261111')
  assert.equal(resolveDoubaoWorkModel('kimi-k3.1-pro-highspeed'), 'person-kimi-k3-1-pro-highspeed-261111')
  assert.equal(resolveDoubaoWorkModel('person-custom-new-model'), 'person-custom-new-model')

  // 思考档位映射
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'low' }), 3)
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'medium' }), 4)
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'high' }), 5)
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'xhigh' }), 6)
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'max' }), 7)

  // 解析 active_switch_conf.menu_conf_v2
  const parsed = parseDoubaoWorkModels({
    data: {
      active_switch_conf: {
        menu_conf_v2: {
          mode_list: {
            item_list: [
              {
                mode_id: '3',
                default_conversation_mode: 'office',
                model_list: {
                  item_list: [
                    {
                      model_item_key: 'person-deepseek-v4-1-flash-261017',
                      name: 'DeepSeek V4.1 Flash',
                      agent_mode: 1,
                      conversation_mode_list: ['office'],
                      tag_list: [{ text: '限时优惠 0.01x' }],
                      model_extra_params: { total_window_size: '300000' },
                      reasoning_effort_config: {
                        default_level: 5,
                        option_list: [{ level: 3 }, { level: 4 }, { level: 5 }, { level: 6 }, { level: 7 }],
                      },
                    },
                    {
                      model_item_key: 'person-locked-pro',
                      name: 'Locked Model',
                      subscribe_config: { need_upgrade: true },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  })
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]?.id, 'person-deepseek-v4-1-flash-261017')
  assert.equal(parsed[0]?.priceFactor, 0.01)
  assert.deepEqual(parsed[0]?.reasoningEfforts, ['low', 'medium', 'high', 'xhigh', 'max'])

  // magpie 结构：/chat/ SSR 内联 modeSelectData.menuConfV2.mode_list.item_list[].model_list.item_list
  const ssrData = {
    modeSelectData: {
      menuConfV2: {
        mode_list: {
          item_list: [{
            mode_id: '3',
            default_conversation_mode: 'office',
            agent_mode: 1,
            model_list: {
              item_list: [{
                model_item_key: 'person-kimi-k3-261111',
                name: 'Kimi K3',
                agent_mode: 1,
                item_id: 10001,
                conversation_mode_list: ['office'],
                tag_list: [{ text: '1.48x' }],
                model_extra_params: { total_window_size: '300000', memory_profile: '300k_230' },
                reasoning_effort_config: { default_level: 5, option_list: [{ level: 3 }, { level: 4 }, { level: 5 }, { level: 6 }, { level: 7 }] },
              }],
            },
          }],
        },
      },
    },
  }
  const html = `<html><script>window.__x = ${JSON.stringify(ssrData)};</script></html>`
  const ssrModels = parseDoubaoWorkSsrModels(html)
  assert.equal(ssrModels.length, 1)
  assert.equal(ssrModels[0]?.id, 'person-kimi-k3-261111')
  assert.equal(ssrModels[0]?.priceFactor, 1.48)

  // 动态接口失败回退 8 个已实测模型
  const cred = parseDoubaoWorkCredential('sessionid=s_models; passport_csrf_token=csrf1')
  const fallbackList = await withMockFetch(
    async () => new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } }),
    () => doubaoworkProvider.listModels(cred, new AbortController().signal),
  )
  assert.equal(fallbackList.length, 8)
  assert.deepEqual(
    fallbackList.map((m) => m.id),
    DOUBAOWORK_FALLBACK_MODELS.map((m) => m.id),
  )
})

test('DoubaoWork: 工具桥接（tools → 提示协议 → JSON 解析为 OpenAI tool_calls）', async () => {
  assert.ok(DOUBAOWORK_TOOL_INSTRUCTION.includes('tool_calls'))
  const parsed = decodeDoubaoWorkToolReply(
    '好的，我来调用：\n```json\n{"content":"","tool_calls":[{"name":"get_weather","arguments":{"city":"北京"}}]}\n```',
  )
  assert.ok(parsed !== undefined)
  assert.equal(parsed!.toolCalls.length, 1)
  assert.equal(parsed!.toolCalls[0]!.function.name, 'get_weather')
  assert.deepEqual(JSON.parse(parsed!.toolCalls[0]!.function.arguments), { city: '北京' })
  // 普通正文原样（不误判）
  assert.equal(decodeDoubaoWorkToolReply('你好，这是一段普通回答'), undefined)
  // 包裹成 {"content":"..."} 的普通回答也被拆出正文
  const wrapped = decodeDoubaoWorkToolReply('{"content":"你好"}')
  assert.equal(wrapped?.content, '你好')
  assert.equal(wrapped?.toolCalls.length, 0)

  // 真实 chat() 路径：带 tools 时必须把工具指令注入提示词，并输出 tool_calls 帧
  const cred = parseDoubaoWorkCredential({
    provider: 'doubaowork',
    cookie: 'sessionid=s_tool; passport_csrf_token=csrf_tool',
    context_resolved: '1',
  })
  let capturedPrompt = ''
  let capturedBody: Record<string, unknown> = {}
  const sse = [
    'event: STREAM_CHUNK\ndata: {"message_id":"m1","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b1","block_type":10000,"content":{"text_block":{"text":"{\\"content\\":\\"\\",\\"tool_calls\\":[{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"北京\\"}}]}"}}}]}}]}\n\n',
    'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n',
  ]
  const res = await withMockFetch(
    async (url, init) => {
      if (url.includes('/alice/user/launch')) return new Response('{"code":0,"data":{}}', { status: 200 })
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      const option = capturedBody['option'] as Record<string, unknown>
      const msgs = capturedBody['messages'] as Array<Record<string, unknown>>
      const blocks = msgs[0]?.['content_block'] as Array<Record<string, unknown>>
      const content = blocks?.[0]?.['content'] as Record<string, unknown>
      capturedPrompt = String((content['text_block'] as Record<string, unknown>)['text'] ?? '')
      return new Response(makeSseStream(sse), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    () =>
      doubaoworkProvider.chat(cred, {
        model: 'deepseek-v4.1-flash',
        body: {
          messages: [{ role: 'user', content: '北京天气如何' }],
          tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
          tool_choice: 'auto',
          stream: true,
        },
        signal: new AbortController().signal,
      }),
  )
  assert.ok(capturedPrompt.includes('工具传输协议'))
  assert.ok(capturedPrompt.includes('get_weather'))
  const raw = await readStreamText(res)
  assert.match(raw, /"tool_calls":\[\{"index":0,"id":"call_/ )
  assert.match(raw, /"finish_reason":"tool_calls"/)
  assert.match(raw, /"name":"get_weather"/)
})

test('DoubaoWork: SSE 精确分离 block_type 10040 (思考) 与 10000 (正文)，尾部 usage 帧带空 delta 不发 choices:[]', async () => {
  const cred = parseDoubaoWorkCredential('sessionid=s_chat; passport_csrf_token=csrf_chat; s_v_web_id=verify_123')
  let capturedUrl = ''
  let capturedHeaders: Record<string, string> = {}
  let capturedBody: Record<string, unknown> = {}

  const sseChunks = [
    'event: STREAM_CHUNK\ndata: {"message_id":"m1","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b_think","block_type":10040,"content":{"text_block":{"text":"先思考一下"}}}]}}]}\n\n',
    'event: CHUNK_DELTA\ndata: {"text":"，再给结论。"}\n\n',
    'event: STREAM_CHUNK\ndata: {"message_id":"m1","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b_text","block_type":10000,"content":{"text_block":{"text":"Hello DoubaoWork!"}}}]}}]}\n\n',
    'event: CHUNK_DELTA\ndata: {"text":" 回答完成。"}\n\n',
    // FULL_MSG_NOTIFY 携带已有全量内容，不应重复输出
    'event: FULL_MSG_NOTIFY\ndata: {"message":{"message_id":"m1","user_type":2,"content_block":[{"block_id":"b_text","block_type":10000,"content":{"text_block":{"text":"Hello DoubaoWork! 回答完成。"}}}]}}\n\n',
    // patch_object=50 携带上游真实 context_window_usage
    'event: STREAM_CHUNK\ndata: {"message_id":"m1","patch_op":[{"patch_object":50,"patch_value":{"ext":{"context_window_usage":"{\\"system_prompt\\":100,\\"messages\\":50}"}}}]}\n\n',
    'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n',
  ]

  const res = await withMockFetch(
    async (url, init) => {
      if (url.includes('/alice/user/launch')) {
        return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      capturedUrl = url
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(makeSseStream(sseChunks), {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      })
    },
    () =>
      doubaoworkProvider.chat(cred, {
        model: 'deepseek-v4.1-flash',
        body: {
          messages: [{ role: 'user', content: '你好' }],
          reasoning_effort: 'xhigh',
          stream: true,
        },
        signal: new AbortController().signal,
      }),
  )

  // 验证公共 Query、官方 Web 档请求头与思考档位
  assert.ok(capturedUrl.includes('aid=497858'), '默认 web 档使用 aid=497858')
  assert.ok(capturedUrl.includes('web_platform=browser'))
  assert.ok(capturedUrl.includes('pc_version=3.50.1'))
  assert.ok(capturedUrl.includes('tz_name=Asia%2FShanghai'))
  assert.ok(!(capturedHeaders['User-Agent'] ?? '').includes('SamanthaDoubaoWork'), 'web 档 UA 是纯 Chrome')
  assert.ok((capturedHeaders['User-Agent'] ?? '').includes('Chrome/147.0.0.0'))
  assert.equal(capturedHeaders['x-tt-passport-csrf-token'], 'csrf_chat')
  assert.equal(capturedHeaders['x-ttnet-bypass-decompression'], '1')
  const option = capturedBody['option'] as Record<string, unknown>
  const modelConfig = option['model_config'] as Record<string, unknown>
  assert.equal(modelConfig['model_item_key'], 'person-deepseek-v4-1-flash-261017')
  assert.equal(modelConfig['reasoning_effort'], 6)

  // 验证 OpenAI SSE 输出帧
  const text = await readStreamText(res)
  const dataLines = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6).trim())

  assert.equal(dataLines[dataLines.length - 1], '[DONE]')
  const frames = dataLines
    .slice(0, -1)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

  let reasoning = ''
  let content = ''
  let sawUsageFrame = false
  for (const frame of frames) {
    const choices = frame['choices'] as Array<Record<string, unknown>>
    assert.ok(Array.isArray(choices) && choices.length === 1, '绝不能发出 choices: [] 空数组帧')
    const delta = choices[0]?.['delta'] as Record<string, unknown>
    if (typeof delta?.['reasoning_content'] === 'string') reasoning += delta['reasoning_content']
    if (typeof delta?.['content'] === 'string') content += delta['content']
    if (frame['usage']) {
      sawUsageFrame = true
      assert.deepEqual(delta, {}, '尾部 usage 帧必须带空 delta: {}')
      const usage = frame['usage'] as Record<string, number>
      assert.equal(usage['prompt_tokens'], 150)
      assert.ok((usage['completion_tokens'] ?? 0) > 0)
    }
  }
  assert.equal(reasoning, '先思考一下，再给结论。')
  assert.equal(content, 'Hello DoubaoWork! 回答完成。')
  assert.equal(sawUsageFrame, true)
})

test('🔴 DoubaoWork: HTTP 200 正文额度墙前缀拦截、UTC+8 恢复时间解析与正常回复不拖慢首字', async () => {
  // 1. 恢复时间解析（UTC+8 → UTC epoch ms）
  const fixedNow = Date.UTC(2026, 11, 10, 4, 0, 0) // 2026-12-10 12:00:00 UTC+8
  const r1 = parseDoubaoWorkResetAt('近 7 天免费额度已用完，预计12月11日 19:57 恢复', fixedNow)
  assert.ok(r1 !== undefined)
  assert.equal(new Date(r1).toISOString(), '2026-12-11T11:57:00.000Z')

  const r2 = parseDoubaoWorkResetAt('您的额度已用尽，预计 2026-12-12 08:30 恢复', fixedNow)
  assert.ok(r2 !== undefined)
  assert.equal(new Date(r2).toISOString(), '2026-12-12T00:30:00.000Z')

  // 2. 正常正文首块不匹配即立刻放行（hold === false）
  const fastPass = probeDoubaoWorkQuotaWall('好的，我来帮你写一个快速排序算法')
  assert.equal(fastPass.wall, false)
  assert.equal(fastPass.hold, false)
  // 正常回复以「预计…恢复」开头不得被误判成额度墙
  const notWall = probeDoubaoWorkQuotaWall('预计明天 08:30 恢复后可以继续做这件事，建议先备份')
  assert.equal(notWall.wall, false)

  // 3. 真实流式场景：HTTP 200 分片吐出额度墙 → 中止流并抛 429 retryable=true + resetsAt
  const cred = parseDoubaoWorkCredential('sessionid=s_wall')
  let canceled = false
  const wallStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      controller.enqueue(
        enc.encode(
          'event: STREAM_CHUNK\ndata: {"message_id":"w1","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b1","block_type":10000,"content":{"text_block":{"text":"近 7 天免费额度"}}}]}}]}\n\n',
        ),
      )
      controller.enqueue(
        enc.encode('event: CHUNK_DELTA\ndata: {"text":"已用完，预计12月11日 19:57 恢复"}\n\n'),
      )
      controller.enqueue(enc.encode('event: SSE_REPLY_END\ndata: {"end_type":3}\n\n'))
    },
    cancel() {
      canceled = true
    },
  })

  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => {
          if (String(url).includes('/alice/user/launch')) {
            return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response(wallStream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        },
        () =>
          doubaoworkProvider.chat(cred, {
            model: 'deepseek-v4.1-flash',
            body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
            signal: new AbortController().signal,
          }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof DoubaoWorkProviderError)
      assert.equal(err.httpStatus, 429)
      assert.equal(err.retryable, true)
      assert.equal(err.category, 'quota_wall')
      assert.ok(err.resetsAt !== undefined && err.resetsAt > 0, '必须解析出 resetsAt')
      assert.ok(err.message.includes('UTC+8'), '错误信息中应含 UTC+8 恢复时刻')
      return true
    },
  )
  assert.equal(canceled, true, '命中额度墙后必须立即中止上游流')
})

test('DoubaoWork: 错误码精准分流（鉴权 / 风控含 decision / 限流无 decision / 参数错不罚号）', () => {
  // 鉴权失效（含 passport 账号接口的 data.error_code=13 信封形态）
  for (const code of [710012000, 710012001]) {
    const c = classifyDoubaoWorkError(200, { error_code: code, error_msg: 'login invalid' })
    assert.equal(c.category, 'auth')
    assert.equal(c.httpStatus, 401)
    assert.equal(c.retryable, false)
  }
  assert.equal(classifyDoubaoWorkError(401, {}).category, 'auth')
  const code13 = classifyDoubaoWorkError(200, { message: 'error', data: { error_code: 13, description: '会话过期，请重新登录' } })
  assert.equal(code13.category, 'auth')
  assert.equal(code13.httpStatus, 401)
  assert.match(code13.message, /会话过期/)

  // 风控冷却（403 / 412 / 710022002 / 710022004 / 712010702 / 含 decision 的 710012004）
  for (const code of [710022002, 710022004, 712010702]) {
    const c = classifyDoubaoWorkError(200, { error_code: code, error_msg: 'challenge' })
    assert.equal(c.category, 'risk')
    assert.equal(c.httpStatus, 403)
    assert.equal(c.retryable, true)
  }
  assert.equal(classifyDoubaoWorkError(412, {}).category, 'risk')
  const risk12004 = classifyDoubaoWorkError(200, {
    error_code: 710012004,
    error_msg: 'rate limited',
    extra: { decision: '{"subtype":"semantic_reasoning"}' },
  })
  assert.equal(risk12004.category, 'risk')
  assert.equal(risk12004.httpStatus, 403)
  assert.equal(risk12004.retryable, true)

  // 限流（429 / 710022005 / 710022006 / 无 decision 的 710012004）
  for (const code of [710022005, 710022006, 710012004]) {
    const c = classifyDoubaoWorkError(200, { error_code: code, error_msg: 'rate limited' })
    assert.equal(c.category, 'rate_limit')
    assert.equal(c.httpStatus, 429)
    assert.equal(c.retryable, true)
  }

  // 参数错不罚号（710010202 / 710020202）
  for (const code of [710010202, 710020202]) {
    const c = classifyDoubaoWorkError(200, { error_code: code, error_msg: 'common invalid param' })
    assert.equal(c.category, 'bad_request')
    assert.equal(c.httpStatus, 400)
    assert.equal(c.retryable, false)
    assert.equal(doubaoworkProvider.shouldRotate?.(400, String(code)), false)
  }
})

test('DoubaoWork: balance() 三接口聚合（含免费体验次数卡）与 checkin() 严格只读绝不触发写端点', async () => {
  const cred = parseDoubaoWorkCredential('sessionid=s_bal; passport_csrf_token=csrf_b')
  const calledPaths: string[] = []

  const bal = await withMockFetch(
    async (url) => {
      calledPaths.push(new URL(url).pathname)
      if (url.includes('/quota/summary/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              incentive_quota_section: {
                window_limit_groups: [
                  {
                    feature_group_name: '活动赠送额度',
                    window_limits: [{ total_amount: 1000, used_amount: 200, end_time: 1800000000 }],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/subscription/overview/')) {
        return new Response(
          JSON.stringify({ code: 0, data: { current_subscription: { end_time: 1810000000 } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/marketing/card/list/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              cards: [
                {
                  source_display_text: '新客免费体验',
                  card_key: 'free_trial_card',
                  expire_time: '2026-12-20T00:00:00Z',
                  track_params: { card_balance: 30 },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{"code":0,"data":{}}', { status: 200 })
    },
    () => doubaoworkProvider.balance!(cred, new AbortController().signal),
  )

  assert.equal(bal.total, 830) // 800 活动余量 + 30 次数卡
  assert.equal(bal.packages.length, 2)
  assert.ok(bal.packages.some((p) => p.name.includes('新客免费体验') && p.amount === 30))
  assert.ok(bal.earliestExpiry > 0)

  // 只读签到查询：严格验证只访问 launch + v3/detail，绝不访问 landing/checkin
  const checkinPaths: string[] = []
  const ck = await withMockFetch(
    async (url) => {
      checkinPaths.push(new URL(url).pathname)
      if (url.includes('/alice/user/launch')) {
        return new Response(
          JSON.stringify({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'pc_incentive_task_mvp_v3' } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/alice/ug/campaign/v3/detail/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              tasks: [
                {
                  campaign_code: 'daily_signin',
                  task_status: 2,
                  daily_checkin: {
                    checked_in_today: false,
                    continuous_days: 4,
                    reward: { reward_amount: 200 },
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`意外的端点调用：${url}`)
    },
    () => doubaoworkProvider.checkin!(cred, new AbortController().signal),
  )

  assert.equal(ck.alreadyDone, false)
  assert.equal(ck.gained, 0)
  assert.equal(ck.requiresManual, true, '只读查询未代签：必须标记 requiresManual，调用方不得记签到日')
  assert.ok(ck.detail.includes('连续签到 4 天'))
  assert.ok(ck.detail.includes('710010702'))
  assert.ok(!checkinPaths.some((p) => p.includes('landing/checkin')), '绝不能调用写签到接口')
  assert.ok(checkinPaths.includes('/alice/ug/campaign/v3/detail/'))

  // Query & Header sanity check
  const q = buildDoubaoWorkQuery(cred)
  assert.equal(q.get('aid'), DOUBAOWORK_DEFAULT_APP_ID)
  const h = buildDoubaoWorkHeaders(cred, { stream: true })
  assert.equal(h['x-tt-passport-csrf-token'], 'csrf_b')
})

// ─────────────────────────── 3. Croli 测试 ───────────────────────────

test('Croli: Web Crypto ECDSA P-256 生成 + p1363ToDer 边界编码校验 + Node 交叉验签', async () => {
  // 1. p1363ToDer 四类边界编码校验
  const sigLeadingZeroAndHighBit = new Uint8Array(64)
  // r = [0x00, 0x00, 0x80, 0x01, ...0] → 去前导 0 后首字节 0x80 >= 0x80，需补回一个 0x00（总长 31）
  sigLeadingZeroAndHighBit[2] = 0x80
  sigLeadingZeroAndHighBit[3] = 0x01
  // s = [0x00, 0x00, ..., 0x7f] → 去前导 0 后剩单字节 [0x7f]（总长 1）
  sigLeadingZeroAndHighBit[63] = 0x7f

  const der = p1363ToDer(sigLeadingZeroAndHighBit)
  assert.equal(der[0], 0x30, '外层必须是 ASN.1 SEQUENCE (0x30)')
  assert.equal(der[1], der.length - 2)
  assert.equal(der[2], 0x02, 'r 必须是 ASN.1 INTEGER (0x02)')
  assert.equal(der[3], 31, 'r 长度应为 30 字节去零 + 1 字节补零 = 31')
  assert.equal(der[4], 0x00, 'r 高位为 1 必须补 0x00')
  assert.equal(der[5], 0x80)
  const sOffset = 2 + 2 + 31
  assert.equal(der[sOffset], 0x02, 's 必须是 ASN.1 INTEGER (0x02)')
  assert.equal(der[sOffset + 1], 1)
  assert.equal(der[sOffset + 2], 0x7f)

  // 2. 生成设备身份并校验 65B 未压缩公钥点与 deviceId
  const dev1 = await generateCroliDeviceIdentity('stable-user-42')
  const dev2 = await generateCroliDeviceIdentity('stable-user-42')
  assert.equal(base64UrlToBytes(dev1.publicKey).length, 65)
  assert.equal(base64UrlToBytes(dev1.publicKey)[0], 0x04)
  assert.match(dev1.deviceId, /^[0-9a-f]{64}$/)
  assert.equal(dev1.machineHash, dev2.machineHash, '相同 stableSeed 必须产出一致 machineHash')

  // 3. JWK 重新导入还原一致 deviceId
  const reimported = await importCroliDeviceIdentity(dev1.privateJwk, 'stable-user-42')
  assert.equal(reimported.deviceId, dev1.deviceId)
  assert.equal(reimported.publicKey, dev1.publicKey)

  // 4. 严格 6 行 canonical 串 + 4 个签名头 + 用 Node crypto DER 独立交叉验签
  const bodyStr = JSON.stringify({ model: 'DeepSeek-V4.1-Flash', messages: [{ role: 'user', content: 'hi' }] })
  const gatewayKey = 'csk_test_gateway_key_123456'
  const canonical = await buildCroliCanonicalString({
    method: 'post',
    pathname: '/v1/chat/completions',
    timestamp: '1765350000',
    nonce: '0123456789abcdef0123456789abcdef',
    bodyBytes: bodyStr,
    gatewayKey,
  })
  const lines = canonical.split('\n')
  assert.equal(lines.length, 6, 'canonical 串必须严格为 6 行')
  assert.equal(lines[0], 'POST')
  assert.equal(lines[1], '/v1/chat/completions')
  assert.equal(lines[2], '1765350000')
  assert.equal(lines[3], '0123456789abcdef0123456789abcdef')
  assert.match(lines[4] ?? '', /^[0-9a-f]{64}$/)
  assert.match(lines[5] ?? '', /^[0-9a-f]{64}$/)

  const signed = await signCroliRequest({
    method: 'POST',
    pathname: '/v1/chat/completions',
    bodyBytes: bodyStr,
    gatewayKey,
    device: dev1,
    timestamp: '1765350000',
    nonce: '0123456789abcdef0123456789abcdef',
  })
  assert.equal(signed['x-croli-device-id'], dev1.deviceId)
  assert.equal(signed['x-croli-timestamp'], '1765350000')
  assert.equal(signed['x-croli-nonce'], '0123456789abcdef0123456789abcdef')
  assert.ok(!signed['x-croli-signature'].includes('='), 'base64url 签名不得带 = padding')

  // 用 Node 原生 crypto 以 DER 编码验证 Web Crypto + p1363ToDer 产出的签名！
  const pubKeyObj = createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: dev1.privateJwk.x, y: dev1.privateJwk.y },
    format: 'jwk',
  })
  const derBytes = base64UrlToBytes(signed['x-croli-signature'])
  const verified = nodeCryptoVerify(
    'sha256',
    new TextEncoder().encode(canonical),
    { key: pubKeyObj, dsaEncoding: 'der' },
    derBytes,
  )
  assert.equal(verified, true, 'Web Crypto P1363→DER 签名必须能通过独立 DER 验签')

  // 清除外部旧 x-croli-* 头
  const cleaned = stripCroliSignHeaders({
    'x-croli-device-id': 'old',
    'X-Croli-Signature': 'old-sig',
    'Content-Type': 'application/json',
  })
  assert.deepEqual(cleaned, { 'Content-Type': 'application/json' })
})

test('Croli: 主机安全锁、三种凭据导入、Clerk OAuth PKCE 与 single-flight 一次性 refresh 续期', async () => {
  resetCroliRuntimeCaches()

  // 1. 主机安全锁
  assert.equal(assertSafeCroliUrl('https://ds.croli.net/v1/models').hostname, 'ds.croli.net')
  assert.equal(assertSafeCroliUrl('https://clerk.croli.net/oauth/token').hostname, 'clerk.croli.net')
  assert.throws(() => assertSafeCroliUrl('http://ds.croli.net/v1/models'))
  assert.throws(() => assertSafeCroliUrl('https://evil-croli.net/v1/models'))
  assert.throws(() => assertSafeCroliUrl('https://ds.croli.net.evil.com/v1/models'))

  // 2. 三种导入方式
  const jwt = makeJwt({ sub: 'user_croli_001', client_id: CROLI_OAUTH_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600 })
  const fromDesktop = parseCroliCredential({
    access_token: jwt,
    refresh_token: 'rt_one_time_1',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  })
  assert.equal(fromDesktop.uid, 'user_croli_001')
  assert.equal(fromDesktop.refreshToken, 'rt_one_time_1')
  assert.equal(fromDesktop.extras['croliAccessToken'], jwt)

  const dev = await generateCroliDeviceIdentity('direct-csk')
  const fromDirectCsk = parseCroliCredential({
    gatewayKey: 'csk_direct_imported_999999',
    devicePrivateJwk: dev.privateJwk,
    deviceRegistered: true,
  })
  assert.equal(fromDirectCsk.accessToken, 'csk_direct_imported_999999')
  assert.ok(fromDirectCsk.extras['devicePrivateJwk'])

  // 判别式防抢占
  assert.equal(looksLikeCroliCredential({ apiKey: 'csk_1234567890abcd' }), true)
  assert.equal(looksLikeCroliCredential({ access_token: jwt }), true)
  assert.equal(looksLikeCroliCredential({ apiKey: 'sk-opencode-123' }), false)

  // 3. Clerk OAuth PKCE 流程（含 state 校验）
  const oauth = await startCroliOAuthLogin()
  assert.ok(oauth.url.includes(`client_id=${CROLI_OAUTH_CLIENT_ID}`))
  assert.ok(oauth.url.includes('code_challenge_method=S256'))
  assert.ok(oauth.url.includes('scope=profile+email+offline_access'))

  const oauthCred = await completeCroliOAuthLogin(
    {
      callbackInput: `http://127.0.0.1:18616/callback?code=auth_code_xyz&state=${oauth.state}`,
      verifier: oauth.verifier,
      state: oauth.state,
      redirectUri: oauth.redirectUri,
    },
    undefined,
    (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/oauth/token')) {
        return new Response(
          JSON.stringify({ access_token: jwt, refresh_token: 'rt_oauth_new', expires_in: 86400 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ sub: 'user_croli_001', email: 'alice@croli.test' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch,
  )
  assert.equal(oauthCred.uid, 'user_croli_001')
  assert.equal(oauthCred.nickname, 'alice@croli.test')

  // 4. Refresh：>6h 跳过；<6h 并发 single-flight 只发一次请求；sub 不匹配抛错
  const freshCred: ProviderCredential = {
    ...fromDesktop,
    expiresAt: Date.now() + CROLI_REFRESH_LEAD_MS + 60_000,
  }
  let refreshHits = 0
  const skipped = await refreshCroliCredential(freshCred, new AbortController().signal, {
    fetchImpl: (async () => {
      refreshHits += 1
      return new Response('{}', { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(refreshHits, 0, '剩余 > 6 小时不得提前消耗一次性 refresh_token')
  assert.equal(skipped.refreshToken, freshCred.refreshToken)

  // 并发 single-flight
  const expiringCred: ProviderCredential = {
    ...fromDesktop,
    expiresAt: Date.now() + 30 * 60_000,
  }
  const renewedJwt = makeJwt({ sub: 'user_croli_001', client_id: CROLI_OAUTH_CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 86400 })
  let singleFlightCalls = 0
  const mockRefreshFetch = (async () => {
    singleFlightCalls += 1
    await new Promise((r) => setTimeout(r, 20))
    return new Response(
      JSON.stringify({ access_token: renewedJwt, refresh_token: 'rt_rotated_2', expires_in: 86400 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  const [rA, rB] = await Promise.all([
    refreshCroliCredential(expiringCred, new AbortController().signal, { fetchImpl: mockRefreshFetch }),
    refreshCroliCredential(expiringCred, new AbortController().signal, { fetchImpl: mockRefreshFetch }),
  ])
  assert.equal(singleFlightCalls, 1, '同 uid 并发续期必须 single-flight 只发 1 次请求')
  assert.equal(rA.refreshToken, 'rt_rotated_2')
  assert.equal(rB.refreshToken, 'rt_rotated_2')

  // sub !== uid 必须拒绝
  const wrongSubJwt = makeJwt({ sub: 'user_OTHER_999', exp: Math.floor(Date.now() / 1000) + 86400 })
  await assert.rejects(
    () =>
      refreshCroliCredential(expiringCred, new AbortController().signal, {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ access_token: wrongSubJwt, refresh_token: 'rt_wrong', expires_in: 86400 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      }),
    (err: unknown) => err instanceof CroliProviderError && err.code === 'croli_refresh_sub_mismatch',
  )
})

test('Croli: 云端设备自注册链（challenge → DER 签名 → register → relay/search）与设备上限识别', async () => {
  resetCroliRuntimeCaches()
  const jwt = makeJwt({ sub: 'user_reg_01', exp: Math.floor(Date.now() / 1000) + 7200 })
  const cred = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_reg' })

  const steps: string[] = []
  let registerPayload: Record<string, unknown> = {}

  const resolved = await ensureCroliDeviceAndKey(cred, undefined, {
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      steps.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`)
      if (url.endsWith('/relay/api/device/challenge')) {
        return new Response(JSON.stringify({ challenge: 'ch_nonce_abc123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/relay/api/device/register')) {
        registerPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ success: true, deviceId: registerPayload['deviceId'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/relay/api/relay/search')) {
        return new Response(
          JSON.stringify({
            resources: [{ url: 'https://ds.croli.net/v1', sk: 'csk_cloud_issued_777777', models: ['DeepSeek-V4.1-Flash'] }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch,
  })

  assert.deepEqual(steps, [
    'POST /relay/api/device/challenge',
    'POST /relay/api/device/register',
    'GET /relay/api/relay/search',
  ])
  assert.equal(resolved.gatewayKey, 'csk_cloud_issued_777777')
  assert.equal(resolved.registered, true)

  // 用 Node crypto 验签设备注册签名 croli-device-register\n<challenge>\n<machineHash>
  const pubKeyObj = createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: resolved.device.privateJwk.x, y: resolved.device.privateJwk.y },
    format: 'jwk',
  })
  const regCanonical = `croli-device-register\nch_nonce_abc123\n${String(registerPayload['machineHash'])}`
  const regVerified = nodeCryptoVerify(
    'sha256',
    new TextEncoder().encode(regCanonical),
    { key: pubKeyObj, dsaEncoding: 'der' },
    base64UrlToBytes(String(registerPayload['signature'])),
  )
  assert.equal(regVerified, true, '设备注册 DER 签名必须验签通过')

  // 验证 account_device_limit 与 device_account_limit 严格识别
  for (const limitErr of ['account_device_limit', 'device_account_limit']) {
    resetCroliRuntimeCaches()
    const fresh = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_lim' })
    await assert.rejects(
      () =>
        ensureCroliDeviceAndKey(fresh, undefined, {
          fetchImpl: (async (input: string | URL | Request) => {
            const url = String(input)
            if (url.endsWith('/challenge')) {
              return new Response(JSON.stringify({ challenge: 'ch_lim' }), { status: 200 })
            }
            return new Response(JSON.stringify({ success: false, error: limitErr }), { status: 403 })
          }) as typeof fetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof CroliProviderError)
        assert.equal(err.code, limitErr)
        assert.equal(err.category, 'device_limit')
        assert.equal(err.shouldClearSession, false, '设备上限不得误清会话凭据')
        return true
      },
    )
  }
})

test('Croli: supported_endpoint_types 过滤、chat 透传心跳/思考与 freeTrialOnly 保护', async () => {
  resetCroliRuntimeCaches()

  // 1. 模型目录过滤：剔除非 openai 与下架模型
  const filtered = filterAndNormalizeCroliModels({
    data: [
      { id: 'bytedance-seed/seedream-5-5', supported_endpoint_types: ['image'] },
      { id: 'grok-4.6', supported_endpoint_types: ['openai'] },
      { id: 'gpt-5.6-luna', supported_endpoint_types: ['openai'] },
      { id: 'DeepSeek-V4.1-Flash', supported_endpoint_types: ['openai'] },
      { id: 'gemini-4-argon', supported_endpoint_types: ['openai', 'gemini'] },
    ],
  })
  assert.deepEqual(
    filtered.map((m) => m.id),
    ['DeepSeek-V4.1-Flash', 'gemini-4-argon'],
  )
  assert.equal(CROLI_FALLBACK_MODELS.length, 6)

  // 2. chat() 携带签名头、stream_options.include_usage，并原样透传 : PING 与 reasoning_content
  const dev = await generateCroliDeviceIdentity('chat-test')
  const cred = parseCroliCredential({
    gatewayKey: 'csk_chat_key_12345678',
    devicePrivateJwk: dev.privateJwk,
    deviceRegistered: true,
  })

  let sentHeaders: Record<string, string> = {}
  let sentBody: Record<string, unknown> = {}
  const upstreamSse = [
    ': PING\n\n',
    'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":"思考中"},"finish_reason":null}]}\n\n',
    'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ]

  const res = await withMockFetch(
    async (_url, init) => {
      sentHeaders = (init?.headers ?? {}) as Record<string, string>
      const rawBytes = init?.body as Uint8Array
      sentBody = JSON.parse(new TextDecoder().decode(rawBytes)) as Record<string, unknown>
      return new Response(makeSseStream(upstreamSse), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
    () =>
      croliProvider.chat(cred, {
        model: 'croli/DeepSeek-V4.1-Flash',
        body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
        signal: new AbortController().signal,
      }),
  )

  assert.equal(sentBody['model'], 'DeepSeek-V4.1-Flash')
  assert.deepEqual(sentBody['stream_options'], { include_usage: true })
  assert.equal(sentHeaders['x-croli-device-id'], dev.deviceId)
  assert.ok(sentHeaders['x-croli-signature'])
  assert.ok((sentHeaders['User-Agent'] ?? '').includes('Croli/0.0.22'))

  const bodyOut = await readStreamText(res)
  assert.ok(bodyOut.includes(': PING'))
  assert.ok(bodyOut.includes('"reasoning_content":"思考中"'))

  // 3. freeTrialOnly 保护：免费试用耗尽时直接抛 429 防扣积分
  const jwt = makeJwt({ sub: 'user_trial_01', exp: Math.floor(Date.now() / 1000) + 7200 })
  const trialCred = parseCroliCredential({
    access_token: jwt,
    gatewayKey: 'csk_trial_key_123456',
    devicePrivateJwk: dev.privateJwk,
    deviceRegistered: true,
    freeTrialOnly: true,
  })
  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => {
          if (url.includes('/credits/v1/account/balance')) {
            return new Response(
              JSON.stringify({ balance: 500, trial: { active: true, dailyLimitCredits: 300, usedCredits: 300, remainingCredits: 0 } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          throw new Error(`freeTrialOnly 拦截后不应再请求聊天端点：${url}`)
        },
        () =>
          croliProvider.chat(trialCred, {
            model: 'DeepSeek-V4.1-Flash',
            body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
            signal: new AbortController().signal,
          }),
      ),
    (err: unknown) => err instanceof CroliProviderError && err.httpStatus === 429 && err.code === 'croli_free_trial_exhausted',
  )
})

test('Croli: 400/422 语义状态码重写、x-croli-device-auth 不误清凭据、403 banned 与 530/1033 映射', () => {
  // 1. x-croli-device-auth 绝不误判为 401 会话失效清凭据！
  const devAuthErr = classifyCroliHttpError(
    403,
    JSON.stringify({ error: { message: 'device signature invalid' } }),
    new Headers({ 'x-croli-device-auth': 'bad_signature' }),
  )
  assert.equal(devAuthErr.isDeviceAuthError, true)
  assert.equal(devAuthErr.shouldClearSession, false)
  assert.notEqual(devAuthErr.httpStatus, 401)
  assert.equal(devAuthErr.code, 'bad_signature')

  // 2. 403 banned
  const bannedErr = classifyCroliHttpError(403, '{"error":{"message":"Account is banned"}}')
  assert.equal(bannedErr.category, 'banned')
  assert.equal(bannedErr.retryable, true)

  // 3. 530 / Cloudflare 1033 → 临时 503
  assert.equal(classifyCroliHttpError(530, 'Cloudflare Tunnel error').httpStatus, 503)
  assert.equal(classifyCroliHttpError(502, 'Error 1033 Argo Tunnel error').httpStatus, 503)

  // 4. 400 / 422 语义映射全矩阵
  assert.equal(classifyCroliHttpError(400, 'maximum context length exceeded').httpStatus, 400)
  assert.equal(classifyCroliHttpError(400, '余额不足，请充值后继续').httpStatus, 402)
  assert.equal(classifyCroliHttpError(422, 'insufficient credits remaining').httpStatus, 402)
  assert.equal(classifyCroliHttpError(400, 'model foo-bar not supported').httpStatus, 404)
  assert.equal(classifyCroliHttpError(422, 'rate limit exceeded per minute').httpStatus, 429)
  assert.equal(classifyCroliHttpError(400, 'No available channel for model').httpStatus, 502)
  assert.equal(classifyCroliHttpError(422, 'upstream service temporarily unavailable').httpStatus, 503)
  assert.equal(classifyCroliHttpError(400, 'upstream request timed out').httpStatus, 504)
})

test('Croli: balance() 404 → bootstrap 自动开户重查 & checkin() 每日签到 (+100) + 首聊任务 (+200) 状态机', async () => {
  const jwt = makeJwt({ sub: 'user_ops_01', exp: Math.floor(Date.now() / 1000) + 7200 })
  const cred = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_ops' })

  // 1. balance(): 首次 404 → 自动 POST /account/bootstrap → 第二次 200 成功
  let balanceCalls = 0
  let bootstrapCalls = 0
  const bal = await withMockFetch(
    async (url, init) => {
      if (url.endsWith('/credits/v1/account/balance')) {
        balanceCalls += 1
        if (balanceCalls === 1) return new Response('{"error":"not_found"}', { status: 404 })
        return new Response(
          JSON.stringify({
            balance: 400,
            trial: {
              active: true,
              dailyLimitCredits: 300,
              usedCredits: 50,
              remainingCredits: 250,
              nextResetAt: '2026-12-11T00:00:00Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/credits/v1/account/bootstrap') && init?.method === 'POST') {
        bootstrapCalls += 1
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
    () => croliProvider.balance!(cred, new AbortController().signal),
  )

  assert.equal(bootstrapCalls, 1, '遇到 404 必须自动调用一次 bootstrap')
  assert.equal(balanceCalls, 2, 'bootstrap 后必须重查 balance')
  assert.equal(bal.total, 650) // 400 balance + 250 trial.remainingCredits
  assert.equal(bal.expiring, 250)
  assert.equal(bal.packages.length, 2)

  // 2. checkin(): 签到 (+100) → 上报 agent_turn_completed → 刷新变 claimable → claim (+200) = +300
  let firstChatReported = false
  let firstChatClaimed = false
  let checkedIn = false
  const opsTrace: string[] = []

  const opsFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const path = new URL(url).pathname
    opsTrace.push(`${init?.method ?? 'GET'} ${path}`)

    if (path === '/credits/v1/ops/home') {
      return new Response(
        JSON.stringify({
          data: {
            enabled: true,
            programs: [
              {
                status: 'active',
                tasks: [
                  {
                    id: 1,
                    key: 'daily-checkin',
                    status: checkedIn ? 'claimed' : 'available',
                  },
                  {
                    id: 'task_first_chat_2',
                    key: 'daily-first-chat',
                    periodKey: '2026-12-10',
                    status: firstChatClaimed ? 'claimed' : (firstChatReported ? 'claimable' : 'available'),
                    milestones: [
                      { index: 0, status: firstChatClaimed ? 'claimed' : (firstChatReported ? 'claimable' : 'pending') },
                    ],
                  },
                ],
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (path === '/credits/v1/ops/checkin') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      assert.strictEqual(payload['taskId'], 1, 'Rust 后端要求 taskId 必须是数字 i64，严禁强转成字符串 "1"')
      checkedIn = true
      return new Response(JSON.stringify({ data: { creditsAwarded: 100 } }), { status: 200 })
    }

    if (path === '/credits/v1/ops/events') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      assert.equal(payload['eventKey'], 'agent_turn_completed')
      firstChatReported = true
      return new Response(JSON.stringify({ data: { accepted: true } }), { status: 200 })
    }

    if (path === '/credits/v1/ops/tasks/task_first_chat_2/claim') {
      firstChatClaimed = true
      return new Response(JSON.stringify({ data: { creditsAwarded: 200 } }), { status: 200 })
    }

    return new Response('unexpected', { status: 500 })
  }) as typeof fetch

  const ck1 = await withMockFetch(opsFetch, () => croliProvider.checkin!(cred, new AbortController().signal))
  assert.equal(ck1.alreadyDone, false)
  assert.equal(ck1.gained, 300, '每日签到 +100 与每日首聊 +200 合计应为 +300 积分')
  assert.deepEqual(opsTrace, [
    'GET /credits/v1/ops/home',
    'POST /credits/v1/ops/checkin',
    'POST /credits/v1/ops/events',
    'GET /credits/v1/ops/home',
    'POST /credits/v1/ops/tasks/task_first_chat_2/claim',
  ])

  // 幂等二次运行：均已完成时返回 alreadyDone=true, gained=0
  const ck2 = await withMockFetch(opsFetch, () => croliProvider.checkin!(cred, new AbortController().signal))
  assert.equal(ck2.alreadyDone, true)
  assert.equal(ck2.gained, 0)
})

test('DoubaoWork: STREAM_ERROR 帧精准映射为对应 ProviderError，父块 10040 子块仍归入 reasoning_content', async () => {
  const cred = parseDoubaoWorkCredential('sessionid=s_err')
  const sseOrLaunch = (url: string, body: string): Response =>
    url.includes('/alice/user/launch')
      ? new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response(makeSseStream([body]), { status: 200, headers: { 'content-type': 'text/event-stream' } })

  // 1. STREAM_ERROR (710022004 风控)
  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => sseOrLaunch(String(url), 'event: STREAM_ERROR\ndata: {"error_code":710022004,"error_msg":"captcha required"}\n\n'),
        () =>
          doubaoworkProvider.chat(cred, {
            model: 'deepseek-v4.1-flash',
            body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
            signal: new AbortController().signal,
          }),
      ),
    (err: unknown) =>
      err instanceof DoubaoWorkProviderError
      && err.category === 'risk'
      && err.httpStatus === 403
      && err.retryable === true,
  )

  // 2. 父块为 10040，子块即使标 10000 但 parent_id 指向 10040，也归入 reasoning_content
  const res = await withMockFetch(
    async (url) => {
      if (String(url).includes('/alice/user/launch')) {
        return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(
        makeSseStream([
          'event: STREAM_CHUNK\ndata: {"message_id":"m2","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"p_think","block_type":10040,"content":{}},{"block_id":"c_think","block_type":10000,"parent_id":"p_think","content":{"text_block":{"text":"子思考片段"}}}]}}]}\n\n',
          'event: STREAM_CHUNK\ndata: {"message_id":"m2","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b_ans","block_type":10000,"content":{"text_block":{"text":"最终答案"}}}]}}]}\n\n',
          'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    },
    () =>
      doubaoworkProvider.chat(cred, {
        model: 'deepseek-v4.1-flash',
        body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
        signal: new AbortController().signal,
      }),
  )
  const raw = await readStreamText(res)
  assert.ok(raw.includes('"reasoning_content":"子思考片段"'))
  assert.ok(raw.includes('"content":"最终答案"'))
})

test('Croli: PKCS#8 PEM/base64 私钥导入与 node:crypto 逐字节对拍 deviceId，及 listModels 端到端验签过滤', async () => {
  resetCroliRuntimeCaches()
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const pkcs8Pem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const pkcs8B64 = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  const pubJwk = pair.publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  const expectedPoint = new Uint8Array([
    0x04,
    ...base64UrlToBytes(pubJwk.x),
    ...base64UrlToBytes(pubJwk.y),
  ])
  const expectedDeviceId = createHash('sha256').update(expectedPoint).digest('hex')

  const fromPem = await importCroliDeviceIdentity(pkcs8Pem, 'pkcs8-seed')
  const fromB64 = await importCroliDeviceIdentity(pkcs8B64, 'pkcs8-seed')
  assert.equal(fromPem.deviceId, expectedDeviceId, 'PKCS#8 PEM 导入的 deviceId 必须与原生对拍一致')
  assert.equal(fromB64.deviceId, expectedDeviceId, 'PKCS#8 base64 导入的 deviceId 必须与原生对拍一致')

  // 端到端 listModels：验证 GET https://ds.croli.net/v1/models 携带 4 个签名头 + Croli/0.0.22 UA + 过滤 seedream
  const cred = parseCroliCredential({
    gatewayKey: 'csk_models_test_999999',
    deviceKey: pkcs8B64,
    deviceRegistered: true,
  })
  let capturedHeaders: Record<string, string> = {}
  const models = await withMockFetch(
    async (url, init) => {
      assert.equal(url, 'https://ds.croli.net/v1/models')
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(
        JSON.stringify({
          data: [
            { id: 'bytedance-seed/seedream-5-5', supported_endpoint_types: ['image'] },
            { id: 'claude-opus-5.5', supported_endpoint_types: ['openai'] },
            { id: 'gpt-6.1-sol', supported_endpoint_types: ['openai'] },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    () => croliProvider.listModels(cred, new AbortController().signal),
  )

  assert.equal(capturedHeaders['Authorization'], 'Bearer csk_models_test_999999')
  assert.equal(capturedHeaders['x-croli-device-id'], expectedDeviceId)
  assert.ok(capturedHeaders['x-croli-timestamp'])
  assert.ok(capturedHeaders['x-croli-nonce'])
  assert.ok(capturedHeaders['x-croli-signature'])
  assert.ok((capturedHeaders['User-Agent'] ?? '').includes('Croli/0.0.22'))
  assert.deepEqual(
    models.map((m) => m.id),
    ['gpt-6.1-sol', 'claude-opus-5.5'],
  )
})

test('🔴 Croli 防封红线与新号建档：设备名/机型派生真实 Windows 主机名与 BIOS 机型（零第三方关键字），bootstrap 404 先 relay 建档再重试', async () => {
  const {
    CROLI_DEFAULT_DEVICE_MODEL,
    CROLI_REAL_DEVICE_MODELS,
    deriveCroliDeviceModel,
    deriveCroliDeviceName,
    fetchCroliBalanceDetail,
  } = await import('../src/providers/croli.ts')

  // ① 设备名与机型防封红线：按 uid 确定性派生原生 Windows 主机名 + 真实 BIOS SystemProductName，零第三方/伪造 OS 标识
  const nameA1 = deriveCroliDeviceName('user_alpha_001')
  const nameA2 = deriveCroliDeviceName('user_alpha_001')
  const nameB = deriveCroliDeviceName('user_beta_002')
  const modelA1 = deriveCroliDeviceModel('user_alpha_001')
  const modelA2 = deriveCroliDeviceModel('user_alpha_001')
  assert.equal(nameA1, nameA2)
  assert.notEqual(nameA1, nameB)
  assert.match(nameA1, /^DESKTOP-[A-Z0-9]{7}$/)
  assert.equal(modelA1, modelA2)
  assert.ok(CROLI_REAL_DEVICE_MODELS.includes(modelA1))
  assert.ok(!/magpie|router|cloud|worker|node/i.test(nameA1))
  assert.ok(!/magpie|router|cloud|worker|node|Windows 11/i.test(modelA1))
  assert.ok(!/magpie|router|cloud|worker|node|Windows 11/i.test(CROLI_DEFAULT_DEVICE_MODEL))

  // ② 新号 balance 404 → 首次 bootstrap 404 account_not_found → 自动 relay 设备注册建档 → 二次 bootstrap 200 → 重查成功
  const jwt = makeJwt({ sub: 'user_brand_new_123', exp: Math.floor(Date.now() / 1000) + 3600 })
  const cred = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_brand_new' })
  let registered = false
  let bootstrapped = false
  let registerPayload: Record<string, unknown> = {}

  const res = await fetchCroliBalanceDetail(
    cred,
    new AbortController().signal,
    (async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url)
      if (u.endsWith('/credits/v1/account/balance')) {
        if (!bootstrapped) {
          return new Response(JSON.stringify({ code: 'account_not_found', message: 'account not found' }), { status: 404 })
        }
        return new Response(JSON.stringify({ balance: 500 }), { status: 200 })
      }
      if (u.endsWith('/credits/v1/account/bootstrap')) {
        if (!registered) {
          return new Response(JSON.stringify({ code: 'account_not_found', message: 'account not found' }), { status: 404 })
        }
        bootstrapped = true
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (u.endsWith('/relay/api/device/challenge')) {
        return new Response(JSON.stringify({ challenge: 'ch_brand_new_01' }), { status: 200 })
      }
      if (u.endsWith('/relay/api/device/register')) {
        registerPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        registered = true
        return new Response(JSON.stringify({ success: true, deviceId: registerPayload['deviceId'] }), { status: 200 })
      }
      if (u.endsWith('/relay/api/relay/search')) {
        return new Response(JSON.stringify({ data: [{ sk: 'csk_new_account_key_999', models: ['gpt-6.1-sol'] }] }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch,
  )

  assert.equal(res.balance, 500)
  assert.equal(registerPayload['deviceName'], deriveCroliDeviceName('user_brand_new_123'))
  assert.equal(registerPayload['deviceModel'], deriveCroliDeviceModel('user_brand_new_123'))
  assert.equal(cred.extras['gatewayKey'], 'csk_new_account_key_999')
  assert.equal(cred.extras['deviceRegistered'], 'true')
})

test('Croli: 客户端请求 stream: false 时强制上游 stream: true，并兜底将 200 JSON 补全转为可被网关聚合的标准 SSE', async () => {
  resetCroliRuntimeCaches()
  const { aggregateSse } = await import('../src/gateway/stream.ts')

  const dev = await generateCroliDeviceIdentity('nonstream-test')
  const cred = parseCroliCredential({
    gatewayKey: 'csk_nonstream_key_123456',
    devicePrivateJwk: dev.privateJwk,
    deviceRegistered: true,
  })

  // ① 客户端传 stream: false，验证发往上游的字节强制包含 stream: true + stream_options.include_usage: true + Accept: text/event-stream
  let sentHeaders: Record<string, string> = {}
  let sentBody: Record<string, unknown> = {}
  const res1 = await withMockFetch(
    async (_url, init) => {
      sentHeaders = (init?.headers ?? {}) as Record<string, string>
      sentBody = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as Record<string, unknown>
      return new Response(
        makeSseStream([
          'data: {"id":"c_ns_1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"非流式正常"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}\n\n',
          'data: [DONE]\n\n',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    },
    () =>
      croliProvider.chat(cred, {
        model: 'croli/claude-opus-5.5',
        body: { messages: [{ role: 'user', content: 'hi' }], stream: false },
        signal: new AbortController().signal,
      }),
  )
  assert.equal(sentBody['stream'], true, '发往上游必须强制 stream: true 以兼容网关统一 SSE 聚合')
  assert.deepEqual(sentBody['stream_options'], { include_usage: true })
  assert.equal(sentHeaders['Accept'], 'text/event-stream')
  const agg1 = aggregateSse(await readStreamText(res1), { model: 'croli/claude-opus-5.5', now: Date.now() })
  assert.equal(agg1.choices[0]?.message.content, '非流式正常')

  // ② 兜底：即使上游忽略 stream: true 仍返回 200 application/json 完整对象，也应自动转为可被 aggregateSse 消费的 SSE
  const res2 = await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          id: 'msg_json_fallback',
          object: 'chat.completion',
          created: 1796895999,
          model: 'claude-opus-5.5',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                reasoning_content: '先想一下',
                content: 'JSON兜底回复',
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"HZ"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
        }),
        { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
      ),
    () =>
      croliProvider.chat(cred, {
        model: 'croli/claude-opus-5.5',
        body: { messages: [{ role: 'user', content: 'hi' }], stream: false },
        signal: new AbortController().signal,
      }),
  )
  assert.ok((res2.headers.get('content-type') ?? '').includes('text/event-stream'))
  const sseText = await readStreamText(res2)
  assert.ok(sseText.includes('data: [DONE]'))
  const agg2 = aggregateSse(sseText, { model: 'croli/claude-opus-5.5', now: Date.now() })
  assert.equal(agg2.id, 'msg_json_fallback')
  assert.equal(agg2.choices[0]?.message.reasoning_content, '先想一下')
  assert.equal(agg2.choices[0]?.message.content, 'JSON兜底回复')
  assert.equal(agg2.choices[0]?.finish_reason, 'tool_calls')
  assert.equal(agg2.choices[0]?.message.tool_calls?.length, 1)
  assert.deepEqual(agg2.usage, { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 })
})

test('🔴 Croli 防烧爆 3 台设备上限：并发 single-flight 只注册 1 次，且 Step 4 失败时绝不丢弃已注册设备私钥', async () => {
  resetCroliRuntimeCaches()
  const jwt = makeJwt({ sub: 'user_sf_limit_01', exp: Math.floor(Date.now() / 1000) + 7200 })

  // ① 模拟重启瞬间 3 个请求并发到达同一未绑定设备的账号：必须 single-flight 只调用 1 次 /device/register
  const credA = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_sf_1' })
  const credB = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_sf_1' })
  const credC = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_sf_1' })
  let registerHits = 0
  let searchHits = 0

  const [r1, r2, r3] = await withMockFetch(
    async (url, init) => {
      if (url.endsWith('/relay/api/device/challenge')) {
        await new Promise((r) => setTimeout(r, 15))
        return new Response(JSON.stringify({ challenge: 'ch_sf_once' }), { status: 200 })
      }
      if (url.endsWith('/relay/api/device/register')) {
        registerHits += 1
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        await new Promise((r) => setTimeout(r, 15))
        return new Response(JSON.stringify({ success: true, deviceId: body['deviceId'] }), { status: 200 })
      }
      if (url.endsWith('/relay/api/relay/search')) {
        searchHits += 1
        return new Response(JSON.stringify({ data: [{ sk: 'csk_sf_shared_key_001', models: ['gpt-6.1-sol'] }] }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
    () => Promise.all([ensureCroliDeviceAndKey(credA), ensureCroliDeviceAndKey(credB), ensureCroliDeviceAndKey(credC)]),
  )

  assert.equal(registerHits, 1, '同账号并发必须 single-flight 只注册 1 台设备')
  assert.equal(searchHits, 1)
  assert.equal(r1.device.deviceId, r2.device.deviceId)
  assert.equal(r2.device.deviceId, r3.device.deviceId)
  assert.equal(credA.extras['deviceRegistered'], 'true')
  assert.equal(credB.extras['deviceRegistered'], 'true')
  assert.equal(credC.extras['devicePrivateJwk'], credA.extras['devicePrivateJwk'])
  assert.equal(credC.extras['gatewayKey'], 'csk_sf_shared_key_001')

  // ② Step 3 注册成功后，即便 Step 4 relay/search 临时 502 失败，设备私钥也已立即写入 credential.extras；
  // 重启清空内存缓存后再次重试，必须跳过 challenge/register 直接只调 relay/search，零重复注册！
  resetCroliRuntimeCaches()
  const credHalf = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_half' })
  let halfRegisterCalls = 0
  let halfSearchCalls = 0

  await assert.rejects(() =>
    withMockFetch(
      async (url, init) => {
        if (url.endsWith('/relay/api/device/challenge')) {
          return new Response(JSON.stringify({ challenge: 'ch_half' }), { status: 200 })
        }
        if (url.endsWith('/relay/api/device/register')) {
          halfRegisterCalls += 1
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return new Response(JSON.stringify({ success: true, deviceId: body['deviceId'] }), { status: 200 })
        }
        if (url.endsWith('/relay/api/relay/search')) {
          halfSearchCalls += 1
          return new Response('bad gateway', { status: 502 })
        }
        return new Response('unexpected', { status: 500 })
      },
      () => ensureCroliDeviceAndKey(credHalf),
    ),
  )

  assert.equal(halfRegisterCalls, 1)
  assert.equal(credHalf.extras['deviceRegistered'], 'true', 'Step 3 成功后必须立即写回 deviceRegistered，防止 Step 4 失败丢私钥')
  assert.ok(credHalf.extras['devicePrivateJwk'], 'Step 3 成功后必须立即写回 devicePrivateJwk')

  // 模拟服务重启清空进程缓存
  resetCroliRuntimeCaches()
  const recovered = await withMockFetch(
    async (url) => {
      if (url.endsWith('/relay/api/device/challenge') || url.endsWith('/relay/api/device/register')) {
        throw new Error(`已注册设备绝不能重复调用：${url}`)
      }
      if (url.endsWith('/relay/api/relay/search')) {
        halfSearchCalls += 1
        return new Response(JSON.stringify({ data: [{ sk: 'csk_recovered_key_888', models: ['claude-opus-5.5'] }] }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
    () => ensureCroliDeviceAndKey(credHalf),
  )

  assert.equal(halfRegisterCalls, 1, '重启恢复只应调 relay/search，绝不能再次调 /device/register')
  assert.equal(halfSearchCalls, 2)
  assert.equal(recovered.gatewayKey, 'csk_recovered_key_888')
  assert.equal(credHalf.extras['gatewayKey'], 'csk_recovered_key_888')
})

test('Croli v2.0.5: trial 剩余重置次数展示、ops/home 附加可领任务自动领取、设备列表与解绑同步清本地缓存', async () => {
  resetCroliRuntimeCaches()
  const { listCroliDevices, removeCroliDevice } = await import('../src/providers/croli.ts')
  const jwt = makeJwt({ sub: 'user_v205_01', exp: Math.floor(Date.now() / 1000) + 7200 })
  const cred = parseCroliCredential({
    access_token: jwt,
    refresh_token: 'rt_v205',
    gatewayKey: 'csk_v205_key_12345',
    deviceId: 'dev_current_router_001',
    deviceRegistered: true,
  })

  // ① balance(): 解析 trial.remainingResets 并在套餐名展示「还可重置 6 次」
  const bal = await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          balance: 3700,
          trial: {
            active: true,
            dailyLimitCredits: 1000,
            usedCredits: 4,
            remainingCredits: 996,
            remainingResets: 6,
            nextResetAt: '2026-12-11T00:00:00Z',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    () => croliProvider.balance!(cred, new AbortController().signal),
  )
  assert.equal(bal.total, 4696)
  assert.ok(bal.packages[1]?.name.includes('还可重置 6 次'), `应展示剩余重置次数，实际：${bal.packages[1]?.name}`)

  // ② checkin(): 除 daily-checkin / daily-first-chat 外，自动领取 ops/home 中其它 claimable 一次性任务与多里程碑奖励，不伪造未达标任务
  const claimedCalls: Array<{ path: string; body: Record<string, unknown> }> = []
  let eventCalls = 0
  const ck = await withMockFetch(
    async (url, init) => {
      const u = new URL(url)
      if (u.pathname === '/credits/v1/ops/home') {
        return new Response(
          JSON.stringify({
            data: {
              enabled: true,
              programs: [
                {
                  status: 'active',
                  tasks: [
                    { id: 1, key: 'daily-checkin', status: 'claimed' },
                    { id: 2, key: 'daily-first-chat', status: 'claimed' },
                    {
                      id: 10,
                      key: 'streak-bonus',
                      nameI18n: { 'zh-CN': '连续签到里程碑' },
                      periodKey: '2026-W50',
                      status: 'in_progress',
                      milestones: [
                        { index: 0, credits: 100, status: 'claimed' },
                        { index: 1, credits: 300, status: 'claimable' },
                      ],
                    },
                    {
                      id: 11,
                      key: 'first-project',
                      name: '创建首个项目',
                      status: 'available',
                      milestones: [{ index: 0, credits: 100, status: 'pending' }],
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (u.pathname === '/credits/v1/ops/events') {
        eventCalls += 1
        return new Response('{}', { status: 200 })
      }
      if (u.pathname.startsWith('/credits/v1/ops/tasks/') && u.pathname.endsWith('/claim')) {
        claimedCalls.push({
          path: u.pathname,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        })
        return new Response(JSON.stringify({ data: { creditsAwarded: 300 } }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
    () => croliProvider.checkin!(cred, new AbortController().signal),
  )
  assert.equal(eventCalls, 0, '不应对未达标的一次性任务伪造 ops/events 上报')
  assert.equal(claimedCalls.length, 1)
  assert.equal(claimedCalls[0]?.path, '/credits/v1/ops/tasks/10/claim')
  assert.deepEqual(claimedCalls[0]?.body, { milestoneIndex: 1, periodKey: '2026-W50' })
  assert.equal(ck.gained, 300)
  assert.equal(ck.alreadyDone, false)
  assert.ok(ck.detail.includes('连续签到里程碑'))

  // ③ listCroliDevices + removeCroliDevice：准确标出 isCurrent，移除当前设备自动清理本地旧凭据字段
  const devList = await listCroliDevices(
    cred,
    new AbortController().signal,
    (async (url: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(url), 'https://api.croli.net/relay/api/device/list')
      assert.equal(init?.method, 'POST', 'Croli /relay/api/device/list 必须走 POST（GET 返回 404）')
      assert.equal(String(init?.body ?? ''), '{}')
      return new Response(
        JSON.stringify({
          devices: [
            {
              deviceId: 'dev_current_router_001',
              deviceName: 'DESKTOP-ABCDEF1',
              deviceModel: 'Windows 11 (x64)',
              keyStorage: 'keychain',
              boundTime: '2026-12-10T01:00:00Z',
              lastSeenTime: '2026-12-10T09:00:00Z',
            },
            {
              deviceId: 'dev_old_laptop_002',
              deviceName: 'DESKTOP-OLD9999',
              deviceModel: 'Windows 10 (x64)',
              keyStorage: 'keychain',
              boundTime: '2026-12-08T01:00:00Z',
              lastSeenTime: '2026-12-08T02:00:00Z',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch,
  )
  assert.equal(devList.limit, 3)
  assert.equal(devList.devices.length, 2)
  assert.equal(devList.devices[0]?.isCurrent, true)
  assert.equal(devList.devices[1]?.isCurrent, false)

  const rmOther = await removeCroliDevice(
    cred,
    'dev_old_laptop_002',
    new AbortController().signal,
    (async (url: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(url), 'https://api.croli.net/relay/api/device/remove')
      assert.deepEqual(JSON.parse(String(init?.body ?? '{}')), { deviceId: 'dev_old_laptop_002' })
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }) as typeof fetch,
  )
  assert.equal(rmOther.removed, true)
  assert.equal(rmOther.clearedLocal, false)
  assert.equal(cred.extras['deviceId'], 'dev_current_router_001')

  const rmSelf = await removeCroliDevice(
    cred,
    'dev_current_router_001',
    new AbortController().signal,
    (async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch,
  )
  assert.equal(rmSelf.removed, true)
  assert.equal(rmSelf.clearedLocal, true)
  assert.equal(cred.extras['deviceId'], undefined)
  assert.equal(cred.extras['deviceRegistered'], undefined)
  assert.equal(cred.extras['gatewayKey'], undefined)
})

test('Croli v2.0.7: probeCroliFreeTrial 30s 短时缓存、低水位实时核验、耗尽拦截切号与次日 08:00 自动穿透恢复', async () => {
  resetCroliRuntimeCaches()
  const { probeCroliFreeTrial, CROLI_TRIAL_CACHE_TTL_MS } = await import('../src/providers/croli.ts')

  const jwt = makeJwt({ sub: 'user_trial_lock_01', exp: Math.floor(Date.now() / 1000) + 7200 })
  const cred = parseCroliCredential({ access_token: jwt, refresh_token: 'rt_tl_01' })
  const baseNow = Date.parse('2026-12-10T12:00:00Z')
  const nextResetIso = '2026-12-11T00:00:00Z'
  const nextResetMs = Date.parse(nextResetIso)

  let calls = 0
  let serverRemaining = 600
  let serverResets = 6
  const mockFetch = (async () => {
    calls += 1
    return new Response(
      JSON.stringify({
        balance: 1300,
        trial: {
          active: true,
          dailyLimitCredits: 1000,
          usedCredits: 1000 - serverRemaining,
          remainingCredits: serverRemaining,
          remainingResets: serverResets,
          nextResetAt: nextResetIso,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  // ① 高水位（600 >= 150）：首次实查，30s 内二次调用命中缓存不重复打上游
  const p1 = await probeCroliFreeTrial(cred, new AbortController().signal, { fetchImpl: mockFetch, now: baseNow })
  assert.equal(p1.allowed, true)
  assert.equal(p1.fromCache, false)
  assert.equal(p1.total, 1900)
  assert.equal(p1.expiring, 600)
  assert.equal(calls, 1)

  const p2 = await probeCroliFreeTrial(cred, new AbortController().signal, { fetchImpl: mockFetch, now: baseNow + 10_000 })
  assert.equal(p2.allowed, true)
  assert.equal(p2.fromCache, true)
  assert.equal(calls, 1, '高水位 30s 内必须复用缓存')

  // ② 超过 30s 且跌破低水位（80 < 150）：此后每次实时查防止偷扣永久积分
  serverRemaining = 80
  const p3 = await probeCroliFreeTrial(cred, new AbortController().signal, {
    fetchImpl: mockFetch,
    now: baseNow + CROLI_TRIAL_CACHE_TTL_MS + 1000,
  })
  assert.equal(p3.allowed, true)
  assert.equal(p3.expiring, 80)
  assert.equal(calls, 2)

  serverRemaining = 0
  const p4 = await probeCroliFreeTrial(cred, new AbortController().signal, {
    fetchImpl: mockFetch,
    now: baseNow + CROLI_TRIAL_CACHE_TTL_MS + 2000,
  })
  assert.equal(calls, 3, '低水位 (<150) 必须实时查不走缓存，防止漏扣永久积分')
  assert.equal(p4.allowed, false, '今日免费试用归零必须返回 allowed=false 触发切号')
  assert.equal(p4.expiring, 0)
  assert.equal(p4.balance, 1300)
  assert.equal(p4.earliestExpiry, nextResetMs, '仍有 remainingResets=6 时应保留明早 08:00 自动补满时刻')

  // ③ 到达次日 08:00（now >= nextResetMs）：自动穿透缓存实查并恢复可用
  serverRemaining = 1000
  serverResets = 5
  const p5 = await probeCroliFreeTrial(cred, new AbortController().signal, {
    fetchImpl: mockFetch,
    now: nextResetMs + 1000,
  })
  assert.equal(calls, 4, '过了次日 08:00 补满时刻必须自动穿透缓存重查')
  assert.equal(p5.allowed, true)
  assert.equal(p5.expiring, 1000)
})

test('Croli v2.1.0: 多 VPS 出口池解析、存量老号锁定 direct、新号最少负载均匀分配及代理钩子透传', async () => {
  const {
    configureCroliEgressPool,
    getCroliEgressPool,
    maskEgressUrl,
    pickLeastLoadedCroliEgress,
    resolveCroliEgress,
    setProxyFetchHandler,
  } = await import('../src/providers/egress.ts')

  const rawPool =
    'direct|AMD-VPS1,http://172.17.0.1:18102|AMD-VPS2,http://user:pass@172.17.0.1:18103|ARM-VPS1,http://172.17.0.1:18104|VPS-KR'
  const parsed = configureCroliEgressPool(rawPool)
  assert.equal(parsed.length, 4)
  assert.deepEqual(
    getCroliEgressPool().map((n) => n.label),
    ['AMD-VPS1', 'AMD-VPS2', 'ARM-VPS1', 'VPS-KR'],
  )
  assert.equal(maskEgressUrl('http://user:pass@172.17.0.1:18103'), 'http://***@172.17.0.1:18103')

  // ① 已绑定设备的存量老号（无 egressProxy 字段）默认稳妥锁在 direct，绝不跨国漂移 IP
  const jwt = makeJwt({ sub: 'user_legacy_01', exp: Math.floor(Date.now() / 1000) + 7200 })
  const legacyCred = parseCroliCredential({
    access_token: jwt,
    refresh_token: 'rt_legacy',
    deviceRegistered: true,
    deviceId: 'dev_legacy_1',
  })
  assert.equal(resolveCroliEgress(legacyCred).url, 'direct')
  assert.equal(resolveCroliEgress(legacyCred).label, 'AMD-VPS1')

  // ② 新号最少负载均匀分配到 4 台 VPS 出口
  const used: string[] = ['direct']
  const n2 = pickLeastLoadedCroliEgress(used)!
  assert.equal(n2.label, 'AMD-VPS2')
  used.push(n2.url)
  const n3 = pickLeastLoadedCroliEgress(used)!
  assert.equal(n3.label, 'ARM-VPS1')
  used.push(n3.url)
  const n4 = pickLeastLoadedCroliEgress(used)!
  assert.equal(n4.label, 'VPS-KR')
  used.push(n4.url)
  const n5 = pickLeastLoadedCroliEgress(used)!
  assert.equal(n5.label, 'AMD-VPS1')

  // ③ 显式指定 egressProxy 时，croliProvider.balance() 全链路经由代理钩子发往对应 VPS 出口
  const krCred = parseCroliCredential({
    access_token: jwt,
    refresh_token: 'rt_kr',
    egressProxy: 'http://172.17.0.1:18104',
    egressLabel: 'VPS-KR',
  })
  assert.equal(resolveCroliEgress(krCred).url, 'http://172.17.0.1:18104')
  assert.equal(resolveCroliEgress(krCred).label, 'VPS-KR')

  const routedCalls: Array<{ url: string; proxy: string }> = []
  setProxyFetchHandler(async (url, _init, proxyUrl) => {
    routedCalls.push({ url, proxy: proxyUrl })
    return new Response(JSON.stringify({ balance: 1500 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  try {
    const bal = await croliProvider.balance!(krCred, new AbortController().signal)
    assert.equal(bal.total, 1500)
    assert.equal(routedCalls.length, 1)
    assert.equal(routedCalls[0]?.url, 'https://ds.croli.net/credits/v1/account/balance')
    assert.equal(routedCalls[0]?.proxy, 'http://172.17.0.1:18104')
  } finally {
    setProxyFetchHandler(null)
    configureCroliEgressPool(undefined)
  }
})
