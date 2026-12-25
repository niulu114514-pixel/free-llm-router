/**
 * v2.3.6 单测：聚合默认免费优先 + 新版 -1214 优先 + 自定义排序持久化 + 每模型 1亿 Token 积分预估。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import {
  buildVirtualModels,
  EXPIRY_NEVER,
  extractDateVersion,
  rankCandidates,
  sanitizeAggregatePriority,
  type AggregateCandidate,
} from '../src/gateway/aggregate.ts'
import { estimateCreditsPer100MTokens } from '../src/gateway/cost-estimate.ts'
import { migrate, queryModelCostRates } from '../src/store/db.ts'

test('extractDateVersion：提取末尾 4 位日期后缀', () => {
  assert.equal(extractDateVersion('sn-deepseek-v4-1-flash-1214'), 1214)
  assert.equal(extractDateVersion('sn-deepseek-v4-1-flash-1017'), 1017)
  assert.equal(extractDateVersion('deepseek-v4.1-flash'), 0)
  assert.equal(extractDateVersion('deepseek-v4.1-flash-sg'), 0)
})

test('buildVirtualModels：优先读取结构化 isFree/priceFactor，且同厂商 -1214 排 -1017 前', () => {
  const vms = buildVirtualModels([
    {
      provider: 'workbuddy',
      models: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', isFree: true, priceFactor: 0 },
        { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash', isFree: false, priceFactor: 0.11 },
      ],
    },
    {
      provider: 'raccoon',
      models: [
        { id: 'sn-deepseek-v4-1-flash-1017', name: 'DeepSeek V4.1 Flash · x0.25', isFree: false, priceFactor: 0.25 },
        { id: 'sn-deepseek-v4-1-flash-1214', name: 'DeepSeek V4.1 Flash · x0.45', isFree: false, priceFactor: 0.45 },
      ],
    },
  ])

  const ds = vms.find((v) => v.key === 'deepseek-v4-1-flash')
  assert.ok(ds !== undefined)
  // -sg 不得并入 deepseek-v4-1-flash
  assert.equal(ds.candidates.some((c) => c.realId === 'deepseek-v4.1-flash-sg'), false)
  // workbuddy 免费标志必须通过结构化字段识别（name 不含「免费」）
  const wb = ds.candidates.find((c) => c.provider === 'workbuddy')
  assert.equal(wb?.isFree, true)
  assert.equal(wb?.price, 0)
  // raccoon 下新版 -1214 排在旧版 -1017 前
  const rac = ds.candidates.filter((c) => c.provider === 'raccoon').map((c) => c.realId)
  assert.deepEqual(rac, ['sn-deepseek-v4-1-flash-1214', 'sn-deepseek-v4-1-flash-1017'])
})

test('rankCandidates：向后兼容默认排序、preferFree 优先于临期付费、customOrder 严格生效', () => {
  const now = Date.now()
  const candidates: AggregateCandidate[] = [
    { provider: 'buddy', realId: 'deepseek-v4.1-flash', realName: 'DS', isFree: false, price: 0.11, supportsImage: true },
    { provider: 'workbuddy', realId: 'deepseek-v4.1-flash', realName: 'DS', isFree: true, price: 0, supportsImage: true },
    { provider: 'raccoon', realId: 'sn-deepseek-v4-1-flash-1017', realName: 'DS', isFree: false, price: 0.25, supportsImage: true },
    { provider: 'raccoon', realId: 'sn-deepseek-v4-1-flash-1214', realName: 'DS', isFree: false, price: 0.45, supportsImage: true },
  ]
  const expiryMap: Record<string, number> = {
    'buddy': now + 60_000,
    'workbuddy': EXPIRY_NEVER,
    'raccoon': EXPIRY_NEVER,
  }
  const exp = (c: AggregateCandidate) => expiryMap[c.provider] ?? EXPIRY_NEVER

  // 不传 options：保持旧语义（临期优先，同到期按价格升序）
  const legacy = rankCandidates(candidates, exp)
  assert.equal(legacy[0]?.provider, 'buddy')

  // preferFree: true → 免费长期 workbuddy 排最前，其次临期 buddy，同到期 raccoon -1214 排 -1017 前
  const freeFirst = rankCandidates(candidates, exp, { preferFree: true })
  assert.deepEqual(
    freeFirst.map((c) => `${c.provider}/${c.realId}`),
    [
      'workbuddy/deepseek-v4.1-flash',
      'buddy/deepseek-v4.1-flash',
      'raccoon/sn-deepseek-v4-1-flash-1214',
      'raccoon/sn-deepseek-v4-1-flash-1017',
    ],
  )

  // customOrder 严格优先，未列名的按默认规则追加
  const custom = rankCandidates(candidates, exp, {
    preferFree: true,
    customOrder: ['raccoon/sn-deepseek-v4-1-flash-1214'],
  })
  assert.equal(`${custom[0]?.provider}/${custom[0]?.realId}`, 'raccoon/sn-deepseek-v4-1-flash-1214')
  assert.equal(`${custom[1]?.provider}/${custom[1]?.realId}`, 'workbuddy/deepseek-v4.1-flash')
})

test('sanitizeAggregatePriority：去重、格式过滤与键/长度上限', () => {
  const clean = sanitizeAggregatePriority({
    'DeepSeek-V4-1-Flash': [
      'raccoon/sn-deepseek-v4-1-flash-1214',
      'RACCOON/sn-deepseek-v4-1-flash-1214',
      'invalid-no-slash',
      '/leading',
      'trailing/',
      'loomy/deepseek-v4.1-flash-1214',
    ],
    'bad key!': ['a/b'],
    'empty-model': ['noslash'],
  })
  assert.deepEqual(clean, {
    'deepseek-v4-1-flash': [
      'raccoon/sn-deepseek-v4-1-flash-1214',
      'loomy/deepseek-v4.1-flash-1214',
    ],
  })
})

function wrapSqlite(db: DatabaseSync) {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query)
      const isSelect = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)
      if (!isSelect) {
        stmt.run(...(bindings as never[]))
        return { toArray: () => [] as T[], one: () => undefined as unknown as T }
      }
      const rows = stmt.all(...(bindings as never[])) as T[]
      return { toArray: () => rows, one: () => rows[0] }
    },
  }
}

test('queryModelCostRates：仅统计单一模型扣分窗口，排除签到加分与混跑窗口', () => {
  const db = new DatabaseSync(':memory:')
  const sql = wrapSqlite(db) as never
  migrate(sql)

  const now = Date.now()
  const t0 = now - 6 * 3600_000
  const t1 = now - 5 * 3600_000
  const t2 = now - 4 * 3600_000
  const t3 = now - 3 * 3600_000
  const t4 = now - 2 * 3600_000

  // 快照：t0=1000 → t1=990 (单模型扣10分) → t2=1090 (签到加100分，忽略) → t3=1080 (双模型混跑扣10分，忽略) → t4=1075 (单模型扣5分)
  db.prepare('INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, at) VALUES (?, ?, ?, ?, ?, ?)').run('cn', 'u1', 'buddy', 1000, 0, t0)
  db.prepare('INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, at) VALUES (?, ?, ?, ?, ?, ?)').run('cn', 'u1', 'buddy', 990, 0, t1)
  db.prepare('INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, at) VALUES (?, ?, ?, ?, ?, ?)').run('cn', 'u1', 'buddy', 1090, 0, t2)
  db.prepare('INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, at) VALUES (?, ?, ?, ?, ?, ?)').run('cn', 'u1', 'buddy', 1080, 0, t3)
  db.prepare('INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, at) VALUES (?, ?, ?, ?, ?, ?)').run('cn', 'u1', 'buddy', 1075, 0, t4)

  const insLog = db.prepare(
    'INSERT INTO request_logs (realm, time, type, model, provider, uid, status, duration_ms, input_tokens, output_tokens, credit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  // 窗口 1（t0~t1）：单一模型 100,000 token 扣 10 分
  insLog.run('cn', t0 + 10_000, 'api', 'buddy/deepseek-v4.1-flash', 'buddy', 'u1', 200, 500, 90_000, 10_000, 0)
  // 窗口 3（t2~t3）：双模型混跑，应被过滤
  insLog.run('cn', t2 + 10_000, 'api', 'buddy/deepseek-v4.1-flash', 'buddy', 'u1', 200, 500, 50_000, 5_000, 0)
  insLog.run('cn', t2 + 20_000, 'api', 'buddy/glm-5.4', 'buddy', 'u1', 200, 500, 50_000, 5_000, 0)
  // 窗口 4（t3~t4）：单一模型 100,000 token 扣 5 分
  insLog.run('cn', t3 + 10_000, 'api', 'buddy/deepseek-v4.1-flash', 'buddy', 'u1', 200, 500, 95_000, 5_000, 0)

  const stats = queryModelCostRates(sql, 'cn', now, 30)
  assert.equal(stats.length, 1)
  assert.equal(stats[0]?.provider, 'buddy')
  assert.equal(stats[0]?.model, 'buddy/deepseek-v4.1-flash')
  assert.equal(stats[0]?.windows, 2)
  assert.equal(stats[0]?.totalTokens, 200_000)
  assert.equal(stats[0]?.deltaCredits, 15)
  assert.equal(stats[0]?.creditsPer100M, 7500)
  db.close()
})

test('estimateCreditsPer100MTokens：覆盖免费 / 实测 / 校准 / 参考 / 未知 5 条分支', () => {
  const free = estimateCreditsPer100MTokens({ provider: 'workbuddy', modelId: 'deepseek-v4.1-flash', isFree: true, priceFactor: 0 })
  assert.equal(free?.source, 'free')
  assert.equal(free?.credits, 0)

  const measured = estimateCreditsPer100MTokens({
    provider: 'buddy',
    modelId: 'deepseek-v4.1-flash',
    priceFactor: 0.11,
    measuredByModel: { windows: 5, requests: 100, totalTokens: 1_000_000, deltaCredits: 3, creditsPer100M: 300 },
    measuredProviderUnitRate: 5000,
  })
  assert.equal(measured?.source, 'measured')
  assert.equal(measured?.credits, 300)

  const calibrated = estimateCreditsPer100MTokens({
    provider: 'buddy',
    modelId: 'glm-5.4',
    priceFactor: 0.5,
    measuredProviderUnitRate: 4000,
  })
  assert.equal(calibrated?.source, 'calibrated')
  assert.equal(calibrated?.credits, 2000)

  const ref = estimateCreditsPer100MTokens({
    provider: 'workbuddy',
    modelId: 'kimi-k3',
    priceFactor: 0.5,
  })
  assert.equal(ref?.source, 'reference')
  assert.equal(ref?.credits, 14_000)

  const unknown = estimateCreditsPer100MTokens({
    provider: 'loomy',
    modelId: 'some-unknown-model',
  })
  assert.equal(unknown, undefined)
})
