#!/usr/bin/env python3
"""v2.1.2 专用补丁：导出/恢复接口 + 面板积分统计 + 日志分批。

v2 已内置：SQLite 请求日志（分页/筛选）、无条件签到的非 Buddy 分支、
积分账本字段（credits/todayCredits/creditsTotal 在后端 usage.ts）。
本脚本只补三处 v2 仍未覆盖的能力。
"""
import sys, os

ROOT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/build/v212'
fails = []

def apply(path, old, new, expect=1, label='', optional=False):
    p = os.path.join(ROOT, path)
    s = open(p, encoding='utf-8').read()
    n = s.count(old)
    if n != expect:
        if optional and n == 0:
            print(f'SKIP {label:20s} {path}（上游已内置）')
            return
        fails.append(f'[{label}] {path}: 期望 {expect}，实际 {n}')
        return
    open(p, 'w', encoding='utf-8').write(s.replace(old, new))
    print(f'OK  {label:20s} {path} x{n}')

# ── 1. index.ts：/admin/export + /admin/restore ──
EXPORT_BLOCK = '''  // ── 全量导出（迁移用） ──
  //
  // 🔴 账号凭据是 AES-GCM 加密存在各 realm 的 DO 里，**没有文件可以搬**；
  // 没有这个接口，换部署形态就等于把所有账号重新登录一遍。
  //
  // ⚠️ 返回**明文凭据**：目标实例的 `CREDENTIAL_KEY` 与原实例不同，
  // 只有明文才能在那边重新加密落盘。故本接口只允许主密钥调用。
  if (path === '/admin/export' && request.method === 'GET') {
    const now = Date.now()
    const realmsOut: Record<string, unknown> = {}
    const uidsByRealm: Record<string, string[]> = {}
    for (const realm of ['cn', 'global']) {
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      const accounts = await pool.listAccounts(realm, now)
      const credentials: Record<string, unknown> = {}
      for (const account of accounts) {
        let credential: unknown
        try {
          credential = await pool.getCredential(account.uid)
        } catch (error) {
          // 解密失败不该让整次导出失败：其余账号还要搬
          console.warn(
            `[export] ${account.uid} 凭据解密失败（该账号只导出状态）：`,
            error instanceof Error ? error.message : String(error),
          )
          credential = undefined
        }
        if (credential !== undefined) credentials[account.uid] = credential
      }
      realmsOut[realm] = { accounts, credentials }
      uidsByRealm[realm] = accounts.map((a) => a.uid)
    }
    // 子密钥只存在 cn 分片（面板「API Key」页固定用它）
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const apiKeys = await cnPool.listApiKeys().catch(() => [])
    return json({
      ok: true,
      version: 1,
      exportedAt: now,
      realms: realmsOut,
      apiKeys,
      counts: Object.fromEntries(
        Object.entries(uidsByRealm).map(([realm, uids]) => [realm, uids.length]),
      ),
      note: '含明文凭据。仅用于迁移到自己的实例，切勿分享或提交到仓库。',
    })
  }

  // ── 全量恢复（迁移用，配合 /admin/export） ──
  //
  // ⚠️ 写的是**完整账号状态**（`upsertAccount`）而不是新建：后者遇到已存在的
  // uid 会返回旧状态，冷却/签到日等字段不会更新。
  // ⚠️ 整份重放、不做差集：导出里有、本地没有的账号会被创建。
  if (path === '/admin/restore' && request.method === 'POST') {
    let payload: unknown
    try {
      payload = await readJsonCapped(request, MAX_IMPORT_BYTES)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return json({ error: { message: error.message, type: 'payload_too_large' } }, 413)
      }
      return json(
        { error: { message: error instanceof Error ? error.message : String(error), type: 'invalid_json' } },
        400,
      )
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return json({ error: { message: '请求体必须是 /admin/export 的输出对象', type: 'invalid_payload' } }, 400)
    }
    const body = payload as { realms?: unknown; apiKeys?: unknown }
    const realms = body.realms
    if (realms === null || typeof realms !== 'object' || Array.isArray(realms)) {
      return json({ error: { message: '缺少 realms 字段', type: 'invalid_payload' } }, 400)
    }

    const now = Date.now()
    const report: Array<{ realm: string; accounts: number; credentials: number; failed: string[] }> = []
    for (const [realm, value] of Object.entries(realms as Record<string, unknown>)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const entry = value as { accounts?: unknown; credentials?: unknown }
      const accounts = Array.isArray(entry.accounts) ? entry.accounts : []
      const credentials =
        entry.credentials !== null && typeof entry.credentials === 'object' && !Array.isArray(entry.credentials)
          ? (entry.credentials as Record<string, unknown>)
          : {}
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      let written = 0
      let creds = 0
      const failed: string[] = []
      for (const rawAccount of accounts) {
        if (rawAccount === null || typeof rawAccount !== 'object' || Array.isArray(rawAccount)) continue
        const state = rawAccount as Record<string, unknown>
        const uid = typeof state['uid'] === 'string' ? state['uid'] : ''
        if (uid === '' || !isValidUid(uid)) {
          failed.push(`uid 非法：${uid.slice(0, 32)}`)
          continue
        }
        try {
          // realm 以**外层键**为准：账号自身的 realm 字段可能在历史数据里缺失
          await pool.upsertAccount({ ...(state as unknown as AccountState), realm }, now)
          written += 1
        } catch (error) {
          failed.push(`${uid}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const credential = credentials[uid]
        if (credential !== undefined) {
          try {
            await pool.putCredential(uid, credential, now)
            creds += 1
          } catch (error) {
            // 典型：本实例未配置 CREDENTIAL_KEY → 拒绝明文落盘
            failed.push(`${uid} 凭据写入失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      report.push({ realm, accounts: written, credentials: creds, failed })
    }

    // 子密钥：只有显式给了才覆盖（`undefined` 表示「这次不迁移密钥」）
    let restoredKeys = 0
    if (Array.isArray(body.apiKeys)) {
      const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
      restoredKeys = await cnPool.restoreApiKeys(body.apiKeys as never).catch(() => 0)
    }

    return json({ ok: report.every((r) => r.failed.length === 0), report, apiKeys: restoredKeys })
  }

  // ── 账号导入（兼容 Go 的 auths/*.json 双形态） ──'''

apply('src/index.ts',
      '  // ── 账号导入（兼容 Go 的 auths/*.json 双形态） ──',
      EXPORT_BLOCK, label='导出/恢复')

# ── 2. 面板：用量积分字段 ──
apply('web/src/lib/types.ts',
"""  avgMs: number
  byHour:""",
"""  avgMs: number
  /** 所选窗口内消耗的积分（只统计上游明确回报 credit 的请求）。 */
  credits: number
  /** 今日消耗积分（与所选窗口无关）。 */
  todayCredits: number
  /** 有记录以来的总消耗积分（与所选窗口无关）。 */
  creditsTotal: number
  byHour:""", label='面板类型')

apply('web/src/lib/queries.ts',
"""        avgMs: total ? parts.reduce((s, p) => s + p.avgMs * p.total, 0) / total : 0,""",
"""        avgMs: total ? parts.reduce((s, p) => s + p.avgMs * p.total, 0) / total : 0,
        // 积分跨分片求和；today/Total 后端已按「窗口无关」口径算好，直接相加
        credits: parts.reduce((s, p) => s + (p.credits ?? 0), 0),
        todayCredits: parts.reduce((s, p) => s + (p.todayCredits ?? 0), 0),
        creditsTotal: parts.reduce((s, p) => s + (p.creditsTotal ?? 0), 0),""", label='用量汇总')

apply('web/src/pages/UsagePage.tsx',
"""import { Activity, ArrowDownToLine, ArrowUpFromLine, CircleAlert, Clock } from 'lucide-react'""",
"""import { Activity, ArrowDownToLine, ArrowUpFromLine, CircleAlert, Clock, Coins } from 'lucide-react'""",
      label='用量页图标', optional=True)

apply('web/src/pages/UsagePage.tsx',
"""      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard
          label="请求数\"""",
"""      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-4 xl:grid-cols-8">
        <StatCard
          label="今日消耗积分"
          value={fmtInt(Math.round(u?.todayCredits ?? 0))}
          icon={Coins}
          tone="primary"
          loading={!u}
          sub="按上游回报的 credit 累计"
        />
        <StatCard
          label="总消耗积分"
          value={fmtInt(Math.round(u?.creditsTotal ?? 0))}
          icon={Coins}
          loading={!u}
          sub={u ? `当前窗口 ${fmtInt(Math.round(u.credits))}` : ''}
        />
        <StatCard
          label="请求数\"""", label='用量页卡片')

apply('web/src/pages/UsagePage.tsx',
"""        <StatCard className="col-span-2 md:col-span-1" label="平均耗时" value={fmtMs(u?.avgMs ?? 0)} icon={Clock} loading={!u} sub="首包到结束" />""",
"""        <StatCard label="平均耗时" value={fmtMs(u?.avgMs ?? 0)} icon={Clock} loading={!u} sub="首包到结束" />""",
      label='均耗时卡', optional=True)

# ── 3. 日志：一次取 2000 + 分批渲染 ──
apply('web/src/lib/queries.ts',
"""        REALMS.map((realm) => api<{ logs: LogEntry[] }>(`/admin/logs?realm=${realm}&limit=500`, { signal })),""",
"""        REALMS.map((realm) => api<{ logs: LogEntry[] }>(`/admin/logs?realm=${realm}&limit=2000`, { signal })),""",
      label='日志取数')

apply('web/src/pages/LogsPage.tsx',
"""  }, [logs.data, f, query, accountSearchMap])
""",
"""  }, [logs.data, f, query, accountSearchMap])

  /**
   * 一页先渲染多少条。
   * ⚠️ 后端一次可取 2000 条，但几千行一次性进 DOM 会明显卡顿
   *（尤其 Live Tail 每 3 秒轮询时），故分批渲染。
   */
  const [shown, setShown] = useState(500)
  const filterSignature = `${f}\\u0000${query}`
  const [lastSignature, setLastSignature] = useState(filterSignature)
  if (lastSignature !== filterSignature) {
    setLastSignature(filterSignature)
    setShown(500)
  }
  const visible = rows.slice(0, shown)
""", label='日志页状态')

apply('web/src/pages/LogsPage.tsx', "显示 {fmtInt(rows.length)} / {fmtInt(logs.data.length)} 条记录", "显示 {fmtInt(visible.length)} / {fmtInt(logs.data.length)} 条记录", label='日志页计数')

apply('web/src/pages/LogsPage.tsx',
"""            <span>点击任意日志行可展开完整诊断抽屉</span>""",
"""            <span className="flex items-center gap-2">
              <span>点击任意日志行可展开完整诊断抽屉</span>
              {rows.length > shown && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => setShown((s) => s + 500)}
                >
                  加载更多（剩余 {fmtInt(rows.length - shown)} 条）
                </Button>
              )}
            </span>""", label='日志页加载更多', optional=True)

apply('web/src/pages/LogsPage.tsx', "{rows.map((l, i) => (", "{visible.map((l, i) => (", label='日志页渲染')

print()
if fails:
    print('❌ 失败：')
    for f in fails:
        print('  ', f)
    sys.exit(1)
print('✅ v2 补丁全部命中')
