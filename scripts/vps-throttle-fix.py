#!/usr/bin/env python3
"""限流修复（2026-12-06 上线）：让上游「繁忙」不再拖垮整池 + 慢号降权。

用法：python3 scripts/vps-throttle-fix.py <源码根目录>
任一锚点命中次数不符即失败退出。
"""
import sys, os

ROOT = sys.argv[1] if len(sys.argv) > 1 else '/workspace/free-llm-router'
fails = []

def apply(path, old, new, expect=1, label='', optional=False):
    p = os.path.join(ROOT, path)
    s = open(p, encoding='utf-8').read()
    n = s.count(old)
    if n != expect:
        # 上游某版本内置了这项能力后，旧锚点会自然消失：标记 optional 的项按 SKIP 处理
        if optional and n == 0:
            print(f'SKIP {label:24s} {path}（上游已内置）')
            return
        fails.append(f'[{label}] {path}: 期望 {expect} 次，实际 {n}')
        return
    open(p, 'w', encoding='utf-8').write(s.replace(old, new))
    print(f'OK  {label:24s} {path} x{n}')

# ── 1. Loomy：HTTP 200 的 busy 也必须换号 ──
apply('src/providers/loomy.ts',
"""  shouldRotate(status, bodyText) {
    if (status === 429 || status === 402) return true
    if (status === 401 || status === 403) return true
    return bodyText.includes(LOOMY_AUTH_ERROR_CODE)
  },""",
"""  shouldRotate(status, bodyText) {
    if (status === 429 || status === 402) return true
    if (status === 401 || status === 403) return true
    /**
     * 🔴 **HTTP 200 里的「繁忙」也必须换号**（2026-12-06 实测）。
     *
     * Loomy 的限流不走 429，而是 **200 + 业务 JSON**：
     * `{"error":{"message":"模型服务当前繁忙，请稍候","type":"rate_limit_error"}}`
     * 只看状态码会判成「不换号」⇒ 客户端立刻收到 502，
     * 而同一时刻池里其它账号往往完全可用（实测 5 个号：1 个 429、3 个 1–2s）。
     */
    if (/rate_limit_error|模型服务当前繁忙|too many requests/i.test(bodyText)) return true
    return bodyText.includes(LOOMY_AUTH_ERROR_CODE)
  },""", label='loomy busy 换号', optional=True)

# ── 2. 软冷却：busy 固定 5 秒，不升级 ──
apply('src/pool/AccountPoolDO.ts',
"""        if (hardCooldownActive(state, now)) break
        state.coolKind = 'soft'""",
"""        if (hardCooldownActive(state, now)) break
        /**
         * 🔴 **上游「繁忙」不等于账号故障**（2026-12-06 实测）。
         *
         * 旧逻辑把它当普通 soft：60s → 120s… 指数升级，5 个号连续命中后
         * **整池冷却 6 分钟**、客户端 503；而同一时刻直连上游仍 1–2 秒可用。
         *
         * 处置：固定 5 秒退避、**不推进 `softStreak`**（永不升级）；
         * 上游给了重置墙钟就对齐它（钳制在上限内）。
         */
        const busyLike = /rate_limit_error|模型服务当前繁忙|too many requests/i.test(input.reason ?? '')
        if (busyLike) {
          state.coolKind = 'soft'
          state.reason = input.reason ?? 'rate limited'
          state.until =
            input.resetAt !== undefined && input.resetAt > now
              ? Math.min(input.resetAt, now + MAX_RESET_AHEAD_MS)
              : now + 5_000
          break
        }
        state.coolKind = 'soft'""", label='busy 5s 退避')

# ── 3. state.ts：slowUntil 字段 + 默认值 + 归一化 + 选号两趟 ──
apply('src/pool/state.ts',
"""  lastSuccess: number
  lastErr: number
  /** 最近一次签到成功的 UTC+8 日期（`YYYY-MM-DD`）。 */""",
"""  lastSuccess: number
  lastErr: number
  /**
   * 「最近很慢」的标记截止时刻（epoch ms，0 = 没标记）。
   *
   * ⚠️ 与冷却**严格分离**：慢不是失败，不进 `until`/`softStreak`/`fails` 任何账本，
   * 只影响 {@link pickAccount} 的偏好顺序（有别的号时先不用它）。
   */
  slowUntil?: number
  /** 最近一次签到成功的 UTC+8 日期（`YYYY-MM-DD`）。 */""", label='state 字段')

apply('src/pool/state.ts',
"""    lastErr: 0,""",
"""    lastErr: 0,
    slowUntil: 0,""", label='state 默认值')

apply('src/pool/state.ts',
"""    lastErr: num('lastErr', base.lastErr),""",
"""    lastErr: num('lastErr', base.lastErr),
    // ⚠️ 必须显式列出（本函数逐字段重建）：漏了它，`noteSlow` 写进去的标记读回来就没了
    slowUntil: num('slowUntil', base.slowUntil ?? 0),""", label='state 归一化')

apply('src/pool/state.ts',
"""  for (const state of accounts) {
    const prov = state.provider ?? 'buddy'
    if (wantProvider !== '' && prov !== wantProvider) continue
    if (excludeSet.has(state.uid)) continue
    const usable = free
      ? healthyForFreeModel(state, now, model, modelCooldownOn)
      : modelCooldownOn
        ? healthyForModel(state, now, model)
        : healthy(state, now)
    if (!usable) continue
    if (!free && options.expiringStrict === true) {
      if (!(state.creditsExpiring > 0 && state.creditsEarliestExpiry > now)) continue
    }
    if (!free && permLocks[prov] === true && state.credits > 0 && state.creditsExpiring === 0) {
      continue
    }
    return state
  }
  return undefined
}""",
"""  /**
   * 🐌 **慢号降权（两趟筛选）**（2026-12-06 实测）。
   *
   * 同一池内各账号的上游延迟可能差一个数量级（实测 Loomy：1.2s vs 40s 首字）。
   * 纯「第一个可用就用」会让慢号被均匀命中，用户体感是「时不时卡一分钟」。
   *
   * ⇒ 先挑**没有被标记为慢**的；一个都没有才退回慢号。
   * ⚠️ 慢号只是**降权**，不是禁用 —— 慢不等于坏，饿死它反而浪费额度。
   */
  let slowFallback: AccountState | undefined
  for (const state of accounts) {
    const prov = state.provider ?? 'buddy'
    if (wantProvider !== '' && prov !== wantProvider) continue
    if (excludeSet.has(state.uid)) continue
    const usable = free
      ? healthyForFreeModel(state, now, model, modelCooldownOn)
      : modelCooldownOn
        ? healthyForModel(state, now, model)
        : healthy(state, now)
    if (!usable) continue
    if (!free && options.expiringStrict === true) {
      if (!(state.creditsExpiring > 0 && state.creditsEarliestExpiry > now)) continue
    }
    if (!free && permLocks[prov] === true && state.credits > 0 && state.creditsExpiring === 0) {
      continue
    }
    if (state.slowUntil !== undefined && state.slowUntil > now) {
      if (slowFallback === undefined) slowFallback = state
      continue
    }
    return state
  }
  return slowFallback
}""", label='选号两趟')

# ── 4. AccountPool：noteSlow ──
apply('src/pool/AccountPoolDO.ts',
"""  /**
   * 更新账号的**余额快照**（只写额度三元组 + 采样史，**不碰任何惩罚态**）。""",
"""  /**
   * 标记「这个账号最近很慢」（**不罚号**，只影响选号偏好）。
   *
   * 与 `applyFailure` 的区别：慢不是失败，不进冷却、不计失败次数、不影响余额与熔断。
   * 唯一作用是让 `pickAccount` 在有别的健康号时**先不用它**。
   * 3 分钟有效期：覆盖一次拥塞，又不会把好号永久饿死。
   */
  async noteSlow(uid: string, now: number, holdMs = 3 * 60_000): Promise<void> {
    const state = this.readState(uid)
    if (state === undefined) return
    state.slowUntil = now + holdMs
    writeAccount(this.ctx.storage.sql, state.uid, state.realm, JSON.stringify(state), now)
  }

  /**
   * 更新账号的**余额快照**（只写额度三元组 + 采样史，**不碰任何惩罚态**）。""", label='noteSlow')

# ── 5. 网关：成功后按耗时为慢号打标 ──
apply('src/gateway/server.ts',
"""                    .catch(logPoolError('recordUsage'))
                  if (ctx !== undefined) ctx.waitUntil(t)""",
"""                    .catch(logPoolError('recordUsage'))
                  if (ctx !== undefined) ctx.waitUntil(t)
                  // 🐌 慢号降权：成功但耗时 > 45s ⇒ 记 3 分钟「慢」标记，
                  //    选号时优先避开（阈值 45s：正常对话远低于它，超了基本是上游在排队）
                  if (Date.now() - startedAt2 > 45_000) {
                    const slow = pool.noteSlow(picked.uid, Date.now()).catch(logPoolError('noteSlow'))
                    if (ctx !== undefined) ctx.waitUntil(slow)
                    else void slow
                  }""", expect=2, label='网关慢号打标')

# ── 6. 网关：整池忙时等 1.2 秒重选一次 ──
p = os.path.join(ROOT, 'src/gateway/server.ts')
s = open(p, encoding='utf-8').read()
old_loop = """  for (let attempt = 0; attempt <= maxRotate; attempt += 1) {
    const now = Date.now()"""
anchor = """    if (picked === undefined) break
    tried.push(picked.uid)
    console.log(`[pick:${providerId}] 选中账号 uid=${picked.uid} realm=${activeRealm} tried=${tried.length}`)"""
if s.count(anchor) != 1 or s.count(old_loop) < 1:
    fails.append(f'[忙等重选] 锚点异常 anchor={s.count(anchor)} loop={s.count(old_loop)}')
else:
    idx = s.index(anchor)
    loop_idx = s.rindex(old_loop, 0, idx)
    new_loop = """  /**
   * 「整池短暂繁忙」的等待重选次数（上限 1）。
   * ⚠️ 与 `attempt`（换号预算）分开计：它不该吃掉换号配额。
   */
  let busyWaits = 0
  for (let attempt = 0; attempt <= maxRotate; attempt += 1) {
    const now = Date.now()"""
    s = s[:loop_idx] + new_loop + s[loop_idx + len(old_loop):]
    idx = s.index(anchor)
    new_anchor = """    if (picked === undefined) {
      /**
       * 🕒 **整池短暂不可用时等 1.2 秒重选一轮**（2026-12-06 实测）。
       *
       * 上游对单账号的「繁忙」只持续数秒（冷却 5s），旧行为是立刻 503。
       * ⚠️ 只在**上一次失败确实是限流**时等；最多一次，不做重试风暴。
       */
      const retryBusy =
        lastError?.kind === 'rate_limited' && busyWaits < 1 && !request.signal.aborted
      if (retryBusy) {
        busyWaits += 1
        tried.length = 0
        await new Promise((resolve) => setTimeout(resolve, 1_200))
        continue
      }
      break
    }
    tried.push(picked.uid)
    console.log(`[pick:${providerId}] 选中账号 uid=${picked.uid} realm=${activeRealm} tried=${tried.length}`)"""
    s = s[:idx] + new_anchor + s[idx + len(anchor):]
    open(p, 'w', encoding='utf-8').write(s)
    print('OK  整池忙等重选            src/gateway/server.ts x1')

print()
if fails:
    print('❌ 失败：')
    for f in fails:
        print('  ', f)
    sys.exit(1)
print('✅ 限流修复全部命中')
