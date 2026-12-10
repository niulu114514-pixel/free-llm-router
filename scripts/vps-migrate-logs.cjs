#!/usr/bin/env node
/**
 * 把 v1.6 时代我自维护的 request_logs(id, at, payload) 迁移到 v2 的
 * request_logs(id, realm, time, type, ...) 结构。
 *
 * ⚠️ 旧表没有 realm 列（当时日志表是按分片存放的），统一填 'cn' ——
 * global 只有 4 个国际版账号、日志占比极低，标错不影响使用。
 */
const { DatabaseSync } = require('node:sqlite')

const file = process.argv[2]
if (!file) {
  console.error('用法: node migrate-logs.cjs <router.db>')
  process.exit(2)
}
const db = new DatabaseSync(file)

const hasLegacy = db
  .prepare("SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='request_logs_legacy'")
  .get().c
if (hasLegacy === 0) {
  console.log('没有 request_logs_legacy 表，无需迁移')
  process.exit(0)
}

const legacy = db.prepare('SELECT count(*) c FROM request_logs_legacy').get().c
if (legacy === 0) {
  console.log('legacy 表为空，跳过')
  process.exit(0)
}

db.exec(`
  INSERT INTO request_logs
    (id, realm, time, type, model, provider, uid, status, duration_ms,
     input_tokens, output_tokens, credit, fallback_from, error, payload)
  SELECT
    lower(hex(randomblob(16))),
    'cn',
    at,
    COALESCE(json_extract(payload, '$.type'), 'api'),
    COALESCE(json_extract(payload, '$.model'), ''),
    COALESCE(json_extract(payload, '$.provider'), ''),
    COALESCE(json_extract(payload, '$.uid'), ''),
    COALESCE(json_extract(payload, '$.status'), 200),
    COALESCE(json_extract(payload, '$.durationMs'), 0),
    COALESCE(json_extract(payload, '$.tokens.input'), 0),
    COALESCE(json_extract(payload, '$.tokens.output'), 0),
    0,
    '',
    COALESCE(json_extract(payload, '$.error'), ''),
    payload
  FROM request_logs_legacy
`)

const now = db.prepare('SELECT count(*) c FROM request_logs').get().c
console.log(`legacy=${legacy} → request_logs=${now}`)
