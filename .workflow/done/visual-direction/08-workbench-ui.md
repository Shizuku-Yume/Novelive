# 08: 视觉设定工作台界面（取代确认点 1 页面）

**Effort:** visual-direction
**Blocked by:** 06, 07
**Covers:** W2
**Files:** packages/ui/src/pages/visual/（新，取代 pages/confirm/ConfirmVisualPage.tsx）, 路由 `/work/:id/visual`, packages/ui/src/locales/*, tests/e2e/visual-workbench.spec.ts（新）, 受影响的 e2e（m1b-creation-ui、m1b-gate、polish-journey 等走确认点 1 的部分）, tests/unit/ui-confirm-visual-errors.test.ts, docs/ux.md
**Read first:** spec「视觉设定工作台」「界面」；`.workflow/research/visual-direction-ui.md`；`DESIGN.md`；06 的快照与命令
**Check:** `pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/visual-workbench.spec.ts tests/e2e/m1b-creation-ui.spec.ts tests/e2e/m1b-gate.spec.ts` → 通过 (on base: 后两个通过；第一个尚不存在)

- [x] 左栏：“画风”固定第一行，下面是第一章出场主要角色；行尾 lucide 图标表示草稿 / 定稿 / 生成中 / 失败；栏底“自动定稿”开关（与作品设置同一个值）。中区一次一张卡；Agent 面板打开时中区让位不被遮挡。
- [x] 画风卡：来源与自动选择理由；画风库来源时描述只读可加本作补充；仅文字时提示“没有参考图，画风会偏 AI 默认”并提供去画风库新建与“画几张画风样张”（05 的接口）。
- [x] 角色卡：全身和脸部参考（换一张可选其他角色的裁图、删除、上传）；外形卡字段标明来自插图还是原文；人物标签可改；造型候选“在这张基础上改”、版本历史与恢复。画风未定稿时造型区给出空态和“去定稿画风”。
- [x] 定稿；触发开工的那次定稿弹确认；改回草稿说明会让多少图过期。卡头可以把这张卡带进 Agent 面板。
- [x] 删掉旧确认页及其不再使用的代码；迁移受影响的 e2e，不删测试。
- [x] 截图（深色、浅色，1440×900、1920×1080，Agent 面板开/关）存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task08/`，交 design-advisor 复核并修掉 blocking/major；4 种语言齐全；更新 `docs/ux.md` 确认点 1 一节。
- [x] wire 工作台快照与命令 from 06。

## Notes

### Revision (task 08) — 2026-12-06（s6-reference-commands）

任务 08 的角色卡「全身 / 脸部参考：换一张、删除、上传」需要创作端命令，06 契约未覆盖（`bible.patch` 不管 references，crop 索引不暴露给界面）。经确认为任务 08 的加接线补充，新增四条命令（`packages/creator/src/contract/production.ts`，session/runtime 同路径接线）：

- `production.listCharacterCrops` 输入 `{workId, characterId?}` → `{crops: [{cropId, characterId, characterName, slot: 'full'|'face', illustrationId, illustrationLabel, multiPerson, cachePath}]}`；characterId 缺省列全部角色（多人插图拆错的修正入口）；cachePath 与候选快照同一内容寻址缓存副本语义。
- `production.setCharacterReference` 输入 `{workId, characterId, slot, cropId}` → `{references: [...]}`（bible 条目同一形状，界面免重读）。
- `production.removeCharacterReference` 输入 `{workId, characterId, slot}` → 同上。
- `production.uploadCharacterReference` 输入 `{workId, characterId, slot, path}` → 同上；sharp 校验图片并归一化进 `source/references/`。

门禁：已定稿的角色卡报 `invalid_config`「已定稿，先改回草稿」；写入走 03 同一条角色文件路径并发 `bible.changed`（reason 'patch'）。

补充（同轮，s3-character-card 实机对接发现的两个契约空缺，已落地）：references 输出（三条命令 + `bible.get` 的 characters/locations/styles）的 `path` 出网前统一投影为内容寻址缓存副本路径（`production/<sha256>.<ext>`，与候选快照 e2e 修复轮 §6 同一语义）——工程内路径是持久真相但永不出网，UI `resourceUrl()` 直用；文件缺失时保留原路径透出。每项 references 另带派生的结构化 `slot?: 'full' | 'face'`（wire 投影层按 description 前缀判定，不落库）——UI 槽位判定不匹配中文前缀、不靠位置（删除全身后脸部前移，位置契约不成立）。

同轮追加（creator side）：`bible.patch` 的 characters 可编辑字段扩展 `figure.gender` / `figure.age`（枚举校验，空串清除）与 `appearance.keyColors.hair/eyes/clothing`（要求外貌描述在、三键齐全）——角色卡的人物标签编辑走直接编辑而非 Agent 提议。

### Revision (task 08 修复轮) — 2026-12-06（f1-character-gaps）

外形卡逐字段来源（spec「外形卡字段标明来自插图还是原文」）的诚实实现：

- schema：`character.appearance.sources` 增为可选的逐字段 `'illustration' | 'text'` 映射（`description` / `hair` / `eyes` / `clothing`；`packages/format/src/model/bible.ts`），bible 条目持久形状。
- 写作端（`synthesis/entity-card/card-patch.ts`）：按这张卡有没有裁图输入（`cropRun`）整体兜底——裁图卡全部字段标 `'illustration'`（crop-rules：看得见的细节以插图为准），纯文字卡全部标 `'text'`。**逐字段更细的真相（哪个颜色插图没体现、保留了原文）只有模型知道，但让模型逐字段声明需要改 `cardOutputSchema`——该 schema 原样进请求的工具 parameters，任何改动都失效全部 entity-card 磁带（m1a-synthesis、visual-workbench 等，需付费重录）。本修复试加过 `visual.sources` 字段并立即验证到全部 12 个合成磁带用例脱漏，遂回退：卡片级兜底是与修复前 UI 判定等价的诚实粒度，但从今起落库随行（bible.patch 的创作者编辑能逐字段翻 'text'，见下）；模型逐字段声明留作下一轮磁带重录时的契约扩展。**
- `bible.patch`：创作者亲手改写 `appearance.description` / `appearance.keyColors.*` 时该字段来源翻成 `'text'`（不再是插图的原文）；sources 存在才更新，没有来源记录的旧工程不凭空补粗粒度假数据。
- UI（`CharacterAppearance.tsx`）：逐字段读 `appearance.sources`，缺记录的旧工程按卡片级事实（有没有人物裁图）判定——与修复前行为一致。
- ⓘ 原文对照：当前管线不记录被覆盖的原文内容本身（逐字段原文需要模型额外输出 `original`，同样牵动磁带重录），故 ⓘ 提示源数据不存在、UI 不展示——修复范围内只落实诚实的逐字段来源图标。

逐组停止（造型区「停止」）：`production.stop` 输入扩为 union——缺省 `{workId}` 全作品立即停止（语义不变），或 `{workId, cardId, costumeId}` 成对只中止该组重画批次（`abortWorkbenchJobs` 加 `groupKey` 作用域，不动队列/准备/其他出图任务）。只给一个键被 schema 层拒掉（registry 输入校验 `invalid_config`）。`CostumeSection` 的停止按钮改成成对调用。

### Revision (task 08 评审修复轮) — 2026-12-07（f3-review-fixes-a）

独立评审（reviewer）发现的四条缺口与修复，全部是已落地的既成事实：

1. **「改回草稿说明会让多少图过期」闭环**（B1）。`reopenCard`（`project/visual-workbench/index.ts`） now truly 把范围内已画好的素材按 staleness 同一语义翻 'stale'，操作面是 asset 表行（过期/保留/重画的消费面——StaleAssets、usage.list、keepStaleAsset——全部以 asset 表为准）：
   - 角色卡：键落在 `<角色 id>/` 前缀下的 drawn 行（三段键 `<角色>/<造型>/<表情>`；两段键的地点不动）+ depicts 记录里画了该角色的 CG（条目为角色本身或其造型钉 `<角色>/<造型>`）。
   - 画风卡：按连锁的全部角色卡并集适用同一规则（含本来就是草稿的角色卡——它们的素材同样是这个画风画的）。
   - 计数在重开确认前经快照透出：`visual.cards[].staleCount`（opt int，契约 production.ts），快照装配时现查 asset 表，与 reopenCard 实际翻的行同一查询。0/缺省时确认对话框走无计数文案（「改回草稿后可以重新调整这张卡；尚未开工的图会重新等待」）。UI 侧 CardHeader 直接从 `card.staleCount` 读数传入 ReopenWarning，原来从未接线的 `staleCount` prop 已删。
   - 边界如实：章节行尚未提交（开工前重开）时 asset 表没有行，计数为 0；定稿时安装进登记表的 neutral 基准不是章节素材（它是候选版本历史的生效指针，由恢复/重画机制覆盖），不算「已用它画好的图」。
2. **画风样张的两处修复**（M2）：(a) `prepareRedraw` 的 `visual_style_not_final` 门禁豁免 `cardId === 'style'`——兜底样张组的全部意义就是画风未定稿时的画风探索，对它适用门禁会让无参考作品唯一的画风迭代入口必然报错（这偏离契约 §3 的字面规则，按评审要求在此修订记录）。(b) 新命令 `production.drawStyleSamples`（输入 `{workId, count?}`，输出快照）——纯文字兜底作品的样张批次按需入口：准备批次失败或作品在视觉工作台落地前已完成准备时，创作者在工作台手动补一批；已有真实参考图或画风已定稿报 invalid_config，批次在飞时幂等。UI「画几张画风样张」按钮在样张组不存在/失败时真正触发该命令（busy/disabled 跟随命令与组 drawing 状态），组已存在时退化为滚动锚。
3. **本作补充结构化**（M3）：`styleSchema` 增加可选 `supplement`（`packages/format/model/bible.ts`，open object 旧工程照常读；docs/work-format.md、docs/visuals.md 2.4 已记）；`bible.patch` 的 styles 白名单加 `supplement`（空串清除）；出图拼装经 `styleDescriptionText`（`pipeline/art/drawing.ts`）把补充接在 description 之后作为画风描述段（2.4 固定顺序不变），draw.ts / visual-workbench.ts / style-samples.ts 的全部 Drawing 构造点统一走它；UI StyleCard 直读直写结构化字段、库画风描述只读展示（绑定时的快照副本，与出图同一段），前缀拆分拼合全部删除。旧工程已拼进 description 的补充不迁移、不猜测，按原样读出。
4. **自动定稿开关的作品级设置路径**（m2）：新命令 `work.getSettings`（输入 `{workId}`，输出 `{revision, settings}`）直读 work.json——视觉待定稿期间第一章行/文件尚未提交，借道 `editor.snapshot` 的读取必抛 ENOENT，开关恰在那时最需要可用；revision 与 editor.snapshot 的 settingsRevision 同一内容哈希，直接喂 `work.saveSettings`。`useAutoFinalize` 改走该命令（不再要 chapterId），`VisualPage` 调用点同步。

### Revision (task 08 返工第 1 轮) — 2026-12-07

门禁复核（gate-audit-design/visual/w2）与 rework-round-1-feedback 开出的条目逐项修复，UI 为主、创作端只做最小必要接线：

- **D-02 浅色输入隐形**：`Form.module.css` 输入边框换 `--hairline-strong`，亮色主题补 `--surface-sunken` 底（暗色沿用白玻璃层），与 design audit 药方一致；bible/settings 等白卡页面同向受益。
- **D-03 候选选择可供性**：未选中候选图右上恒显细线空圈（与选中对勾同位同尺寸）；网格下恒显状态行「点一张选用 · 不选时定稿将采用方案 1」/「已选用方案 N · 点其他方案可以改选」——与 `installCostumeCandidate` 首次安装退回最新版第一张的事实一致；radio 语义结构不动。
- **D-04 页头让位**：`.page[data-agent-open="true"] .header` 与中区同一 calc 让位（420px + space-6），页头不再被 Agent 面板遮挡；e2e 有断言。
- **D-05 参考图大图 + 预览**：`.refThumb` 72×96 cover 升横排 160px 高 contain（容器 ≥1100px 升 200px），点击开与样张组同款预览 Modal。
- **D-07 时间戳 locale**：版本历史抽屉时间戳传 `i18n.language` + `dateStyle/timeStyle`，zh-CN 出「2025年12月6日 13:46」式无歧义格式。
- **D-09 来源图标 tooltip**：外形卡逐字段来源图标（编辑/只读两处共 4 个）全部包 `<Tooltip>`。
- **D-11 空槽虚线 + 操作权重**：空槽虚线升 `1.5px dashed var(--color-outline)`；「用这张」升 `.actionPrimary`。
- **V-02/V-04 caption 措辞与槽位识别**：参考描述写入格式改「插图 N · 全身参考」/「创作者上传 · 脸部参考」式识别信息前置（session.ts 写入端三处 + references.ts 换一张/上传），caption 直出 description；`slotOf` 兼容旧格式「全身参考（…）」持久条目不迁移（锚定后缀匹配，非子串）；caption 宽度约束沿用前轮。
- **W2-04 UI 空组重试**（+ 最小创作端接线）：造型候选组全失败/为空时 CostumeSection 渲染告警 notice + 「重新画这套造型的候选」按钮（drawing 中/readonly 隐藏，failed 计数透出）；创作端 `prepareRedraw` 容忍空组（空组时 note 缺省给默认文案、baseVersion/baseCandidateIndex 在首批下忽略），`redrawCostumeBatch` baseCachePath 改可选（无基底时去 identity 参考，风格参考链路与首批同一 selectStyleReferences），契约 note 放宽为 `str()`——非空组门禁零放松：组有版本时空 note / 未知基底仍 `invalid_config`（visual-workbench-state 新测试逐条钉死）。
- **W2-06 UI 实名**：rail 行与「全部定稿」弹窗优先 `card.characterName`（任务 06 已在 HEAD 投影），「角色 N」占位永不出现；m4-gate spec 注释同步勘误（草稿期即可按真名，但合成设定集名字按内容漂移不宜当定位锚，沿用枚举手法）。
- **磁带重录（合成、零真实供应商调用）**：visual-workbench、polish-journey、m4-gate/epub-screening 三盘——描述措辞变化改变 staging 请求体字节 → 磁带键偏移（visual-workbench 唯一换键行即唯一 submit_staging 行、polish-journey 换键 2 行即其 2 个 staging 行，同键行除 recordedAt 外逐字节不变）；epub-screening 是评审 blocking B-1 发现的漏网之盘（e2e 真跑定稿开工后的第一章演出）。creation-ui 投影夹具的描述同步新格式。
- **i18n**：5 个新键 + 「放大预览」在四 locale 齐全（zh-CN/en/ja/zh-TW 互无 missing/extra），无硬编码中文。
- **新测试**：`tests/unit/ui-costume-empty-retry.test.ts`（5 例：渲染/计数透出/点击负载/readonly/drawing）；visual-workbench-state 新增 prepareRedraw 空组测试（含非空组门禁恢复断言）；polish-journey drain 语义如实调整（角色名出现不再是批次代理，costume-block drain 注释写明空组 testid 先出现的陷阱，candidate-1-1 drain 兜住真正落库）。无删除/跳过/弱化既有测试——被换断言全是描述格式更新的对等替换。

## Progress

Base commit: 9ec18ae23eb640bad54be58fa244abf2179a168d

Check after:
- 合并前终验（task 08 树，2026-12-07，worker f6-final-e2e）：`pnpm typecheck` / `pnpm lint` / `pnpm build` exit 0；任务 Check（visual-workbench + m1b-creation-ui + m1b-gate）9 passed (43.4s) exit 0；`NL_REPLAY=strict pnpm check` 191/191 文件、2408 passed / 2 skipped exit 0。证据：`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task08/e2e-final/SUMMARY.md`（含全套 e2e 的负载型抖动隔离复核表）与同目录 `17-check-specs-final.log`、`27-check-final2.log` 及全部 `.exit`。
- 合并 integration（task 09）后落地复核（2026-12-07，worker landing，.workflow/evidence/visual-direction/task08/landing/ 日志）：合并解冲突修了两处真语义——(1) 队列「准备 done」停放可见性以放行门为界（闸门已开即退场，与 visualPending 同一 firstChapterReadyAt 边界，契约注释同义）；(2) 两个 spec 里三处旧确认页习惯的误植（草稿期 rail 行按角色名匹配、中区单卡导航、候选图计数范围、受控 radio 改选手法）。m4-gate/epub-screening 磁带在合并后的树上重录（零真实付费调用）。终态：
  - `pnpm typecheck` exit 0、`pnpm lint` exit 0（typecheck.log / lint2.log）。
  - `NL_REPLAY=strict pnpm check`：run1/run2/run3 均只剩 `m1b-offline-dry-run concurrent-sunburst` 一列失败（2415 passed）；该例合并前树上同样整文件跑败（同一断言逐字——实证非回归）、`-t` 单跑与合并后整文件重跑 31/31 全绿（sunburst-premerge-full.log / sunburst-merged-full2.log），是 f6 记录在案的文件内并发时序抖动。终跑 **exit 0**：191/191 文件、2416 passed / 2 skipped（check-final.log / .exit，机器负载 0.88 单次跑通，sunburst 在内全绿）。
  - 任务 Check 三 spec 合并后重跑：9 passed (51.2s) exit 0（e2e-check-specs.log / .exit）。
  - 合并波及的 spec（m4-gate、m5-a11y、m5-delivery、polish-journey、prototype-parity、m4-epub-screening）修复后重跑全绿：polish-journey 全文件过、m4-gate EPUB 用例过（e2e-fixed-rerun.log、e2e-epub-fixed4.log）；终跑汇总 **27 passed exit 0**（任务 Check 三 spec + 全部波及 spec 一次跑通，e2e-final-all.log / .exit）。两份证据已复制进 evidence/visual-direction/task08/e2e-final/。
- 截图证据：`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task08/shots/index.md`（45 张：深色/浅色 × 1440×900/1920×1080 × Agent 面板开/关，逐张程序化布局核查——卡不被面板遮挡、无横向溢出、无原生滚动条、rail 行全部可见）。
- design-advisor 复核（R2，2026-12-07，.workflow/evidence/visual-direction/task08/design-advisor/review.md）：**复核无 blocking/major**——R1 的 M1（定稿卡锁定态）、M2（参考图 caption 截断/对齐）、M3（窄宽度候选格按钮竖排）与 m1/m2/m4 全部修复确认。剩余 minor 如实记录为已知遗留：
  - n1：本作补充 textarea 草稿态缺可见字段标签，与只读画风描述盒子视觉几乎同形（StyleCard）。
  - n2：窄宽度下纯文字告警 banner 文字被按钮挤压成竖条、断词别扭。
  - n3：空槽位「没有参考图」与槽外 caption「还没有参考图」语义重复、措辞不一致。
  - n4：1920 宽屏参考图仍偏小、卡右半留白大（较 R1 已改善，属优化空间）。
  - n5：页头「去制作页」仍是 underline 文字链接，与玻璃 chrome 语言略不协调。
  - n6：对话框 scrim 使用 backdrop-filter 模糊——全局 Modal 组件问题、非本工作台引入，是否按 DESIGN.md 字面收紧留维护者裁决。

Review: pass (base 9ec18ae2, reviewer reviewer)——两轮：R1 四缺口（B1 stale 计数闭环、M1 visualPending 投影、M2 样张门禁/命令、M3 supplement 结构化 + m1–m3）全部修复并经 R2 逐项复核 FIXED（.workflow/evidence/visual-direction/task08/reviewer/findings-r2.md），设计复核无 blocking/major。

## 返工第 1 轮 — 2026-12-07

Base commit: f516cc08524328a9b8afcb5ad91fcc30c585c1d0

Check after（落地 worker vd08-rework-landing，日志与 .exit 在 .workflow/evidence/visual-direction/task08/landing2/；合并 visual-direction/integration 为 Already up to date——integration HEAD 即 base，磁带无需再验）：

- `pnpm typecheck` exit 0（typecheck.log/.exit；flake 修复后复跑 typecheck-final.log/.exit 同 0）。
- `pnpm lint` exit 0，17 warnings 0 errors（lint.log/.exit；flake 修复后复跑 lint-final.log/.exit 同 0）。
- 任务 Check `pnpm build && headless npx playwright test tests/e2e/visual-workbench.spec.ts tests/e2e/m1b-creation-ui.spec.ts tests/e2e/m1b-gate.spec.ts`：build exit 0（build.log），e2e **9 passed exit 0**（e2e-checkspecs.log/.exit）。
- `NL_REPLAY=strict pnpm check`：**exit 0 一次跑通**，193/193 文件、2445 passed / 2 skipped（check.log/.exit）——m1b-art / agent-workflows / m1b-offline-dry-run concurrent-sunburst 三个已知抖动例本轮未复发，无需隔离重跑。
- 全套 e2e `headless npx playwright test`：run1/run2 各 2 例 m4-window-state 负载型抖动（初映射中间态被 debounce 写盘 + xprop 在负载下失灵导致重复 spawn openbox），修复见 f6942017 与 524b3939 两提交，终跑 **121 passed / 3 skipped / 0 failed exit 0**（e2e-final2.log/.exit）。抖动修复本身：m4-window-state 两个用例在断言持久化文件前先等 live 几何/最大化态落稳再让 debounce 窗口走完（f6942017）；openbox 启动按显示号共享单次启动、xprop 探测失败与真空缺分流（524b3939+cffe5985）——两者皆是 e2e 基建的真实竞态修复，非遮断言。
- 截图证据：`/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task08/shots/`（rw08-* 84 张，深色/浅色 × 1440×900/1920×1080 × Agent 开/关 × 草稿/候选/定稿等状态，shots/index.md 索引含程序化布局核查）。

Review: pass (base f516cc08, reviewer vd08-rework-reviewer)——逐项验收 15/15 已修复（.workflow/evidence/visual-direction/task08/rework-reviewer/findings.md）；唯一 blocking **B-1**（m4-gate/epub-screening 磁带漏重录，strict 回放必脱键）已由 fix worker 重录并验证（.workflow/evidence/visual-direction/task08/rework-fix/rerecord.log、epub-verify.log、epub-after.log）；minor m-1..m-5（biome 特异性警告、e2e 锚点收紧、slotOf 锚定后缀、Form 注释勘误、refThumb 超宽约束）全部修复（.workflow/evidence/visual-direction/task08/rework-fix/、.workflow/evidence/visual-direction/task08/rework-impl/）。
