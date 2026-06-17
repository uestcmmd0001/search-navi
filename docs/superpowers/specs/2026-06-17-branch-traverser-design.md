# Branch Traverser Design

## Goal

抽出一个通用的 `BranchTraverser`，专门负责网页导航菜单的“单个母导航分支”递归遍历。它需要稳定处理 hover / click / focus / popup / inline 展开 / 已存在容器中新变可见节点，并产出足够丰富的中间结果，供现有扁平候选、树构建和入库流程复用。

## Scope

本次改造只处理导航采集，不引入任何站点特例。

包含：
- 当前分支递归
- 祖先链恢复
- 当前层收集
- 下一层递归 / 入队
- 预算控制
- 稳定地址提取
- 扁平候选适配
- 现有树构建和入库兼容

不包含：
- 业务系统定制规则
- 新数据库语义
- LLM 提示词重写
- 新 UI

## Proposed Architecture

### 1. `MenuBranchTraverser`

新增独立模块，专注分支遍历。它接收：
- `page`
- `selectedRoot`
- `baseCandidates`
- `maxDepth`
- `budget`
- `targetRegion`
- 可选的已知分支上下文

它输出一个结构化结果，而不是直接只吐扁平列表。

建议内部对象：
- `BranchTraversalResult`
- `BranchNode`
- `BranchSurface`
- `BranchAddressEvidence`

职责：
- 以一级母导航为起点逐分支递归
- 进入子级前恢复祖先链交互状态
- 在当前分支内收集新可见菜单节点
- 识别 popup / drawer / iframe / inline 展开后出现的新容器
- 用结构身份而不是坐标判断元素
- 做稳定去重，避免 DOM 位移导致重复采集

### 2. `MenuAddressExtractor`

抽离统一地址提取器，供 traverser 和 verifier 复用。

统一识别：
- `href`
- `data-href`
- `data-url`
- `to`
- `data-route`
- `data-path`
- iframe URL
- 点击后 URL 变化
- `window.open`
- `history.pushState`
- `replaceState`
- 节点自身不可点时向内找可点击子元素

它只负责“稳定提证据”，不负责判断菜单层级。

### 3. `NavigationExtractor`

保留现有入口与返回类型，作为 orchestration 层：
- 选 root
- 选 region
- 做基础可见项采集
- 调用 `MenuBranchTraverser`
- 合并扁平候选
- 做最终去重和安全过滤

这样外部调用方尽量不改。

### 4. `UrlVerifier`

继续负责点击验证、动态 URL 变化、popup / iframe / route change 观察。

但它会复用新的地址提取逻辑与中间证据结构，避免和 traverser 重复实现静态地址识别。

## Data Flow

1. `NavigationExtractor.extract()` 选择主导航根。
2. 先采集一级可见候选，形成分支根集合。
3. `MenuBranchTraverser` 以每个分支根为单位递归。
4. 每次进入子级前恢复祖先链 hover / focus / click 状态。
5. 当前层采集到的新节点进入分支结果。
6. 地址提取器为每个节点补充静态地址证据。
7. 最终通过 mapper 转成 `MenuCandidate[]`。
8. `NavigationScanService` 继续走 verifier 与 `SystemStore.upsertMenus()`。

## Identity and Dedupe Rules

为了避免 hover 位移、弹层重排、重复文本导致串分支，元素身份优先基于结构而不是坐标。

优先级：
- 稳定结构路径
- 角色 / 标签 / 层级上下文
- 文本 + 近邻结构
- 受控属性（`aria-controls`, `aria-expanded`, `data-*`）

禁止把坐标变化当成元素身份变化。

去重规则：
- 同一 `navPath` 下按证据强度保留更优项
- expandable 父节点不得继承子节点地址
- popup / portal 容器归属到触发母导航，不归到后续同级项
- 同名母导航只允许进入当前触发分支

## Traversal Strategy

遍历采用“单分支优先”的深度优先策略。

规则：
- 先处理当前母导航分支，再进入下一兄弟分支
- 预算按分支消耗，不做全局抢占式均分
- 递归前必须恢复祖先链状态
- 对 hover / click / focus / popup / inline 展开做统一处理
- 当前层发现的新可见节点，如果属于已存在容器中新变可见内容，也算有效子层

## Tree and Storage Compatibility

`BranchTraverser` 的输出会通过 mapper 回到现有字段：
- `title`
- `navPath`
- `parentPath`
- `level`
- `orderIndex`
- `url`
- `route`
- `iframeUrl`
- `resolvedUrl`
- `rawPayload`

`buildMenuTree()` 和 `SystemStore.upsertMenus()` 保持现有语义，不引入样例专用逻辑。

## Testing Plan

新增或调整测试覆盖：
- 一级展开到二级
- 二级展开到三级
- 已存在容器中新变可见的三级项
- 顶部导航整体位移不应误判
- 同级导航不应互相串分支
- expandable 父节点不应泄漏子节点地址
- 中间结果到扁平候选的映射稳定

## Risks and Mitigations

1. 递归过深或预算失控
   - 通过分支预算和最大深度硬限制控制。

2. popup / portal 归属错误
   - 引入 surface 证据和内容签名，优先归属最近触发分支。

3. 地址证据互相污染
   - 将静态地址提取与动态验证分离，父节点不继承子节点地址。

4. 同级分支串扰
   - 恢复祖先链状态后再进入子分支，并用分支身份锁定当前上下文。

## Implementation Order

1. 抽出稳定地址提取器。
2. 新建 `MenuBranchTraverser`。
3. 让 `NavigationExtractor` 改为调用 traverser。
4. 调整 `UrlVerifier` 复用地址提取器。
5. 补齐测试。
6. 跑 `npm run check` 和 `npm test`。
