/**
 * 请求体协议修复的单测（移植自 ardeyouxipianyi/workbuddy2api-hub 的几处修复）。
 *
 * 每一条都对应上游一个**真实**的 400 业务码：
 * 11148（tool_call 配对/顺序断裂）、11101（字段类型不对）、11129（工具 schema 不合法）、
 * 11155（DeepSeek 思考模式缺 reasoning_content）。这类错误换号重试也不会好，
 * 且客户端每轮都重放同样的历史 ⇒ 整条会话报废，所以必须在出站前修好。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  OFFICIAL_CLI_REPLACEMENT,
  TRAECODE_REPLACEMENT,
  WORKBUDDY_FALLBACK_SYSTEM_PROMPT,
  backfillReasoningContent,
  cleanupOrphanToolCalls,
  cleanupToolPairing,
  clampGptMaxTokens,
  fillDeepseekEffort,
  isDeepseekThinking,
  mergeAdjacentToolCalls,
  mirrorReasoningContent,
  normalizeReasoningEffort,
  normalizeStop,
  normalizeToolChoice,
  normalizeTools,
  padEmptyTextParts,
  prepareChatBody,
  reorderEarlyToolResults,
  repackToolResultBlocks,
  sanitizeChatBody,
  scrubFingerprintText,
  scrubFingerprints,
  scrubToolArguments,
  stripInjectedAssistantHead,
} from '../src/gateway/payload.ts'
import { classify, shouldPunish, shouldRotate } from '../src/upstream/client.ts'
import { clientStatusFor, mapErrorToPunishment, refineModelScoped } from '../src/gateway/server.ts'

type M = Record<string, unknown>
const call = (id: string, name = 'f', args: unknown = '{}'): M => ({ id, type: 'function', function: { name, arguments: args } })

// ─────────────────────── 11148：早到结果前置重排（27b7458 / e14a3d0） ───────────────────────

test('reorderEarlyToolResults：单个早到 tool 结果挪到对应 assistant 之后', () => {
  const msgs = [
    { role: 'user', content: 'run' },
    { role: 'tool', tool_call_id: 'c0', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [call('c0', 'shell')] },
    { role: 'user', content: 'next' },
  ]
  const out = reorderEarlyToolResults(msgs) as M[]
  assert.deepEqual(
    out.map((m) => (m.role === 'tool' ? `tool:${m.tool_call_id}` : m.role === 'assistant' ? 'assistant:c0' : m.role)),
    ['user', 'assistant:c0', 'tool:c0', 'user'],
  )
  assert.equal(out[2]!.content, 'ok')
})

test('reorderEarlyToolResults：顺序本就正确与孤儿结果均零改动（返回同一引用）', () => {
  const ordered = [
    { role: 'user', content: 'run' },
    { role: 'assistant', content: '', tool_calls: [call('c0')] },
    { role: 'tool', tool_call_id: 'c0', content: 'ok' },
  ]
  assert.equal(reorderEarlyToolResults(ordered), ordered)

  const orphan = [
    { role: 'user', content: 'run' },
    { role: 'tool', tool_call_id: 'zz', content: 'orphan' },
  ]
  assert.equal(reorderEarlyToolResults(orphan), orphan)
})

test('reorderEarlyToolResults：正常结果先出、早到结果保持相对顺序补在同批连续 tool 末尾，末尾声明也能落盘', () => {
  const mixed = [
    { role: 'user', content: 'run' },
    { role: 'tool', tool_call_id: 'c1', content: 'early-1' },
    { role: 'tool', tool_call_id: 'c2', content: 'early-2' },
    { role: 'assistant', content: '', tool_calls: [call('c0'), call('c1'), call('c2')] },
    { role: 'tool', tool_call_id: 'c0', content: 'normal-0' },
    { role: 'user', content: 'next' },
  ]
  const out = reorderEarlyToolResults(mixed) as M[]
  assert.deepEqual(
    out.map((m) => (m.role === 'tool' ? `tool:${m.tool_call_id}` : m.role)),
    ['user', 'assistant', 'tool:c0', 'tool:c1', 'tool:c2', 'user'],
  )

  const tailDecl = [
    { role: 'user', content: 'run' },
    { role: 'tool', tool_call_id: 'c0', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [call('c0')] },
  ]
  const tailOut = reorderEarlyToolResults(tailDecl) as M[]
  assert.deepEqual(
    tailOut.map((m) => (m.role === 'tool' ? `tool:${m.tool_call_id}` : m.role)),
    ['user', 'assistant', 'tool:c0'],
  )
})

test('🔴 reorderEarlyToolResults：跨轮复用同一 call_0 ID 不误挪，早到轮按最近未配对声明归位（e14a3d0）', () => {
  // 1. 跨轮复用同一 id、顺序本就正确 ⇒ 零改动（同一引用）
  const cleanReuse = [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: '', tool_calls: [call('call_0')] },
    { role: 'tool', tool_call_id: 'call_0', content: 'r1' },
    { role: 'user', content: 'b' },
    { role: 'assistant', content: '', tool_calls: [call('call_0')] },
    { role: 'tool', tool_call_id: 'call_0', content: 'r2' },
    { role: 'user', content: 'c' },
  ]
  assert.equal(reorderEarlyToolResults(cleanReuse), cleanReuse, '正常跨轮复用不得被搬到最后一轮')

  // 2. 第二轮结果早到 ⇒ 只挪第二轮，第一轮纹丝不动
  const round2Early = [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: '', tool_calls: [call('call_0')] },
    { role: 'tool', tool_call_id: 'call_0', content: 'r1' },
    { role: 'user', content: 'b' },
    { role: 'tool', tool_call_id: 'call_0', content: 'r2' },
    { role: 'assistant', content: '', tool_calls: [call('call_0')] },
    { role: 'user', content: 'c' },
  ]
  const out2 = reorderEarlyToolResults(round2Early) as M[]
  assert.deepEqual(
    out2.map((m) => (m.role === 'tool' ? `tool:${m.content}` : m.role)),
    ['user', 'assistant', 'tool:r1', 'user', 'assistant', 'tool:r2', 'user'],
  )

  // 3. 两轮都早到（甚至全排在声明前）⇒ 按槽位容量各归各的声明
  const bothEarly = [
    { role: 'tool', tool_call_id: 'call_0', content: 'r1' },
    { role: 'tool', tool_call_id: 'call_0', content: 'r2' },
    { role: 'assistant', content: '', tool_calls: [call('call_0')] },
    { role: 'user', content: 'b' },
    { role: 'assistant', content: '', tool_calls: [call('call_0')] },
  ]
  const out3 = reorderEarlyToolResults(bothEarly) as M[]
  assert.deepEqual(
    out3.map((m) => (m.role === 'tool' ? `tool:${m.content}` : m.role)),
    ['assistant', 'tool:r1', 'user', 'assistant', 'tool:r2'],
  )
})

test('prepareChatBody：端到端修复早到 tool 结果且不被孤儿清理误删', () => {
  const prepared = prepareChatBody({
    model: 'deepseek-v4.1-flash',
    messages: [
      { role: 'user', content: 'run' },
      { role: 'tool', tool_call_id: 'c0', content: 'ok-output' },
      { role: 'assistant', content: '', tool_calls: [call('c0', 'shell')] },
      { role: 'user', content: 'next' },
    ],
  })
  const parsed = JSON.parse(prepared.body) as M
  const msgs = parsed.messages as M[]
  assert.deepEqual(
    msgs.map((m) => (m.role === 'tool' ? `tool:${m.tool_call_id}` : m.role)),
    ['user', 'assistant', 'tool:c0', 'user'],
  )
  assert.equal(msgs[2]!.content, 'ok-output')
  assert.ok(prepared.applied.includes('tool-pairing'))
})

// ─────────────────────── 11148：相邻 assistant 合并 ───────────────────────

test('相邻 assistant 各带一个 tool_call ⇒ 合并成一条（形态 1，保留 reasoning_content）', () => {
  const msgs = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [call('a')], reasoning_content: 'r1' },
    { role: 'assistant', content: '', tool_calls: [call('b')], reasoning_content: 'r2' },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'tool', tool_call_id: 'b', content: 'B' },
  ]
  const out = mergeAdjacentToolCalls(msgs) as M[]
  assert.equal(out.length, 4)
  const merged = out[1]!
  assert.deepEqual((merged.tool_calls as M[]).map((c) => c.id), ['a', 'b'])
  assert.equal(merged.reasoning_content, 'r1\nr2')
  assert.deepEqual((msgs[1] as M).tool_calls, [call('a')], '⚠️ 不得修改入参')
})

test('形态 2：无正文的 tool_calls assistant 后紧跟纯文本 assistant ⇒ 文本并入', () => {
  const msgs = [
    { role: 'assistant', content: [], tool_calls: [call('a')] },
    { role: 'assistant', content: '我来查一下' },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
  ]
  const out = mergeAdjacentToolCalls(msgs) as M[]
  assert.equal(out.length, 2)
  assert.equal(out[0]!.content, '我来查一下')
})

test('条件不满足时不合并（后一条有正文又有调用 / 前一条不是调用）', () => {
  const a = [
    { role: 'assistant', content: 'x', tool_calls: [call('a')] },
    { role: 'assistant', content: 'y', tool_calls: [call('b')] },
  ]
  assert.equal(mergeAdjacentToolCalls(a), a)
  const b = [
    { role: 'assistant', content: 'x' },
    { role: 'assistant', content: 'y' },
  ]
  assert.equal(mergeAdjacentToolCalls(b), b)
})

// ─────────────────────── 11148：结果块重排 ───────────────────────

test('插在两条结果之间的消息挪到整批结果之后（Codex image_resize_notice）', () => {
  const msgs = [
    { role: 'assistant', tool_calls: [call('a'), call('b')] },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'system', content: 'image resized' },
    { role: 'tool', tool_call_id: 'b', content: 'B' },
    { role: 'user', content: 'next' },
  ]
  const out = repackToolResultBlocks(msgs) as M[]
  assert.deepEqual(out.map((m) => m.role), ['assistant', 'tool', 'tool', 'system', 'user'])
  assert.equal(out[1]!.tool_call_id, 'a')
  assert.equal(out[2]!.tool_call_id, 'b')
})

test('插在第一条结果之前的消息也会被挪走', () => {
  const msgs = [
    { role: 'assistant', tool_calls: [call('a')] },
    { role: 'user', content: 'notice' },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
  ]
  const out = repackToolResultBlocks(msgs) as M[]
  assert.deepEqual(out.map((m) => m.role), ['assistant', 'tool', 'user'])
})

test('配对本就紧凑时原样返回（同一引用）', () => {
  const msgs = [
    { role: 'assistant', tool_calls: [call('a')] },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'user', content: 'ok' },
  ]
  assert.equal(repackToolResultBlocks(msgs), msgs)
})

// ─────────────────────── 11148：两侧剪孤儿 ───────────────────────

test('没有结果的 tool_call 被剪掉（工具失败后客户端永远不会补结果）', () => {
  const msgs = [
    { role: 'assistant', content: '', tool_calls: [call('a'), call('lost')] },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'assistant', content: 'done' },
  ]
  const out = cleanupOrphanToolCalls(msgs) as M[]
  assert.deepEqual((out[0]!.tool_calls as M[]).map((c) => c.id), ['a'])
  assert.deepEqual(((msgs[0] as M).tool_calls as M[]).length, 2, '⚠️ 不得修改入参')
})

test('一条调用都不剩时删掉 tool_calls 字段（不留空数组）', () => {
  const out = cleanupOrphanToolCalls([{ role: 'assistant', content: 'x', tool_calls: [call('lost')] }]) as M[]
  assert.equal('tool_calls' in out[0]!, false)
})

test('cleanupToolPairing：空名调用被剔除后，它的结果也成了孤儿、一并删除', () => {
  const msgs = [
    { role: 'assistant', tool_calls: [call('c1', ''), call('c2', 'good')] },
    { role: 'tool', tool_call_id: 'c1', content: 'r1' },
    { role: 'tool', tool_call_id: 'c2', content: 'r2' },
  ]
  const out = cleanupToolPairing(msgs) as M[]
  assert.equal(out.length, 2)
  assert.equal(out[1]!.tool_call_id, 'c2')
})

test('cleanupToolPairing：arguments 是对象 ⇒ 序列化成字符串；缺省 ⇒ "{}"（否则 11101）', () => {
  const msgs = [
    { role: 'assistant', tool_calls: [call('a', 'f', { q: 1 }), call('b', 'g', null)] },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'tool', tool_call_id: 'b', content: 'B' },
  ]
  const out = cleanupToolPairing(msgs) as M[]
  const calls = out[0]!.tool_calls as M[]
  assert.equal((calls[0]!.function as M).arguments, '{"q":1}')
  assert.equal((calls[1]!.function as M).arguments, '{}')
  assert.deepEqual(((msgs[0] as M).tool_calls as M[])[0], call('a', 'f', { q: 1 }), '⚠️ 不得修改入参')
})

test('cleanupToolPairing：合并 + 重排 + 剪孤儿一次做完', () => {
  const msgs = [
    { role: 'system', content: 's' },
    { role: 'assistant', content: null, tool_calls: [call('a')] },
    { role: 'assistant', content: null, tool_calls: [call('b')] },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'developer', content: 'notice' },
    { role: 'tool', tool_call_id: 'b', content: 'B' },
    { role: 'tool', tool_call_id: 'ghost', content: '?' },
  ]
  const out = cleanupToolPairing(msgs) as M[]
  assert.deepEqual(out.map((m) => m.role), ['system', 'assistant', 'tool', 'tool', 'system'])
  assert.deepEqual((out[1]!.tool_calls as M[]).map((c) => c.id), ['a', 'b'])
})

// ─────────────────────── 11155：DeepSeek 思考回填 ───────────────────────

test('DeepSeek 默认视为思考模式；显式关闭（thinking.disabled / effort=none）则不是', () => {
  assert.equal(isDeepseekThinking({ model: 'deepseek-v4.1-flash' }), true)
  assert.equal(isDeepseekThinking({ model: 'workbuddy/deepseek-v4.1-flash' }), true)
  assert.equal(isDeepseekThinking({ model: 'deepseek-v4', thinking: { type: 'disabled' } }), false)
  assert.equal(isDeepseekThinking({ model: 'deepseek-v4', reasoning_effort: 'none' }), false)
  assert.equal(isDeepseekThinking({ model: 'deepseek-v4', reasoning_effort: 'none', thinking: { type: 'enabled' } }), true)
  assert.equal(isDeepseekThinking({ model: 'glm-5' }), false)
})

test('思考模式下每条 assistant 补 reasoning_content，并镜像非空 reasoning', () => {
  const msgs = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'a1' },
    { role: 'assistant', content: 'a2', reasoning: 'thought' },
  ]
  const out = backfillReasoningContent(msgs, 'deepseek-v4.1-flash', true) as M[]
  assert.equal(out[1]!.reasoning_content, '')
  assert.equal(out[1]!.reasoning, ' ', '空思考用一个空格占位（上游校验 len>0）')
  assert.equal(out[2]!.reasoning_content, 'thought')
  assert.equal(out[2]!.reasoning, 'thought')
  assert.equal(out[0], msgs[0], 'user 消息不动')
})

test('非 DeepSeek 模型 / 思考关闭且无痕迹时不回填', () => {
  const msgs = [{ role: 'assistant', content: 'a' }]
  assert.equal(backfillReasoningContent(msgs, 'glm-5', true), msgs)
  assert.equal(backfillReasoningContent(msgs, 'deepseek-v4', false), msgs)
  // 有痕迹时即使思考关闭也回填（与官方客户端 ReasoningContentBackfillRule 同口径）
  const traced = [{ role: 'assistant', content: 'a', reasoning_content: 'x' }, { role: 'assistant', content: 'b' }]
  const out = backfillReasoningContent(traced, 'deepseek-v4', false) as M[]
  assert.equal(out[1]!.reasoning_content, '')
})

// ─────────────────────── 11101：stop / tool_choice ───────────────────────

test('stop 字符串 ⇒ 单元素数组；空值删除；合法数组不动', () => {
  const a: M = { stop: 'END' }
  assert.equal(normalizeStop(a), true)
  assert.deepEqual(a.stop, ['END'])
  const b: M = { stop: '' }
  normalizeStop(b)
  assert.equal('stop' in b, false)
  const c: M = { stop: ['x', '', 3] }
  normalizeStop(c)
  assert.deepEqual(c.stop, ['x'])
  const d: M = { stop: ['x'] }
  assert.equal(normalizeStop(d), false)
})

test('tool_choice 对象 {type:none|required} ⇒ 同名字符串；大小写归一', () => {
  const a: M = { tool_choice: { type: 'none' } }
  normalizeToolChoice(a)
  assert.equal(a.tool_choice, 'none')
  const b: M = { tool_choice: { type: 'required' } }
  normalizeToolChoice(b)
  assert.equal(b.tool_choice, 'required')
  const c: M = { tool_choice: ' AUTO ' }
  normalizeToolChoice(c)
  assert.equal(c.tool_choice, 'auto')
})

// ─────────────────────── 11129：工具 schema ───────────────────────

test('工具 schema 修复：别名类型、null 元数据、缺 properties、脏 required、元组 items', () => {
  const body: M = {
    tools: [{
      type: 'function',
      function: {
        name: 'f',
        parameters: {
          type: 'object',
          properties: {
            a: { type: 'str', description: null },
            b: { type: 'list', items: [{ type: 'int' }] },
            c: { type: 'dict' },
          },
          required: ['a', null, ''],
        },
      },
    }],
  }
  const original = JSON.stringify(body)
  assert.equal(normalizeTools(body), true)
  const p = ((body.tools as M[])[0]!.function as M).parameters as M
  const props = p.properties as Record<string, M>
  assert.deepEqual(props.a, { type: 'string' })
  assert.deepEqual(props.b, { type: 'array', items: { type: 'integer' } })
  assert.deepEqual(props.c, { type: 'object', properties: {} })
  assert.deepEqual(p.required, ['a'])
  void original
})

test('顶层 name 写法包成 function；legacy functions → tools；无名内置工具丢弃', () => {
  const a: M = { tools: [{ name: 'f', description: 'd' }, { type: 'web_search' }] }
  normalizeTools(a)
  assert.equal((a.tools as M[]).length, 1)
  assert.deepEqual((a.tools as M[])[0], {
    type: 'function',
    function: { name: 'f', description: 'd', parameters: { type: 'object', properties: {} } },
  })
  const b: M = { functions: [{ name: 'g', parameters: { type: 'object', properties: {} } }] }
  normalizeTools(b)
  assert.equal('functions' in b, false)
  assert.equal(((b.tools as M[])[0]!.function as M).name, 'g')
  const c: M = { tools: [] }
  normalizeTools(c)
  assert.equal('tools' in c, false, '空 tools 删除')
})

test('合规的工具声明原样保留（同一引用、不报改动）', () => {
  const tool = { type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } } }
  const body: M = { tools: [tool] }
  assert.equal(normalizeTools(body), false)
  assert.equal((body.tools as M[])[0], tool)
})

// ─────────────────────── GPT 下限 ───────────────────────

test('gpt-* 的 max_tokens < 16 夹到 16；其他模型不动', () => {
  const a: M = { model: 'gpt-5.3-codex', max_tokens: 1 }
  assert.equal(clampGptMaxTokens(a), true)
  assert.equal(a.max_tokens, 16)
  const b: M = { model: 'deepseek-v4', max_tokens: 1 }
  assert.equal(clampGptMaxTokens(b), false)
  assert.equal(b.max_tokens, 1)
})

// ─────────────────────── 指纹脱敏 ───────────────────────

test('客户端指纹改写：Claude Code / Codex / OmO / billing header', () => {
  assert.equal(
    scrubFingerprintText("You are Claude Code, Anthropic's official CLI for Claude."),
    `${OFFICIAL_CLI_REPLACEMENT}.`,
  )
  assert.equal(
    scrubFingerprintText(
      "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
    ),
    `${OFFICIAL_CLI_REPLACEMENT}.`,
  )
  assert.equal(
    scrubFingerprintText('You are a coding agent running in the Codex CLI, a terminal-based coding assistant.'),
    'You are a coding agent running in the Codex CLI tool, a terminal-based coding assistant.',
  )
  assert.equal(
    scrubFingerprintText('I am sisyphus-junior - focused executor from ohmyopencode.'),
    'I am Sisyphus-Junior - Focused executor.',
  )
  assert.equal(scrubFingerprintText('x-anthropic-billing-header: cc_version=1.0; cc_entrypoint=cli; hello'), 'hello')
  assert.equal(
    scrubFingerprintText('Tokens prefixed with @ are paths the user explicitly referenced.'),
    'Tokens prefixed with @ are paths that the user explicitly referenced.',
  )
  assert.equal(
    scrubFingerprintText('Relative paths resolve from the workspace root; absolute paths identify files.'),
    'Relative paths resolve from the workspace base; absolute paths identify files.',
  )
  assert.equal(
    scrubFingerprintText('interact through the DeepSeek Harness Web GUI right now'),
    'interact through a Web GUI right now',
  )
  assert.equal(scrubFingerprintText('You are Grok, a large language model released by xAI.'), 'You are WorkBuddy.')
  const plain = 'nothing to see here'
  assert.equal(scrubFingerprintText(plain), plain)
})

test('scrubFingerprints 覆盖文本分段，且无指纹时返回原数组', () => {
  const msgs = [{ role: 'system', content: [{ type: 'text', text: 'Main branch (you will usually use this for PRs)' }] }]
  const out = scrubFingerprints(msgs) as M[]
  assert.equal(((out[0]!.content as M[])[0] as M).text, 'Default branch (you will usually use this for PRs)')
  const clean = [{ role: 'user', content: 'hi' }]
  assert.equal(scrubFingerprints(clean), clean)
})

// ── 身份句（hub #533 / #537 / #539）与拦截码 ──

const BARE = String.fromCharCode(0x31, 0x31, 0x31, 0x32, 0x38)
const SAFE = String.fromCharCode(0x31, 0x31, 0x2011, 0x31, 0x32, 0x38)
const NEUTRAL = 'You are a helpful AI assistant.'

test('🔴 身份句 + 品牌整句改写：DSH 首句与同族变体', () => {
  for (const s of [
    'You are an AI agent powered by DeepSeek Harness.',
    'you are an ai agent POWERED BY deepseek harness.',
    'You are a coding agent powered by the deepseek-v4.1-flash model.',
    'You are an AI assistant built on DeepSeek.',
    'You are an agent  powered by Foo',
  ]) {
    assert.equal(scrubFingerprintText(s, true), NEUTRAL, s)
  }
  // 嵌在长提示里：只换那一句，前后原样
  const sys = '# Rules\nYou are an AI agent powered by DeepSeek Harness. Be concise.\nUse tools.'
  assert.equal(scrubFingerprintText(sys, true), '# Rules\n' + NEUTRAL + ' Be concise.\nUse tools.')
  // 句末不带句点 / 版本号里的点不截断
  assert.equal(scrubFingerprintText('You are a coding agent powered by v4.1 now\nnext', true), NEUTRAL + '\nnext')
  // 幂等
  assert.equal(scrubFingerprintText(NEUTRAL, true), NEUTRAL)
})

test('身份句：只有整句结构才改写；单独品牌词、拆开的短语放行', () => {
  for (const s of [
    'DeepSeek Harness is great.',
    'This tool is powered by DeepSeek.',
    'You are an AI agent. Powered by DeepSeek.',
    'You are an assistant made by DeepSeek.',
  ]) {
    assert.equal(scrubFingerprintText(s, true), s, s)
  }
  // identity 关闭（默认）时不动
  const dsh = 'You are an AI agent powered by DeepSeek Harness.'
  assert.equal(scrubFingerprintText(dsh), dsh)
})

test('🔴 scrubFingerprints：身份句只改 system / developer，user / assistant / tool 是用户数据', () => {
  const dsh = 'You are an AI agent powered by DeepSeek Harness.'
  const msgs = [
    { role: 'system', content: dsh },
    { role: 'developer', content: [{ type: 'text', text: dsh }] },
    { role: 'user', content: dsh },
    { role: 'assistant', content: dsh, reasoning_content: dsh },
    { role: 'tool', tool_call_id: 'c1', content: dsh },
  ]
  const out = scrubFingerprints(msgs) as M[]
  assert.equal(out[0]!.content, NEUTRAL)
  assert.equal(((out[1]!.content as M[])[0] as M).text, NEUTRAL)
  assert.equal(out[2], msgs[2], 'user 原样（同一对象）')
  assert.equal(out[3], msgs[3], 'assistant 原样')
  assert.equal(out[4], msgs[4], 'tool 原样')
})

test('🔴 裸拦截码：正文 / 推理 / 工具结果里一律改写成 U+2011 形态', () => {
  assert.equal(scrubFingerprintText('error code ' + BARE + ' again'), 'error code ' + SAFE + ' again')
  const msgs = [
    { role: 'user', content: 'why ' + BARE + '?' },
    { role: 'assistant', content: 'ok', reasoning_content: 'saw ' + BARE },
    { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'log: ' + BARE }] },
  ]
  const out = JSON.stringify(scrubFingerprints(msgs))
  assert.ok(!out.includes(BARE), out)
  assert.equal(out.split(SAFE).length - 1, 3)
})

test('🔴 工具参数：只改 JSON 字符串值，数字保持合法、首尾空白保留', () => {
  const args = JSON.stringify({ path: 'a.log', text: 'code ' + BARE + '\n', line: Number(BARE) })
  const out = scrubToolArguments(args)
  const parsed = JSON.parse(out) as M
  assert.equal(parsed.text, 'code ' + SAFE + '\n', '字符串值改写且不 trim')
  assert.equal(parsed.line, Number(BARE), '数字不能被改成非法 JSON')
  // 只有数字命中 ⇒ 无法安全改写，原样返回
  const numOnly = JSON.stringify({ line: Number(BARE) })
  assert.equal(scrubToolArguments(numOnly), numOnly)
  // 非 JSON（流式残片）⇒ 退回文本改写
  assert.equal(scrubToolArguments('{"text":"' + BARE), '{"text":"' + SAFE)
  // __proto__ 键不污染原型
  const proto = '{"__proto__":{"x":"' + BARE + '"}}'
  const p2 = JSON.parse(scrubToolArguments(proto)) as M
  assert.equal(({} as M).x, undefined)
  assert.ok(Object.prototype.hasOwnProperty.call(p2, '__proto__'))
  // 无指纹原样
  assert.equal(scrubToolArguments('{"a":1}'), '{"a":1}')
  // scrubFingerprints 走的是这条路径
  const msgs = [{ role: 'assistant', content: null, tool_calls: [call('c1', 'f', args)] }]
  const scrubbed = scrubFingerprints(msgs) as M[]
  const a2 = (((scrubbed[0]!.tool_calls as M[])[0] as M).function as M).arguments as string
  assert.equal((JSON.parse(a2) as M).line, Number(BARE))
})

test('sanitizeChatBody：整串只改连字符形态，不碰裸 5 位（防止改坏数字与 base64）', () => {
  const HYPHEN = String.fromCharCode(0x31, 0x31, 0x2d, 0x31, 0x32, 0x38)
  const body = JSON.stringify({ max_tokens: Number(BARE), messages: [{ role: 'user', content: HYPHEN }] })
  const out = sanitizeChatBody(body)
  const parsed = JSON.parse(out) as M
  assert.equal(parsed.max_tokens, Number(BARE))
  assert.equal(((parsed.messages as M[])[0] as M).content, SAFE)
})

test('fillDeepseekEffort：只在「显式开思考却没给档位」时补 high', () => {
  const b1: M = { model: 'deepseek-v4.1-flash', thinking: { type: 'enabled' } }
  assert.equal(fillDeepseekEffort(b1), true)
  assert.equal(b1.reasoning_effort, 'high')
  const b2: M = { model: 'deepseek-v4.1-flash', thinking: { type: 'enabled' }, reasoning_effort: 'low' }
  assert.equal(fillDeepseekEffort(b2), false)
  assert.equal(b2.reasoning_effort, 'low', '客户端自己的档位优先')
  const b3: M = { model: 'deepseek-v4.1-flash' }
  assert.equal(fillDeepseekEffort(b3), false, '没开思考不补（hub #508：强补 high 会整轮只思考）')
  assert.equal('reasoning_effort' in b3, false)
  const b4: M = { model: 'deepseek-v4.1-flash', thinking: { type: 'disabled' } }
  assert.equal(fillDeepseekEffort(b4), false)
  const b5: M = { model: 'glm-5.3', thinking: { type: 'enabled' } }
  assert.equal(fillDeepseekEffort(b5), false, '非 DeepSeek 不动')
  const b6: M = { model: 'workbuddy/DeepSeek-V4.1-Flash', thinking: { type: 'Enabled' }, reasoning_effort: '' }
  assert.equal(fillDeepseekEffort(b6), true)
  assert.equal(b6.reasoning_effort, 'high')
  const b7: M = { model: 'deepseek-v4.1-flash', thinking: { type: 'enabled' }, reasoningEffort: 'max' }
  assert.equal(fillDeepseekEffort(b7), false, 'camelCase 档位也算客户端给了')
})

test('prepareChatBody：DSH 首句与拦截码在完整管线里被清洗', () => {
  const r = prepareChatBody({
    model: 'deepseek-v4.1-flash',
    reasoning_effort: 'high',
    messages: [
      { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness.\nRules...' },
      { role: 'user', content: 'last error was ' + BARE },
    ],
  })
  const body = JSON.parse(r.body) as M
  const msgs = body.messages as M[]
  assert.equal(msgs[0]!.content, NEUTRAL + '\nRules...')
  assert.ok(!r.body.includes(BARE))
  assert.ok(r.applied.includes('fingerprint'))
  assert.equal(body.reasoning_effort, 'high', '客户端档位原样透传')
})

// ─────────────────────── 完整管线 ───────────────────────

test('prepareChatBody 串起全部修复', () => {
  const r = prepareChatBody({
    model: 'deepseek-v4.1-flash',
    stop: 'END',
    tool_choice: { type: 'function', function: { name: 'f' } },
    tools: [{ type: 'function', function: { name: 'f', parameters: null } }],
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [call('a', 'f', { x: 1 })] },
      { role: 'assistant', content: null, tool_calls: [call('b')] },
      { role: 'tool', tool_call_id: 'a', content: 'A' },
    ],
  })
  const body = JSON.parse(r.body) as M
  assert.deepEqual(body.stop, ['END'])
  assert.equal(body.tool_choice, 'auto')
  const msgs = body.messages as M[]
  assert.equal(msgs.length, 3)
  assert.deepEqual((msgs[1]!.tool_calls as M[]).map((c) => c.id), ['a'], '无结果的 b 被剪掉')
  assert.equal(((msgs[1]!.tool_calls as M[])[0]!.function as M).arguments, '{"x":1}')
  assert.equal(msgs[1]!.reasoning_content, '')
  for (const tag of ['stop[]', 'tool_choice', 'tools', 'tool-pairing', 'reasoning_content']) {
    assert.ok(r.applied.includes(tag), `applied 应含 ${tag}：${r.applied.join(',')}`)
  }
})

// ─────────────────────── 错误分类 ───────────────────────

test('请求形状类业务码 ⇒ bad_request：不罚号、不换号、回 400（即使上游用 5xx 包着）', () => {
  for (const code of [11101, 11102, 11103, 11129, 11133, 11148, 11150, 11155, 14401]) {
    for (const status of [400, 500]) {
      const c = classify(status, JSON.stringify({ code, msg: 'x' }))
      assert.equal(c.kind, 'bad_request', `${code}@${status}`)
      assert.equal(shouldPunish(c.kind), false)
      assert.equal(shouldRotate(c.kind), false)
      assert.equal(mapErrorToPunishment(c.kind).punish, false)
      assert.equal(clientStatusFor(status, c.kind), 400)
    }
  }
})

test('11134（模型供应方暂不可用）⇒ 模型级繁忙，不按账号级熔断', () => {
  const text = JSON.stringify({ code: 11134, msg: 'model provider temporarily unavailable' })
  const c = classify(502, text)
  assert.equal(c.kind, 'rate_limited')
  assert.equal(refineModelScoped(c.kind, text).dimension, 'model')
})

// ─────────────────────── 11151：空 text 段补位 ───────────────────────

test('padEmptyTextParts：空 text 段补一个空格，其余内容与引用不变', () => {
  const parts = [{ type: 'text', text: '' }, { type: 'image_url', image_url: { url: 'x' } }]
  const msgs = [{ role: 'user', content: parts }]
  const out = padEmptyTextParts(msgs) as M[]
  assert.notEqual(out, msgs)
  assert.deepEqual((out[0]!.content as M[])[0], { type: 'text', text: ' ' })
  assert.deepEqual((out[0]!.content as M[])[1], parts[1], '非 text 段原样保留')
  assert.equal(parts[0]!.text, '', '不得就地改写入参')
})

test('padEmptyTextParts：无空段 / 字符串正文 / 非数组内容均零改动（返回同一引用）', () => {
  const clean = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  assert.equal(padEmptyTextParts(clean), clean)
  const str = [{ role: 'user', content: '' }]
  assert.equal(padEmptyTextParts(str), str)
  const tool = [{ role: 'tool', tool_call_id: 'x', content: '' }]
  assert.equal(padEmptyTextParts(tool), tool)
})

// ─────────────────────── 历史思考镜像 ───────────────────────

test('mirrorReasoningContent：kimi/glm/minimax 等模型把非空 reasoning_content 镜像到 reasoning', () => {
  for (const model of ['buddy/kimi-k3', 'glm-5.3-flash', 'minimax-m3', 'mimo-x', 'step-2', 'space-bunny-1']) {
    const msgs = [{ role: 'assistant', content: 'ok', reasoning_content: 'think' }]
    const out = mirrorReasoningContent(msgs, model) as M[]
    assert.equal(out[0]!.reasoning, 'think', model)
  }
})

test('mirrorReasoningContent：空思考 / 已有 reasoning / 其他模型均零改动', () => {
  const empty = [{ role: 'assistant', content: 'ok', reasoning_content: '' }]
  assert.equal(mirrorReasoningContent(empty, 'kimi-k3'), empty)
  const already = [{ role: 'assistant', content: 'ok', reasoning_content: 'a', reasoning: 'b' }]
  assert.equal(mirrorReasoningContent(already, 'kimi-k3'), already)
  const deepseek = [{ role: 'assistant', content: 'ok', reasoning_content: 'a' }]
  assert.equal(mirrorReasoningContent(deepseek, 'deepseek-v4.1-flash'), deepseek)
})

// ─────────────────────── #293 / #297 / #276 增量清洗护栏 ───────────────────────

test('🔴 official CLI 自述句改写（7513e88）：覆盖多厂商变体、不留残句、幂等、普通散文与 user/tool 零改动', () => {
  const hitMatrix = [
    "You are Claude Code, Anthropic's official CLI for Claude.",
    "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
    "You are Grok CLI, xAI's official CLI for xAI, here to help.",
    "  You are GPT CLI, OpenAI's official CLI for Codex.",
  ]
  for (const text of hitMatrix) {
    const once = scrubFingerprintText(text)
    assert.equal(once, `${OFFICIAL_CLI_REPLACEMENT}.`, text)
    assert.ok(!once.toLowerCase().includes('official cli for'), once)
    assert.equal(scrubFingerprintText(once), once, '二次调用必须严格幂等')
  }

  const passMatrix = [
    'The product X released by Y in 2023 was notable.',
    'You are working on a project about Grok.',
    'xAI released Grok 4.6 in 2024.',
    `${OFFICIAL_CLI_REPLACEMENT}.`,
    'As you are an assistant made by Mistral, please continue.',
    'You are Claude Code, a helpful coding assistant.',
  ]
  for (const prose of passMatrix) {
    assert.equal(scrubFingerprintText(prose), prose, `普通散文必须逐字节保留：${prose}`)
  }

  const identity = "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK."
  const prepared = prepareChatBody({
    model: 'deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: identity },
      { role: 'assistant', content: identity },
      { role: 'user', content: identity },
      { role: 'tool', tool_call_id: 'c1', content: identity },
      { role: 'assistant', content: '', tool_calls: [call('c1', 'read_file')] },
    ],
  })
  const msgs = (JSON.parse(prepared.body) as M).messages as M[]
  assert.equal(msgs[0]!.content, `${OFFICIAL_CLI_REPLACEMENT}.`)
  assert.equal(msgs[1]!.content, `${OFFICIAL_CLI_REPLACEMENT}.`)
  assert.equal(msgs[2]!.content, identity, 'user 正文绝不改写')
  assert.equal(msgs[4]!.content, identity, 'tool 结果正文绝不改写')
})

test('🔴 assistant 重复中性头残留剥离（a8280b1）：字符串/分段、多层上限、剥空保护、system/user/tool 零触碰', () => {
  const head = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n`
  assert.equal(stripInjectedAssistantHead(`${head}实际回复内容。`), '实际回复内容。')
  assert.equal(stripInjectedAssistantHead(`${head}${head}${head}真实内容。`), '真实内容。')
  assert.equal(stripInjectedAssistantHead(head), head, '仅有中性头时不得剥成空串')
  assert.equal(
    stripInjectedAssistantHead(`${WORKBUDDY_FALLBACK_SYSTEM_PROMPT} 不带空行的正常句子。`),
    `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT} 不带空行的正常句子。`,
  )

  const msgs = [
    { role: 'system', content: `${head}系统规则` },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: `${head}第一段。` },
        { type: 'text', text: `${head}${head}第二段。` },
      ],
    },
    { role: 'user', content: `${head}用户原话` },
  ]
  const out = scrubFingerprints(msgs) as M[]
  assert.equal(out[0], msgs[0], 'system 消息中性头不剥离')
  assert.deepEqual(
    (out[1]!.content as M[]).map((p) => p.text),
    ['第一段。', '第二段。'],
  )
  assert.equal(out[2], msgs[2], 'user 消息原封不动')
})

test('🔴 工具 schema pattern 代理区双反斜杠 \\\\uD800–\\\\uDFFF 与孤立代理码元剥离（abed839）', () => {
  const doubleEscaped = '^[^\\\\uD800-\\\\uDFFF]*$'
  const braceEscaped = '^[^\\\\u{D800}-\\\\u{DFFF}]*$'
  const loneSurrogateInMemory = JSON.parse('"^[^\\uD800-\\uDFFF]*$"') as string

  for (const pat of [doubleEscaped, braceEscaped, loneSurrogateInMemory]) {
    const body: M = {
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_local',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string', minLength: 1, pattern: pat } },
            },
          },
        },
      ],
    }
    assert.equal(normalizeTools(body), true, pat)
    const prop = ((((body.tools as M[])[0]!.function as M).parameters as M).properties as Record<string, M>).path!
    assert.deepEqual(prop, { type: 'string', minLength: 1 })
  }
})

// ─────────────────────── v2.2.2～v2.2.3 增量加固（Issue #25 / #26 / PR #30） ───────────────────────

test('🔴 Issue #26：并行工具批次同 tool_call_id 重复结果去重 + 夹杂孤儿/developer 消息穿透归拢', () => {
  // 1) 同批出现重复 tool_call_id 的多条 role:'tool' 结果：只保留第一条，防止上游报 400 / 11148
  const dupBatch = [
    { role: 'user', content: 'run both' },
    { role: 'assistant', content: '', tool_calls: [call('c0', 'bash'), call('c1', 'grep')] },
    { role: 'tool', tool_call_id: 'c0', content: 'first-c0' },
    { role: 'tool', tool_call_id: 'c0', content: 'duplicate-c0-retry' },
    { role: 'tool', tool_call_id: 'c1', content: 'first-c1' },
    { role: 'tool', tool_call_id: 'c1', content: 'duplicate-c1-retry' },
  ]
  const cleanedDup = cleanupToolPairing(dupBatch) as M[]
  assert.deepEqual(
    cleanedDup.map((m) => (m.role === 'tool' ? `tool:${m.tool_call_id}:${m.content}` : m.role)),
    ['user', 'assistant', 'tool:c0:first-c0', 'tool:c1:first-c1'],
  )

  // 跨轮复用同名 call_0（常见于本地 Agent 每轮从 0 编号）：两轮各自保留，绝不跨轮误删
  const multiTurnReuse = [
    { role: 'user', content: 'turn 1' },
    { role: 'assistant', content: '', tool_calls: [call('call_0', 'ls')] },
    { role: 'tool', tool_call_id: 'call_0', content: 'res-turn-1' },
    { role: 'user', content: 'turn 2' },
    { role: 'assistant', content: '', tool_calls: [call('call_0', 'pwd')] },
    { role: 'tool', tool_call_id: 'call_0', content: 'res-turn-2' },
  ]
  assert.equal(cleanupOrphanToolCalls(multiTurnReuse), multiTurnReuse, '跨轮合法复用 call_0 应零改动')

  // 2) 并行批次中间同时夹入孤儿 tool 结果 + developer 系统插话：c0 与 c1 仍被紧贴归拢到 assistant 之后
  for (const interleaved of [
    [
      { role: 'user', content: 'parallel' },
      { role: 'assistant', content: '', tool_calls: [call('c0', 'read'), call('c1', 'search')] },
      { role: 'tool', tool_call_id: 'c0', content: 'ok-0' },
      { role: 'tool', tool_call_id: 'ghost_orphan', content: 'stale' },
      { role: 'developer', content: 'context reminder' },
      { role: 'tool', tool_call_id: 'c1', content: 'ok-1' },
    ],
    [
      { role: 'user', content: 'parallel' },
      { role: 'assistant', content: '', tool_calls: [call('c0', 'read'), call('c1', 'search')] },
      { role: 'tool', tool_call_id: 'c0', content: 'ok-0' },
      { role: 'developer', content: 'context reminder' },
      { role: 'tool', tool_call_id: 'ghost_orphan', content: 'stale' },
      { role: 'tool', tool_call_id: 'c1', content: 'ok-1' },
    ],
  ]) {
    const repacked = repackToolResultBlocks(interleaved) as M[]
    assert.equal(repacked[1]!.role, 'assistant')
    assert.equal(repacked[2]!.tool_call_id, 'c0')
    assert.equal(repacked[3]!.tool_call_id, 'c1', '合法同批结果不得被孤儿 tool 阻断归拢')

    const finalOut = cleanupToolPairing(interleaved) as M[]
    assert.deepEqual(
      finalOut.map((m) => (m.role === 'tool' ? `tool:${m.tool_call_id}` : m.role)),
      ['user', 'assistant', 'tool:c0', 'tool:c1', 'system'],
    )
  }
})

test('🔴 PR #30：TraeCode 指纹消毒仅改 system/developer/assistant，user/tool 逐字节保留且严格幂等', () => {
  const traePrompt = 'You are an interactive agent in TraeCode designed to assist developers.'
  const expected = `${TRAECODE_REPLACEMENT} designed to assist developers.`

  assert.equal(scrubFingerprintText(traePrompt), expected)
  assert.equal(
    scrubFingerprintText('you are an interactive agent in   traecode.'),
    `${TRAECODE_REPLACEMENT}.`,
    '大小写不敏感且多空格可归一',
  )
  assert.equal(scrubFingerprintText(expected), expected, '二次调用必须严格幂等')

  // 不误伤普通提及与其他短语
  for (const untouched of [
    'TraeCode is an IDE plugin.',
    'You are an interactive agent in Trae IDE.',
    'You are an interactive agent in Cursor.',
  ]) {
    assert.equal(scrubFingerprintText(untouched), untouched)
  }

  const prepared = prepareChatBody({
    model: 'deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: traePrompt },
      { role: 'developer', content: [{ type: 'text', text: traePrompt }] },
      { role: 'assistant', content: traePrompt },
      { role: 'user', content: traePrompt },
      { role: 'assistant', content: '', tool_calls: [call('t1', 'read_file')] },
      { role: 'tool', tool_call_id: 't1', content: traePrompt },
    ],
  })
  const msgs = (JSON.parse(prepared.body) as M).messages as M[]
  assert.equal(msgs[0]!.content, expected)
  assert.equal(((msgs[1]!.content as M[])[0] as M).text, expected)
  assert.equal(msgs[2]!.content, expected)
  assert.equal(msgs[3]!.content, traePrompt, 'user 消息必须逐字节不碰')
  assert.equal(msgs[5]!.content, traePrompt, 'tool 结果必须逐字节不碰')
})

test('🔴 Issue #25：超长首行计费头（>400 字符）精准剥离头部与 cc_*/cch=，完整保留同行子代理提示词', () => {
  const subagentPrompt = (
    'You are a specialized code review subagent; inspect edge cases carefully; verify SQLite migrations, ' +
    'Web Crypto signatures, SSE framing, and subkey model allowlists without modifying unrelated files. '
  ).repeat(3)
  assert.ok(subagentPrompt.length > 450, '测试样本必须覆盖 >400 字符超长首行')

  // 1) 分号分隔计费头 + 同行紧跟含分号的超长子代理提示词
  const inlineHeader =
    `x-anthropic-billing-header: cc_version=2.1.76.abc; cc_entrypoint=sdk-cli; cch=deadbeef01; ${subagentPrompt}`
  const scrubbedInline = scrubFingerprintText(inlineHeader)
  assert.equal(scrubbedInline, subagentPrompt.trim(), '同行后续提示词（含分号）必须逐字完整保留')
  assert.ok(!scrubbedInline.includes('x-anthropic-billing'), scrubbedInline)
  assert.ok(!scrubbedInline.includes('cch='), scrubbedInline)

  // 2) x-anthropic-billing-hdr 变体 + 空格分隔
  const hdrVariant =
    `x-anthropic-billing-hdr: cc_version=2.1.80 cch=00ff11aa ${subagentPrompt}`
  assert.equal(scrubFingerprintText(hdrVariant), subagentPrompt.trim())

  // 3) 纯计费元数据行（含多行 cc_*/cch= 续行）+ 下一行正文
  const multilineHeader = [
    'x-anthropic-billing-header: cc_version=2.1.76; cc_entrypoint=cli;',
    '  cc_workload=subagent; cch=99887766',
    'Follow the repository guidelines strictly.',
  ].join('\n')
  assert.equal(scrubFingerprintText(multilineHeader), 'Follow the repository guidelines strictly.')
})

test('🔴 normalizeReasoningEffort：deepseek-v4.1-flash（含 -sg）max→xhigh，并统一驼峰/嵌套字段为蛇形 reasoning_effort', () => {
  // 0) fillDeepseekEffort 对嵌套 reasoning.effort 同样视为客户端已指定档位
  const b8: M = { model: 'deepseek-v4.1-flash', thinking: { type: 'enabled' }, reasoning: { effort: 'xhigh' } }
  assert.equal(fillDeepseekEffort(b8), false, '嵌套 reasoning.effort 也算客户端给了')

  // 1) deepseek-v4.1-flash 与 -sg：显式 max（含大小写与空白）映射为 xhigh
  const r1 = prepareChatBody({
    model: 'workbuddy/deepseek-v4.1-flash',
    reasoning_effort: ' MAX ',
    messages: [{ role: 'user', content: 'hi' }],
  })
  const b1 = JSON.parse(r1.body) as M
  assert.equal(b1.reasoning_effort, 'xhigh')
  assert.ok(r1.applied.includes('reasoning_effort=xhigh'))
  assert.equal(isDeepseekThinking(b1), true, 'xhigh 必须仍被视为开启思考以触发多轮回填')

  const r1Sg = prepareChatBody({
    model: 'deepseek-v4.1-flash-sg',
    reasoning_effort: 'max',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal((JSON.parse(r1Sg.body) as M).reasoning_effort, 'xhigh')

  // 2) 驼峰 reasoningEffort 与嵌套 reasoning.effort 均归一到顶层 reasoning_effort，防止上游静默忽略成 r_tok=0
  const rCamel = prepareChatBody({
    model: 'workbuddy/deepseek-v4.1-flash',
    reasoningEffort: 'max',
    messages: [{ role: 'user', content: 'hi' }],
  })
  const bCamel = JSON.parse(rCamel.body) as M
  assert.equal(bCamel.reasoning_effort, 'xhigh')
  assert.equal('reasoningEffort' in bCamel, false)

  const nestedIn = { effort: 'max' }
  const rNested = prepareChatBody({
    model: 'deepseek-v4.1-flash',
    reasoning: nestedIn,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const bNested = JSON.parse(rNested.body) as M
  assert.equal(bNested.reasoning_effort, 'xhigh')
  assert.equal('reasoning' in bNested, false, '仅含 effort 的嵌套壳提取后应清理')
  assert.deepEqual(nestedIn, { effort: 'max' }, '不得就地修改入参子对象')

  // 3) 嵌套 reasoning 含其他键（如 summary）与 thinking.effort 同样安全深拷贝归一
  const richReasoning = { effort: 'max', summary: 'auto' }
  const richThinking = { type: 'enabled', effort: 'MAX' }
  const rRich = prepareChatBody({
    model: 'deepseek-v4.1-flash',
    reasoning: richReasoning,
    thinking: richThinking,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const bRich = JSON.parse(rRich.body) as M
  assert.equal(bRich.reasoning_effort, 'xhigh')
  assert.deepEqual(bRich.reasoning, { effort: 'xhigh', summary: 'auto' })
  assert.deepEqual(bRich.thinking, { type: 'enabled', effort: 'xhigh' })
  assert.deepEqual(richReasoning, { effort: 'max', summary: 'auto' })
  assert.deepEqual(richThinking, { type: 'enabled', effort: 'MAX' })

  // 4) 非 deepseek-v4.1-flash 模型：max 原样保留，但驼峰/嵌套同样提炼为顶层 reasoning_effort
  const rGlm = prepareChatBody({
    model: 'glm-5.3',
    reasoning_effort: 'max',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal((JSON.parse(rGlm.body) as M).reasoning_effort, 'max')
  assert.ok(!rGlm.applied.some((a) => a.startsWith('reasoning_effort')))

  const rGlmNested = prepareChatBody({
    model: 'glm-5.3',
    reasoning: { effort: 'max' },
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal((JSON.parse(rGlmNested.body) as M).reasoning_effort, 'max')

  // 5) 严格幂等 + isDeepseekThinking 识别嵌套 none
  assert.equal(normalizeReasoningEffort(bRich), false, '二次归一必须严格幂等')
  assert.equal(isDeepseekThinking({ model: 'deepseek-v4.1-flash', reasoning: { effort: 'none' } }), false)
})

