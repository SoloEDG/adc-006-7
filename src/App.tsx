import { useMemo, useState } from 'react'
import {
  Activity, ArrowDownToLine, ArrowRight, Boxes, Check, CirclePlay, Gauge,
  Layers3, RotateCcw, ShieldCheck, StepForward, X,
} from 'lucide-react'
import {
  benchmark, cacheTotals, CACHE_PRESETS, createInitialState, growLayerCapacity,
  invariantReport, PAGE_BYTES, runRound, selectPreset, setDraftLength,
  shapeKey, type LabState,
} from './domain'

type View = 'trace' | 'draft' | 'cache' | 'records' | 'compare'
const views: Array<{ id: View; label: string; icon: typeof Activity }> = [
  { id: 'trace', label: '解码轨迹', icon: Activity },
  { id: 'draft', label: '草稿与验证', icon: ShieldCheck },
  { id: 'cache', label: '逐层 KV Cache', icon: Layers3 },
  { id: 'records', label: '接受 / 拒绝', icon: Boxes },
  { id: 'compare', label: '吞吐 / 空间对比', icon: Gauge },
]
const DRAFT_LENGTHS = [2, 4, 6, 8]
const GROW_STEP = 8

function formatBytes(value: number) {
  return (value / 1024).toFixed(1) + ' KiB'
}

/** Physical bytes charged to a layer: each active page is billed to its smallest-id referrer. */
function chargeByLayer(state: LabState): Map<string, number> {
  const charges = new Map<string, number>(state.layers.map((layer) => [layer.configId, 0]))
  for (const page of state.pages.filter((item) => item.state === 'active')) {
    const owner = state.layers
      .filter((layer) => layer.pageIds.includes(page.id))
      .map((layer) => layer.configId)
      .sort()[0]
    charges.set(owner, (charges.get(owner) ?? 0) + page.pageBytes)
  }
  return charges
}

export default function App() {
  const [state, setState] = useState<LabState>(() => createInitialState())
  const [view, setView] = useState<View>('trace')
  const [comparisonLength, setComparisonLength] = useState(4)
  const errors = invariantReport(state)
  const latest = state.records.at(-1)
  const totals = useMemo(() => cacheTotals(state), [state])
  const charges = useMemo(() => chargeByLayer(state), [state])
  const activePages = state.pages.filter((page) => page.state === 'active')
  const metrics = useMemo(() => {
    const rows = state.records
    return {
      accepted: rows.reduce((total, row) => total + row.accepted, 0),
      rejected: rows.reduce((total, row) => total + row.rejected, 0),
      tokens: rows.reduce((total, row) => total + row.committed, 0),
      throughput: rows.length ? rows.reduce((total, row) => total + row.committed, 0) / rows.reduce((total, row) => total + row.elapsedMs, 0) * 1000 : 0,
    }
  }, [state.records])

  const comparisonData = useMemo(() => CACHE_PRESETS.map((preset) => {
    const rowsPerLength = DRAFT_LENGTHS.map((length) => benchmark(length, 20, preset))
    const selected = rowsPerLength.find((item) => item.draftLength === comparisonLength) ?? rowsPerLength[1]
    return { preset, rowsPerLength, selected }
  }), [comparisonLength])

  function step() {
    setState((current) => runRound(current))
  }

  function runSeveral(count = 5) {
    setState((current) => {
      let next = current
      for (let index = 0; index < count; index += 1) next = runRound(next)
      return next
    })
  }

  function reset() {
    setState((current) => createInitialState(current.draftLength, current.preset))
  }

  function changePreset(presetId: string) {
    setState((current) => selectPreset(current, presetId))
  }

  function growLayer(layerId: string) {
    setState((current) => {
      const config = current.preset.layers.find((layer) => layer.id === layerId)
      if (!config) return current
      return growLayerCapacity(current, layerId, config.maxTokens + GROW_STEP)
    })
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#trace" onClick={() => setView('trace')} aria-label="Spec Decode Lab 首页">
          <span className="brand-mark"><span /></span>
          <span><strong>SPEC DECODE</strong><small>INFERENCE LAB</small></span>
        </a>
        <div className="project-status"><span className="live-dot" /> 本地模拟器 <span className="status-divider" /> run {String(state.records.length).padStart(3, '0')}</div>
        <div className="top-actions"><span className="model-tag">DRAFT-7B <ArrowRight size={12} /> VERIFY-70B</span><button className="icon-button" title="重置实验" aria-label="重置实验" onClick={reset}><RotateCcw size={16} /></button></div>
      </header>

      <main>
        <section className="workspace-heading">
          <div><div className="eyebrow">SPECULATIVE DECODING / LAYER-AWARE PAGED KV</div><h1>推测解码实验台 · 逐层 KV Cache</h1><p>按层比较活跃页与实际字节；前缀共享仅在页形状相容的层间生效。</p></div>
          <div className="heading-metrics">
            <div><span>已提交 TOKEN</span><strong>{String(state.tokens.length).padStart(3, '0')}</strong></div>
            <div><span>接纳率</span><strong>{metrics.accepted + metrics.rejected ? Math.round(metrics.accepted / (metrics.accepted + metrics.rejected) * 100) : 0}<i>%</i></strong></div>
            <div><span>当前吞吐</span><strong>{metrics.throughput.toFixed(1)}<i> tok/s</i></strong></div>
          </div>
        </section>

        <div className="toolbar">
          <nav className="view-tabs" aria-label="实验模块">
            {views.map(({ id, label, icon: Icon }) => <button key={id} className={view === id ? 'view-tab active' : 'view-tab'} onClick={() => setView(id)} aria-current={view === id ? 'page' : undefined}><Icon size={15} /><span>{label}</span></button>)}
          </nav>
          <div className="run-controls">
            <button className="icon-button" title="单步执行" aria-label="单步执行" onClick={step}><StepForward size={16} /></button>
            <button className="run-button" onClick={() => runSeveral(5)}><CirclePlay size={16} />运行 5 轮</button>
            <button className="icon-button" title="重置实验" aria-label="重置实验" onClick={reset}><RotateCcw size={16} /></button>
          </div>
        </div>

        {view === 'trace' && <section className="trace-layout">
          <div className="primary-column">
            <section className="panel decode-panel">
              <div className="panel-heading"><div><div className="panel-kicker">ROUND {String(state.records.length + 1).padStart(2, '0')}</div><h2>本轮推测与验证</h2></div><span className="model-tag small">position {state.tokens.length}</span></div>
              <div className="step-lanes">
                <div className="lane-head"><span className="lane-dot draft-dot" />草稿模型 <span className="lane-meta">提议 {state.draftLength} tokens</span></div>
                <div className="token-row">
                  {Array.from({ length: state.draftLength }, (_, index) => {
                    const position = state.tokens.length + index
                    const match = ![2, 7, 11].includes(position % 12)
                    return <div className={match ? 'token draft-token pending' : 'token draft-token rejected-preview'} key={index}><span className="token-index">{position}</span>{['the', 'model', 'cache', 'keeps', 'state', 'aligned', 'while', 'tokens', 'move', 'forward', 'through', 'pages'][position % 12]}{match ? <Check size={13} /> : <X size={13} />}</div>
                  })}
                  <div className="bonus-token"><span>+</span> verifier bonus</div>
                </div>
                <div className="verify-flow"><span className="flow-line" /><span>验证模型逐 token 比对</span><ArrowDownToLine size={14} /><span className="flow-line" /></div>
                <div className="lane-head"><span className="lane-dot verify-dot" />验证模型 <span className="lane-meta">提交 {latest ? latest.committed : 0} tokens</span></div>
                <div className="token-row committed-row">
                  {latest ? state.tokens.filter((token) => token.round === latest.id).map((token) => <div className={'token result-token ' + (token.decision === 'accepted' ? 'accepted' : 'bonus')} key={token.id}><span className="token-index">{token.position}</span>{token.text}<small>{token.decision === 'accepted' ? 'ACCEPT' : 'VERIFY'}</small></div>) : <div className="empty-state">等待首轮验证。单步执行以查看接受与回滚位置。</div>}
                </div>
              </div>
              {latest && <div className="round-result"><span className={latest.rejected ? 'result-icon reject-icon' : 'result-icon accept-icon'}>{latest.rejected ? <RotateCcw size={15} /> : <Check size={15} />}</span><span>{latest.rejected ? '在位置 ' + (state.tokens.length - 1) + ' 拒绝并回滚 ' + latest.rolledBack + ' 个草稿 token' : '草稿全部接纳，验证模型补入 1 个 token'}</span><span className="result-count">+{latest.committed} committed</span></div>}
            </section>
            <section className="panel token-history-panel">
              <div className="panel-heading"><div><div className="panel-kicker">COMMITTED CONTEXT</div><h2>已提交上下文（全局 token 索引）</h2></div><span className="subtle-count">{state.tokens.length} tokens</span></div>
              {state.tokens.length ? <div className="history-tokens">{state.tokens.map((token) => <span key={token.id} className="history-token"><i>{String(token.position).padStart(2, '0')}</i>{token.text}</span>)}</div> : <div className="empty-state">提交序列为空</div>}
            </section>
          </div>
          <aside className="side-column">
            <section className="panel controls-panel"><div className="panel-heading compact"><div><div className="panel-kicker">EXPERIMENT</div><h2>运行参数</h2></div><button className="icon-button" title="恢复默认参数" aria-label="恢复默认参数" onClick={reset}><RotateCcw size={14} /></button></div>
              <label className="field-label" htmlFor="draft-length">草稿长度 <strong>{state.draftLength} tokens</strong></label><input id="draft-length" type="range" min="1" max="8" value={state.draftLength} onChange={(event) => setState((current) => setDraftLength(current, Number(event.target.value)))} />
              <div className="range-labels"><span>1</span><span>8</span></div>
              <label className="field-label" htmlFor="preset-select">缓存配置</label>
              <select id="preset-select" value={state.preset.id} onChange={(event) => changePreset(event.target.value)}>
                {CACHE_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
              </select>
              <p className="preset-description">{state.preset.description}</p>
              <div className="control-note"><span className="note-mark"><Check size={12} /></span>切换配置会重建空缓存；token 索引在单次实验内保持稳定</div>
            </section>
            <section className="panel cache-summary"><div className="panel-heading compact"><div><div className="panel-kicker">MEMORY STATE</div><h2>缓存概况（去重后物理占用）</h2></div><button className="text-link" onClick={() => setView('cache')}>逐层查看 <ArrowRight size={13} /></button></div>
              <div className="cache-numbers"><div><span>物理占用</span><strong>{formatBytes(totals.physicalBytes)}</strong></div><div><span>逻辑占用</span><strong>{formatBytes(totals.logicalBytes)}</strong></div><div><span>共享节省</span><strong className="free-value">{formatBytes(totals.sharedSavedBytes)}</strong></div></div>
              <div className="estimate-note">统一 4 KiB 估算会报 <strong>{formatBytes(totals.uniformEstimateBytes)}</strong>，虚高 <strong>{formatBytes(Math.max(0, totals.uniformEstimateBytes - totals.physicalBytes))}</strong></div>
              <div className="page-strip">{state.pages.length ? state.pages.map((page) => <div key={page.id} className={'page-cell ' + page.state}><span>{page.id}</span><small>{page.state === 'active' ? page.used + '/' + page.pageSize : 'FREE'}</small></div>) : <span className="empty-inline">首次生成时分配</span>}</div>
            </section>
            <section className={'invariant-status ' + (errors.length ? 'has-error' : '')}><span className="status-icon">{errors.length ? <X size={14} /> : <ShieldCheck size={15} />}</span><div><strong>{errors.length ? '缓存不变量异常' : '缓存不变量通过'}</strong><small>{errors.length ? errors[0] : '层长约束 · 页形状 · 引用计数 · 逐层合计'}</small></div></section>
          </aside>
        </section>}

        {view === 'draft' && <section className="module-view panel"><div className="module-title"><div className="panel-kicker">DRAFT / VERIFIER</div><h2>草稿模型输出与验证判定</h2><p>最近一轮的提议位置、逐 token 判定和验证模型最终提交结果。token 位置即全局索引，任一层扩容都不会改变它。</p></div><div className="table-wrap"><table><thead><tr><th>位置</th><th>草稿 token</th><th>验证 token</th><th>判定</th><th>结果</th></tr></thead><tbody>{latest ? state.tokens.filter((token) => token.round === latest.id).map((token) => <tr key={token.id}><td className="mono">{token.position}</td><td>{token.source === 'draft' ? token.text : '—'}</td><td>{token.source === 'verifier' ? token.text : token.decision === 'accepted' ? token.text : '—'}</td><td><span className={'decision-pill ' + token.decision}>{token.decision === 'accepted' ? '接受' : token.decision === 'rejected' ? '拒绝' : '替代 token'}</span></td><td>{token.source === 'verifier' ? '已提交' : token.decision === 'accepted' ? '保留 KV' : '回滚草稿'}</td></tr>) : <tr><td colSpan={5} className="empty-cell">执行一轮后查看验证明细</td></tr>}</tbody></table></div></section>}

        {view === 'cache' && <section className="module-view panel">
          <div className="module-title"><div className="panel-kicker">PER-LAYER PAGED KV CACHE</div><h2>逐层活跃页与字节占用</h2><p>每层按自己的页容量与页字节记账；共享前缀只在形状键相同（{state.preset.layers.map((layer) => shapeKey(layer.pageSize, layer.pageBytes)).join(' / ')}）的层间去重。</p></div>

          <div className="totals-banner">
            <div><span>物理总占用（活跃页字节之和）</span><strong>{formatBytes(totals.physicalBytes)}</strong></div>
            <div><span>逻辑占用（各层相加，含共享）</span><strong>{formatBytes(totals.logicalBytes)}</strong></div>
            <div><span>形状相容前缀共享节省</span><strong>{formatBytes(totals.sharedSavedBytes)}</strong></div>
            <div><span>活跃页 / 空闲页</span><strong>{totals.activePageCount} / {totals.freePageCount}</strong></div>
          </div>

          <div className="table-wrap layer-table-wrap">
            <table className="layer-table">
              <thead><tr><th>层</th><th>层长上限</th><th>驻留 token</th><th>页容量</th><th>单页字节</th><th>活跃页</th><th>其中共享</th><th>逻辑字节</th><th>计入物理</th><th>统一 4 KiB 估算</th><th>扩容</th></tr></thead>
              <tbody>
                {totals.layerStats.map((stat) => {
                  const uniformLayer = stat.activePages.length * PAGE_BYTES
                  const overstatement = uniformLayer - stat.logicalBytes
                  const saturated = stat.tokenCount >= stat.layer.maxTokens
                  return <tr key={stat.layer.id}>
                    <td><strong>{stat.layer.id}</strong><small className="layer-label">{stat.layer.label}</small></td>
                    <td className="mono">{stat.layer.maxTokens}</td>
                    <td className="mono">{saturated ? <span className="saturate-pill">{stat.tokenCount} 已满</span> : stat.tokenCount}</td>
                    <td className="mono">{stat.layer.pageSize} tok</td>
                    <td className="mono">{formatBytes(stat.layer.pageBytes)}</td>
                    <td className="mono">{stat.activePages.length}</td>
                    <td className="mono">{stat.sharedPages.length}</td>
                    <td className="mono">{formatBytes(stat.logicalBytes)}</td>
                    <td className="mono">{formatBytes(charges.get(stat.layer.id) ?? 0)}</td>
                    <td className={'mono ' + (overstatement > 0 ? 'overstate-text' : '')}>{formatBytes(uniformLayer)}{overstatement > 0 ? <small> +{formatBytes(overstatement)}</small> : ''}</td>
                    <td><button className="grow-button" onClick={() => growLayer(stat.layer.id)}>+{GROW_STEP} token</button></td>
                  </tr>
                })}
              </tbody>
              <tfoot>
                <tr><td colSpan={6}>合计</td><td className="mono">{totals.layerStats.reduce((sum, stat) => sum + stat.sharedPages.length, 0)}</td><td className="mono">{formatBytes(totals.logicalBytes)}</td><td className="mono">{formatBytes(totals.physicalBytes)}</td><td className={'mono ' + (totals.uniformEstimateBytes > totals.physicalBytes ? 'overstate-text' : '')}>{formatBytes(totals.uniformEstimateBytes)}</td><td></td></tr>
              </tfoot>
            </table>
          </div>
          <div className="reconcile-line"><ShieldCheck size={14} /> 物理总占用 = 各层“计入物理”之和：<strong>{formatBytes(totals.physicalBytes)}</strong> = {totals.layerStats.map((stat) => formatBytes(charges.get(stat.layer.id) ?? 0)).join(' + ')}</div>

          <div className="layer-groups">
            {state.layers.map((runtime) => {
              const config = state.preset.layers.find((layer) => layer.id === runtime.configId)!
              const stat = totals.layerStats.find((item) => item.layer.id === runtime.configId)!
              const sharedIds = new Set(stat.sharedPages.map((page) => page.id))
              return <article className="layer-group" key={runtime.configId}>
                <div className="layer-group-head">
                  <strong>{config.id}</strong>
                  <span className="shape-tag">{shapeKey(config.pageSize, config.pageBytes)}</span>
                  <span className="layer-meta">{runtime.tokenCount}/{config.maxTokens} tok · {runtime.pageIds.length} 页 · {formatBytes(stat.logicalBytes)}</span>
                </div>
                <div className="layer-page-strip">
                  {runtime.pageIds.length ? runtime.pageIds.map((id, index) => {
                    const page = state.pages.find((item) => item.id === id)
                    return <div key={index} className={'mini-page ' + (sharedIds.has(id) ? 'shared' : 'exclusive')} title={(sharedIds.has(id) ? '共享页 ' : '独占页 ') + id}><span>{id}</span><small>{page ? page.used + '/' + page.pageSize : ''}</small></div>
                  }) : <span className="empty-inline">该层暂无驻留页</span>}
                </div>
              </article>
            })}
          </div>
          <div className="cache-ledger"><span><i className="legend-swatch shared-swatch" />形状相容共享 <b>{totals.layerStats.reduce((sum, stat) => sum + stat.sharedPages.length, 0)}</b></span><span><i className="legend-swatch exclusive-swatch" />层独占 <b>{totals.layerStats.reduce((sum, stat) => sum + stat.exclusivePages.length, 0)}</b></span><span><i className="legend-swatch free-swatch" />可复用空闲 <b>{totals.freePageCount}</b></span></div>
        </section>}

        {view === 'records' && <section className="module-view panel"><div className="module-title"><div className="panel-kicker">ACCEPT / REJECT LOG</div><h2>逐轮接受与拒绝记录</h2><p>缓存占用按所有活跃层的实际页字节求和（去重共享前缀）；回滚数量只统计本轮丢弃的草稿 token。</p></div><div className="table-wrap"><table><thead><tr><th>轮次</th><th>提议</th><th>接受</th><th>拒绝</th><th>回滚</th><th>提交</th><th>活跃页</th><th>物理缓存</th><th>逻辑缓存</th><th>耗时</th></tr></thead><tbody>{state.records.length ? state.records.map((record) => <tr key={record.id}><td className="mono">R{String(record.id).padStart(2, '0')}</td><td>{record.proposed}</td><td className="accepted-text">{record.accepted}</td><td className={record.rejected ? 'rejected-text' : ''}>{record.rejected}</td><td>{record.rolledBack}</td><td><strong>{record.committed}</strong></td><td>{record.activePages}</td><td>{formatBytes(record.cacheBytes)}</td><td>{formatBytes(record.logicalBytes)}</td><td>{record.elapsedMs.toFixed(2)} ms</td></tr>) : <tr><td colSpan={10} className="empty-cell">暂无轮次记录</td></tr>}</tbody></table></div><div className="record-footer"><span>已完成 {state.records.length} 轮</span><span>累计接受 {metrics.accepted}</span><span>累计拒绝 {metrics.rejected}</span><span>净提交 {metrics.tokens} tokens</span></div></section>}

        {view === 'compare' && <section className="module-view panel">
          <div className="module-title compare-title"><div><div className="panel-kicker">THROUGHPUT / MEMORY</div><h2>草稿长度 × 缓存配置对比</h2><p>统一 20 轮确定性负载，比较吞吐、物理 / 逻辑占用，并对照旧的统一页（{PAGE_BYTES} B/页）估算误差。</p></div><label className="compare-control">草稿长度<select value={comparisonLength} onChange={(event) => setComparisonLength(Number(event.target.value))}>{DRAFT_LENGTHS.map((length) => <option key={length} value={length}>{length} tokens</option>)}</select></label></div>
          <div className="compare-grid preset-compare-grid">
            {comparisonData.map(({ preset, selected }) => {
              const overstatement = selected.totals.uniformEstimateBytes - selected.totals.physicalBytes
              return <article className={'compare-card preset-card ' + (state.preset.id === preset.id ? 'selected' : '')} key={preset.id}>
                <div className="compare-card-head"><strong>{preset.label}</strong>{state.preset.id === preset.id && <span>当前</span>}</div>
                <p className="preset-card-desc">{preset.description}</p>
                <div className="compare-stat"><span>平均吞吐（draft {selected.draftLength}）</span><strong>{selected.throughput.toFixed(1)} <small>tok/s</small></strong></div>
                <div className="bar-track"><span style={{ width: Math.max(4, selected.throughput / Math.max(...comparisonData.map((item) => item.selected.throughput)) * 100) + '%' }} /></div>
                <div className="compare-details">
                  <span>净提交<strong>{selected.tokens} tokens</strong></span>
                  <span>峰值物理缓存<strong>{formatBytes(selected.peakPhysicalBytes)}</strong></span>
                  <span>峰值逻辑缓存<strong>{formatBytes(selected.peakLogicalBytes)}</strong></span>
                  <span>共享节省<strong>{formatBytes(selected.totals.sharedSavedBytes)}</strong></span>
                  <span className={overstatement > 0 ? 'overstate-row' : ''}>统一 {PAGE_BYTES} B 估算<strong>{formatBytes(selected.totals.uniformEstimateBytes)}</strong></span>
                  {overstatement > 0 && <span className="overstate-row">估算虚高<strong>+{formatBytes(overstatement)}</strong></span>}
                </div>
              </article>
            })}
          </div>
          <div className="throughput-matrix">
            <div className="panel-kicker">吞吐矩阵（tok/s，20 轮）</div>
            <table>
              <thead><tr><th>配置</th>{DRAFT_LENGTHS.map((length) => <th key={length}>draft {length}</th>)}</tr></thead>
              <tbody>{comparisonData.map(({ preset, rowsPerLength }) => <tr key={preset.id}><td><strong>{preset.label}</strong></td>{rowsPerLength.map((item) => <td key={item.draftLength} className="mono">{item.throughput.toFixed(0)}</td>)}</tr>)}</tbody>
            </table>
          </div>
          <div className="compare-footnote">浏览器计时仅用于本地相对对照，不代表真实 GPU 吞吐；物理字节按每层实际页大小与页字节计算并对形状相容前缀去重。</div>
        </section>}
      </main>
      <footer className="app-footer"><span><i className="footer-mark" />DECODE LAB <span className="footer-sep">/</span> 逐层分页模拟数据</span><span>{state.preset.label} <span className="footer-sep">·</span> {state.records.length} rounds <span className="footer-sep">·</span> 物理 {formatBytes(totals.physicalBytes)}</span></footer>
    </div>
  )
}
