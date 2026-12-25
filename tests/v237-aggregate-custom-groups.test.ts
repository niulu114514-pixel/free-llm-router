/**
 * v2.3.7 单测：自定义聚合分组新建/删除/隐藏、内置分组成员覆盖、渠道模型增删与图片能力重算。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyCustomAggregateGroups,
  buildVirtualModels,
  sanitizeAggregateCustomGroups,
  sanitizeAggregateHiddenGroups,
  type ProviderCatalog,
} from '../src/gateway/aggregate.ts'

test('sanitizeAggregateCustomGroups：校验 key/禁 auto/去重/允许暂存空组', () => {
  const res = sanitizeAggregateCustomGroups([
    {
      key: 'Coding-DS',
      name: '编码主力',
      models: [
        'workbuddy/deepseek-v4.1-flash',
        'WORKBUDDY/deepseek-v4.1-flash',
        'invalid-no-slash',
        '/bad',
        'bad/',
        'loomy/deepseek-v4.1-flash-1214',
      ],
    },
    { key: 'coding-ds', name: '重复键应丢弃', models: ['a/b'] },
    { key: 'auto', name: '保留名应丢弃', models: ['a/b'] },
    { key: 'bad key!', name: '非法字符', models: ['a/b'] },
    { key: 'empty-draft', name: '', models: [] },
  ])

  assert.deepEqual(res, [
    {
      key: 'coding-ds',
      name: '编码主力',
      models: ['workbuddy/deepseek-v4.1-flash', 'loomy/deepseek-v4.1-flash-1214'],
    },
    {
      key: 'empty-draft',
      name: 'empty-draft',
      models: [],
    },
  ])
})

test('sanitizeAggregateHiddenGroups：禁 auto、小写去重与格式校验', () => {
  const res = sanitizeAggregateHiddenGroups(['GLM-5-3-FLASH', 'glm-5-3-flash', 'auto', 'bad key', 'deepseek-v4-1-flash'])
  assert.deepEqual(res, ['glm-5-3-flash', 'deepseek-v4-1-flash'])
})

test('applyCustomAggregateGroups：新建组、覆写内置成员、隐藏内置组、过滤空组与重算图片能力', () => {
  const catalogs: ProviderCatalog[] = [
    {
      provider: 'workbuddy',
      models: [
        { id: 'deepseek-v4.1-flash', name: 'DS', isFree: true, priceFactor: 0, supportsImage: true },
        { id: 'glm-5.3-flash', name: 'GLM', isFree: true, priceFactor: 0, supportsImage: false },
      ],
    },
    {
      provider: 'raccoon',
      models: [
        { id: 'sn-kimi-k3-1-pro', name: 'Kimi', isFree: false, priceFactor: 0.5, supportsImage: false },
      ],
    },
  ]

  const base = buildVirtualModels(catalogs)
  assert.deepEqual(base.map((v) => v.key).sort(), ['deepseek-v4-1-flash', 'glm-5-3-flash'])

  const merged = applyCustomAggregateGroups(base, catalogs, {
    hiddenGroups: ['glm-5-3-flash'],
    customGroups: [
      // 覆写内置 deepseek-v4-1-flash，改为仅含不支持图片的 raccoon kimi
      {
        key: 'deepseek-v4-1-flash',
        name: '我的 DS 组',
        models: ['raccoon/sn-kimi-k3-1-pro'],
      },
      // 新建自定义分组（含免费 workbuddy）
      {
        key: 'my-mix',
        name: '混编主力',
        models: ['workbuddy/deepseek-v4.1-flash', 'offline/missing-model'],
      },
      // 空分组不应暴露到对外列表
      {
        key: 'empty-group',
        name: '空组',
        models: [],
      },
    ],
  })

  assert.deepEqual(merged.map((v) => v.key), ['deepseek-v4-1-flash', 'my-mix'])

  const ds = merged[0]!
  assert.equal(ds.name, '我的 DS 组')
  assert.equal(ds.candidates.length, 1)
  assert.equal(ds.candidates[0]?.provider, 'raccoon')
  assert.equal(ds.supportsImage, false)

  const mix = merged[1]!
  assert.equal(mix.supportsImage, true)
  assert.equal(mix.candidates[0]?.isFree, true)
  assert.equal(mix.candidates[1]?.provider, 'offline')
  assert.equal(mix.candidates[1]?.price, Number.POSITIVE_INFINITY)
})
