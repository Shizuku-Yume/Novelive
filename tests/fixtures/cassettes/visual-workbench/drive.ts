import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import type { ConfigStore } from '../../../../packages/creator/src/config'
import {
	importFileProject,
	readImportWizard,
	reviseTxtProject,
} from '../../../../packages/creator/src/import/wizard'
import { Project } from '../../../../packages/creator/src/project'
import { createProduction } from '../../../../packages/creator/src/project/production'
import { workbenchEpub, workbenchTitle } from '../../source/visual-workbench'

/**
 * 工作台旅程的驱动序列（author 录制与 verify 严格回放共用同一份——
 * 两份脚本只差注入的 fetch：录制面是「m1b-art 复用 + record 落带」，
 * 回放面是对合并磁带的 strict 复读）。序列镜像 tests/e2e/visual-workbench.spec.ts
 * 主测试的交互顺序：定稿画风 → 参考图操作 → 在这张基础上改 → 恢复旧版 →
 * 定稿 Ada → 重开 → 重新定稿 → 定稿 Bob（触发开工）→ 第一章跑到
 * confirm-first；然后旅程二（同一本书、不选插图）跑到纯文字兜底 +
 * 画风样张批落定。
 */
export async function driveWorkbenchJourneys(options: {
	root: string
	config: ConfigStore
	fetch: typeof globalThis.fetch
	log?: (message: string) => void
}) {
	const { root, config, fetch } = options
	const log = options.log ?? (() => {})
	function delay(ms: number) {
		const { promise, resolve } = Promise.withResolvers<void>()
		setTimeout(resolve, ms)
		return promise
	}
	const sourcePath = join(root, 'workbench.epub')
	await writeFile(sourcePath, await workbenchEpub())

	// 旅程一（主旅程，镜像 e2e 主测试）：EPUB 导入走维护者的真实路径；
	// 视觉想法步把两张插图都选上（裁切进人物参考、彩色图进画风来源判定）。
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: workbenchTitle,
		references: [],
	})
	assert.equal(imported.status, 'ready')
	if (imported.status !== 'ready')
		throw new Error('EPUB fixture did not import')
	const { workId, projectDir } = imported
	// 插图入选走维护者的真实核对路径（import.revise）：UI 里创作者在
	// 「插图与参考」步勾两张插图点开始制作，界面调 import.revise——
	// revise 把入选插图复制进 source/references/ 并把 references 列表
	// 写进 import-report。直接改 report 的 selectedIllustrations 会漏掉
	// 这两条副作用，准备的综合/画风来源判定的请求体随之与 e2e 真实
	// 路径不同（磁带键对不上，实测综合键漂移）。布局用后端建议原样
	// （创作者没改划分），选择集 = 全部插图。
	{
		using project = await Project.open(projectDir)
		const wizard = await readImportWizard(project)
		if (wizard.status !== 'ready') throw new Error('wizard view not ready')
		const result = await reviseTxtProject(
			projectDir,
			wizard.layout,
			(wizard.illustrations ?? []).map(({ id }) => id),
		)
		if (result.status === 'error')
			throw new Error(`revise failed: ${JSON.stringify(result)}`)
	}

	const production = createProduction(
		root,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	try {
		await production.remember(workId, projectDir)
		const session = await production.get(workId)
		await session.start()
		// 准备落定：autoFinalize 保持缺省（关），候选不画、卡停草稿——
		// 工作台的全部交互由作者按 e2e 主测试的确切顺序串行驱动。
		const deadline = Date.now() + 420_000
		for (;;) {
			const snapshot = session.snapshot()
			if (snapshot.preparation?.status === 'failed')
				throw new Error(
					`Preparation failed while authoring: ${JSON.stringify(snapshot.preparation.error)}`,
				)
			if (snapshot.preparation?.status === 'done') break
			if (Date.now() > deadline)
				throw new Error(
					`Preparation did not finish while authoring: ${JSON.stringify(snapshot.preparation)}`,
				)
			await delay(200)
		}
		let visual = session.snapshot().visual
		for (let waited = 0; !visual && waited < 10_000; waited += 200) {
			await delay(200)
			visual = session.snapshot().visual
		}
		assert.ok(visual, 'Expected the visual workbench')
		const characterCards = visual.cards.filter(
			(card) => card.kind === 'character',
		)
		assert.equal(characterCards.length, 2)
		const [adaCard, bobCard] =
			characterCards[0].cardId < characterCards[1].cardId
				? characterCards
				: [characterCards[1], characterCards[0]]
		assert.equal(adaCard.cardId, 'new-character-ada')
		assert.equal(bobCard.cardId, 'new-character-bob')
		// 画风来源第 2 档：彩色双人插图入选 → illustration。
		assert.equal(visual.style.sourceKind, 'illustration')

		// ---- e2e 主测试顺序 1：定稿画风卡 ----
		// 副作用：主视觉开画 + 造型候选首批补画（两套造型各一批）；
		// finalizeCardWithEffects 在批次落定后才返回，所以命令返回时
		// 首批候选已经齐全。
		await session.finalizeCard({ workId, cardId: 'style' })
		const costumeGroup = (cardId: string) => {
			const current = session.snapshot().visual
			return current?.groups.find((group) => group.cardId === cardId)
		}
		for (let waited = 0; waited < 300_000; waited += 300) {
			const ada = costumeGroup(adaCard.cardId)
			const bob = costumeGroup(bobCard.cardId)
			if (
				ada?.versions.length &&
				bob?.versions.length &&
				!ada.drawing &&
				!bob.drawing
			)
				break
			if (waited >= 300_000 - 300)
				throw new Error('Costume candidates never landed in the workbench')
			await delay(300)
		}
		const adaGroup = costumeGroup(adaCard.cardId)
		assert.ok(adaGroup?.versions.length, 'Expected the ada costume batch')
		// 插图裁切进造型候选车道：首批第 1 张是 costume-epub 编辑
		// （source 'epub'）——e2e 据此能断 EPUB 来源候选。
		assert.equal(
			adaGroup.versions[0].candidates[0]?.source,
			'epub',
			'Expected the EPUB-derived candidate first in the batch',
		)
		const bobGroup = costumeGroup(bobCard.cardId)
		assert.ok(bobGroup?.versions.length, 'Expected the bob costume batch')

		// ---- 2：参考图操作（换一张/删除/上传）——生产命令本身不触发任何
		// 模型请求，但作者照 e2e 顺序走一遍，任何隐形的提示词输入变化
		// （references 进外形/出图提示词）都会在这里当场暴露成磁带脱漏，
		// 而不是在 e2e 半路上炸开。 ----
		const cropsList = await session.listCharacterCrops({ workId })
		const bobFullCrop = cropsList.crops.find(
			(crop) => crop.characterId === bobCard.cardId && crop.slot === 'full',
		)
		if (bobFullCrop)
			await session.setCharacterReference({
				workId,
				characterId: adaCard.cardId,
				slot: 'full',
				cropId: bobFullCrop.cropId,
			})
		await session.removeCharacterReference({
			workId,
			characterId: adaCard.cardId,
			slot: 'full',
		})
		// 上传参考图：上传的落盘路径是 upload-<randomUUID 前 12 位>——
		// 不是 normalizeIds 认得的虚线 UUID 形状，随机路径经 bible 泄进
		// 演出请求体，留着它开工会让演出键每次录制都漂移（实测钉死：
		// 两次录制仅演出一键不同，diff 即上传路径）。上传本身不产生
		// 模型请求、不进造型出图提示词（生成请求不嵌 bible 路径），
		// 所以紧跟着卸掉：引用车道所有命令都被真实驱动，bible 在开工
		// 一刻不含随机路径，磁带字节复现。e2e 不需要跟着卸——它的
		// 演出请求落脱漏日志即可，开工证据（producing）远在演出之前。----
		const uploadPng = join(root, 'upload-ref.png')
		await sharp({
			create: { width: 64, height: 96, channels: 3, background: '#777799' },
		})
			.png()
			.toFile(uploadPng)
		await session.uploadCharacterReference({
			workId,
			characterId: adaCard.cardId,
			slot: 'full',
			path: uploadPng,
		})
		await session.removeCharacterReference({
			workId,
			characterId: adaCard.cardId,
			slot: 'full',
		})

		// ---- 3：「在这张基础上改」重画 Ada 的造型候选（e2e 重画测试回放
		// 的正是这一批）：baseVersion 1、baseCandidateIndex 1、count 2。
		// 批次在后台出图，命令先返快照——等新版本落定再走下一步。
		// 注：合成图像应答是确定字节（同尺寸同透明标记即同图），首批几张
		// 候选的图像字节相同——以任何一张为基底的重画键相同，位置钳制
		// 覆盖界面侧无论挑哪张做基底。 ----
		const baseVersion = adaGroup.versions[adaGroup.versions.length - 1].version
		await session.redrawCandidates({
			workId,
			cardId: adaCard.cardId,
			costumeId: adaGroup.costumeId,
			baseVersion,
			baseCandidateIndex: 1,
			note: '在这张基础上改：保留构图，微调光影。',
			count: 2,
		})
		for (let waited = 0; waited < 300_000; waited += 300) {
			const group = costumeGroup(adaCard.cardId)
			if (
				group &&
				group.versions.length > adaGroup.versions.length &&
				!group.drawing
			)
				break
			if (waited >= 300_000 - 300)
				throw new Error('Redraw candidates never landed in the workbench')
			await delay(300)
		}

		// ---- 4：恢复第一版（无模型调用，纯安装 + current 指针回移）----
		await session.restoreVersion({
			workId,
			cardId: adaCard.cardId,
			costumeId: adaGroup.costumeId,
			version: 1,
			candidateIndex: 2,
		})

		// ---- 5：定稿 Ada → 重开 → 重新定稿（幂等路径），都不触发开工 ----
		await session.finalizeCard({ workId, cardId: adaCard.cardId })
		assert.equal(
			session.snapshot().visual?.gates.firstChapterReady,
			false,
			'firstChapterReady must stay false with Bob still draft',
		)
		await session.reopenCard({ workId, cardId: adaCard.cardId })
		await session.finalizeCard({ workId, cardId: adaCard.cardId })

		// ---- 6：定稿 Bob——firstChapterReady 由 false 翻 true，章节行在
		// 这一刻提交，第一章自动开工（确认只是界面提示，不是闸门）。 ----
		await session.finalizeCard({ workId, cardId: bobCard.cardId })
		assert.equal(
			session.snapshot().visual?.gates.firstChapterReady,
			true,
			'expected firstChapterReady after both first-chapter cards final',
		)

		// ---- 7：第一章制作跑到 confirm-first——开工证据的最远干净点：
		// 写/审/演出/出图全部落定、作品停在确认点 2，没有半截在飞请求。
		// 录制面与回放面同一深度：上传引用在开工前已卸除（见上），bible
		// 不含随机路径，回放流逐键中磁带、语义收敛与录制流一致（实测
		// 严格回放 18 秒跑完 confirm-first）。 ----
		for (let waited = 0; waited < 300_000; waited += 300) {
			const probe = session.snapshot()
			if (probe.phase === 'confirm-first') break
			if (waited % 3000 < 300)
				log(
					`chapter poll ${probe.phase} ${JSON.stringify(probe.chapters?.map((c) => [c.chapterId, c.status]))}`,
				)
			await delay(300)
			if (waited >= 300_000 - 300)
				throw new Error(
					`Chapter one did not reach confirm-first: ${JSON.stringify(probe.phase)} ${JSON.stringify(probe.chapters)}`,
				)
		}
		assert.equal(session.snapshot().phase, 'confirm-first')

		// ---- 旅程二（e2e 第三个测试）：同一本书再导入一次，但视觉想法步
		// 不选任何插图——纯文字兜底画风（sourceKind 'none'）+ 画风样张批。
		// 准备文本请求与旅程一逐字节一致（同一本书，键经 normalizeIds
		// 归一），只有样张出图是这段旅程独有的新行。 ----
		const secondPath = join(root, 'workbench-text-only.epub')
		await writeFile(secondPath, await workbenchEpub())
		const secondFolder = join(root, 'second')
		await mkdir(secondFolder, { recursive: true })
		const secondImport = await importFileProject({
			sourcePath: secondPath,
			folder: secondFolder,
			title: workbenchTitle,
			references: [],
		})
		assert.equal(secondImport.status, 'ready')
		if (secondImport.status !== 'ready')
			throw new Error('second EPUB fixture did not import')
		await production.remember(secondImport.workId, secondImport.projectDir)
		const secondSession = await production.get(secondImport.workId)
		await secondSession.start()
		for (;;) {
			const snapshot = secondSession.snapshot()
			if (snapshot.preparation?.status === 'failed')
				throw new Error(
					`Text-only preparation failed while authoring: ${JSON.stringify(snapshot.preparation.error)}`,
				)
			if (snapshot.preparation?.status === 'done') break
			if (Date.now() > deadline)
				throw new Error('Text-only preparation did not finish while authoring')
			await delay(200)
		}
		// 等画风样张批落定（纯文字兜底作品的准备阶段异步起批，数量 =
		// 第一章主要角色数，上界 4——本书 2 张）。
		for (let waited = 0; waited < 300_000; waited += 300) {
			const current = secondSession.snapshot().visual
			const samples = current?.groups.find(
				(group) => group.cardId === 'style' && group.costumeId === 'sample',
			)
			if (samples?.versions.length && !samples.drawing) break
			if (waited >= 300_000 - 300)
				throw new Error(
					`Style samples never landed: ${JSON.stringify(current?.groups)}`,
				)
			await delay(300)
		}
		const secondVisual = secondSession.snapshot().visual
		assert.ok(secondVisual, 'Expected the text-only workbench')
		assert.equal(secondVisual.style.sourceKind, 'none')
		assert.equal(secondVisual.style.noReferenceImage, true)
	} finally {
		await production.close()
	}
}
