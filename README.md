# ADC-006 Spec Decode Lab

推测解码与**逐层分页 KV Cache** 的确定性浏览器模拟器。每轮生成草稿候选，由验证模型逐 token 判定；遇到拒绝时只保留已接受前缀和验证模型替代 token。实验台按层呈现缓存页的活跃 / 空闲 / 共享状态、每层实际页字节，并以固定 20 轮负载对比草稿长度与两种缓存配置。

## Run

```sh
npm install
npm run dev
npm run typecheck
npm run build
npm test
```

浏览器计时是相对演示数据，不代表真实 GPU/模型吞吐或显存占用。验证序列固定以支持重复观察。

## 逐层 KV Cache 记账

旧实现用**统一页容量 + 固定 4 KiB**估算所有层，层长或页大小不同的模型会得到错误总量。当前实现改为：

- 每层 (`LayerConfig`) 独立声明 `pageSize`（每页 token 数）、`pageBytes`（单页字节）与 `maxTokens`（层长上限）。
- 每层只驻留 `min(已提交 token, 层长)` 个 token，**短层不会被虚报成长层缓存**。
- 前缀共享只在**形状键相同**（`${pageSize}t-${pageBytes}b`）的层之间生效；形状不同的层拥有各自独立的页池，绝不跨形状复用。
- 物理总字节 = 所有活跃页字节之和。每页按“最小层 id 引用者”记账一次，因此**各层计入物理的字节之和严格等于总量**，共享页不重复计费。
- `logicalBytes` 按层完整累加（共享页每层各算一次），`physicalBytes = logicalBytes - sharedSavedBytes`。
- 任一层扩容 (`growLayerCapacity`) 只抬高该层上限并回填其此前装不下的前缀，**不改动任何 token 的全局索引，也不触碰其他层的页**。

## 配置

- `heterogeneous`（默认）：L0/L1 为 4 token / 2 KiB 同形状可共享；L2 为 2 token / 1 KiB 短层；L3 为 8 token / 8 KiB 大页层。四层长度与页几何均不同。
- `uniform`（基线对照）：所有层都是 4 token / 4 KiB，复刻旧的统一页记账，此时新物理总量与旧估算一致。

20 轮（约 80 个提交 token）异构配置下的核对结果：物理占用 **122 KiB**，逻辑占用 162 KiB，形状相容前缀共享节省 40 KiB；旧的统一 4 KiB 估算会报 **184 KiB**（虚高 62 KiB）。

## 独立核对脚本

仓库外的 `../verify/` 目录提供不依赖 DOM 的核对脚本（脚本与被测源码分目录存放，通过显式相对路径导入）：

```sh
node --import tsx ../verify/verify-cache.ts       # 逐层合计、总量等式、共享去重、扩容隔离、吞吐矩阵
node --import tsx ../verify/render-contract.ts    # 覆盖 UI 读取的全部数据路径（两种配置 × 4 种草稿长度）
node --import tsx ../verify/saturation-check.ts   # 提交 token 超过最长层上限时的封顶与空 pageId 路径
```

## Modules

- Draft / verifier trace: proposal candidates, token decisions, committed output, and bonus token.
- Per-layer KV cache: per-layer page ownership, shape-scoped prefix sharing, active/reusable pages, and position/reference invariants.
- Accept / reject ledger: round-level proposals, rollback and committed counts with physical/logical occupancy.
- Throughput / space comparison: fixed-round throughput, physical vs logical bytes, and the legacy uniform-estimate error for draft lengths 2, 4, 6, 8 across both presets.
