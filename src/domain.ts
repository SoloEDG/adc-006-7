export type Decision = 'accepted' | 'rejected' | 'bonus'

export type TokenEvent = {
  id: number
  round: number
  position: number
  text: string
  source: 'draft' | 'verifier'
  decision: Decision
  pageId: string
}

/**
 * A layer cache is split into fixed-capacity pages. Two layers may only share a
 * prefix page when their page geometry is identical, i.e. they hold the same
 * number of tokens per page and bill the same number of bytes per page.
 */
export type LayerConfig = {
  id: string
  label: string
  /** Tokens that fit in a single page of this layer. */
  pageSize: number
  /** Physical bytes billed for a fully allocated page of this layer. */
  pageBytes: number
  /** Maximum committed token index + 1 the layer is allowed to cache. */
  maxTokens: number
}

export type LayerRuntime = {
  configId: string
  /** Number of committed tokens currently resident in the layer (0..maxTokens). */
  tokenCount: number
  /** Ordered page ids backing the layer's prefix, length = ceil(tokenCount/pageSize). */
  pageIds: string[]
}

export type CachePage = {
  id: string
  /** `${pageSize}t-${pageBytes}b`; identical keys are the only legal sharing group. */
  shapeKey: string
  /** Zero-based page index inside a shape group; shared layers resolve the same index. */
  pageIndex: number
  pageSize: number
  pageBytes: number
  slots: Array<TokenEvent | null>
  used: number
  /** Number of layers currently referencing the page; 0 means free/reusable. */
  refs: number
  state: 'active' | 'free'
}

export type RoundRecord = {
  id: number
  proposed: number
  accepted: number
  rejected: number
  committed: number
  rolledBack: number
  elapsedMs: number
  /** Physical bytes after prefix de-duplication within shape-compatible layers. */
  cacheBytes: number
  /** Sum of every active layer's page bytes, counting shared pages per layer. */
  logicalBytes: number
  activePages: number
}

export type LayerStat = {
  layer: LayerConfig
  tokenCount: number
  activePages: Array<CachePage>
  /** Pages also referenced by at least one other shape-compatible layer. */
  sharedPages: Array<CachePage>
  /** Pages referenced by no other layer. */
  exclusivePages: Array<CachePage>
  /** Full per-layer footprint, shared pages counted in full. */
  logicalBytes: number
  sharedBytes: number
  exclusiveBytes: number
}

export type CacheTotals = {
  /** Sum of physical bytes of every active page; equals sum of per-layer charges. */
  physicalBytes: number
  /** Sum of every active layer's logical bytes (shared pages counted per layer). */
  logicalBytes: number
  /** Bytes removed by prefix sharing within shape-compatible layers. */
  sharedSavedBytes: number
  activePageCount: number
  freePageCount: number
  /** What the legacy single page-size / single page-bytes estimator would report. */
  uniformEstimateBytes: number
  layerStats: LayerStat[]
}

export type CachePreset = {
  id: string
  label: string
  description: string
  layers: LayerConfig[]
}

export type LabState = {
  draftLength: number
  preset: CachePreset
  tokens: TokenEvent[]
  pages: CachePage[]
  layers: LayerRuntime[]
  records: RoundRecord[]
  nextEventId: number
  nextPageId: number
}

/** Legacy reference page byte size kept only to demonstrate the old estimator's error. */
export const PAGE_BYTES = 4096
const ACCEPTANCE_PATTERN = [true, true, false, true, true, true, true, false, true, true, true, false]
const DRAFT_WORDS = ['the', 'model', 'cache', 'keeps', 'state', 'aligned', 'while', 'tokens', 'move', 'forward', 'through', 'pages']
const TARGET_WORDS = ['the', 'model', 'runtime', 'keeps', 'context', 'aligned', 'while', 'buffer', 'move', 'ahead', 'through', 'sequence']

export function shapeKey(pageSize: number, pageBytes: number): string {
  return pageSize + 't-' + pageBytes + 'b'
}

/**
 * Layers differ in both length and page geometry. L0/L1 share a 4-token / 2 KiB
 * shape, L2 uses 2-token / 1 KiB pages and L3 uses 8-token / 8 KiB pages, so no
 * short layer can be billed as if it held the long layers' cache.
 */
export const HETEROGENEOUS_PRESET: CachePreset = {
  id: 'heterogeneous',
  label: '异构层长 / 混合页大小',
  description: '层长与页容量、页字节均不同；仅形状相同的 L0/L1 可共享前缀页。',
  layers: [
    { id: 'L0', label: 'L0 · 长上下文', pageSize: 4, pageBytes: 2048, maxTokens: 128 },
    { id: 'L1', label: 'L1 · 中上下文', pageSize: 4, pageBytes: 2048, maxTokens: 80 },
    { id: 'L2', label: 'L2 · 短上下文', pageSize: 2, pageBytes: 1024, maxTokens: 36 },
    { id: 'L3', label: 'L3 · 大页层', pageSize: 8, pageBytes: 8192, maxTokens: 64 },
  ],
}

/** Uniform control: every layer uses the same page geometry as the legacy model. */
export const UNIFORM_PRESET: CachePreset = {
  id: 'uniform',
  label: '统一页容量基线',
  description: '所有层均为 4 token / 4 KiB 页，复刻当前统一页记账方式。',
  layers: [
    { id: 'L0', label: 'L0 · 长上下文', pageSize: 4, pageBytes: PAGE_BYTES, maxTokens: 64 },
    { id: 'L1', label: 'L1 · 中上下文', pageSize: 4, pageBytes: PAGE_BYTES, maxTokens: 40 },
    { id: 'L2', label: 'L2 · 短上下文', pageSize: 4, pageBytes: PAGE_BYTES, maxTokens: 18 },
    { id: 'L3', label: 'L3 · 大页层', pageSize: 4, pageBytes: PAGE_BYTES, maxTokens: 32 },
  ],
}

export const CACHE_PRESETS: CachePreset[] = [HETEROGENEOUS_PRESET, UNIFORM_PRESET]

function createRuntimes(preset: CachePreset): LayerRuntime[] {
  return preset.layers.map((config) => ({ configId: config.id, tokenCount: 0, pageIds: [] }))
}

export function createInitialState(draftLength = 4, preset: CachePreset = HETEROGENEOUS_PRESET): LabState {
  return {
    draftLength,
    preset,
    tokens: [],
    pages: [],
    layers: createRuntimes(preset),
    records: [],
    nextEventId: 1,
    nextPageId: 1,
  }
}

function tokenWord(position: number, accepted: boolean): string {
  const words = accepted ? DRAFT_WORDS : TARGET_WORDS
  return words[position % words.length]
}

function layerConfig(state: LabState, runtime: LayerRuntime): LayerConfig {
  const config = state.preset.layers.find((item) => item.id === runtime.configId)
  if (!config) throw new Error('Missing layer config ' + runtime.configId)
  return config
}

function resetPage(page: CachePage): CachePage {
  page.slots = Array.from({ length: page.pageSize }, () => null)
  page.used = 0
  page.refs = 0
  page.state = 'free'
  return page
}

/**
 * Resolve the backing page a layer uses for a prefix page index. An already
 * active page of the identical shape at the same index is the shared canonical
 * page; otherwise a reusable free page of that shape is recycled, or a new page
 * with a globally unique index is allocated. Layers with a different shape
 * never observe one another's pages.
 */
function getOrCreatePage(state: LabState, config: LayerConfig, pageIndex: number): CachePage {
  const key = shapeKey(config.pageSize, config.pageBytes)
  const shared = state.pages.find(
    (page) => page.state === 'active' && page.shapeKey === key && page.pageIndex === pageIndex,
  )
  if (shared) return shared
  const reusable = state.pages.find((page) => page.state === 'free' && page.shapeKey === key)
  if (reusable) {
    reusable.slots = Array.from({ length: config.pageSize }, () => null)
    reusable.used = 0
    reusable.pageIndex = pageIndex
    reusable.state = 'active'
    return reusable
  }
  const page: CachePage = {
    id: 'P' + String(state.nextPageId).padStart(2, '0'),
    shapeKey: key,
    pageIndex,
    pageSize: config.pageSize,
    pageBytes: config.pageBytes,
    slots: Array.from({ length: config.pageSize }, () => null),
    used: 0,
    refs: 0,
    state: 'active',
  }
  state.nextPageId += 1
  state.pages.push(page)
  return page
}

function attachLayerUpTo(state: LabState, runtime: LayerRuntime, targetCount: number): void {
  const config = layerConfig(state, runtime)
  const reachable = Math.min(targetCount, config.maxTokens)
  while (runtime.tokenCount < reachable) {
    const position = runtime.tokenCount
    const token = state.tokens[position]
    if (!token) break
    const pageIndex = Math.floor(position / config.pageSize)
    const slotIndex = position % config.pageSize
    let page = runtime.pageIds[pageIndex]
      ? state.pages.find((item) => item.id === runtime.pageIds[pageIndex])
      : undefined
    if (!page) {
      page = getOrCreatePage(state, config, pageIndex)
      runtime.pageIds[pageIndex] = page.id
    }
    page.slots[slotIndex] = token
    page.used = Math.max(page.used, slotIndex + 1)
    runtime.tokenCount += 1
  }
}

function recomputeRefs(state: LabState): void {
  for (const page of state.pages) {
    page.refs = state.layers.reduce(
      (count, layer) => count + layer.pageIds.filter((id) => id === page.id).length,
      0,
    )
    if (page.refs === 0 && page.state === 'active') resetPage(page)
  }
}

/**
 * Drop every layer slot/page beyond `retain` committed tokens. A shared page is
 * only released once every referencing layer has detached it. Retained pages
 * rebuild their slots from the committed tokens, so a shared boundary can never
 * clear slots another shape-compatible layer still covers.
 */
function truncateCache(state: LabState, retain: number): number {
  const rolledBack = state.tokens.length - retain
  state.tokens.splice(retain)
  for (const runtime of state.layers) {
    const config = layerConfig(state, runtime)
    const keep = Math.min(retain, runtime.tokenCount, config.maxTokens)
    const keepPageCount = keep === 0 ? 0 : Math.floor((keep - 1) / config.pageSize) + 1
    runtime.pageIds = runtime.pageIds.slice(0, keepPageCount)
    runtime.tokenCount = keep
  }
  recomputeRefs(state)
  for (const runtime of state.layers) {
    const config = layerConfig(state, runtime)
    runtime.pageIds.forEach((id, pageIndex) => {
      const page = state.pages.find((item) => item.id === id)
      if (!page) return
      const start = pageIndex * config.pageSize
      const end = Math.min(runtime.tokenCount, start + config.pageSize)
      for (let position = start; position < end; position += 1) {
        const token = state.tokens[position]
        if (token) page.slots[position % config.pageSize] = token
      }
      page.used = page.slots.filter(Boolean).length
    })
  }
  return rolledBack
}

function appendToken(state: LabState, token: Omit<TokenEvent, 'id' | 'pageId'>): TokenEvent {
  const anchor = state.preset.layers[0]
  const anchorRuntime = state.layers[0]
  let pageId = ''
  if (token.position < anchor.maxTokens) {
    const pageIndex = Math.floor(token.position / anchor.pageSize)
    const slotIndex = token.position % anchor.pageSize
    let page = anchorRuntime.pageIds[pageIndex]
      ? state.pages.find((item) => item.id === anchorRuntime.pageIds[pageIndex])
      : undefined
    if (!page) page = getOrCreatePage(state, anchor, pageIndex)
    pageId = page.id
    page.slots[slotIndex] = { ...token, id: state.nextEventId, pageId }
    page.used = Math.max(page.used, slotIndex + 1)
    anchorRuntime.pageIds[pageIndex] = page.id
  }
  const event: TokenEvent = { ...token, id: state.nextEventId, pageId }
  state.nextEventId += 1
  state.tokens.push(event)
  anchorRuntime.tokenCount = Math.min(state.tokens.length, anchor.maxTokens)
  for (let index = 1; index < state.layers.length; index += 1) {
    attachLayerUpTo(state, state.layers[index], state.tokens.length)
  }
  recomputeRefs(state)
  return event
}

export function runRound(previous: LabState): LabState {
  const state: LabState = {
    ...previous,
    preset: previous.preset,
    tokens: previous.tokens.slice(),
    pages: previous.pages.map((page) => ({ ...page, slots: page.slots.slice() })),
    layers: previous.layers.map((layer) => ({ ...layer, pageIds: layer.pageIds.slice() })),
    records: previous.records.slice(),
  }
  const start = state.tokens.length
  const round = state.records.length + 1
  let accepted = 0
  let rejected = 0
  let rolledBack = 0
  const startedAt = performance.now()

  let firstMismatch = -1
  for (let offset = 0; offset < state.draftLength; offset += 1) {
    const position = start + offset
    const matches = ACCEPTANCE_PATTERN[position % ACCEPTANCE_PATTERN.length]
    appendToken(state, {
      round,
      position,
      text: tokenWord(position, true),
      source: 'draft',
      decision: matches ? 'accepted' : 'rejected',
    })
    if (firstMismatch < 0 && matches) accepted += 1
    else if (firstMismatch < 0) firstMismatch = offset
  }

  if (firstMismatch >= 0) {
    rejected = 1
    rolledBack = truncateCache(state, start + accepted)
    appendToken(state, {
      round,
      position: start + accepted,
      text: tokenWord(start + accepted, false),
      source: 'verifier',
      decision: 'bonus',
    })
  } else {
    appendToken(state, {
      round,
      position: state.tokens.length,
      text: tokenWord(state.tokens.length, false),
      source: 'verifier',
      decision: 'bonus',
    })
  }

  const totals = cacheTotals(state)
  state.records.push({
    id: round,
    proposed: state.draftLength,
    accepted,
    rejected,
    committed: state.tokens.length - start,
    rolledBack,
    elapsedMs: Math.max(Number.EPSILON, performance.now() - startedAt),
    cacheBytes: totals.physicalBytes,
    logicalBytes: totals.logicalBytes,
    activePages: totals.activePageCount,
  })
  return state
}

export function setDraftLength(state: LabState, value: number): LabState {
  return { ...state, draftLength: Math.min(8, Math.max(1, Math.round(value))) }
}

/**
 * Grow (only) one layer's token ceiling. Existing token indices are immutable
 * and no other layer runtime is touched; the grown layer simply backfills the
 * prefix it was previously too short to hold on the next synchronization.
 */
export function growLayerCapacity(previous: LabState, layerId: string, maxTokens: number): LabState {
  const target = Math.max(1, Math.round(maxTokens))
  const state: LabState = {
    ...previous,
    preset: {
      ...previous.preset,
      layers: previous.preset.layers.map((config) =>
        config.id === layerId ? { ...config, maxTokens: Math.max(config.maxTokens, target) } : config,
      ),
    },
    tokens: previous.tokens.slice(),
    pages: previous.pages.map((page) => ({ ...page, slots: page.slots.slice() })),
    layers: previous.layers.map((layer) => ({ ...layer, pageIds: layer.pageIds.slice() })),
    records: previous.records.slice(),
  }
  const runtime = state.layers.find((layer) => layer.configId === layerId)
  if (runtime) {
    attachLayerUpTo(state, runtime, state.tokens.length)
    recomputeRefs(state)
  }
  return state
}

export function selectPreset(previous: LabState, presetId: string): LabState {
  const preset = CACHE_PRESETS.find((item) => item.id === presetId) ?? previous.preset
  return createInitialState(previous.draftLength, preset)
}

export function layerStats(state: LabState): LayerStat[] {
  return state.layers.map((runtime) => {
    const config = layerConfig(state, runtime)
    const activePages = runtime.pageIds
      .map((id) => state.pages.find((page) => page.id === id))
      .filter((page): page is CachePage => Boolean(page))
    const sharedPages: CachePage[] = []
    const exclusivePages: CachePage[] = []
    for (const page of activePages) {
      const referrers = state.layers.filter((layer) => layer.pageIds.includes(page.id)).length
      if (referrers > 1) sharedPages.push(page)
      else exclusivePages.push(page)
    }
    const logicalBytes = activePages.reduce((sum, page) => sum + page.pageBytes, 0)
    const sharedBytes = sharedPages.reduce((sum, page) => sum + page.pageBytes, 0)
    return {
      layer: config,
      tokenCount: runtime.tokenCount,
      activePages,
      sharedPages,
      exclusivePages,
      logicalBytes,
      sharedBytes,
      exclusiveBytes: logicalBytes - sharedBytes,
    }
  })
}

/**
 * Physical occupancy charges every active page exactly once. Each page is
 * charged to the lexicographically smallest layer id referencing it, so the
 * sum of per-layer charges equals the physical total with no double counting.
 */
export function cacheTotals(state: LabState): CacheTotals {
  const stats = layerStats(state)
  const ownerByPage = new Map<string, string>()
  for (const runtime of state.layers) {
    for (const id of runtime.pageIds) {
      const current = ownerByPage.get(id)
      if (current === undefined || runtime.configId < current) ownerByPage.set(id, runtime.configId)
    }
  }
  let physicalBytes = 0
  let logicalBytes = 0
  let sharedSavedBytes = 0
  const activePages = state.pages.filter((page) => page.state === 'active')
  for (const page of activePages) {
    physicalBytes += page.pageBytes
    const referrers = state.layers.filter((layer) => layer.pageIds.includes(page.id)).length
    if (referrers > 1) sharedSavedBytes += page.pageBytes * (referrers - 1)
  }
  for (const stat of stats) logicalBytes += stat.logicalBytes

  const chargedByLayer = new Map<string, number>(stats.map((stat) => [stat.layer.id, 0]))
  for (const page of activePages) {
    const owner = ownerByPage.get(page.id)
    if (owner === undefined) continue
    chargedByLayer.set(owner, (chargedByLayer.get(owner) ?? 0) + page.pageBytes)
  }
  const chargedSum = [...chargedByLayer.values()].reduce((sum, value) => sum + value, 0)
  if (chargedSum !== physicalBytes) {
    throw new Error('Per-layer page charges do not sum to the physical cache total')
  }

  const uniformEstimateBytes = activePages.length * PAGE_BYTES
  return {
    physicalBytes,
    logicalBytes,
    sharedSavedBytes,
    activePageCount: activePages.length,
    freePageCount: state.pages.filter((page) => page.state === 'free').length,
    uniformEstimateBytes,
    layerStats: stats,
  }
}

export function invariantReport(state: LabState): string[] {
  const errors: string[] = []
  const positions = state.tokens.map((token) => token.position)
  if (positions.some((position, index) => position !== index)) errors.push('Token position differs from committed index')

  for (const runtime of state.layers) {
    const config = layerConfig(state, runtime)
    if (runtime.tokenCount > config.maxTokens) {
      errors.push(config.id + ' caches more tokens than its layer length allows')
    }
    const expectedPages = runtime.tokenCount === 0 ? 0 : Math.floor((runtime.tokenCount - 1) / config.pageSize) + 1
    if (runtime.pageIds.length !== expectedPages) errors.push(config.id + ' active page count does not match its token span')
    for (const id of runtime.pageIds) {
      const page = state.pages.find((item) => item.id === id)
      if (!page) {
        errors.push(config.id + ' references a missing page')
        continue
      }
      if (page.shapeKey !== shapeKey(config.pageSize, config.pageBytes)) {
        errors.push(config.id + ' references a page with an incompatible shape')
      }
      if (page.state !== 'active') errors.push(config.id + ' references a non-active page')
    }
  }

  for (const page of state.pages) {
    const filled = page.slots.filter(Boolean).length
    const referrers = state.layers.filter((layer) => layer.pageIds.includes(page.id)).length
    if (page.refs !== referrers) errors.push(page.id + ' reference count differs from its layer referrers')
    if (page.state === 'active' && filled !== page.used) errors.push(page.id + ' used count differs from its slots')
    if (page.state === 'free' && (filled !== 0 || page.refs !== 0)) errors.push(page.id + ' free page retains a slot or reference')
  }

  const activeIds = new Set(state.pages.filter((page) => page.state === 'active').map((page) => page.id))
  if (state.tokens.some((token) => token.pageId !== '' && !activeIds.has(token.pageId))) {
    errors.push('Committed token points at an inactive page')
  }

  // Sharing is legal only inside a single shape group.
  for (const page of state.pages) {
    const referrers = state.layers.filter((layer) => layer.pageIds.includes(page.id))
    for (const runtime of referrers) {
      const config = layerConfig(state, runtime)
      if (shapeKey(config.pageSize, config.pageBytes) !== page.shapeKey) {
        errors.push(page.id + ' is shared across layers with incompatible page shapes')
      }
    }
  }

  // cacheTotals throws if per-layer page charges ever fail to sum to the total.
  try {
    const totals = cacheTotals(state)
    const activeSum = state.pages
      .filter((page) => page.state === 'active')
      .reduce((sum, page) => sum + page.pageBytes, 0)
    if (activeSum !== totals.physicalBytes) errors.push('Active page bytes do not sum to the physical cache total')
  } catch (error) {
    errors.push(error instanceof Error ? error.message : 'Cache totals failed to reconcile')
  }
  return errors
}

export type BenchmarkResult = {
  preset: CachePreset
  draftLength: number
  records: RoundRecord[]
  totals: CacheTotals
  tokens: number
  elapsedMs: number
  throughput: number
  peakPhysicalBytes: number
  peakLogicalBytes: number
}

export function benchmark(draftLength: number, rounds = 20, preset: CachePreset = HETEROGENEOUS_PRESET): BenchmarkResult {
  let state = createInitialState(draftLength, preset)
  for (let index = 0; index < rounds; index += 1) state = runRound(state)
  const elapsed = state.records.reduce((sum, row) => sum + row.elapsedMs, 0)
  const tokens = state.records.reduce((sum, row) => sum + row.committed, 0)
  const totals = cacheTotals(state)
  return {
    preset,
    draftLength,
    records: state.records,
    totals,
    tokens,
    elapsedMs: elapsed,
    throughput: elapsed ? (tokens / elapsed) * 1000 : 0,
    peakPhysicalBytes: Math.max(...state.records.map((row) => row.cacheBytes), 0),
    peakLogicalBytes: Math.max(...state.records.map((row) => row.logicalBytes), 0),
  }
}
