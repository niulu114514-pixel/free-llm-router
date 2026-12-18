/**
 * SSRF 防护回归测试：直连抓取回退路径必须拒绝内网/回环/元数据地址与危险重定向。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Env } from '../src/env.ts'
import {
  directFetch,
  isPrivateOrReservedHost,
  setHostAddressResolver,
  webFetch,
} from '../src/upstream/media.ts'

test('isPrivateOrReservedHost：内网/回环/链路本地/元数据地址全部判为危险', () => {
  for (const host of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    '::ffff:127.0.0.1',
    '[::1]',
  ]) {
    assert.equal(isPrivateOrReservedHost(host), true, `${host} 应判为危险地址`)
  }
  for (const host of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', 'example.com']) {
    assert.equal(isPrivateOrReservedHost(host), false, `${host} 应允许`)
  }
})

test('directFetch：拒绝内网/回环/元数据/非法协议，且不发任何出站请求', async () => {
  const origFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response('should not be called', { status: 200 })
  }
  try {
    for (const url of [
      'http://127.0.0.1:11451/healthz',
      'http://localhost:11451/healthz',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://2130706433/',
      'http://user:pass@example.com/',
      'file:///etc/passwd',
      'gopher://127.0.0.1/',
    ]) {
      await assert.rejects(() => directFetch(url), /禁止|只允许|不允许/, `应拒绝 ${url}`)
    }
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('directFetch：重定向到内网地址必须被阻断（只发起首跳）', async () => {
  const origFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:11451/healthz' } })
  }
  try {
    await assert.rejects(() => directFetch('https://example.com/start'), /禁止|内网|保留/)
    assert.equal(calls, 1, '重定向目标校验失败后不得继续请求内网地址')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('directFetch：公网 HTML 正常抓取；DNS 解析到内网时拒绝', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response('<html><head><title>OK</title></head><body><h1>Hello</h1></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
  try {
    const ok = await directFetch('https://example.com/page')
    assert.equal(ok.title, 'OK')
    assert.match(ok.content, /Hello/)

    setHostAddressResolver(async () => ['127.0.0.1'])
    await assert.rejects(() => directFetch('https://evil.example/page'), /内网|保留/)
    setHostAddressResolver(async () => ['93.184.216.34'])
    const allowed = await directFetch('https://public.example/page')
    assert.equal(allowed.title, 'OK')
  } finally {
    setHostAddressResolver(undefined)
    globalThis.fetch = origFetch
  }
})

test('webFetch：入口先校验目标地址，内网 URL 直接 400（不打上游/不出站）', async () => {
  const origFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response('x', { status: 200 })
  }
  try {
    await assert.rejects(
      () => webFetch({ uid: 'u1', accessToken: 't' }, {} as Env, { url: 'http://127.0.0.1:11451/healthz' }),
      /禁止/,
    )
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})
