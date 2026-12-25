/**
 * Qoder 每日签到（`/sash/api/v1/me/campaigns`）的行为锁。
 *
 * 用户报障：中国版签到恒报「需要设备身份头 Cosy-MachineToken + Cosy-MachineType」。
 * 依据多个参考实现的单变量对照（Zhengyuuuui/qoder2api `checkin.go:73-88`、
 * shuishuipingan/qoder2api-hub、L0NE-6/Qoder-Daily）：
 * - 中国版**不带**指纹头即可正常下发 `CLAIM_BENEFIT`，带自造/过期 token 反而被过滤；
 * - 国际版必须带真实指纹头。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  encodeQoderHeaderValue,
  isQoderClaimedAtStale,
  isQoderClaimedAtToday,
  parseCredential,
  qoderProvider,
  qodercnProvider,
  qoderRuntimeInfoEnv,
  sanitizeQoderHeaders,
} from '../src/providers/qoder.ts'

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }

function mockFetch(handler: (call: Call) => Response): { calls: Call[]; restore: () => void } {
  const realFetch = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    const call: Call = { url: String(url), method: init.method ?? 'GET', headers, body: init.body }
    calls.push(call)
    return handler(call)
  }) as unknown as typeof fetch
  return { calls, restore: () => { globalThis.fetch = realFetch } }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const claimable = { campaigns: [
  { campaignId: 'c1', campaignKey: 'cn_daily', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE', benefit: { amount: 100 } },
] }
const viewOnly = { campaigns: [{ campaignId: 'v1', actionType: 'VIEW_DETAILS', claimStatus: 'NONE' }] }
const bare = parseCredential({ access_token: 'tok', uid: 'u1' })
const withMachine = parseCredential({ access_token: 'tok', uid: 'u1', machineToken: 'mt', machineType: 'mty', machineCode: 'mc' })

test('🔴 中国版缺 machine 头时**照常签到**（不再直接抛错），且不带任何 Cosy-Machine* 头', async () => {
  const m = mockFetch((c) => c.method === 'GET'
    ? json(claimable)
    : json({ status: 'CLAIMED', benefit: { amount: 100, validity: { days: 7 } } }))
  try {
    const r = await qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000))
    assert.deepEqual([r.alreadyDone, r.gained], [false, 100])
    assert.match(r.detail, /\+100/)
    assert.equal(m.calls.length, 2)
    assert.match(m.calls[0]!.url, /^https:\/\/openapi\.qoder\.com\.cn\/sash\/api\/v1\/me\/campaigns\?forceRefresh=true$/)
    const claim = m.calls[1]!
    assert.equal(claim.url, 'https://openapi.qoder.com.cn/sash/api/v1/me/campaigns/c1/claim')
    assert.equal(claim.method, 'POST')
    assert.equal(claim.body, '', '抓包实测 claim 为空 body')
    assert.equal(claim.headers.origin, 'https://openapi.qoder.com.cn')
    for (const call of m.calls) {
      assert.equal(call.headers['cosy-clienttype'], '10')
      assert.equal(Object.keys(call.headers).some((k) => k.startsWith('cosy-machine')), false)
    }
  } finally { m.restore() }
})

test('🔴 中国版带了（过期）machine 头却拿不到 CLAIM_BENEFIT → 不带头重试并用同一身份领取', async () => {
  const m = mockFetch((c) => {
    if (c.method === 'GET') return json(c.headers['cosy-machinetoken'] === undefined ? claimable : viewOnly)
    return json({ status: 'CLAIMED', benefit: { amount: 100 } })
  })
  try {
    const r = await qodercnProvider.checkin!(withMachine, AbortSignal.timeout(5_000))
    assert.equal(r.gained, 100)
    assert.equal(m.calls.length, 3)
    assert.equal(m.calls[0]!.headers['cosy-machinetoken'], 'mt')
    assert.equal(m.calls[0]!.headers['cosy-machinecode'], 'mc')
    assert.equal(m.calls[1]!.headers['cosy-machinetoken'], undefined)
    assert.equal(m.calls[2]!.headers['cosy-machinetoken'], undefined, '领取必须沿用拿到可领项的那套头')
  } finally { m.restore() }
})

test('🔴 没有可领项时**抛错**而不是报「今日已领」（调用方会据返回值记签到日）', async () => {
  const m = mockFetch((c) => c.url.includes('/daily-check-in/status') ? json({ status: 'DISABLED' }) : json(viewOnly))
  try {
    await assert.rejects(qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000)), /没有可领取的签到活动/)
    assert.equal(m.calls.length, 2)
    assert.match(m.calls[1]!.url, /\/sash\/api\/v1\/me\/daily-check-in\/status$/)
  } finally { m.restore() }
})

test('🔴 国际版缺 machine 头且无可领项 → 用最小机器头重试一次后仍无 → 返回 requiresManual 提示配 machineToken/machineType，不发 claim', async () => {
  const m = mockFetch(() => json(viewOnly))
  try {
    const r = await qoderProvider.checkin!(bare, AbortSignal.timeout(5_000))
    assert.equal(r.requiresManual, true)
    assert.equal(r.alreadyDone, false)
    assert.match(r.detail, /machineToken/)
    assert.equal(m.calls.length, 2)
    assert.match(m.calls[0]!.url, /^https:\/\/openapi\.qoder\.sh\//)
    assert.equal(m.calls[1]!.headers['cosy-machineos'], 'win32')
    assert.equal(m.calls[1]!.headers['cosy-machinehostname'], 'DESKTOP-QODER')
    assert.equal(m.calls[1]!.headers['cosy-machinetoken'], undefined)
    assert.equal(m.calls[0]!.headers['cosy-version'], '0.4.8', '活动列表必须携带官方桌面端 Cosy-Version')
    assert.equal(m.calls[1]!.headers['cosy-version'], '0.4.8')
  } finally { m.restore() }
})

test('国际版最小机器头（OS+Hostname）可恢复 CLAIM_BENEFIT 并领取', async () => {
  const m = mockFetch((c) => {
    if (c.method === 'GET') {
      return json(c.headers['cosy-machinehostname'] === 'DESKTOP-QODER' ? claimable : viewOnly)
    }
    return json({ status: 'CLAIMED', benefit: { amount: 100 } })
  })
  try {
    const r = await qoderProvider.checkin!(bare, AbortSignal.timeout(5_000))
    assert.equal(r.alreadyDone, false)
    assert.equal(r.gained, 100)
    assert.equal(m.calls.length, 3)
    assert.equal(m.calls[2]!.headers['cosy-machinehostname'], 'DESKTOP-QODER', '领取必须沿用恢复出可领项的那套头')
  } finally { m.restore() }
})

test('中国版活动平台无可领项时回退 /daily-check-in/status + /claim 成功领取', async () => {
  const m = mockFetch((c) => {
    if (c.url.includes('/campaigns')) return json(viewOnly)
    if (c.url.includes('/daily-check-in/status')) return json({ status: 'CLAIMABLE', rewardCredits: 100 })
    if (c.url.includes('/daily-check-in/claim')) return json({ success: true, rewardCredits: 100, result: 'CLAIMED' })
    return new Response('not found', { status: 404 })
  })
  try {
    const r = await qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000))
    assert.equal(r.alreadyDone, false)
    assert.equal(r.gained, 100)
    assert.match(r.detail, /\+100/)
    assert.equal(m.calls.length, 3)
    assert.equal(m.calls[2]!.method, 'POST')
    assert.equal(m.calls[2]!.body, '{}')
  } finally { m.restore() }
})

test('中国版 /daily-check-in/status 为 CLAIMED 且 lastClaimedAt 今日 → alreadyDone', async () => {
  const m = mockFetch((c) => {
    if (c.url.includes('/campaigns')) return json(viewOnly)
    if (c.url.includes('/daily-check-in/status')) {
      return json({ status: 'CLAIMED', lastClaimedAt: Math.floor(Date.now() / 1000), rewardCredits: 100 })
    }
    return new Response('unexpected', { status: 500 })
  })
  try {
    const r = await qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000))
    assert.equal(r.alreadyDone, true)
    assert.equal(m.calls.length, 2)
  } finally { m.restore() }
})

test('列表里 CLAIM_BENEFIT 已 CLAIMED → 已领；兼容 {data:{campaigns}} 外形', async () => {
  const m = mockFetch(() => json({ data: { campaigns: [{ campaignId: 'c1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMED' }] } }))
  try {
    const r = await qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000))
    assert.equal(r.alreadyDone, true)
  } finally { m.restore() }
})

test('claim 回 replayed / 409 / ALREADY_CLAIMED → 已领；status 非 CLAIMED → 抛错', async () => {
  const cases: Array<[Response, 'done' | 'error']> = [
    [json({ status: 'CLAIMED', replayed: true }), 'done'],
    [json({ result: 'ALREADY_CLAIMED' }, 409), 'done'],
    [json({ status: 'PENDING' }), 'error'],
  ]
  for (const [resp, expected] of cases) {
    const m = mockFetch((c) => c.method === 'GET' ? json(claimable) : resp.clone())
    try {
      const p = qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000))
      if (expected === 'done') assert.equal((await p).alreadyDone, true)
      else await assert.rejects(p, /PENDING/)
    } finally { m.restore() }
  }
})

function decodeLatin1Utf8(byteString: string): string {
  const bytes = Uint8Array.from(byteString, (ch) => ch.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

test('🔴 Unicode 中文/重音计算机名（Cosy-MachineHostname）不会使 fetch/Headers 抛 ByteString TypeError，且原样承载 UTF-8 字节', async () => {
  const unicodeHostname = '小林的电脑-café'
  const cred = parseCredential({
    access_token: 'tok',
    uid: 'u1',
    machineToken: 'mt-real',
    machineType: 'win32',
    machineCode: 'mc-1',
    machineHostname: unicodeHostname,
  })
  const m = mockFetch((c) =>
    c.method === 'GET'
      ? json(claimable)
      : json({ status: 'CLAIMED', benefit: { amount: 100 } }),
  )
  try {
    const r = await qoderProvider.checkin!(cred, AbortSignal.timeout(5_000))
    assert.equal(r.alreadyDone, false)
    assert.equal(r.gained, 100)
    assert.equal(m.calls.length, 2)
    for (const call of m.calls) {
      const rawHeader = call.headers['cosy-machinehostname']
      assert.ok(rawHeader !== undefined && rawHeader !== '', '应携带 Cosy-MachineHostname')
      assert.equal(decodeLatin1Utf8(rawHeader!), unicodeHostname, 'UTF-8 字节解码后必须与原中文主机名完全一致')
    }
  } finally {
    m.restore()
  }
})

test('🔴 请求头 CR/LF/NUL 注入仍被严格拦截（防头行注入），且编码幂等', () => {
  const once = encodeQoderHeaderValue('电脑-café')
  const twice = encodeQoderHeaderValue(once)
  assert.equal(once, twice, '已编码为 Latin-1 ByteString 的值再次编码必须幂等，不得二次编码')
  assert.equal(decodeLatin1Utf8(once), '电脑-café')

  assert.throws(() => encodeQoderHeaderValue('PC\r\nInjected: yes'), /控制字符/)
  assert.throws(() => sanitizeQoderHeaders({ 'Cosy-MachineHostname': 'PC\nBad: 1' }), /控制字符/)
  assert.throws(() => sanitizeQoderHeaders({ 'Bad\rKey': 'ok' }), /控制字符/)
})

test('runtime-info 环境码：国际版固定 3，国内版固定 0（对齐 f46a277）', () => {
  assert.equal(qoderRuntimeInfoEnv('qoder'), '3')
  assert.equal(qoderRuntimeInfoEnv('intl'), '3')
  assert.equal(qoderRuntimeInfoEnv('qodercn'), '0')
  assert.equal(qoderRuntimeInfoEnv('cn'), '0')
})

test('🔴 陈旧 claimedAt（非今日 UTC+8）护栏：绝不把昨日旧活动误判为「今日已领」（对齐 2e8d0c3）', async () => {
  // 1. 纯函数校验 UTC+8 跨自然日边界与缺失字段兼容性
  const nowUtc8Morning = Date.parse('2026-11-22T01:30:00+08:00')
  const yesterdayLateUtc8 = '2026-11-21T23:59:59+08:00'
  const todayEarlyUtc8 = '2026-11-22T00:00:01+08:00'
  assert.equal(isQoderClaimedAtStale(yesterdayLateUtc8, nowUtc8Morning), true)
  assert.equal(isQoderClaimedAtToday(yesterdayLateUtc8, nowUtc8Morning), false)
  assert.equal(isQoderClaimedAtStale(todayEarlyUtc8, nowUtc8Morning), false)
  assert.equal(isQoderClaimedAtToday(todayEarlyUtc8, nowUtc8Morning), true)
  // 无 claimedAt 时不推翻历史响应
  assert.equal(isQoderClaimedAtStale(undefined, nowUtc8Morning), false)
  assert.equal(isQoderClaimedAtStale('', nowUtc8Morning), false)

  // 2. 距当前 26 小时的历史陈旧活动返回 CLAIMED：必须抛错保持待签，严禁返回 alreadyDone=true
  const staleIso = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString()
  const staleCampaigns = {
    campaigns: [
      {
        campaignId: 'cid-old',
        actionType: 'CLAIM_BENEFIT',
        claimStatus: 'CLAIMED',
        claimedAt: staleIso,
      },
    ],
  }
  const m1 = mockFetch(() => json(staleCampaigns))
  try {
    await assert.rejects(
      qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000)),
      /非今日 UTC\+8/,
    )
  } finally {
    m1.restore()
  }

  // 3. 今日时刻的 CLAIMED 正常判为今日已领
  const freshIso = new Date().toISOString()
  const freshCampaigns = {
    campaigns: [
      {
        campaignId: 'cid-today',
        actionType: 'CLAIM_BENEFIT',
        claimStatus: 'CLAIMED',
        claimedAt: freshIso,
      },
    ],
  }
  const m2 = mockFetch(() => json(freshCampaigns))
  try {
    const r = await qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000))
    assert.equal(r.alreadyDone, true)
  } finally {
    m2.restore()
  }

  // 4. claim 响应若返回陈旧 claimedAt（含 replayed 场景），同样拦截不记今日已签
  const m3 = mockFetch((c) =>
    c.method === 'GET'
      ? json(claimable)
      : json({ status: 'CLAIMED', replayed: true, claimedAt: staleIso }),
  )
  try {
    await assert.rejects(
      qodercnProvider.checkin!(bare, AbortSignal.timeout(5_000)),
      /非今日 UTC\+8/,
    )
  } finally {
    m3.restore()
  }
})
