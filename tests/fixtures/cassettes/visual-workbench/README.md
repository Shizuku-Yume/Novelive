# visual-workbench cassette

视觉设定工作台 e2e（`tests/e2e/visual-workbench.spec.ts`）的合成磁带家族。
覆盖维护者真实路径的端到端模型面：EPUB 导入
（`tests/fixtures/source/visual-workbench.ts` 生成的 «雾港双人舞»——两章，
第一章 Ada 与 Bob 两位主要角色都出场，内嵌双人的人设图 duo.png 与无人物
装饰图 plain.png）、准备（预览/摘要/综合/插图裁切/裁切后二次综合）、
画风来源判定、造型候选首批、「在这张基础上改」重画、版本恢复、定稿/
重开/连锁、触发开工的那次定稿、第一章制作开工后的写/审/演出/出图
（一路跑到 confirm-first），以及纯文字兜底旅程的画风样张批。

## 重新录制

```
NL_REPLAY=strict pnpm exec tsx tests/fixtures/cassettes/visual-workbench/author.ts
```

作者完全合成：每个模型请求都由 fixture responder 应答（无网络、无真实
供应商），图像生成在提示词逐字节一致时复用 m1b-art 磁带（`reuseRecorded`，
实测每次录制中 3 行）否则落一张新的合成渲染。responder 逻辑是
polish-journey 作者的改编：两名角色（实体卡按提示词里的实体 id 分派，
figure 标签 gender/age 随卡下发供 e2e 的人物标签控件断言）、多人插图
拆裁（duo 一张图框出 Ada 0.6 + Bob 0.95，镜像 cropFixtureVerdicts.duo
但 colorMode 报 'color'——彩色插图同时进画风来源判定）。

磁带逐字节复现（除每行的 `recordedAt` 时间戳——polish-journey 同一
约定）：背靠背两次录制 43/43 键全同、响应体全同。这条性质的根基是
上传引用的处理，见下「旅程结构」。

## 严格回放自检

```
pnpm exec tsx tests/fixtures/cassettes/visual-workbench/verify.ts
```

把本磁带与 m1b-art 合并进临时目录（与 e2e 运行时复刻的同一份），用
strict 模式 replay fetch 重跑驱动序列——每个请求都必须中键，脱漏一个
就炸出准确的请求 key。驱动序列与作者完全同一份（`drive.ts` 同一深度，
一路跑到 confirm-first），只差注入的 fetch。调试开关：
`NL_VERIFY_DUMP=/path` 落脱漏请求体、`NL_VERIFY_TRACE=/path` 落按序
请求轨迹。

## 旅程结构（与 e2e 三个测试一一对应）

1. **主旅程**：插图全选导入 → 准备 → 工作台 `finalizeCard('style')`
   （主视觉 + 两套造型首批补画）→ 参考图操作（裁切换一张/删除/上传/
   再卸除——不触发模型请求；**上传随即卸除**是因为产品级落盘路径
   `upload-<randomUUID 前 12 位>` 不是 normalizeIds 认得的虚线 UUID
   形状，随机路径经 bible 泄进演出请求体：实测留着它开工时两次录制
   仅演出一键漂移、diff 即上传路径。上传/引用不进造型出图提示词
   ——生成请求不嵌 bible 路径，否则重画键早就漂了——所以卸除后
   bible 在开工一刻无随机路径，磁带字节复现，e2e 也不需要跟着卸：
   它的演出请求就算脱漏也只进 NL_REPLAY_MISSING_LOG，开工证据
   （producing）远在演出之前就绪）→ `redrawCandidates`（baseVersion 1、
   baseCandidateIndex 1、note「在这张基础上改：保留构图，微调光影。」
   count 2）→ `restoreVersion` v1 → `finalizeCard(ada)` → `reopenCard`
   → 重新 `finalizeCard(ada)` → `finalizeCard(bob)`（firstChapterReady
   翻 true，第一章自动开工）→ 第一章跑到 confirm-first。
   e2e 的第二个测试（Agent 面板）用同一本书的又一次导入：全部请求
   与主旅程逐字节一致，经 normalizeIds 归一后中同一批行。
2. **纯文字旅程**（e2e 第三测试）：同一本书不选插图导入——裁切车道
   空跑、画风落纯文字兜底（sourceKind 'none' + noReferenceImage）、
   准备阶段异步起画风样张批（2 张 = 第一章主要角色数）。准备的全部
   文本请求与主旅程同键，样张出图（slots/generations/audits）是这段
   旅程独有的行。

## 稳定 id 与路径（e2e 可以依赖）

- 角色 id：综合管线按 slug 规则生成的确定值——`new-character-ada`、
  `new-character-bob`（纯 ascii 名直取 slug）。e2e 不硬编码，枚举
  `visual-rail-item-*` testid 前缀。
- 造型 id 来自 entity card responder：ada → `uniform`，bob → `workwear`；
  figure 标签 ada `{gender:'female',age:'teen'}`、bob `{gender:'male',age:'adult'}`。
- 章节/段布局：v0001、ch0001（p0001-p0005，p0001 是标题段）、
  ch0002（p0001-p0004）；插图 id `illustration-1`（duo）/ `illustration-2`（plain）。
- 裁切落盘：`source/imports/illustrations/crops/` 下按插图与角色分文件，
  索引在同目录 index.json；duo 的两人各一张全身 + 一张脸部
  （ada 置信度 0.6、bob 0.95——e2e 的低置信度/常规两条断言路径都有素材）。
- 候选版本：首批 version 1（candidate 1 是 costume-epub 编辑，source
  'epub'），重画批次是 version 2（source 'redraw'，带 note 与 base 指针）；
  `restoreVersion` 把 current 指针拨回 v1。
- workId 是 randomUUID——磁带经 normalizeIds/rebindIds 归一与重绑，
  e2e 从 URL 现读，不可硬编码。

## 不覆盖（与原因）

- **第二章的制作**：confirm-first 之后未继续（spec：开工证据即可；
  第二章行已提交、状态 waiting，e2e 断言行存在即可）。
- **e2e 行程里上传引用未卸除时的演出请求**：产品级随机路径不进
  normalizeIds，该键本质不可录制——脱漏进 NL_REPLAY_MISSING_LOG
  不炸测试（开工证据远在演出之前）。本磁带里的演出行覆盖的是
  「bible 无随机路径」的干净形状。
- **Agent 面板应答轮**（e2e 第二测试的 chat.send）：chat 服务走独立
  wiring（不进 createProduction），本磁带没有为它录行。e2e 断言的是
  用户消息上屏（乐观回显），不依赖应答落地；strict 脱漏进
  NL_REPLAY_MISSING_LOG 而不炸测试。
- **画风库来源**（sourceKind 'library'）与**继承画风**的续卷路径：
  不属于本 spec 的断言面。
