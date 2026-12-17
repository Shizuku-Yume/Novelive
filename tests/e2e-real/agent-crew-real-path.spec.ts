import { constants } from 'node:fs'
import {
	access,
	mkdir,
	mkdtemp,
	realpath,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises'
import { extname, isAbsolute, join, resolve } from 'node:path'
import type { CommandOutput } from '@novelive/creator/contract'
import { parseScript } from '@novelive/format/script'
import {
	_electron,
	type ElectronApplication,
	type Locator,
	type Page,
	test,
} from '@playwright/test'
import {
	type Call,
	configure,
	preset,
	published,
	type Review,
} from '../fixtures/v8-w2/recording'
import {
	assertCredentialSafety,
	inside,
	realRunDirectory,
} from './credential-safety'
import { secretValues } from './evidence'
import {
	Audit,
	creator,
	exportSessions,
	inspectSessions,
	until,
} from './real-audit'
import { Blocked, openWire, requireFact, type Wire } from './real-wire'
import { reviewAudit } from './review-audit'
import { observeStop, queueEntry } from './stop-probe'

const button = (page: Page | Locator, name: string) =>
	page.getByRole('button', { name, exact: true })

async function inputs() {
	const file = process.env.NL_REAL_BOOK
	const app = process.env.NL_REAL_APP
	const evidence = process.env.NL_REAL_EVIDENCE
	requireFact(
		file && isAbsolute(file),
		'阻塞：须提供 NL_REAL_BOOK 绝对路径；缺书不能验收。',
	)
	const format = extname(file).slice(1).toLowerCase()
	requireFact(
		format === 'txt' || format === 'epub',
		'NL_REAL_BOOK 只接收 TXT 或 EPUB。',
	)
	let book: string
	try {
		book = await realpath(file)
		const info = await stat(book)
		requireFact(info.isFile() && info.size, '书籍为空。')
		await access(book, constants.R_OK)
	} catch {
		throw new Blocked('阻塞：找不到可读的非空样书。')
	}
	requireFact(
		app && evidence,
		'须指定 NL_REAL_APP 解包目录与 NL_REAL_EVIDENCE。',
	)
	const executablePath = resolve(app, 'novelive')
	try {
		await access(executablePath, constants.X_OK)
	} catch {
		throw new Blocked('找不到解包目录中的可执行程序。')
	}
	const timeout = Number(process.env.NL_REAL_STAGE_TIMEOUT_MS || 30 * 60_000)
	requireFact(
		Number.isSafeInteger(timeout) && timeout > 0,
		'阶段超时须是正整数。',
	)
	const short =
		book === resolve(`tests/fixtures/real-short-book/short-book.${format}`)
	const root = realRunDirectory()
	await mkdir(resolve(evidence), { recursive: true, mode: 0o700 })
	const output = await realpath(evidence)
	requireFact(
		root !== output && !inside(root, output),
		'证据不能放在会被清理的运行目录。',
	)
	const directory = await mkdtemp(join(output, `${short ? format : 'book'}-`))
	return { book, format, short, executablePath, root, directory, timeout }
}
type Inputs = Awaited<ReturnType<typeof inputs>>

async function launch(run: string, executablePath: string) {
	const home = join(run, 'home')
	const documents = join(home, 'Documents')
	const config = join(home, '.config')
	const profile = join(run, 'user-data')
	await mkdir(documents, { recursive: true, mode: 0o700 })
	await mkdir(config, { recursive: true, mode: 0o700 })
	await writeFile(
		join(config, 'user-dirs.dirs'),
		'XDG_DOCUMENTS_DIR="$HOME/Documents"\n',
		{ mode: 0o600 },
	)
	// 白名单，不继承中转变量、代理、调试开关、离线回放或任意第三方 API 密钥。
	const env: Record<string, string> = {
		HOME: home,
		XDG_CONFIG_HOME: config,
		XDG_DATA_HOME: join(home, '.local/share'),
		XDG_STATE_HOME: join(home, '.local/state'),
		XDG_CACHE_HOME: join(home, '.cache'),
		TMPDIR: run,
		TEMP: run,
		TMP: run,
	}
	for (const name of ['PATH', 'LANG', 'LC_ALL', 'DISPLAY', 'XAUTHORITY']) {
		const value = process.env[name]
		if (value) env[name] = value
	}
	const app = await _electron.launch({
		executablePath,
		env,
		artifactsDir: run,
		timeout: 45_000,
		args: ['--no-sandbox', '--lang=zh-CN', `--user-data-dir=${profile}`],
	})
	return { app, profile, documents }
}

async function setup(page: Page, call: Call, wire: Wire, audit: Audit) {
	audit.stage = '全新档案欢迎页'
	await button(page, '简体中文').click()
	await audit.shot(page, 'welcome')
	await button(page, '继续').click()
	await button(page, '创作').click()
	await button(page, '前往模型设置').waitFor()
	const library = await call('library.list', {})
	requireFact(
		!library.works.length && !library.unreadable.length,
		'新档案的书库不为空。',
	)
	await audit.shot(page, 'library-empty')
	audit.stage = '模型槽位及编剧预设'
	await button(page, '前往模型设置').click()
	await page.getByTestId('settings-content').waitFor()
	const fast = process.env.NL_REAL_FAST_MODEL?.trim() || 'devin-swe-2'
	// 与 W2 共用配置装配，经打包应用的真实 preload 和 creator 落地；应用永远拿不到上游密钥。
	await configure(call, wire.baseUrl, wire.token, { fast })
	// 不假定任意真书都会写到“雨”。只给场名加一层书名号，顺序或次数不对都会在发布稿暴露。
	await call('writer.presets.save', {
		preset: {
			...preset,
			writerSettings: {
				...preset.writerSettings,
				replacements: [
					{
						scope: 'full_script',
						flags: 'gm',
						find: '^([ \\t]*scene[ \\t]+)(.+)$',
						replace: '$1「$2」',
					},
					{
						scope: 'full_script',
						flags: 'gm',
						find: '^([ \\t]*scene[ \\t]+)「(.+)」$',
						replace: '$1〈$2〉',
					},
				],
			},
		},
	})
	requireFact(
		(await call('config.preflight', {})).ok,
		'真实配置未通过制作预检。',
	)
	await page.reload()
	await page.getByRole('tab', { name: '角色模型', exact: true }).click()
	for (const [slot, model] of Object.entries({
		fast,
		writing: 'devin-swe-2',
		main: 'devin-swe-2-1',
		visual: 'devin-swe-2-1',
		image: 'gpt-image-2.6-sunburst',
	})) {
		const choice = page
			.getByTestId(`slot-${slot}`)
			.locator('option:checked')
			.filter({ hasText: ` · ${model}` })
		await until(
			async () =>
				(await choice.textContent())?.trim().endsWith(` · ${model}`)
					? true
					: undefined,
			`模型角色读取不符：${slot}`,
		)
	}
	await audit.shot(page, 'models-masked')
	await page.getByRole('link', { name: '书库', exact: true }).click()
}

async function importBook(
	page: Page,
	call: Call,
	options: Inputs,
	audit: Audit,
) {
	audit.stage = '新建作品并识别原文'
	await button(page, '新建作品').click()
	const form = page.getByTestId('create-page')
	await form.getByText('拖入原文，或点击选择文件').waitFor()
	await audit.shot(page, 'create')
	// 使用 FileDrop 自己的 file input；文件路径由 Electron preload 解析，不接管对话框或 IPC。
	await form.locator('input[type=file]').setInputFiles(options.book)
	const title = form.getByRole('textbox', { name: '作品名称' })
	await until(
		async () => {
			if (await form.getByRole('alert').first().isVisible())
				throw new Blocked('界面报告原文读取失败。')
			if (await form.getByText('选择能正确显示原文的编码').isVisible())
				throw new Blocked('原文编码有歧义，须先核实。')
			return (await title.isVisible()) ? true : undefined
		},
		'原文解析超时。',
		options.timeout,
	)
	const detected = (await form.allTextContents()).join('\n')
	requireFact(
		detected.includes(`${options.format.toUpperCase()} ·`),
		'识别的导入格式不符。',
	)
	const images = /(\d+)\s*张插图/u.exec(detected)
	requireFact(images, '未显示原文插图统计。')
	const count = Number(images[1])
	requireFact(
		!options.short || count === (options.format === 'epub' ? 1 : 0),
		'短篇插图数不符。',
	)
	audit.facts.import = {
		format: options.format,
		short: options.short,
		illustrations: count,
	}
	await audit.shot(page, 'source-detected')
	audit.stage = '真实导入和自动开工'
	await button(form, '开始制作').click()
	await until(
		async () => {
			if (await form.getByRole('alert').first().isVisible())
				throw new Blocked('导入、建档或制作启动失败。')
			return (await page.getByTestId('library-page').isVisible())
				? true
				: undefined
		},
		'建档后没有返回书库。',
		options.timeout,
	)
	const { works } = await call('library.list', {})
	const first = works.find((work) => work.project?.volumeIndex === 1)
	requireFact(first?.project && !first.imported, '首卷未建立。')
	return { workId: first.workId, title: first.title, count }
}

async function openStudio(page: Page, title: string, audit: Audit) {
	// 只把序号用于 Playwright 动作名；原书名不进定位器、失败日志或证据。
	audit.stage = '从书库进入制作台'
	const cards = page.getByTestId('library-book')
	const index = await until(async () => {
		const i = await cards.evaluateAll(
			(nodes, title) =>
				nodes.findIndex(
					(node) =>
						node
							.querySelector('button[aria-pressed]')
							?.getAttribute('aria-label') === title,
				),
			title,
		)
		return i < 0 ? undefined : i
	}, '书库没有显示首卷。')
	await cards.nth(index).locator('button[aria-pressed]').first().click()
	await page.getByTestId('open-studio').click()
	await page.getByTestId('studio').waitFor()
	await audit.shot(page, 'production')
}

async function gate(call: Call, workId: string, wire: Wire, timeout: number) {
	return until(
		async () => {
			wire.check()
			const { entry, active } = await queueEntry(call, workId)
			if (active || entry.eligible || wire.pending) return
			const { items } = await call('crew.items', { workId, status: 'open' })
			if (entry.manualStop || entry.state === 'needs_attention') {
				const reasons = [
					entry.reason,
					...entry.resumeRefs.map((ref) => ref.reason),
					...items.map((item) => item.reason),
				].join('\n')
				const cause = [
					'未收到本轮审稿结论',
					'本章审稿重复要求返修，但剧本没有变化',
					'编剧未交付有效的返修剧本',
					'未按顺序完整覆盖',
					'剧本校验',
					'请求超时',
					'素材生成失败',
				].find((label) => reasons.includes(label))
				throw new Blocked(
					`制作中断：${cause ?? entry.state}，待处理 ${items.length} 项，待恢复 ${entry.resumeRefs.length} 项。`,
				)
			}
			const current = items.find(
				(row): row is Review => !!row.decisionRef?.gateId,
			)
			requireFact(
				current &&
					!items.some((i) => i.blockingScope !== 'none' && !i.decisionRef),
				'停在非审阅节点，或有其他未处理的制作阻塞。',
			)
			return current
		},
		'等待真实审阅事项超时。',
		timeout,
	)
}

async function openReview(page: Page, call: Call, item: Review) {
	const { workId, decisionRef } = item
	const { groups } = await call('crew.alerts', {})
	const group = groups.findIndex((row) => row.workId === workId)
	const index = groups[group]?.pending.findIndex(
		(row) =>
			row.proposalId === decisionRef.proposalId && row.itemId === item.itemId,
	)
	requireFact(index !== undefined && index >= 0, '缺少当前提案对应的通知。')
	await button(page, '通知').click()
	await page
		.getByTestId('notice-group')
		.nth(group)
		.getByTestId('notice-row')
		.nth(index)
		.click()
	if (decisionRef.decisionKind !== 'playtest') {
		await until(async () => {
			const matches = await page.evaluate(
				(id) => history.state?.usr?.review?.proposalId === id,
				decisionRef.proposalId,
			)
			return matches ? true : undefined
		}, '通知没有打开当前提案。')
	}
}

async function confirm(
	page: Page,
	call: Call,
	item: Review,
	name: string,
	staysOpen = false,
) {
	await button(page, name).click()
	const { workId, itemId, partId, decisionRef } = item
	// 同一事项可串联多个造型；明确回读本次子项，不能把提案失效或切换误作批准。
	await until(async () => {
		const { activePart } = await call('canvas.get', { workId, itemId, partId })
		return activePart?.status === 'accepted' &&
			activePart.proposalId === decisionRef.proposalId
			? true
			: undefined
	}, '本次审阅子项没有批准回执。')
	if (staysOpen) await button(page, '返回制作台').click()
	await page.getByTestId('studio').waitFor()
}

async function scope(call: Call, workId: string, short: boolean, audit: Audit) {
	const outline = await call('workflow.outline.get', { workId })
	while (outline.nextCursor) {
		const more = await call('workflow.outline.get', {
			workId,
			cursor: outline.nextCursor,
		})
		requireFact(
			more.nextCursor !== outline.nextCursor && more.chapters.length,
			'目录分页未前进。',
		)
		outline.chapters.push(...more.chapters)
		outline.nextCursor = more.nextCursor
	}
	const included = outline.chapters.filter((ch) => ch.participatesInAdaptation)
	const first = included[0]
	requireFact(
		first &&
			outline.chapters.length === outline.total &&
			included.length === outline.adaptationCount &&
			included.every((ch, i) => ch.chapterId === outline.playerChapterIds[i]) &&
			first.chapterId === outline.firstChapterId &&
			first.volumeId === outline.volumes[0]?.volumeId &&
			first.paragraphCount > 0,
		'目录、改编范围或首卷首章身份不符。',
	)
	requireFact(
		!short || (outline.total === 3 && included.length === 3),
		'原创短篇未完整导入三章。',
	)
	audit.facts.scope = {
		volumes: outline.volumes.length,
		chapters: outline.total,
		adapted: included.length,
		excluded: outline.total - included.length,
		firstOrdinal: first.seq,
		firstParagraphs: first.paragraphCount,
	}
	return first
}

async function looks(
	call: Call,
	workId: string,
	chapter: Awaited<ReturnType<typeof scope>>,
) {
	const required = new Set<string>()
	let cursor: string | null = null
	do {
		const page: CommandOutput<'bibleAssets.list'> = await call(
			'bibleAssets.list',
			{
				workId,
				volumeId: chapter.volumeId,
				throughChapterId: chapter.chapterId,
				domain: 'character',
				...(cursor ? { cursor } : {}),
			},
		)
		for (const person of page.bible.character.filter(
			(person) => person.major,
		)) {
			const costumes = person.costumes?.length
				? person.costumes.map((c) => c.id)
				: ['default']
			for (const id of costumes) required.add(`${person.id}/${id}`)
		}
		requireFact(
			!page.nextCursor || page.nextCursor !== cursor,
			'角色分页未前进。',
		)
		cursor = page.nextCursor
	} while (cursor !== null)
	return required
}

async function decoded(images: Locator, count: number) {
	await until(
		async () => {
			const ready = await images.evaluateAll(
				(nodes) =>
					nodes.filter(
						(node) =>
							node instanceof HTMLImageElement &&
							node.complete &&
							node.naturalWidth > 0,
					).length,
			)
			return ready === count ? true : undefined
		},
		'图片数量不符或未能真实解码。',
		45_000,
	)
}

async function visual(
	page: Page,
	call: Call,
	item: Review,
	audit: Audit,
	wire: Wire,
	styleId?: string,
) {
	const { workId, partId, itemId, decisionRef } = item
	const style = styleId === undefined
	audit.stage = style ? '审阅并确认画风' : '逐项采用主要角色造型'
	const canvas = await call('canvas.get', { workId, itemId, partId })
	const part = canvas.requiredParts?.find((p) => p.partId === partId)
	requireFact(
		part &&
			part.status === 'ready' &&
			part.inspection === 'passed' &&
			part.proposalId === decisionRef.proposalId &&
			part.kind === (style ? 'style' : 'outfit') &&
			(style || part.styleRef?.contentId === styleId),
		'候选未交付、未通过监修或画风引用不符。',
	)
	requireFact(
		!wire.writing &&
			!(await call('usage.list', { workId })).records.some(
				(r) => r.usage.role === 'writer',
			),
		'画风或造型尚未全部批准就已调用编剧。',
	)
	await openReview(page, call, item)
	const visualPage = page.getByTestId('visual')
	const pick = part.candidates[0]
	if (decisionRef.decisionKind === 'accept_style') {
		requireFact(!pick && part.target.contentRef, '缺少可确认的当前画风。')
		await decoded(visualPage.locator('img[alt="当前图"]'), 1)
	} else {
		requireFact(
			!part.target.contentRef && pick?.cachePath,
			'缺少待采用的候选图。',
		)
		const candidate = button(visualPage, '候选 1')
		await decoded(candidate.locator('img'), 1)
		await candidate.click()
		await candidate
			.locator('..')
			.and(page.locator('[data-selected=true]'))
			.waitFor()
	}
	await audit.shot(page, style ? 'style' : 'outfit')
	const more =
		!style &&
		canvas.requiredParts?.some(
			(p) => p.status === 'ready' && p.partId !== partId,
		)
	await confirm(page, call, item, style ? '确认画风' : '采用造型', more)
	if (pick) {
		const group = await call('bibleAssets.candidateGroup', {
			workId,
			groupId: pick.groupId,
		})
		const adopted = group.targets
			.find((t) => t.assetId === pick.assetId)
			?.candidates.find((c) => c.candidateId === pick.candidateId)
		requireFact(adopted?.state === 'adopted', '实际采用的不是选中的候选图。')
	}
	const { asset } = await call('bibleAssets.get', {
		workId,
		assetId: part.target.id,
	})
	const parts = (await call('canvas.get', { workId, kind: 'visual_finalize' }))
		.requiredParts
	const accepted = parts?.find((p) => p.partId === partId)
	requireFact(
		asset?.currentContent &&
			(pick ||
				part.target.contentRef?.contentId === asset.currentContent.contentId) &&
			accepted?.status === 'accepted' &&
			accepted.adoptedRef?.contentId === asset.currentContent.contentId,
		'正式素材与本项采用回读不一致。',
	)
	return { part, contentId: asset.currentContent.contentId }
}

async function produce(
	page: Page,
	call: Call,
	wire: Wire,
	audit: Audit,
	workId: string,
	count: number,
	options: Inputs,
) {
	const next = () => gate(call, workId, wire, options.timeout)
	audit.stage = '等待并核对目录'
	const outline = await next()
	requireFact(
		outline.decisionRef.decisionKind === 'outline',
		'首个审阅不是目录。',
	)
	await openReview(page, call, outline)
	await button(page, '确认目录').waitFor()
	const initial = await call('workflow.outline.get', { workId })
	const directory = page.getByTestId('directory')
	let skipped = 0
	for (const chapter of initial.chapters) {
		if (!/^(封面|简介|扉页|目录)$/u.test(chapter.title.trim())) break
		await directory.getByText(chapter.title, { exact: true }).click()
		await button(page, '不参与改编').click()
		await button(page, '参与改编').waitFor()
		skipped++
	}
	const expected = initial.chapters[skipped]
	requireFact(expected, '首卷仅包含前置资料，没有可试玩的正文。')
	await audit.shot(page, 'outline')
	await confirm(page, call, outline, '确认目录')
	const first = await scope(call, workId, options.short, audit)
	requireFact(
		first.chapterId === expected.chapterId,
		'首个参与改编的章节与目录选择不符。',
	)
	audit.stage = '核对插图筛选'
	if (count) {
		const illustrations = await next()
		requireFact(
			illustrations.decisionRef.decisionKind === 'screen_illustrations',
			'有插图却未出现筛选。',
		)
		await openReview(page, call, illustrations)
		const original = await call('canvas.get', { workId, kind: 'illustrations' })
		audit.facts.illustrations = {
			imported: count,
			offered: original.illustrations?.length,
		}
		requireFact(
			original.illustrations?.length === count,
			'插图筛选未覆盖导入原图。',
		)
		await decoded(page.getByTestId('source-image').locator('img'), count)
		if (await button(page, '全选').isVisible())
			await button(page, '全选').click()
		await button(page, '取消全选').waitFor()
		await audit.shot(page, 'illustrations')
		await confirm(page, call, illustrations, '确认取舍')
		const rows = (await call('canvas.get', { workId, kind: 'illustrations' }))
			.illustrations
		requireFact(
			rows?.length === count &&
				rows.every((row) => row.keep && row.screenedBy === 'user'),
			'原图选择没有逐项生效。',
		)
	}
	audit.stage = '等待画风候选'
	const style = await next()
	requireFact(
		style.decisionRef.decisionKind === 'choose_style' ||
			style.decisionRef.decisionKind === 'accept_style',
		'未按顺序交付画风。',
	)
	const required = await looks(call, workId, first)
	requireFact(!options.short || required.size > 0, '短篇未识别出首章主要角色。')
	const progress = { required: required.size, accepted: 0, style: false }
	audit.facts.visual = progress
	let styleId: string | undefined
	await observeStop(
		page,
		call,
		workId,
		wire,
		audit,
		options.timeout,
		async () => {
			styleId = (await visual(page, call, style, audit, wire)).contentId
			progress.style = true
		},
	)
	requireFact(styleId, '未取得正式画风。')
	while (required.size) {
		audit.stage = `等待主要角色造型 ${progress.accepted + 1}`
		const item = await next()
		requireFact(
			item.decisionRef.decisionKind === 'choose_outfit',
			'缺少应逐项交付的主要造型。',
		)
		const { part } = await visual(page, call, item, audit, wire, styleId)
		requireFact(
			required.delete(`${part.characterId}/${part.outfitId}`),
			'造型重复或不在首章主要角色范围。',
		)
		progress.accepted++
	}
	audit.stage = '首章发布'
	const play = await next()
	requireFact(
		play.decisionRef.decisionKind === 'playtest' &&
			play.decisionRef.target.chapterId === first.chapterId,
		'未发布指定首章，或还有未交付事项。',
	)
	const player = await published(call, play).catch((error) => {
		if (error instanceof Blocked) throw error
		throw new Blocked(
			'W2 首章发布身份、可玩性、素材完整性或播放器脚本回读不符。',
		)
	})
	const { scenes, diagnostics } = parseScript(player.script, {
		customMarks: Object.keys(player.customMarks),
	})
	requireFact(
		!diagnostics.some((d) => d.code.startsWith('E_')) &&
			scenes.length === player.chapter.sceneIds.length,
		'发布稿解析失败或场次数不符。',
	)
	requireFact(
		scenes.every((scene) => /^〈(?!〈).+〉$/u.test(scene.title)),
		'发布稿未按序应用恰好一轮两条场名正则。',
	)
	const ids = player.chapter.paragraphIds
	let covered = 0
	for (const scene of scenes) {
		const end = ids.indexOf(scene.source.to, covered)
		requireFact(
			ids[covered] === scene.source.from && end >= covered,
			'场景原文范围不连续。',
		)
		covered = end + 1
	}
	requireFact(
		covered === ids.length && ids.length === first.paragraphCount,
		'首章未完整覆盖参与改编的原段。',
	)
	audit.facts.publication = {
		scenes: scenes.length,
		paragraphs: covered,
		replacementsInOrder: true,
		revision: player.publication?.chapterRevision,
		playable: player.publication?.playable,
	}
	await audit.shot(page, 'published')
	return play
}

async function playtest(page: Page, call: Call, play: Review, audit: Audit) {
	audit.stage = '真实首章试玩'
	await openReview(page, call, play)
	const player = page.locator('main.nl-player')
	await button(page, '确认本章').waitFor()
	const visited = new Set<string>()
	for (let n = 0; n <= 3; n++) {
		const position = await until(
			async () => {
				const current = await player.evaluate((el) => {
					const box = el.querySelector(
						'.nl-player-text[data-text-finished=true] .nl-text-display',
					)
					if (!box?.textContent?.trim()) return
					const { chapterId, sceneId, sentenceId } = el.dataset
					if (chapterId && sceneId && sentenceId)
						return { chapterId, sceneId, sentenceId }
				})
				if (!current) return
				requireFact(
					current.chapterId === play.decisionRef.target.chapterId,
					'试玩切到了其他章节。',
				)
				return visited.has(JSON.stringify(current)) ? undefined : current
			},
			'试玩中未出现真实的新句。',
			45_000,
		)
		visited.add(JSON.stringify(position))
		await until(async () => {
			const progress = await page.evaluate(
				(id) => window.novelive.host.progress?.load(id),
				play.workId,
			)
			return progress?.read.some(
				(p) =>
					p.chapterId === position.chapterId &&
					p.sceneId === position.sceneId &&
					p.sentenceId === position.sentenceId,
			)
				? true
				: undefined
		}, '当前句没有写入已读进度。')
		await audit.shot(page, `play-${n}`)
		if (n < 3) await page.keyboard.press('PageDown')
	}
	await until(async () => {
		// 自动推进的演出可能在截图时进入下一句，主线必须与实时舞台一致。
		const saved = await player.evaluate(async (el, id) => {
			const position = (await window.novelive.host.progress?.load(id))?.mainline
			const { chapterId, sceneId, sentenceId } = el.dataset
			return (
				position &&
				position.chapterId === chapterId &&
				position.sceneId === sceneId &&
				position.sentenceId === sentenceId
			)
		}, play.workId)
		return saved ? true : undefined
	}, '首章实际章、场、句进度未落盘。')
	audit.facts.playtest = { transitions: visited.size - 1, progressStored: true }
	// 停在首章试玩，不按“确认本章”触发第二章费用。
}

test('W5/W6 · 解包应用从真实原文制作到首卷首章试玩', async () => {
	assertCredentialSafety(test.info())
	requireFact(
		process.env.NL_REAL === '1' &&
			!process.env.NL_REPLAY &&
			process.env.NL_REAL_STOP_PROBE === '1' &&
			process.env.NL_REAL_UNTIL === 'chapter1',
		'仅限本机显式设置 NL_REAL=1、NL_REAL_STOP_PROBE=1、NL_REAL_UNTIL=chapter1，并清除 NL_REPLAY。',
	)
	requireFact(
		!process.env.NODE_DEBUG &&
			!process.env.NODE_DEBUG_NATIVE &&
			!process.env.SSLKEYLOGFILE &&
			process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
		'须关闭网络调试及 TLS 密钥日志，并启用证书验证。',
	)
	const options = await inputs()
	const audit = new Audit(options.directory)
	let wire: Wire | undefined
	let run: string | undefined
	let app: ElectronApplication | undefined
	let page: Page | undefined
	let call: Call | undefined
	let workId: string | undefined
	let sessionsSaved = false
	try {
		audit.stage = '启动隔离转发'
		const { key, baseUrl } = secretValues()
		wire = await openWire(baseUrl, key)
		audit.stage = '启动真实打包应用'
		run = await mkdtemp(join(options.root, 'application-'))
		const launched = await launch(run, options.executablePath)
		app = launched.app
		page = await app.firstWindow({ timeout: 45_000 })
		page.setDefaultTimeout(20_000)
		page.on('pageerror', () => audit.pageErrors++)
		page.on('console', (msg) => {
			if (msg.type() === 'error') audit.consoleErrors++
		})
		const isolated = await app.evaluate(
			({ app, BrowserWindow }, paths) => {
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 900)
				return (
					app.isPackaged &&
					app.getPath('userData') === paths.profile &&
					app.getPath('documents') === paths.documents &&
					!Object.keys(process.env).some(
						(k) => k.startsWith('NL_') || /API_KEY|PROXY$/.test(k),
					)
				)
			},
			{ profile: launched.profile, documents: launched.documents },
		)
		requireFact(isolated, '非打包应用，或用户数据、文稿、环境未隔离。')
		audit.facts.packaged = true
		call = creator(page)
		await setup(page, call, wire, audit)
		const imported = await importBook(page, call, options, audit)
		workId = imported.workId
		await openStudio(page, imported.title, audit)
		const play = await produce(
			page,
			call,
			wire,
			audit,
			workId,
			imported.count,
			options,
		)
		audit.stage = '会话导出与界面可读性'
		const sessions = await exportSessions(call, workId, audit)
		sessionsSaved = true
		await inspectSessions(page, audit, sessions)
		await playtest(page, call, play, audit)
	} catch (error) {
		audit.failure(error)
		if (page && !page.isClosed()) {
			try {
				await audit.shot(page, 'blocked')
			} catch (shotError) {
				audit.failure(shotError)
			}
		}
	} finally {
		if (wire) {
			audit.stage = '关闭回环转发'
			try {
				await wire.close()
			} catch (error) {
				audit.failure(error)
			}
			audit.stage = '逐笔用量与实际请求'
			let usage: CommandOutput<'usage.list'> | undefined
			try {
				if (call && workId) usage = await call('usage.list', { workId })
				if (usage && audit.facts.publication) {
					wire.verify(usage)
					audit.facts.wire = {
						matched: true,
						readOnlyPreparation: true,
						writingWithoutTools: true,
						presetFirst: true,
						modelDefaults: true,
					}
				}
			} catch (error) {
				audit.failure(error)
			}
			try {
				await audit.save('requests', wire.report(usage))
			} catch (error) {
				audit.failure(error)
			}
		}
		if (call && workId && !sessionsSaved) {
			audit.stage = '故障后导出会话'
			try {
				await exportSessions(call, workId, audit)
			} catch (error) {
				audit.failure(error)
			}
		}
		if (call && workId && run && wire?.writing) {
			audit.stage = '核对审稿读取与正式稿差异'
			try {
				audit.facts.reviews = await reviewAudit(run, call, workId)
			} catch (error) {
				audit.failure(error)
			}
		}
		audit.stage = '关闭应用与清理内存档案'
		try {
			await app?.close()
		} catch (error) {
			app?.process().kill('SIGKILL')
			audit.failure(error)
		}
		if (run) {
			try {
				requireFact(inside(options.root, run), '拒绝清理运行目录外的路径。')
				await rm(run, { recursive: true, force: true })
				audit.facts.cleaned = true
			} catch (error) {
				audit.failure(error)
			}
		}
		if (audit.pageErrors || audit.consoleErrors)
			audit.errors.push('应用运行中报告了错误。')
		await audit.save('report', {
			status: audit.errors.length ? 'blocked' : 'awaiting-owner-review',
			facts: audit.facts,
			screenshots: audit.shots,
			errors: audit.errors,
			pageErrors: audit.pageErrors,
			consoleErrors: audit.consoleErrors,
		})
	}
	if (audit.errors.length) throw new Blocked(audit.errors.join('\n'))
})
