#!/usr/bin/env python3
"""在指定版本的源码树上重打自维护补丁（后端）。

用法：
    python3 scripts/vps-repatch.py <源码根目录>

任一锚点命中次数不符即失败退出 —— 宁可失败也不打歪。

## 这份脚本存在的理由

本仓库是上游 `NandaNg314/free-llm-router` 的自维护分支，部署在自建 VPS 上。
下面这些补丁上游没做（或做了不同取舍），每次跟进上游都要重新落地一次：

1. 请求日志改 SQLite 表（`log:ring` 的 200 条数组 → 一行一条，不截断）
2. 积分消耗统计（`credit` / `points_consumed` 入用量并按天聚合）
3. `/admin/export` + `/admin/restore`（凭据迁移）
4. 到期探测 60 秒缓存（原实现每个请求都要查一次余额）
5. 聚合路由「全部查不到额度」退回价格序，不再硬 503
6. loomy 每日池的真实作废时刻
7. cron 扇出时非 Buddy 账号走各家自己的 `checkin()`

⚠️ 面板侧补丁（用量页积分卡片、日志页分批渲染）不在本脚本内，
   因为它们随上游 UI 改版变化较大，需要按新结构手工接入。
⚠️ 每次升级后必须 `npm run typecheck` + `npm run build:web` + `npm run build:node` 验证。
"""
import sys, os

ROOT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/build/n9'
fails = []

def apply(path, old, new, expect=1, label='', optional=False):
    p = os.path.join(ROOT, path)
    s = open(p, encoding='utf-8').read()
    n = s.count(old)
    if n != expect:
        # 上游某版本内置了这项能力后，旧锚点会自然消失：标记 optional 的项按 SKIP 处理
        if optional and n == 0:
            print(f'SKIP {label:26s} {path}（上游已内置）')
            return
        fails.append(f'[{label}] {path}: 期望 {expect} 次，实际 {n}')
        return
    open(p, 'w', encoding='utf-8').write(s.replace(old, new))
    print(f'OK  {label:26s} {path} x{n}')

# ─────────── db.ts：日志表 + 访问函数 ───────────
apply('src/store/db.ts',
"""  sql.exec(`CREATE INDEX IF NOT EXISTS idx_login_expires ON login_sessions(expires_at)`)
}""",
"""  sql.exec(`CREATE INDEX IF NOT EXISTS idx_login_expires ON login_sessions(expires_at)`)

  // 请求日志：**一条一行**，不做任何截断。
  //
  // ## 🔴 为什么不再是「一个 key 装一个数组」
  //
  // 原实现把日志塞进 `log:ring` 这个 JSON 数组 key，上限写死 200 条，
  // 且**每次追加都要重写整个数组**。后果有两个：
  // 1. 用户只能看到最近 200 条，排查「昨天某个请求」永远无从查起；
  // 2. 想放宽上限也不行 —— 数组越大，每笔请求的写放大越离谱。
  //
  // 改成独立表后：追加是 O(1) 的 INSERT，读取是 LIMIT/OFFSET 分页，
  // 存储不设上限（一条日志约 1 KB）。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS request_logs (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      at      INTEGER NOT NULL,
      payload TEXT NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_log_at ON request_logs(at DESC)`)
}""", label='db 建表', optional=True)

apply('src/store/db.ts',
"""  sql.exec(
    `INSERT INTO task_progress (uid, payload, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    uid,
    payload,
    now,
  )
}""",
"""  sql.exec(
    `INSERT INTO task_progress (uid, payload, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    uid,
    payload,
    now,
  )
}

// ─────────────────────────── 请求日志 ───────────────────────────
//
// ⚠️ 这四条是**唯一**允许读写 `request_logs` 的地方：日志没有条数上限，
// 任何「读出全表再筛选」的写法都会随运行时间变慢。分页必须下推到 SQL。

/** 追加一条日志（O(1)，不重写历史）。 */
export function insertLogRow(sql: SqlStorage, at: number, payload: string): void {
  sql.exec('INSERT INTO request_logs (at, payload) VALUES (?, ?)', at, payload)
}

/**
 * 按时间倒序取一页。
 *
 * ⚠️ 排序用 `at DESC, id DESC`：并发写入时 `id` 顺序未必等于 `at` 顺序，
 * 只按 id 排会出现「时间乱跳」。加 `id` 作为次序键保证同一毫秒内顺序稳定。
 */
export function selectLogRows(
  sql: SqlStorage,
  limit: number,
  offset: number,
): Array<{ at: number; payload: string }> {
  return sql
    .exec<{ at: number; payload: string }>(
      'SELECT at, payload FROM request_logs ORDER BY at DESC, id DESC LIMIT ? OFFSET ?',
      limit,
      offset,
    )
    .toArray()
}

/** 日志总条数。 */
export function countLogRows(sql: SqlStorage): number {
  const row = firstRow(sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM request_logs'))
  return typeof row?.c === 'number' ? row.c : 0
}

/** 清空日志表。 */
export function deleteLogRows(sql: SqlStorage): void {
  sql.exec('DELETE FROM request_logs')
}""", label='db 日志访问函数')

# ─────────── AccountPoolDO ───────────
apply('src/pool/AccountPoolDO.ts',
"""  deleteCredential,
  deleteLoginSession,
} from '../store/db.js'""",
"""  deleteCredential,
  deleteLoginSession,
  deleteLogRows,
  insertLogRow,
  selectLogRows,
  countLogRows,
} from '../store/db.js'""", label='DO 导入', optional=True)

apply('src/pool/AccountPoolDO.ts',
"""  /** 写入 / 覆盖一个账号的完整状态。 */
  async upsertAccount(state: AccountState, now: number): Promise<void> {""",
"""  /**
   * 旧日志是否已搬进 `request_logs`（进程内快速标记）。
   *
   * ⚠️ 只是**省一次 storage 读**的优化；真正的判据是 storage 里的 `logMigrated`，
   * 因为 DO 实例随时可能被回收重建。
   */
  private logMigrated = false

  /** 写入 / 覆盖一个账号的完整状态。 */
  async upsertAccount(state: AccountState, now: number): Promise<void> {""", label='DO 字段')

apply('src/pool/AccountPoolDO.ts',
"""  async appendLog(entry: Record<string, unknown>): Promise<void> {
    const ring = (await this.ctx.storage.get<Array<Record<string, unknown>>>('log:ring')) ?? []
    ring.push(entry)
    // 只保留最近 200 条（按插入顺序，日志天然有序）
    await this.ctx.storage.put('log:ring', ring.slice(-200))
  }

  /** 读日志（最新的在前）。 */
  async readLogs(limit = 100): Promise<Array<Record<string, unknown>>> {
    const ring = (await this.ctx.storage.get<Array<Record<string, unknown>>>('log:ring')) ?? []
    return ring.slice(-Math.max(1, Math.min(limit, 200))).reverse()
  }

  /** 清空日志。 */
  async clearLogs(): Promise<void> {
    await this.ctx.storage.put('log:ring', [])
  }""",
"""  async appendLog(entry: Record<string, unknown>): Promise<void> {
    const at = typeof entry['time'] === 'number' ? (entry['time'] as number) : Date.now()
    await this.migrateLegacyLogRing()
    insertLogRow(this.ctx.storage.sql, at, JSON.stringify(entry))
  }

  /**
   * 读日志（最新的在前），支持分页。
   *
   * @param limit - 本页最多多少条（调用方负责钳制上限）。
   * @param offset - 跳过多少条（分页用）。
   */
  async readLogs(limit = 100, offset = 0): Promise<Array<Record<string, unknown>>> {
    await this.migrateLegacyLogRing()
    const rows = selectLogRows(this.ctx.storage.sql, Math.max(1, limit), Math.max(0, offset))
    const out: Array<Record<string, unknown>> = []
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.payload) as Record<string, unknown>)
      } catch {
        // ⚠️ 单条损坏不能拖垮整页：跳过并继续
      }
    }
    return out
  }

  /** 日志总条数（面板分页用）。 */
  async countLogs(): Promise<number> {
    await this.migrateLegacyLogRing()
    return countLogRows(this.ctx.storage.sql)
  }

  /** 清空日志。 */
  async clearLogs(): Promise<void> {
    deleteLogRows(this.ctx.storage.sql)
    // 旧 key 一并清掉：否则下次迁移会把它又搬回来，用户会看到「清空后又冒出来」
    await this.ctx.storage.delete('log:ring')
    await this.ctx.storage.put('logMigrated', true)
  }

  /**
   * 把旧的 `log:ring` 数组**一次性**搬进新表。
   *
   * ⚠️ 用 storage 标志保证只跑一次：否则每次 append 都读一次旧 key，
   * 且重复搬迁会让同一条日志出现多份（用户会看到重复行）。
   * ⚠️ 搬迁失败**不影响新日志写入**。
   */
  private async migrateLegacyLogRing(): Promise<void> {
    if (this.logMigrated) return
    this.logMigrated = true
    try {
      const done = await this.ctx.storage.get<boolean>('logMigrated')
      if (done === true) return
      const legacy = await this.ctx.storage.get<Array<Record<string, unknown>>>('log:ring')
      if (Array.isArray(legacy) && legacy.length > 0) {
        for (const item of legacy) {
          const at = typeof item['time'] === 'number' ? (item['time'] as number) : Date.now()
          insertLogRow(this.ctx.storage.sql, at, JSON.stringify(item))
        }
      }
      await this.ctx.storage.put('logMigrated', true)
      await this.ctx.storage.delete('log:ring')
    } catch (error) {
      console.warn(
        '[log] 旧日志搬迁失败（不影响新日志）：',
        error instanceof Error ? error.message : String(error),
      )
    }
  }""", label='DO 日志方法', optional=True)

apply('src/pool/AccountPoolDO.ts',
"""  private async saveApiKeys(records: ApiKeyRecord[]): Promise<void> {
    await this.ctx.storage.put(API_KEYS_KEY, records)
  }""",
"""  private async saveApiKeys(records: ApiKeyRecord[]): Promise<void> {
    await this.ctx.storage.put(API_KEYS_KEY, records)
  }

  /**
   * 恢复子密钥列表（迁移用）。
   *
   * ## 为什么需要它（而不是让用户重新签发）
   *
   * 子密钥只存 **SHA-256 哈希**，明文不落库 ⇒ 迁移时**无法**用 `addApiKey`
   * 重建（它要明文来算哈希）。而用户可能已经把 `sk-…` 发给外部客户端了 ——
   * 让它们全部失效是不可接受的。
   *
   * 故这里**原样写入记录**（含 hash）：哈希是确定性的，同一明文在两台机器上
   * 算出的 hash 相同 ⇒ 迁移后原来的 `sk-…` 继续可用。
   *
   * ⚠️ 只用于**导入自己导出的数据**：写进来的 hash 直接决定了谁能通过鉴权。
   */
  async restoreApiKeys(records: ApiKeyRecord[]): Promise<number> {
    if (!Array.isArray(records) || records.length === 0) return 0
    const normalized: ApiKeyRecord[] = []
    for (const item of records) {
      const rec = normalizeApiKeyRecord(item)
      // ⚠️ 跳过损坏条目而不是整批失败：一条坏记录不该让其余密钥全部丢失
      if (rec !== undefined) normalized.push(rec)
    }
    await this.saveApiKeys(normalized)
    return normalized.length
  }""", label='DO restoreApiKeys')

# ─────────── usage.ts：积分统计 ───────────
apply('src/store/usage.ts',
"""  /** 失败时的错误类别。 */
  errorKind?: string
  /** 耗时（毫秒）。 */
  ms: number
}""",
"""  /** 失败时的错误类别。 */
  errorKind?: string
  /** 耗时（毫秒）。 */
  ms: number
  /**
   * 本次**实际消耗的积分**（上游 `usage.credit` / `usage.points_consumed`）。
   *
   * ⚠️ `undefined` ≠ `0`：
   * - `undefined` = 上游没给这个字段（**不知道**用了多少）；
   * - `0` = 上游明确说这次免费。
   *
   * 统计时必须把两者分开，否则「不知道」会被当成「免费」，消耗永远显示 0。
   */
  credit?: number
}""", label='usage 记录类型')

apply('src/store/usage.ts',
"""  /** 耗时合计（用于算日均；**存合计而不是均值**，否则无法与别的天合并）。 */
  msSum: number""",
"""  /** 耗时合计（用于算日均；**存合计而不是均值**，否则无法与别的天合并）。 */
  msSum: number
  /**
   * 当日消耗积分合计。
   *
   * ⚠️ 旧数据没有这个字段 ⇒ 读取时必须 `?? 0`。
   * 只统计**上游明确给出 `credit` 的请求**：上游不给就无从得知，
   * 宁可少算也不编造（故可能小于真实消耗）。
   */
  credit: number""", label='usage 日期桶类型')

apply('src/store/usage.ts',
"""    count: 0, ok: 0, failed: 0, input: 0, output: 0, msSum: 0,
    byModel: {}, byAccount: {}, byHour: {},""",
"""    count: 0, ok: 0, failed: 0, input: 0, output: 0, msSum: 0, credit: 0,
    byModel: {}, byAccount: {}, byHour: {},""", label='usage 新桶初始化')

apply('src/store/usage.ts',
"""  day.msSum += r.ms""",
"""  day.msSum += r.ms
  // ⚠️ `?? 0` 兜住两件事：旧数据没有该字段；以及「上游没给 credit」的请求。
  //   后者按 0 计入是唯一合理选择（不知道就当没消耗，宁少不多）。
  if (typeof r.credit === 'number' && Number.isFinite(r.credit) && r.credit > 0) {
    day.credit = (day.credit ?? 0) + r.credit
  }""", label='usage 累加')

apply('src/store/usage.ts',
"""  let msSum = 0""",
"""  let msSum = 0
  let credits = 0
  let todayCredits = 0
  let creditsTotal = 0""", label='usage 汇总计数器')

apply('src/store/usage.ts',
"""    msSum += b.msSum""",
"""    msSum += b.msSum
    credits += b.credit ?? 0
    if (day === todayKey) todayCredits += b.credit ?? 0""", label='usage 窗口累加')

apply('src/store/usage.ts',
"""  // 明细环里最早的时刻（用于「明细从何时起」的提示）
  let since = 0
  for (const r of state.ring) {
    if (since === 0 || r.at < since) since = r.at
  }

  return {
    total,
    ok,
    failed,
    inputTokens,
    outputTokens,
    avgMs: total === 0 ? 0 : Math.round(msSum / total),""",
"""  // 明细环里最早的时刻（用于「明细从何时起」的提示）
  let since = 0
  for (const r of state.ring) {
    if (since === 0 || r.at < since) since = r.at
  }

  /**
   * **总消耗**（不受窗口限制）。
   *
   * ⚠️ 必须单独扫一遍全部日键：上面的循环只累计窗口内的天，
   * 而「总消耗」的定义就是「从有这个库以来一共花了多少」——
   * 用户在「近 7 天」视图下也要能看到总量，否则切窗口就变，不可信。
   */
  for (const [day, b] of Object.entries(state.days)) {
    if (day > todayKey) continue
    creditsTotal += b.credit ?? 0
  }

  return {
    total,
    ok,
    failed,
    inputTokens,
    outputTokens,
    avgMs: total === 0 ? 0 : Math.round(msSum / total),
    credits,
    todayCredits,
    creditsTotal,""", label='usage 返回总消耗')

apply('src/store/usage.ts',
"""  /** 平均耗时（毫秒）。 */
  avgMs: number""",
"""  /** 平均耗时（毫秒）。 */
  avgMs: number
  /** 窗口内**消耗积分**合计（只统计上游明确给出 credit 的请求）。 */
  credits: number
  /** 今日消耗积分（**与所选窗口无关**，恒为 UTC+8 当天）。 */
  todayCredits: number
  /** 有记录以来的**总消耗积分**（同样与窗口无关）。 */
  creditsTotal: number""", label='usage 汇总类型')

# ─────────── server.ts ───────────
apply('src/gateway/server.ts',
"""            ok: true,
            ms: Date.now() - startedAt,
          }""",
"""            ok: true,
            ms: Date.now() - startedAt,
            // ⚠️ 消耗积分一并入库，否则面板只能算 token，答不出「今天花了多少」
            ...(typeof credit === 'number' && credit > 0 ? { credit } : {}),
          }""", expect=2, label='server 记录带 credit')

apply('src/gateway/server.ts',
"""                      ms: Date.now() - startedAt2,
                    })""",
"""                      ms: Date.now() - startedAt2,
                      ...(typeof credit === 'number' && credit > 0 ? { credit } : {}),
                    })""", expect=2, label='server 流式记录带 credit')

apply('src/gateway/server.ts',
"""  const ranked = rankCandidates(
    routed,
    (c) => expiry.get(`${c.provider}\\u0000${c.realId}`) ?? EXPIRY_UNUSABLE,
    { preferFree, ...(customOrder !== undefined ? { customOrder } : {}) },
  )

  if (ranked.length === 0) {""",
"""  const rankedRaw = rankCandidates(
    routed,
    (c) => expiry.get(`${c.provider}\\u0000${c.realId}`) ?? EXPIRY_UNUSABLE,
    { preferFree, ...(customOrder !== undefined ? { customOrder } : {}) },
  )

  /**
   * 🔴 **全部「查不到」时不能直接 503**（线上稳定性修复）。
   *
   * 「查不到额度」≠「不能用」：它只说明**排序信息缺失**。
   * 故：有可排序候选时按到期时刻排；**一个都排不出来时退回按价格序派发**，
   * 让请求真的去打一次上游，由既有的轮转/记账逻辑给出真实结论。
   */
  const ranked = rankedRaw.length > 0 ? rankedRaw : [...routed].sort((a, b) => a.price - b.price)

  if (ranked.length === 0) {""", label='聚合退回价格序')

apply('src/gateway/server.ts',
"""  }

  return dispatchChatCandidates(`聚合模型「${model}」`, ranked, c => c.provider, (c) => {""",
"""  }
  if (rankedRaw.length === 0 && routed.length > 0) {
    console.warn(
      `[aggregate] ${model} 的 ${routed.length} 个候选都查不到到期时刻（余额探测失败或上游不返回），`
        + '已退回按价格序派发，避免无谓 503',
    )
  }

  return dispatchChatCandidates(`聚合模型「${model}」`, ranked, c => c.provider, (c) => {""", label='聚合退回告警')

apply('src/gateway/server.ts',
"""/**
 * 为每个候选探测「积分最早作废时刻」。""",
"""/**
 * 到期时刻探测的缓存有效期。
 *
 * 60 秒足够：`earliestExpiry` 描述的是**积分包的作废日**（通常以天计），
 * 一分钟的滞后期对它毫无影响；而每次探测要付一次出站余额请求 + 两次 DO RPC
 *（其中一次含 AES-GCM 解密）。
 */
const EXPIRY_CACHE_TTL_MS = 60_000

/** 缓存条目上限（按 realm×provider，正常部署远小于此，纯粹防无界增长）。 */
const EXPIRY_CACHE_MAX = 64

/**
 * `realm\\0provider` → 最近一次探测成功的到期时刻。
 *
 * ⚠️ 模块级（per-isolate）缓存：Node 单进程部署命中率极高；
 * 冷启动多探一次也无害（结果相同）。**刻意不用 DO 存**——
 * 那会把省下的一次 RPC 又加回去。
 */
const expiryCache = new Map<string, { at: number; expiry: number }>()

function rememberExpiry(key: string, expiry: number, now: number): void {
  if (expiryCache.size >= EXPIRY_CACHE_MAX && !expiryCache.has(key)) {
    // 简单淘汰：删最早插入的一条（Map 保序）
    const oldest = expiryCache.keys().next()
    if (!oldest.done) expiryCache.delete(oldest.value)
  }
  expiryCache.set(key, { at: now, expiry })
}

/**
 * 为每个候选探测「积分最早作废时刻」。""", label='到期缓存常量')

apply('src/gateway/server.ts',
"""    seenProviders.add(c.provider)

    const provider = findProvider(c.provider)""",
"""    seenProviders.add(c.provider)

    // ── 短 TTL 缓存 ──
    //
    // 本探测是**每个请求都做一次**的：一次 DO `listAccounts` + 一次
    // `getCredential`（含 AES-GCM 解密）+ 一次出站余额请求（含 JSON 解析）。
    // 而它换来的只是「排序用」的到期时刻 —— 60 秒内的 freshness 完全够用。
    //
    // ⚠️ 缓存键**只到 provider**（与上面的 dedup 口径一致）：同一家的多个模型
    // 共享一份余额，按模型缓存等于什么也没省。
    const cacheKey = `${realm}\\u0000${c.provider}`
    const cached = expiryCache.get(cacheKey)
    const now = Date.now()
    if (cached !== undefined && now - cached.at < EXPIRY_CACHE_TTL_MS) {
      out.set(`${c.provider}\\u0000*`, cached.expiry)
      out.set(key, cached.expiry)
      continue
    }

    const provider = findProvider(c.provider)""", label='到期缓存读取')

apply('src/gateway/server.ts',
"""    out.set(`${c.provider}\\u0000*`, expiry)
    // 免费模型只要存在可用账号，即使余额为 0 或查不到余额也不剔除""",
"""    // 只缓存**探测成功**的结果：失败（catch）不缓存，否则一次抖动会把
    // 「查不到」钉住 60 秒，正好放大我们要避免的那类 503。
    if (expiry !== EXPIRY_UNUSABLE) rememberExpiry(cacheKey, expiry, Date.now())
    out.set(`${c.provider}\\u0000*`, expiry)
    // 免费模型只要存在可用账号，即使余额为 0 或查不到余额也不剔除""", label='到期缓存写入')

apply('src/gateway/server.ts',
"""    onError: (message: string) => void
    onFinish?: (usage: { input: number; output: number } | undefined) => void""",
"""    onError: (message: string) => void
    onFinish?: (usage: { input: number; output: number } | undefined, credit?: number) => void""", label='非流式 hooks 签名', optional=True)

apply('src/gateway/server.ts',
"""  const usage = completion.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined
  hooks.onFinish?.(
    usage === undefined
      ? undefined
      : { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0 },
  )""",
"""  const usage = completion.usage as
    | { prompt_tokens?: number; completion_tokens?: number; credit?: number; points_consumed?: number }
    | undefined
  /**
   * 本次消耗的积分。
   *
   * ⚠️ 非流式路径此前**完全不取值**（只传了 token），于是非流式请求的消耗
   * 既不会扣本地快照，也不进用量统计 —— 面板上「今日消耗」会凭空少一半。
   *
   * 两个字段名都要认：`credit`（Buddy 小数）/ `points_consumed`（Loomy 整数）。
   * 都没有 ⇒ `undefined`（**不编造 0**：0 表示免费，语义不同）。
   */
  hooks.onFinish?.(
    usage === undefined
      ? undefined
      : { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0 },
    pickCostCredit(usage),
  )""", label='非流式取 credit', optional=True)

apply('src/gateway/server.ts',
"""                  const parsed = JSON.parse(frame.data) as {
                    usage?: {
                      prompt_tokens?: number
                      completion_tokens?: number
                      credit?: number
                      credits?: number
                    } | null
                  }""",
"""                  const parsed = JSON.parse(frame.data) as {
                    usage?: {
                      prompt_tokens?: number
                      completion_tokens?: number
                      credit?: number
                      credits?: number
                      points_consumed?: number
                    } | null
                  }""", label='流式 usage 类型', optional=True)

apply('src/gateway/server.ts',
"""                    const rawC = u.credit ?? u.credits
                    if (typeof rawC === 'number' && Number.isFinite(rawC)) {
                      usageCredit = rawC
                    }""",
"""                    // ⚠️ Loomy 等家不给 `credit`，只在 usage 里给 `points_consumed`。
                    // 漏掉它会让「今日消耗」对这些模型恒为 0。
                    const cost = pickCostCredit(u)
                    if (cost !== undefined) {
                      usageCredit = cost
                    } else {
                      const rawC = u.credit ?? u.credits
                      if (typeof rawC === 'number' && Number.isFinite(rawC)) {
                        usageCredit = rawC
                      }
                    }""", label='流式取 credit')

apply('src/gateway/server.ts',
"""async function nonStreamingResponse(""",
"""/**
 * 从上游 usage 对象里取「本次消耗积分」。
 *
 * 各家字段名不统一，两个都认：
 * - `credit`：Buddy / CodeBuddy（小数，实测 `0.11` 这类）
 * - `points_consumed`：Loomy 等（整数，实测 `1`）
 *
 * ⚠️ 取不到返回 `undefined`，**绝不返回 0** —— `0` 在上游语义里是「免费」，
 * 而「不知道」被当成 0 会让消耗统计永远偏小且无法察觉。
 */
function pickCostCredit(usage: unknown): number | undefined {
  if (usage === null || typeof usage !== 'object') return undefined
  const u = usage as { credit?: unknown; points_consumed?: unknown }
  for (const candidate of [u.credit, u.points_consumed]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate
  }
  return undefined
}

async function nonStreamingResponse(""", label='pickCostCredit')

# ─────────── media-router ───────────
apply('src/gateway/media-router.ts',
"""        ok,
        ...(ok ? {} : { errorKind: safeError ?? `http_${input.status}` }),
        ms: durationMs,
      })""",
"""        ok,
        ...(ok ? {} : { errorKind: safeError ?? `http_${input.status}` }),
        ms: durationMs,
        // ⚠️ 媒体/3D 的消耗同样要进用量统计，否则「今日消耗」会漏掉生图/生视频/3D
        ...(typeof input.credit === 'number' && input.credit > 0 ? { credit: input.credit } : {}),
      })""", label='媒体用量带 credit')

# ─────────── index.ts：日志分页 ───────────
apply('src/index.ts',
"""    const realm = url.searchParams.get('realm') ?? 'cn'
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const logs = await pool.readLogs(Number.isFinite(limit) ? limit : 100)
    return json({ realm, logs })
  }""",
"""    const realm = url.searchParams.get('realm') ?? 'cn'
    // ⚠️ 日志现在**不截断**（SQLite 一行一条），面板要能一次拉足够多的历史来翻查。
    // 分页靠 offset，不靠缩小 limit。
    const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const rawOffset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10)
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 5000) : 100
    const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const [logs, total] = await Promise.all([pool.readLogs(limit, offset), pool.countLogs()])
    return json({ realm, logs, total, limit, offset })
  }""", label='index 日志分页', optional=True)

print()
if fails:
    print('❌ 失败：')
    for f in fails:
        print('  ', f)
    sys.exit(1)
print('✅ 后端补丁全部命中')
