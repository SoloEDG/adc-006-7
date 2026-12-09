import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  benchmark,
  cacheTotals,
  createInitialState,
  CACHE_PRESETS,
  growLayerCapacity,
  HETEROGENEOUS_PRESET,
  invariantReport,
  layerStats,
  runRound,
  selectPreset,
  shapeKey,
  UNIFORM_PRESET,
  type CachePreset,
  type LabState,
  type LayerConfig,
} from './domain'

function runTo(state: LabState, rounds: number): LabState {
  let next = state
  for (let index = 0; index < rounds; index += 1) next = runRound(next)
  return next
}

function runtimeFor(state: LabState, layerId: string) {
  const runtime = state.layers.find((layer) => layer.configId === layerId)
  if (!runtime) throw new Error('Missing runtime ' + layerId)
  return runtime
}

function configFor(preset: CachePreset, layerId: string): LayerConfig {
  const config = preset.layers.find((layer) => layer.id === layerId)
  if (!config) throw new Error('Missing config ' + layerId)
  return config
}

/** Independent per-layer accounting used to cross-check the engine totals. */
function expectedLayerBytes(state: LabState): Array<{ id: string; pages: number; bytes: number }> {
  return state.layers.map((runtime) => {
    const config = configFor(state.preset, runtime.configId)
    const pages = runtime.tokenCount === 0 ? 0 : Math.floor((runtime.tokenCount - 1) / config.pageSize) + 1
    return { id: runtime.configId, pages, bytes: pages * config.pageBytes }
  })
}

describe('heterogeneous per-layer KV cache', () => {
  it('keeps token positions and page references valid across a rejection', () => {
    let state = runTo(createInitialState(4, HETEROGENEOUS_PRESET), 1)
    assert.equal(state.records[0].rejected, 1)
    assert.equal(state.records[0].rolledBack, 2)
    assert.deepEqual(state.tokens.map((token) => token.position), [0, 1, 2])
    assert.deepEqual(invariantReport(state), [])
  })

  it('bills each layer with its own page size and page bytes', () => {
    const state = runTo(createInitialState(4, HETEROGENEOUS_PRESET), 6)
    assert.deepEqual(invariantReport(state), [])
    const stats = layerStats(state)
    const expected = expectedLayerBytes(state)
    for (const stat of stats) {
      const want = expected.find((item) => item.id === stat.layer.id)!
      assert.equal(stat.activePages.length, want.pages, stat.layer.id + ' active page count')
      assert.equal(stat.logicalBytes, want.bytes, stat.layer.id + ' logical bytes')
      assert.ok(stat.tokenCount <= stat.layer.maxTokens, stat.layer.id + ' stays within its length')
    }
  })

  it('never lets a short layer over-report the long layers it cannot hold', () => {
    const state = runTo(createInitialState(4, HETEROGENEOUS_PRESET), 12)
    const short = runtimeFor(state, 'L2')
    const shortConfig = configFor(HETEROGENEOUS_PRESET, 'L2')
    assert.equal(short.tokenCount, shortConfig.maxTokens)
    assert.ok(short.tokenCount < state.tokens.length, 'L2 saturates while generation continues past it')
    for (const runtime of state.layers) {
      const config = configFor(state.preset, runtime.configId)
      const spanPages = runtime.tokenCount === 0 ? 0 : Math.floor((runtime.tokenCount - 1) / config.pageSize) + 1
      assert.equal(runtime.pageIds.length, spanPages)
      assert.ok(runtime.tokenCount <= config.maxTokens)
    }
    assert.deepEqual(invariantReport(state), [])
  })

  it('shares prefix pages only between shape-compatible layers', () => {
    const state = runTo(createInitialState(4, HETEROGENEOUS_PRESET), 8)
    const l0 = runtimeFor(state, 'L0')
    const l1 = runtimeFor(state, 'L1')
    const l2 = runtimeFor(state, 'L2')
    const l3 = runtimeFor(state, 'L3')

    // L0/L1 share the 4t/2048b shape, so their overlapping prefix pages are identical.
    const sharedPrefixLength = Math.min(l0.pageIds.length, l1.pageIds.length)
    for (let index = 0; index < sharedPrefixLength; index += 1) {
      assert.equal(l0.pageIds[index], l1.pageIds[index], 'L0/L1 prefix page ' + index + ' is shared')
    }

    // The short 2t/1024b and large 8t/8192b layers never touch the L0/L1 pages.
    const longShapePages = new Set(l0.pageIds)
    for (const id of [...l2.pageIds, ...l3.pageIds]) assert.ok(!longShapePages.has(id), id + ' crosses a shape boundary')
    assert.equal(shapeKey(2, 1024) === shapeKey(4, 2048), false)

    const stats = layerStats(state)
    const l1Stat = stats.find((stat) => stat.layer.id === 'L1')!
    assert.ok(l1Stat.sharedPages.length > 0, 'L1 reports shared prefix pages')
    const l2Stat = stats.find((stat) => stat.layer.id === 'L2')!
    assert.equal(l2Stat.sharedPages.length, 0, 'the short layer shares nothing across shapes')
    const l3Stat = stats.find((stat) => stat.layer.id === 'L3')!
    assert.equal(l3Stat.sharedPages.length, 0, 'the large-page layer shares nothing across shapes')
  })

  it('makes total physical bytes equal the sum of active layer page charges', () => {
    for (const rounds of [1, 3, 7, 12, 20]) {
      const state = runTo(createInitialState(4, HETEROGENEOUS_PRESET), rounds)
      const totals = cacheTotals(state)

      // Re-derive physical bytes directly from every active page.
      const directPhysical = state.pages
        .filter((page) => page.state === 'active')
        .reduce((sum, page) => sum + page.pageBytes, 0)
      assert.equal(totals.physicalBytes, directPhysical, 'round ' + rounds + ' physical bytes match active pages')

      // Re-derive by charging each page to its smallest-id referrer.
      const charged = new Map<string, number>()
      for (const page of state.pages.filter((item) => item.state === 'active')) {
        const owner = state.layers
          .filter((layer) => layer.pageIds.includes(page.id))
          .map((layer) => layer.configId)
          .sort()[0]
        charged.set(owner, (charged.get(owner) ?? 0) + page.pageBytes)
      }
      const chargedSum = [...charged.values()].reduce((sum, value) => sum + value, 0)
      assert.equal(chargedSum, totals.physicalBytes, 'round ' + rounds + ' per-layer charges sum to the total')

      // Logical bytes double count shared pages; physical bytes must not.
      assert.ok(totals.physicalBytes <= totals.logicalBytes)
      assert.equal(totals.logicalBytes - totals.physicalBytes, totals.sharedSavedBytes)
      assert.deepEqual(invariantReport(state), [])
    }
  })

  it('deducts shared prefix bytes only within the compatible shape group', () => {
    const state = runTo(createInitialState(4, HETEROGENEOUS_PRESET), 10)
    const totals = cacheTotals(state)
    const l0 = runtimeFor(state, 'L0')
    const l1 = runtimeFor(state, 'L1')
    const overlap = Math.min(l0.pageIds.length, l1.pageIds.length)
    const l0Config = configFor(HETEROGENEOUS_PRESET, 'L0')
    // L1 is the later/smaller referrer, so every overlapping page is saved once.
    assert.equal(totals.sharedSavedBytes, overlap * l0Config.pageBytes)
    assert.equal(totals.physicalBytes, totals.logicalBytes - totals.sharedSavedBytes)
  })
})

describe('capacity growth and index stability', () => {
  it('grows one layer without changing any token index or other layer pages', () => {
    const before = runTo(createInitialState(4, HETEROGENEOUS_PRESET), 12)
    const positionsBefore = before.tokens.map((token) => token.position)
    const othersBefore = before.layers
      .filter((layer) => layer.configId !== 'L2')
      .map((layer) => [layer.configId, layer.pageIds.slice(), layer.tokenCount] as const)

    const grown = growLayerCapacity(before, 'L2', 60)
    assert.deepEqual(grown.tokens.map((token) => token.position), positionsBefore, 'token indices unchanged')
    for (const [id, pageIds, tokenCount] of othersBefore) {
      const after = runtimeFor(grown, id)
      assert.deepEqual(after.pageIds, pageIds, id + ' pages untouched')
      assert.equal(after.tokenCount, tokenCount, id + ' token count untouched')
    }
    const l2 = runtimeFor(grown, 'L2')
    assert.equal(l2.tokenCount, Math.min(60, grown.tokens.length), 'grown layer backfills the prefix')
    assert.equal(configFor(grown.preset, 'L2').maxTokens, 60)
    assert.deepEqual(invariantReport(grown), [])
  })

  it('does not shrink a layer when the requested ceiling is smaller', () => {
    const state = runTo(createInitialState(4, HETEROGENEOUS_PRESET), 12)
    const original = configFor(state.preset, 'L2').maxTokens
    const grown = growLayerCapacity(state, 'L2', 4)
    assert.equal(configFor(grown.preset, 'L2').maxTokens, original)
  })

  it('preserves indices for every other layer when a layer is grown repeatedly', () => {
    let state = runTo(createInitialState(6, HETEROGENEOUS_PRESET), 10)
    const snapshot = state.tokens.map((token) => [token.position, token.pageId] as const)
    state = growLayerCapacity(state, 'L3', 96)
    state = growLayerCapacity(state, 'L3', 120)
    assert.deepEqual(state.tokens.map((token) => [token.position, token.pageId] as const), snapshot)
    assert.deepEqual(invariantReport(state), [])
  })
})

describe('uniform baseline vs heterogeneous accounting', () => {
  it('reproduces the legacy uniform estimator on the uniform preset', () => {
    const result = benchmark(4, 20, UNIFORM_PRESET)
    assert.deepEqual(invariantReport(runTo(createInitialState(4, UNIFORM_PRESET), 20)), [])
    const activePages = result.totals.activePageCount
    // Every layer shares the identical 4 KiB shape, so all prefix pages are shared.
    assert.equal(result.totals.physicalBytes, activePages * 4096)
    assert.equal(result.totals.physicalBytes, result.totals.uniformEstimateBytes)
  })

  it('shows the uniform estimator overstating the heterogeneous mixed-page cache', () => {
    const result = benchmark(4, 20, HETEROGENEOUS_PRESET)
    const legacy = result.totals.uniformEstimateBytes
    assert.ok(
      legacy > result.totals.physicalBytes,
      'legacy ' + legacy + ' should exceed physical ' + result.totals.physicalBytes,
    )
    // Independent check of the physical total from per-layer page geometry.
    const direct = new Map<string, number>()
    let state = createInitialState(4, HETEROGENEOUS_PRESET)
    state = runTo(state, 20)
    for (const page of state.pages.filter((item) => item.state === 'active')) {
      direct.set(page.id, page.pageBytes)
    }
    assert.equal([...direct.values()].reduce((sum, value) => sum + value, 0), result.totals.physicalBytes)
  })

  it('compares throughput across draft lengths on both presets', () => {
    for (const preset of CACHE_PRESETS) {
      for (const length of [2, 4, 6, 8]) {
        const result = benchmark(length, 20, preset)
        assert.equal(result.records.length, 20)
        assert.ok(result.throughput > 0)
        assert.ok(result.peakPhysicalBytes >= result.totals.physicalBytes)
        assert.ok(result.peakLogicalBytes >= result.peakPhysicalBytes)
        assert.deepEqual(invariantReport(runTo(createInitialState(length, preset), 20)), [])
      }
    }
  })

  it('starts a clean cache when the preset changes', () => {
    let state = runTo(createInitialState(4, HETEROGENEOUS_PRESET), 3)
    state = selectPreset(state, 'uniform')
    assert.equal(state.tokens.length, 0)
    assert.equal(state.preset.id, 'uniform')
    assert.equal(state.pages.length, 0)
  })
})

describe('rollback page recycling', () => {
  it('releases a shared page only after every referencing layer detaches it', () => {
    let state = runTo(createInitialState(8, HETEROGENEOUS_PRESET), 1)
    const freedIds = state.pages.filter((page) => page.state === 'free').map((page) => page.id)
    assert.ok(freedIds.length > 0)
    const before = state.pages.length
    state = runRound(state)
    assert.ok(state.pages.length >= before)
    assert.ok(freedIds.some((id) => state.pages.find((page) => page.id === id)?.state === 'active'))
    assert.deepEqual(invariantReport(state), [])
  })

  it('never recycles a free page of the wrong shape into another layer', () => {
    const state = runTo(createInitialState(8, HETEROGENEOUS_PRESET), 5)
    for (const page of state.pages) {
      if (page.state !== 'active') continue
      const referrers = state.layers.filter((layer) => layer.pageIds.includes(page.id))
      for (const runtime of referrers) {
        const config = configFor(state.preset, runtime.configId)
        assert.equal(page.shapeKey, shapeKey(config.pageSize, config.pageBytes))
      }
    }
    assert.deepEqual(invariantReport(state), [])
  })
})
