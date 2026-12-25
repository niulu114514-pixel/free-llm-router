/**
 * 「聚合 provider」——把各渠道的**同一个真实模型**归到一个规范名下，
 * 并按「积分最快作废」自动选渠道，失败自动切换。
 *
 * ## 它解决什么（用户诉求）
 *
 * 同一个真实模型在各渠道叫法不同（见 `canonical-models.ts` 的对照表），
 * 用户在选择器里看到 8 条 DeepSeek V4.1 Flash，而它们的**积分到期时间不同**。
 * 聚合层回答的是：「用哪一条最划算」——**临期的先用掉，长期的留着**。
 *
 * ## 🔴 架构决定：**在网关层做，不是新增一个 `Provider`**
 *
 * 参考实现把聚合做成一个 adapter。我们**不那样做**，理由是 `Provider`
 * 接口的 `chat(credential, request)` **拿不到 `env`**，因此无法访问别的
 * 供应商的账号池。硬要做就得改 `Provider` 接口（牵动全部 12 家），
 * 或者把账号池塞进 `credential`（把「账号」与「池」两个概念混在一起）。
 *
 * ⇒ 本模块是**网关层**的一层薄封装，最终**复用 `handleProviderChat`** 派发。
 * 这一步很关键：它让聚合**白拿**了既有的选号／冷却／熔断／续期／记账／
 * 会话粘性 —— 那些逻辑一行都不用重写，也不会与主路径分叉。
 *（本项目吃过「同一个 bug 只修一半」的教训：两条路径必然分叉。）
 *
 * ## 回退语义（诚实说明能做到什么）
 *
 * 只有当 `handleProviderChat` **还没吐内容就失败**（HTTP ≥ 400）时才换下一个
 * 候选。**一旦开始流式输出就不再切换** —— 那会把半截回答换成另一个模型的回答，
 * 客户端看到的是拼接起来的乱码。这与参考实现的取舍一致（它用
 * 「是否已产出可见内容」做同一判断），但我们**更保守**：连
 * 「200 但流里全是错」这种情况也不切换（本项目另有错误帧翻译路径兜住它）。
 */

import type { ProviderModel } from '../providers/types.js'
import { canonicalDisplayName, canonicalKeyFor, priceFactorFromName } from '../providers/canonical-models.js'

/** 聚合 provider 的**虚拟 id**（不出现在 `PROVIDERS` 注册表里，见文件头）。 */
export const AGGREGATE_PROVIDER_ID = 'aggregate'

/**
 * 聚合的保留模型名：不指定具体模型，在该模型的所有候选里挑。
 *
 * ⚠️ 与 `canonical-models.ts` 的 `EXCLUDED_ALIASES` 里的 `auto` 是**同一个**
 * 语义 —— 那边排除它正是为了不与这里撞车。
 */
export const AGGREGATE_AUTO = 'auto'

/** 一个候选渠道（某供应商上的**真实**模型 id）。 */
export interface AggregateCandidate {
  provider: string
  /** 该渠道真正发给上游的模型 id（不是规范键）。 */
  realId: string
  /** 该渠道的展示名（用于解析倍率）。 */
  realName: string
  /** 该渠道是否标注为免费（结构化 `isFree === true` / `priceFactor === 0` 或展示名含「免费」）。 */
  isFree?: boolean
  /** 价格倍率（越小越便宜；`Infinity` = 未知）。 */
  price: number
  /**
   * 该渠道**是否支持图片输入**（逐模型，直接取上游真实下发的能力位）。
   *
   * ⚠️ 聚合目录必须把它往外发：不带这个字段时客户端按 OpenAI 惯例默认
   * 「不支持」，于是用户看到「自动 DeepSeek 不支持图像识别」——
   * 而底层渠道**是支持的**（同步自上游 `916242d`：这是我们没往外说，不是能力缺失）。
   */
  supportsImage: boolean
}

/** 一个虚拟模型（规范名 + 它在各渠道的候选）。 */
export interface VirtualModel {
  key: string
  name: string
  candidates: AggregateCandidate[]
  /**
   * 该规范名**是否能安全接图片**（聚合口径，见 {@link imageCapableOf}）。
   *
   * ⚠️ 与单个候选的 `supportsImage` **不是一个意思**：这里回答的是
   * 「这个聚合模型能不能处理带图请求」（配合路由侧过滤才是完整答案）。
   */
  supportsImage: boolean
}

/** 某供应商的目录（构建虚拟模型的输入）。 */
export interface ProviderCatalog {
  provider: string
  models: readonly ProviderModel[]
}

/**
 * 聚合路由**只暴露这几个规范名**（用户要求：其它的用不上）。
 *
 * ## 为什么用白名单而不是黑名单
 *
 * 各家渠道的模型池会**随时增删**（上游上架/下架一个模型就会多/少一个规范键）。
 * 黑名单意味着「上游每加一个新模型，聚合目录就自动多一行」——
 * 那正是用户不想要的（他只想看自己真会用的那两个）。
 * 白名单则是「只放我认过的」，上游怎么变都不会溢出。
 *
 * ⚠️ **必须在 `buildVirtualModels` 里过滤，而不是在 `/v1/models` 处过滤** ——
 * 聚合有**两条独立入口**：`/v1/models` 的目录（`src/index.ts`）
 * 与聚合 **chat** 的实际路由（`src/gateway/server.ts` 的 `loadAggregateCatalog`）。
 * 只过滤一处会让「目录里看不到、却仍然能调通」——
 * 本项目已经吃过「同一个 bug 只修一半」的教训。
 * 两条路径**都**经过 `buildVirtualModels`，故这里是唯一的收口点。
 *
 * ⚠️ **`aggregate/auto` 也会被连带收窄**（这一点我第一版写错了，实测代码后改正）：
 * `handleAggregateChat` 里 `auto` 的候选是**遍历 `virtuals` 取并集**得来的
 * （`src/gateway/server.ts`），而 `virtuals` 就是本函数过滤后的结果
 * ⇒ `auto` 只会在白名单这两个模型的各渠道之间挑。
 *
 * ⚠️ 这是**有意的**，不是副作用：用户要的就是「聚合只留这两个模型」。
 * 若 `auto` 仍能选到别的模型，那「其它的用不上」就没落到实处 ——
 * 目录里看不到、却能通过 `auto` 调出去，等于没关。
 */
export const AGGREGATE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'deepseek-v4-1-flash',
  'glm-5-3-flash',
])

/**
 * 构建虚拟模型表（**纯函数**，便于单测）。
 *
 * 算法（对齐参考实现，顺序不可改）：
 * 1. 逐个渠道、逐个模型跑 `canonicalKeyFor` —— 返回 `undefined` 的
 *    （通用名，如 `auto` / `fast-model`）**直接丢弃**；
 * 2. 按规范键分组；
 * 3. 输出顺序：候选数**降序**、同数按键**升序**（稳定，避免顺序抖动）；
 *    组内候选按供应商**升序**、再按 `realId` 升序。
 *
 * ⚠️ 顺序必须**稳定**：它决定 `/v1/models` 的排列与「同分候选的先后」，
 * 每次刷新都变会让用户觉得目录在乱跳。
 */
/**
 * 从模型 ID 末尾提取 4 位日期版本号（如 `-1214` → `1214`、`-1017` → `1017`；无则返回 `0`）。
 * 用于同一渠道多日期快照并存时默认优先新版。
 */
export function extractDateVersion(realId: string): number {
  if (typeof realId !== 'string') return 0
  const m = /-(\d{4})$/.exec(realId.trim())
  if (m === null || m[1] === undefined) return 0
  const n = Number(m[1])
  return Number.isFinite(n) ? n : 0
}

/**
 * 清洗面板传入的 `aggregatePriority`（规范键 → 自定义 `provider/model` 排序数组）。
 * 最多 20 个合法规范键，每键最多 32 项（大小写不敏感去重，每项须含 `/` 且 ≤ 120 字符）。
 */
export function sanitizeAggregatePriority(raw: unknown): Record<string, string[]> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  const keyRe = /^[a-z0-9][a-z0-9-]{0,63}$/
  let keyCount = 0
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (keyCount >= 20) break
    const key = k.trim().toLowerCase()
    if (!keyRe.test(key) || !Array.isArray(v)) continue
    const seen = new Set<string>()
    const list: string[] = []
    for (const item of v) {
      if (list.length >= 32) break
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed.length === 0 || trimmed.length > 120) continue
      const slash = trimmed.indexOf('/')
      if (slash <= 0 || slash >= trimmed.length - 1) continue
      const lower = trimmed.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      list.push(trimmed)
    }
    if (list.length > 0) {
      out[key] = list
      keyCount += 1
    }
  }
  return out
}

/** 自定义聚合分组（可用于新建任意 `aggregate/<key>`，或覆盖内置分组成员与名称）。 */
export interface CustomAggregateGroup {
  /** 对外暴露的规范键（如 `coding-ds` → `aggregate/coding-ds`），不得为 `auto`。 */
  key: string
  /** 面板与模型目录展示名。 */
  name: string
  /** 组内按优先级排列的候选模型列表，格式 `provider/realId`。 */
  models: string[]
}

const AGG_GROUP_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

/** 清洗自定义聚合分组列表（最多 30 组，每组最多 40 个 `provider/model`，大小写不敏感去重）。 */
export function sanitizeAggregateCustomGroups(raw: unknown): CustomAggregateGroup[] {
  if (!Array.isArray(raw)) return []
  const seenKeys = new Set<string>()
  const out: CustomAggregateGroup[] = []
  for (const entry of raw) {
    if (out.length >= 30) break
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    const key = typeof obj.key === 'string' ? obj.key.trim().toLowerCase() : ''
    if (!AGG_GROUP_KEY_RE.test(key) || key === AGGREGATE_AUTO || seenKeys.has(key)) continue
    seenKeys.add(key)
    const rawName = typeof obj.name === 'string' ? obj.name.trim() : ''
    const name = rawName.length > 0 ? rawName.slice(0, 60) : key
    const models: string[] = []
    const seenModels = new Set<string>()
    if (Array.isArray(obj.models)) {
      for (const item of obj.models) {
        if (models.length >= 40) break
        if (typeof item !== 'string') continue
        const trimmed = item.trim()
        if (trimmed.length === 0 || trimmed.length > 120) continue
        const slash = trimmed.indexOf('/')
        if (slash <= 0 || slash >= trimmed.length - 1) continue
        const lower = trimmed.toLowerCase()
        if (seenModels.has(lower)) continue
        seenModels.add(lower)
        models.push(trimmed)
      }
    }
    out.push({ key, name, models })
  }
  return out
}

/** 清洗隐藏的内置聚合分组键列表（最多 20 项，禁止隐藏 `auto`）。 */
export function sanitizeAggregateHiddenGroups(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (out.length >= 20) break
    if (typeof item !== 'string') continue
    const key = item.trim().toLowerCase()
    if (!AGG_GROUP_KEY_RE.test(key) || key === AGGREGATE_AUTO || seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

function candidateFromModel(provider: string, m: ProviderModel): AggregateCandidate {
  const name = typeof m.name === 'string' && m.name.length > 0 ? m.name : m.id
  const hasFiniteFactor =
    typeof m.priceFactor === 'number' && Number.isFinite(m.priceFactor) && m.priceFactor >= 0
  let isFree = false
  let price: number
  if (m.isFree === true || m.priceFactor === 0) {
    isFree = true
    price = 0
  } else if (hasFiniteFactor) {
    price = m.priceFactor as number
  } else {
    price = priceFactorFromName(name)
    isFree = price === 0
  }
  return {
    provider,
    realId: m.id,
    realName: name,
    isFree,
    price,
    supportsImage: m.supportsImage === true,
  }
}

/**
 * 将用户自定义聚合分组与隐藏规则叠加到 `buildVirtualModels` 产出的内置虚拟模型上。
 * - 隐藏列表中的分组（含内置与自定义）不会对外暴露；
 * - 自定义分组若 `models` 为空，不会对外暴露空壳（但面板管理接口仍会返回便于继续添加）；
 * - 若自定义分组覆盖了内置分组的 `key`，其成员列表与名称以自定义为准。
 */
export function applyCustomAggregateGroups(
  baseVirtuals: readonly VirtualModel[],
  catalogs: readonly ProviderCatalog[],
  options?: {
    customGroups?: readonly CustomAggregateGroup[]
    hiddenGroups?: readonly string[]
  },
): VirtualModel[] {
  const customGroups = options?.customGroups ?? []
  const hiddenSet = new Set((options?.hiddenGroups ?? []).map((k) => k.toLowerCase()))
  if (customGroups.length === 0 && hiddenSet.size === 0) return [...baseVirtuals]

  const metaByKey = new Map<string, AggregateCandidate>()
  for (const cat of catalogs) {
    for (const m of cat.models) {
      if (typeof m.id !== 'string' || m.id.trim().length === 0) continue
      metaByKey.set(`${cat.provider}/${m.id}`.toLowerCase(), candidateFromModel(cat.provider, m))
    }
  }

  const resultMap = new Map<string, VirtualModel>()
  for (const v of baseVirtuals) {
    if (hiddenSet.has(v.key.toLowerCase())) continue
    resultMap.set(v.key, v)
  }

  for (const g of customGroups) {
    const key = g.key.trim().toLowerCase()
    if (!AGG_GROUP_KEY_RE.test(key) || key === AGGREGATE_AUTO || hiddenSet.has(key)) continue
    const candidates: AggregateCandidate[] = []
    const seen = new Set<string>()
    for (const item of g.models) {
      const slash = item.indexOf('/')
      if (slash <= 0 || slash >= item.length - 1) continue
      const provider = item.slice(0, slash).trim()
      const realId = item.slice(slash + 1).trim()
      const lk = `${provider}/${realId}`.toLowerCase()
      if (seen.has(lk)) continue
      seen.add(lk)
      const hit = metaByKey.get(lk)
      if (hit !== undefined) {
        candidates.push(hit)
      } else {
        candidates.push({
          provider,
          realId,
          realName: realId,
          isFree: false,
          price: Number.POSITIVE_INFINITY,
          supportsImage: false,
        })
      }
    }
    if (candidates.length === 0) {
      // 用户把内置分组清空时，对外不再暴露该空分组
      resultMap.delete(key)
      continue
    }
    const existing = resultMap.get(key)
    const name = g.name.trim() || existing?.name || key
    resultMap.set(key, {
      key,
      name,
      candidates,
      supportsImage: imageCapableOf(candidates),
    })
  }

  return [...resultMap.values()]
}

export function buildVirtualModels(catalogs: readonly ProviderCatalog[]): VirtualModel[] {
  const groups = new Map<string, AggregateCandidate[]>()
  for (const cat of catalogs) {
    for (const m of cat.models) {
      // ⚠️ 没有 id 的脏数据必须丢弃（它会让规范键为空，进而产出无效目录）
      if (typeof m.id !== 'string' || m.id.trim().length === 0) continue
      const name = typeof m.name === 'string' && m.name.length > 0 ? m.name : m.id
      const hit = canonicalKeyFor(cat.provider, m.id, name)
      if (hit === undefined) continue
      // 优先读取上游结构化免费与倍率字段，缺失时再回落展示名解析
      const hasFiniteFactor =
        typeof m.priceFactor === 'number' && Number.isFinite(m.priceFactor) && m.priceFactor >= 0
      let isFree = false
      let price: number
      if (m.isFree === true || m.priceFactor === 0) {
        isFree = true
        price = 0
      } else if (hasFiniteFactor) {
        price = m.priceFactor as number
      } else {
        price = priceFactorFromName(name)
        isFree = price === 0
      }
      const list = groups.get(hit.key) ?? []
      list.push({
        provider: cat.provider,
        realId: m.id,
        realName: name,
        isFree,
        price,
        // ⚠️ 直接取上游的 `ProviderModel.supportsImage`（逐模型、上游真实下发），
        // 不做任何推断 —— 本项目已多次吃过「按同族推断能力」的亏。
        supportsImage: m.supportsImage === true,
      })
      groups.set(hit.key, list)
    }
  }

  const out: VirtualModel[] = []
  for (const [key, candidates] of groups) {
    // ⚠️ 白名单收口（见 `AGGREGATE_ALLOWED_KEYS` 的说明）——
    // 放在这里而不是更早：早于分组的话，「某个键的候选」会被拆散，
    // 反而不好理解。这里整组丢弃，语义最清楚。
    if (!AGGREGATE_ALLOWED_KEYS.has(key)) continue
    candidates.sort((a, b) => {
      if (a.provider !== b.provider) return a.provider.localeCompare(b.provider)
      const va = extractDateVersion(a.realId)
      const vb = extractDateVersion(b.realId)
      if (va !== vb) return vb - va
      return a.realId.localeCompare(b.realId)
    })
    out.push({
      key,
      name: canonicalDisplayName(key),
      candidates,
      supportsImage: imageCapableOf(candidates),
    })
  }
  out.sort((a, b) => (b.candidates.length - a.candidates.length
    || a.key.localeCompare(b.key)))
  return out
}

/**
 * 聚合口径的**图片能力**：**任一**候选支持即可（配合路由侧过滤）。
 *
 * ## ⚠️ 为什么是 `some` 而不是 `every`（同步自上游 `916242d`，这里改过一次）
 *
 * 最初写的是 `every`（保守），理由是「聚合会在候选里挑渠道，只要有一个不支持，
 * 带图请求就可能落到它上面并随机失败」。
 *
 * ⚠️ 但那样做的**实际后果**是：`codearts` 的 DeepSeek 不支持图片，
 * 于是整个 `deepseek-v4-1-flash` 被标成「不支持」——
 * 用户的需求完全没被解决（他还是不能传图）。
 *
 * ⇒ 真正的解法是把能力判断**下沉到路由**（`handleAggregateChat` 里的
 * `requestHasImage` 过滤）：带图请求**只发给支持图片的候选**。这样：
 * - 目录如实报 `true`（确实有渠道能处理带图请求）；
 * - 带图请求**不会**落到不支持的渠道（不会随机失败）。
 *
 * ⚠️ 两者**必须成对**：若只改这里是 `some` 而不在路由侧过滤，
 * 就会退回「有时能用、有时失败」—— 那正是最初担心的形态。
 */
export function imageCapableOf(candidates: readonly AggregateCandidate[]): boolean {
  if (candidates.length === 0) return false
  return candidates.some((c) => c.supportsImage)
}

/**
 * 「不可用」哨兵。
 *
 * ⚠️ 用 `-1` 而不是 `0`：`0` 很容易与「过期时刻就是 epoch 0」混淆，
 * 而 `-1` 在时间轴上不可能出现，故能做明确的排除标记。
 */
export const EXPIRY_UNUSABLE = -1

/**
 * 「长期有效」哨兵。
 *
 * ⚠️ 它**必须仍然可被选中**（只是排在最后）：一个「没有临期额度但有永久额度」
 * 的渠道是**可用**的，只是不急着用。把它当不可用会让用户明明有额度却调不通。
 */
export const EXPIRY_NEVER = Number.POSITIVE_INFINITY

/**
 * 按「临期优先」排序候选（**纯函数**）。
 *
 * 排序键（依次）：
 * 1. 到期时刻**升序** —— 最快作废的先烧；
 * 2. 价格倍率**升序** —— 同样临期时先用便宜的；
 * 3. 保持输入顺序（稳定排序天然保证）。
 *
 * ⚠️ `EXPIRY_UNUSABLE` 的候选**必须被剔除**（不是排到最后）——
 * 「查不到额度」与「额度长期有效」是两件完全不同的事，
 * 前者我们**不知道**能不能用，让它参与排序等于把流量发给一个未知状态的渠道。
 */
export interface RankCandidatesOptions {
  /** 是否严格优先调用免费模型（`isFree === true` 或 `price === 0` 排在付费之前）。 */
  preferFree?: boolean
  /** 用户自定义排序（元素格式 `provider/model`，大小写不敏感；表内按序排最前，未列名者按默认规则追加）。 */
  customOrder?: readonly string[]
}

export function rankCandidates(
  candidates: readonly AggregateCandidate[],
  expiryOf: (c: AggregateCandidate) => number,
  options?: RankCandidatesOptions,
): AggregateCandidate[] {
  const preferFree = options?.preferFree === true
  const customList = options?.customOrder
  const orderMap = new Map<string, number>()
  if (Array.isArray(customList) && customList.length > 0) {
    customList.forEach((raw, idx) => {
      if (typeof raw !== 'string') return
      const key = raw.trim().toLowerCase()
      if (key.length > 0 && !orderMap.has(key)) orderMap.set(key, idx)
    })
  }

  const isFreeCandidate = (c: AggregateCandidate): boolean => c.isFree === true || c.price === 0

  return candidates
    .map((c) => ({ c, expiry: expiryOf(c) }))
    .filter((x) => x.expiry !== EXPIRY_UNUSABLE)
    .sort((a, b) => {
      if (orderMap.size > 0) {
        const ia = orderMap.get(`${a.c.provider}/${a.c.realId}`.toLowerCase())
        const ib = orderMap.get(`${b.c.provider}/${b.c.realId}`.toLowerCase())
        if (ia !== undefined && ib !== undefined) return ia - ib
        if (ia !== undefined) return -1
        if (ib !== undefined) return 1
      }
      if (preferFree) {
        const fa = isFreeCandidate(a.c)
        const fb = isFreeCandidate(b.c)
        if (fa !== fb) return fa ? -1 : 1
      }
      if (a.expiry !== b.expiry) return a.expiry - b.expiry
      const va = extractDateVersion(a.c.realId)
      const vb = extractDateVersion(b.c.realId)
      // 同厂商同到期均付费且存在不同日期版本时（如 -1214 vs -1017），优先新版
      if (a.c.provider === b.c.provider && !isFreeCandidate(a.c) && !isFreeCandidate(b.c) && va !== vb) {
        return vb - va
      }
      if (a.c.price !== b.c.price) return a.c.price - b.c.price
      return vb - va
    })
    .map((x) => x.c)
}

/**
 * 从候选里挑「最早作废」的那个渠道（**纯函数**，只按到期时刻）。
 *
 * ⚠️ 用**独立变量**表示「还没找到赢家」与「当前最优时刻」。
 * 我曾见过把两者都初始化为 `Infinity` 的写法：那会让
 * 「全部候选都是长期有效」时返回 `undefined`，界面报成「没有账号登录」——
 * 而实际上**账号好得很**，只是没有临期额度。
 * 故这里用 `best === undefined` 判「还没赢家」。
 */
export function pickSoonestProvider(
  ranked: ReadonlyArray<{ provider: string; expiry: number }>,
): string | undefined {
  let best: string | undefined
  let bestExpiry = Number.POSITIVE_INFINITY
  for (const r of ranked) {
    if (r.expiry === EXPIRY_UNUSABLE) continue
    if (best === undefined || r.expiry < bestExpiry) {
      best = r.provider
      bestExpiry = r.expiry
    }
  }
  return best
}

/**
 * 到期时刻的人类可读标签（面板用）。
 *
 * ⚠️ `EXPIRY_UNUSABLE` 显示「查不到」而**不是**「已过期」——
 * 前者是「我们没能确定」，后者是「确定没了」，用户该采取的行动不同。
 */
export function expiryLabel(expiry: number, now: number = Date.now()): string {
  if (expiry === EXPIRY_UNUSABLE) return '查不到'
  if (expiry === EXPIRY_NEVER || !Number.isFinite(expiry)) return '长期'
  const diff = expiry - now
  if (diff <= 0) return '已过期'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins} 分钟后`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours} 小时后`
  return `${Math.floor(hours / 24)} 天后`
}
