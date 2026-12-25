/**
 * v2.2.1 模型目录缓存、并发 singleflight 去重、健康优先多账号回退与旧快照兜底测试：
 * 1. 单次 `GET /v1/models` 对同一供应商只调用上游 `/v3/config` 1 次，同时正常生成 `aggregate/*` 虚拟模型；
 * 2. 多账号回退：第 1 个账号触发 `429` 时自动顺延到下一个健康账号成功拉取，不出现 `errors`；
 * 3. 60s TTL 缓存 + singleflight：6 并发 `GET /v1/models` 合并为 1 次上游 `/v3/config` 请求；
 * 4. 瞬时 429 旧快照兜底：超过 60s TTL 但未超 10min 时全部账号失败仍返回旧快照，
 *    而 `?refresh=1` 强制绕过缓存与兜底并如实暴露上游错误。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createNodeRuntime } from '../src/server/env.js'
import { resetAuthLimiter } from '../src/gateway/inbound-limit.js'
import { createAccountState } from '../src/pool/state.js'
import worker, {
  resetCorsConfigCache,
  resetProviderCatalogCacheForTest,
} from '../src/index.js'

const TEST_CRED_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const MASTER_KEY = 'sk-master-v221-models-secret'

function tmpDbPath(label: string): string {
  return path.join(os.tmpdir(), `flr-v221-models-${label}-${process.pid}-${Date.now()}.db`)
}

function cleanupDb(dbPath: string): void {
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    fs.rmSync(file, { force: true })
  }
}

function makeCtx(): ExecutionContext & { flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = []
  return {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise)
    },
    passThroughOnException() {},
    props: {},
    async flush() {
      await Promise.allSettled(pending.splice(0))
    },
  } as unknown as ExecutionContext & { flush: () => Promise<void> }
}

function makeCatalogResponse(models: Array<{ id: string; name?: string }>): Response {
  return new Response(JSON.stringify({ data: { models } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

async function seedWorkBuddyAccount(
  rt: ReturnType<typeof createNodeRuntime>,
  uidSuffix: string,
  token: string,
  now: number,
  credits = 500,
): Promise<void> {
  const pool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
  const fullUid = `workbuddy:${uidSuffix}`
  const acct = createAccountState({
    uid: fullUid,
    nickname: `WB-${uidSuffix}`,
    realm: 'global',
    provider: 'workbuddy',
  })
  acct.credits = credits
  await pool.upsertAccount(acct, now)
  await pool.putCredential(
    fullUid,
    {
      provider: 'workbuddy',
      uid: uidSuffix,
      accessToken: token,
      refreshToken: `ref-${uidSuffix}`,
      expiresAt: now + 3_600_000,
      nickname: `WB-${uidSuffix}`,
      extras: { realm: 'global', domain: 'www.workbuddy.ai' },
    },
    now,
  )
}

test('GET /v1/models 单次请求每家供应商只拉取 1 次目录，且正常生成 aggregate/* 虚拟模型', async () => {
  const dbPath = tmpDbPath('single-fetch')
  cleanupDb(dbPath)
  resetAuthLimiter()
  resetCorsConfigCache()
  resetProviderCatalogCacheForTest()

  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = MASTER_KEY
  rt.env.CREDENTIAL_KEY = TEST_CRED_KEY

  const originalFetch = globalThis.fetch
  let configCalls = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/v3/config')) {
      configCalls += 1
      return makeCatalogResponse([
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
        { id: 'gpt-5', name: 'GPT-5' },
      ])
    }
    throw new Error(`未预期的上游请求: ${url}`)
  }) as typeof fetch

  try {
    const now = Date.now()
    await seedWorkBuddyAccount(rt, 'u-one', 'tok-one', now)

    const res = await worker.fetch(
      new Request('http://localhost/v1/models', {
        headers: { authorization: `Bearer ${MASTER_KEY}` },
      }),
      rt.env,
      makeCtx(),
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as {
      data: Array<{ id: string }>
      errors?: unknown[]
    }
    assert.equal(configCalls, 1, '单次 /v1/models 不得重复拉取上游 /v3/config')
    assert.equal(body.errors, undefined)
    const ids = body.data.map((m) => m.id)
    assert.ok(ids.includes('workbuddy/claude-sonnet-4'), '应包含 workbuddy/claude-sonnet-4')
    assert.ok(ids.includes('workbuddy/gpt-5'), '应包含 workbuddy/gpt-5')
    assert.ok(ids.includes('aggregate/auto'), '复用目录后仍应生成 aggregate/auto')
  } finally {
    globalThis.fetch = originalFetch
    resetProviderCatalogCacheForTest()
    rt.db.close()
    cleanupDb(dbPath)
  }
})

test('GET /v1/models 多账号回退：首个 workbuddy 账号 429 时自动顺延下一个健康账号', async () => {
  const dbPath = tmpDbPath('fallback')
  cleanupDb(dbPath)
  resetAuthLimiter()
  resetCorsConfigCache()
  resetProviderCatalogCacheForTest()

  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = MASTER_KEY
  rt.env.CREDENTIAL_KEY = TEST_CRED_KEY

  const originalFetch = globalThis.fetch
  const calledTokens: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/v3/config')) {
      const headers = new Headers(init?.headers)
      const auth = headers.get('authorization') ?? ''
      calledTokens.push(auth)
      if (calledTokens.length === 1) {
        return new Response(JSON.stringify({ message: 'rate limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      }
      return makeCatalogResponse([{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }])
    }
    throw new Error(`未预期的上游请求: ${url}`)
  }) as typeof fetch

  try {
    const now = Date.now()
    await seedWorkBuddyAccount(rt, 'u-first', 'tok-first', now)
    await seedWorkBuddyAccount(rt, 'u-second', 'tok-second', now)

    const res = await worker.fetch(
      new Request('http://localhost/v1/models', {
        headers: { authorization: `Bearer ${MASTER_KEY}` },
      }),
      rt.env,
      makeCtx(),
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as {
      data: Array<{ id: string }>
      errors?: unknown[]
    }
    assert.equal(calledTokens.length, 2, '第 1 个账号 429 后应顺延请求第 2 个健康账号')
    assert.notEqual(calledTokens[0], calledTokens[1], '回退请求应使用不同的账号凭据')
    assert.equal(body.errors, undefined, '回退成功后不应返回 errors')
    assert.ok(body.data.some((m) => m.id === 'workbuddy/claude-sonnet-4'))
  } finally {
    globalThis.fetch = originalFetch
    resetProviderCatalogCacheForTest()
    rt.db.close()
    cleanupDb(dbPath)
  }
})

test('GET /v1/models 并发 singleflight + 60s 缓存：6 并发仅触发 1 次上游 /v3/config', async () => {
  const dbPath = tmpDbPath('singleflight')
  cleanupDb(dbPath)
  resetAuthLimiter()
  resetCorsConfigCache()
  resetProviderCatalogCacheForTest()

  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = MASTER_KEY
  rt.env.CREDENTIAL_KEY = TEST_CRED_KEY

  const originalFetch = globalThis.fetch
  let configCalls = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/v3/config')) {
      configCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 40))
      return makeCatalogResponse([
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
        { id: 'deepseek-v3.2', name: 'DeepSeek V3.2' },
      ])
    }
    throw new Error(`未预期的上游请求: ${url}`)
  }) as typeof fetch

  try {
    const now = Date.now()
    await seedWorkBuddyAccount(rt, 'u-sf', 'tok-sf', now)

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        worker.fetch(
          new Request('http://localhost/v1/models', {
            headers: { authorization: `Bearer ${MASTER_KEY}` },
          }),
          rt.env,
          makeCtx(),
        ),
      ),
    )
    assert.equal(configCalls, 1, '6 并发请求应合并为 1 次上游 /v3/config')
    for (const res of responses) {
      assert.equal(res.status, 200)
      const body = (await res.json()) as { data: Array<{ id: string }>; errors?: unknown[] }
      assert.equal(body.errors, undefined)
      assert.ok(body.data.some((m) => m.id === 'workbuddy/claude-sonnet-4'))
    }

    // 紧接再请求一次应直接命中 60s 进程内缓存
    const cachedRes = await worker.fetch(
      new Request('http://localhost/v1/models', {
        headers: { authorization: `Bearer ${MASTER_KEY}` },
      }),
      rt.env,
      makeCtx(),
    )
    assert.equal(cachedRes.status, 200)
    assert.equal(configCalls, 1, 'TTL 窗口内二次请求应命中缓存')
  } finally {
    globalThis.fetch = originalFetch
    resetProviderCatalogCacheForTest()
    rt.db.close()
    cleanupDb(dbPath)
  }
})

test('GET /v1/models 旧快照兜底与 ?refresh=1 强制刷新语义', async () => {
  const dbPath = tmpDbPath('stale-fallback')
  cleanupDb(dbPath)
  resetAuthLimiter()
  resetCorsConfigCache()
  resetProviderCatalogCacheForTest()

  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = MASTER_KEY
  rt.env.CREDENTIAL_KEY = TEST_CRED_KEY

  const originalFetch = globalThis.fetch
  const originalDateNow = Date.now
  let fakeNow = originalDateNow()
  let return429 = false
  let configCalls = 0
  Date.now = () => fakeNow

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/v3/config')) {
      configCalls += 1
      if (return429) {
        return new Response(JSON.stringify({ message: 'too many requests' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      }
      return makeCatalogResponse([{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }])
    }
    throw new Error(`未预期的上游请求: ${url}`)
  }) as typeof fetch

  try {
    await seedWorkBuddyAccount(rt, 'u-stale', 'tok-stale', fakeNow)

    // 1. 首次预热缓存
    const warmRes = await worker.fetch(
      new Request('http://localhost/v1/models', {
        headers: { authorization: `Bearer ${MASTER_KEY}` },
      }),
      rt.env,
      makeCtx(),
    )
    assert.equal(warmRes.status, 200)
    assert.equal(configCalls, 1)

    // 2. 推进时钟 90 秒（超过 60s TTL，仍在 10min 旧快照兜底窗内），上游返回 429
    fakeNow += 90_000
    return429 = true
    const staleRes = await worker.fetch(
      new Request('http://localhost/v1/models', {
        headers: { authorization: `Bearer ${MASTER_KEY}` },
      }),
      rt.env,
      makeCtx(),
    )
    assert.equal(staleRes.status, 200)
    assert.equal(configCalls, 2)
    const staleBody = (await staleRes.json()) as {
      data: Array<{ id: string }>
      errors?: unknown[]
    }
    assert.equal(staleBody.errors, undefined, '旧快照兜底时不应将整家归入 errors')
    assert.ok(staleBody.data.some((m) => m.id === 'workbuddy/claude-sonnet-4'))

    // 3. 带 ?refresh=1 必须绕过缓存与旧快照兜底，如实暴露 429 错误
    const refreshRes = await worker.fetch(
      new Request('http://localhost/v1/models?refresh=1', {
        headers: { authorization: `Bearer ${MASTER_KEY}` },
      }),
      rt.env,
      makeCtx(),
    )
    assert.equal(refreshRes.status, 200)
    assert.equal(configCalls, 3)
    const refreshBody = (await refreshRes.json()) as {
      data: Array<{ id: string }>
      errors?: Array<{ provider: string; error: string }>
    }
    assert.ok(Array.isArray(refreshBody.errors) && refreshBody.errors.length === 1)
    assert.equal(refreshBody.errors[0].provider, 'workbuddy')
    assert.match(refreshBody.errors[0].error, /429/)
    assert.ok(!refreshBody.data.some((m) => m.id === 'workbuddy/claude-sonnet-4'))
  } finally {
    Date.now = originalDateNow
    globalThis.fetch = originalFetch
    resetProviderCatalogCacheForTest()
    rt.db.close()
    cleanupDb(dbPath)
  }
})
