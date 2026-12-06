# 08: 视觉设定工作台界面（取代确认点 1 页面）

**Effort:** visual-direction
**Blocked by:** 06, 07
**Covers:** W2
**Files:** packages/ui/src/pages/visual/（新，取代 pages/confirm/ConfirmVisualPage.tsx）, 路由 `/work/:id/visual`, packages/ui/src/locales/*, tests/e2e/visual-workbench.spec.ts（新）, 受影响的 e2e（m1b-creation-ui、m1b-gate、polish-journey 等走确认点 1 的部分）, tests/unit/ui-confirm-visual-errors.test.ts, docs/ux.md
**Read first:** spec「视觉设定工作台」「界面」；`.workflow/research/visual-direction-ui.md`；`DESIGN.md`；06 的快照与命令
**Check:** `pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/visual-direction-2026-12-06/headless npx playwright test tests/e2e/visual-workbench.spec.ts tests/e2e/m1b-creation-ui.spec.ts tests/e2e/m1b-gate.spec.ts` → 通过 (on base: 后两个通过；第一个尚不存在)

- [ ] 左栏：“画风”固定第一行，下面是第一章出场主要角色；行尾 lucide 图标表示草稿 / 定稿 / 生成中 / 失败；栏底“自动定稿”开关（与作品设置同一个值）。中区一次一张卡；Agent 面板打开时中区让位不被遮挡。
- [ ] 画风卡：来源与自动选择理由；画风库来源时描述只读可加本作补充；仅文字时提示“没有参考图，画风会偏 AI 默认”并提供去画风库新建与“画几张画风样张”（05 的接口）。
- [ ] 角色卡：全身和脸部参考（换一张可选其他角色的裁图、删除、上传）；外形卡字段标明来自插图还是原文；人物标签可改；造型候选“在这张基础上改”、版本历史与恢复。画风未定稿时造型区给出空态和“去定稿画风”。
- [ ] 定稿；触发开工的那次定稿弹确认；改回草稿说明会让多少图过期。卡头可以把这张卡带进 Agent 面板。
- [ ] 删掉旧确认页及其不再使用的代码；迁移受影响的 e2e，不删测试。
- [ ] 截图（深色、浅色，1440×900、1920×1080，Agent 面板开/关）存 `/home/shizuku/Project/Novelive/.workflow/evidence/visual-direction/task08/`，交 design-advisor 复核并修掉 blocking/major；4 种语言齐全；更新 `docs/ux.md` 确认点 1 一节。
- [ ] wire 工作台快照与命令 from 06。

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
