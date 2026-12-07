import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import sharp from 'sharp'
import { bibleRevision } from '../../packages/creator/src/bible/editing'
import type {
	CommandInput,
	CommandOutput,
	commands,
} from '../../packages/creator/src/contract'
import { Project } from '../../packages/creator/src/project'
import { readBible } from '../../packages/creator/src/synthesis/patch'
import { projectFiles } from '../../packages/format/src/model'
import {
	writeFormatBooks,
	writeScreeningEpub,
} from '../fixtures/cassettes/m4-gate/books'
import {
	configuration,
	directory,
	first,
	joined,
	other,
	screeningDirectory,
} from '../fixtures/cassettes/m4-gate/fixture'
import { skipOnboarding } from './support/profile'
import { startWindowManager } from './support/window-manager'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const evidence = 'test-results/evidence/m4-longform'
const capture = (page: Page, name: string) =>
	page.screenshot({
		path: `${evidence}/gate-${name}.png`,
		animations: 'disabled',
	})
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
async function call<K extends keyof typeof commands>(
	page: Page,
	command: K,
	input: CommandInput<K>,
): Promise<CommandOutput<K>> {
	return page.evaluate(
		({ command, input }) =>
			window.novelive.call(command, input as CommandInput<K>).promise,
		{ command, input },
	) as Promise<CommandOutput<K>>
}
async function pick(app: ElectronApplication, answers: (string | string[])[]) {
	await app.evaluate(({ dialog, BrowserWindow }, paths) => {
		dialog.showOpenDialog = async () => {
			const next = paths.shift()
			return {
				canceled: !next,
				filePaths: Array.isArray(next) ? next : next ? [next] : [],
			}
		}
		dialog.showMessageBox = async () => ({
			response: 1,
			checkboxChecked: false,
		})
		BrowserWindow.getAllWindows()[0].setContentSize(1280, 1000)
	}, answers)
}
async function importBook(
	app: ElectronApplication,
	page: Page,
	source: string,
	folder: string,
	joinExisting = false,
	references: string[] = [],
	// IMP-7：加入已有系列必须先预览新卷划分并勾选确认，下一步才可用。
	// 预览内容本身是契约的一部分，调用方给出期望的卷/章标题逐级断言。
	joinPreview?: { volume: string; chapters: string[] },
) {
	await pick(app, [source, folder, references])
	await page.evaluate(() => {
		location.hash = '/import'
	})
	await page.getByRole('button', { name: '选择原文', exact: true }).click()
	if (joinExisting) {
		await page.getByLabel('加入已有系列').check()
		await page.getByRole('button', { name: '选择已有工程' }).click()
		// 预览新卷的划分：等预览真正渲染出来，断言卷与章的划分内容，
		// 再勾选「按这个划分加入系列」——不是点完就走的过场。
		await page.getByRole('button', { name: '预览新卷的划分' }).click()
		if (joinPreview) {
			const previewed = page
				.locator('[class*="joinPreviewVolume"]')
				.filter({ hasText: joinPreview.volume })
			await expect(previewed).toBeVisible()
			await expect(previewed).toContainText(joinPreview.chapters.join(' · '))
		}
		await page.getByLabel('按这个划分加入系列').check()
	} else {
		await page.getByRole('button', { name: '选择文件夹' }).click()
	}
	await page.getByRole('button', { name: '下一步', exact: true }).click()
}
/** 视觉想法（task 09）：参考图改在第三步「视觉想法」里点「添加参考图」
 * 选取——对话框答案已在 importBook 的队列里排好。 */
async function pickVisualReferences(page: Page) {
	await page.getByRole('button', { name: '添加参考图' }).click()
}
async function launch(
	root: string,
	production = false,
	cassetteDir = directory,
) {
	skipOnboarding(join(root, 'profile'))
	const app = await electron.launch({
		executablePath: require('electron'),
		args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
		env: {
			...process.env,
			ELECTRON_RENDERER_URL: '',
			NL_E2E: '1',
			NL_REPLAY: 'strict',
			NL_REPLAY_MISSING_LOG: join(root, 'missing.log'),
			...(production
				? {
						NL_PRODUCTION_CASSETTE_DIR: cassetteDir,
						NL_REPLAY_REBIND_IDS: '1',
						NL_REPLAY_DELAY_MS: '80',
					}
				: {}),
		},
	})

	const page = await app.firstWindow()
	await expect(
		page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
	).toHaveText('创作端已就绪')
	return { app, page }
}

test.describe('M4 longform and queue', () => {
	test('EPUB screening survives reopening and saves a manually overridden illustration', async () => {
		test.setTimeout(120_000)
		const root = await mkdtemp(join(homedir(), '.m4-epub-screening-'))
		try {
			const folder = join(root, 'projects')
			await mkdir(folder)
			const source = await writeScreeningEpub(root)
			const firstRun = await launch(root, true, screeningDirectory)
			let pendingRoute: string
			try {
				const { app, page } = firstRun
				await call(page, 'config.update', configuration)
				await importBook(app, page, source, folder)
				await page.getByRole('button', { name: '跳过核对' }).click()
				// 视觉设定工作台（task 06）：插图裁切只服务勾选的插图——盒带按
				// 两张插图都勾选录制（author.ts 同一选择），crop/裁图参考与
				// costume-epub 候选全部以此为准。不勾就没有裁切请求，严格重放
				// 会多出未消费的盒带行。
				const illustrations = page
					.getByRole('group', { name: '插图参考（最多 3 张）' })
					.getByRole('checkbox')
				await expect(illustrations).toHaveCount(2)
				await illustrations.nth(0).check()
				await illustrations.nth(1).check()
				await page.getByRole('button', { name: '开始制作' }).click()
				// 自动定稿默认关：准备停在草稿卡上，第一章不开工——创作者在
				// 工作台定稿才放行。「开始制作」先进 import.revise 才 navigate
				// 回概览，等这次导航落定再改写 hash（改早会被向导自己的
				// navigate 覆盖）。工作台任何时候都可达：准备还在跑时它渲染
				// 准备进度而不是空态。
				await expect(page).toHaveURL(/#\/work\/[^/?]+(\?.*)?$/, {
					timeout: 30_000,
				})
				await page.evaluate(() => {
					const match = location.hash.match(/\/work\/([^/?]+)/)
					if (match) location.hash = `/work/${match[1]}/visual`
				})
				await expect(
					page.getByRole('heading', { name: /视觉设定/ }),
				).toBeVisible({ timeout: 30_000 })
				// 等准备落定：画风卡与 Ada 的角色卡都以草稿出现。草稿状态下
				// 还没有造型候选（spec「画风定稿才画造型候选」——烧图之前先收
				// 创作者意图），工作台的候选组在定稿画风后才补画；这里只钉住
				// 两张卡的草稿与定稿入口。盒带的整图/裁切按 NL_REPLAY_DELAY_MS
				// 每 KiB 人工限速，准备自身就要十几秒——两卡带分钟级预算等。
				const styleCard = page.getByRole('region', {
					name: '画风',
					exact: true,
				})
				// 角色卡的左栏标题是设定集投影的角色名（任务 08 返工 W2-06：
				// 候选组落库前也是真名）——但磁带夹具的合成设定集 responder
				// 起的名字按内容漂移、不宜当成定位锚：本书第一章只有 Ada 一个
				// 主要角色，画风卡之后的第一个非画风 rail 行就是她的卡
				//（visual-workbench.spec 的枚举手法）。
				const adaItem = page
					.getByTestId('visual-rail')
					.locator(
						'[data-testid^="visual-rail-item-"]:not([data-testid="visual-rail-item-style"])',
					)
					.first()
				await expect(styleCard).toBeVisible({ timeout: 60_000 })
				await expect(adaItem).toBeVisible({ timeout: 60_000 })
				await adaItem.click({ timeout: 60_000 })
				await expect(page.getByTestId('card-finalize')).toBeVisible({
					timeout: 30_000,
				})
				pendingRoute = new URL(page.url()).hash
			} finally {
				await firstRun.app.close()
			}

			// 重开零成本断言的准备一半：准备阶段的模型单元（预览/摘要/实体卡/
			// 卷弧线/裁切）全部进了准备日志——重开后重放它们即命中日志，根本
			// 不发请求。把这些行从盒带里剥掉：任何一条在重开后重新发射，
			// 严格重放立即以 missing 炸掉（日志失效=烧钱回归，零成本语义破裂）。
			// 出图（image_slots/visual_audit/images edits）与章节行保留——它们
			// 是定稿后出图与第一章制作的正当消费，重开后本该命中。准备单元
			// 在盒带里共 9 条（预览 1、摘要 1、实体卡 2——初版与裁切后重合成、
			// 卷弧线 1、裁切 4——两张插图的正反两轮），剥少了是断言说谎，
			// 钉死条数不让它悄悄退化。
			const rows = (
				await readFile(join(screeningDirectory, 'cassette.jsonl'), 'utf8')
			)
				.trim()
				.split('\n')
			const preparationUnits = [
				'submit_preview',
				'submit_digest',
				'submit_entity_card',
				'submit_volume_arcs',
				'submit_crops',
			]
			const withoutPreparation = rows.filter((line) => {
				const { body } = JSON.parse(line)
				if (!body.b64) return true
				const response = Buffer.from(body.b64, 'base64').toString('utf8')
				return !preparationUnits.some((unit) => response.includes(unit))
			})
			expect(rows.length - withoutPreparation.length).toBe(9)
			const reopenedCassette = join(root, 'without-preparation')
			await mkdir(reopenedCassette)
			await writeFile(
				join(reopenedCassette, 'cassette.jsonl'),
				withoutPreparation.join('\n'),
			)

			const { app, page } = await launch(root, true, reopenedCassette)
			try {
				await pick(app, [])
				await page.evaluate((hash) => {
					location.hash = hash
				}, pendingRoute)
				// 重开零成本：工作台状态全部出自工程数据库（readWorkbenchState），
				// 卡与候选版本原样装回——任何重新发射的准备请求此刻已经让严格
				// 重放炸掉（missing.log 在根目录落成，下面断言它不存在）。
				// pendingRoute 带着第一程的 ?card=<角色>——工作台中区一次只渲染
				// 一张卡，画风卡的断言前先点回画风 rail 行（旧确认页一次渲染
				// 全部卡，工作台不是）。
				await expect(
					page.getByRole('heading', { name: /视觉设定/ }),
				).toBeVisible({ timeout: 30_000 })
				await page.getByTestId('visual-rail-item-style').click()
				const styleCard = page.getByRole('region', {
					name: '画风',
					exact: true,
				})
				await expect(styleCard).toBeVisible({ timeout: 60_000 })
				// 零成本重开的第一道证明：准备行连一条重发都没有（missing.log
				// 不存在）而卡已经装回——工作台状态全部出自工程数据库。
				const missing = await readdir(root)
				expect(missing).not.toContain('missing.log')
				// 工作台门禁（spec「画风定稿才画造型候选」）：草稿状态下还没有
				// 任何造型候选——候选是定稿画风后的补画。先定稿画风卡：这一笔
				// 触发主视觉绘制与首批造型候选补画（EPUB 裁入的 costume-epub
				// 与两张批量候选）。等 Ada 组的候选图真正渲染出来。
				await styleCard.getByTestId('card-finalize').click()
				// 定稿画风后 Ada 的角色卡进左栏候选装齐（rail 行带角色名）——
				// 点行进卡，造型区块一套一块（costume-block-uniform）。
				const adaItem = page
					.getByTestId('visual-rail')
					.locator('[data-testid^="visual-rail-item-"]', { hasText: 'Ada' })
				await adaItem.click({ timeout: 60_000 })
				const costume = page.getByTestId('costume-block-uniform')
				// 候选网格的图按 candidate testid 数——costume 块里还有重画行的
				// 基底缩略图（旧确认页没有这块），裸 img 计数多一张。
				const thumbs = costume.locator(
					'[data-testid^="candidate-uniform-"] img',
				)
				await expect(thumbs).toHaveCount(3, { timeout: 60_000 })
				await expect(thumbs.first()).toBeVisible({ timeout: 60_000 })
				await expect
					.poll(() =>
						thumbs.evaluateAll((images) =>
							images.every(
								(image) =>
									!(image instanceof HTMLImageElement) ||
									(image.complete && image.naturalWidth > 0),
							),
						),
					)
					.toBe(true)
				// 手动覆盖（迁移自确认点 1 的改选）：EPUB 裁入的候选是组内第 1 张
				// （source 'epub'），生效指针默认指它。候选格选用是受控 radio——
				// checked 状态要等 restoreVersion 命令回合快照才翻，既不能
				// .check()（受控组件点击后立即断言状态必败）也不能点视觉隐藏
				// 的 input 本身；真实点击面是 label 里的候选格，状态用 poll 等。
				// 点第 2 张改选覆盖 EPUB 默认，再点第 1 张指回，最终落定第 2 张：
				// 覆盖是创作者可控的来回而不是一次性开关，且创作者的选择赢过
				// EPUB 默认。
				const choices = costume.getByRole('radio')
				await expect(choices).toHaveCount(3, { timeout: 15_000 })
				const pickCandidate = async (candidateIndex: number) => {
					await costume
						.getByTestId(`candidate-uniform-1-${candidateIndex}`)
						.click()
					await expect
						.poll(() => choices.nth(candidateIndex - 1).isChecked(), {
							timeout: 15_000,
						})
						.toBe(true)
				}
				await pickCandidate(2)
				await pickCandidate(1)
				await pickCandidate(2)
				// 定稿 Ada 的角色卡：这次定稿让放行门首次成立——第一章自动开工，
				// 工作台弹出去留确认；它不是闸门，点「留下」留在工作台。
				await page.getByTestId('card-finalize').click()
				const started = page.getByRole('dialog')
				await expect(started.getByRole('button', { name: '留下' })).toBeVisible(
					{ timeout: 15_000 },
				)
				await started.getByRole('button', { name: '留下' }).click()
				// 等第一章制作真正开工（章节行出现）再验收工程状态——定稿命令
				// 返回时开工提交已发生，但章节行的持久化与首轮调度是异步的。
				using project = await Project.open(join(folder, 'epub-screening'))
				const series = await project.read(projectFiles.series)
				const [volumeId] = series.volumeIds
				const volume = await project.read(projectFiles.volume(volumeId))
				const [workId] = volume.workIds
				await expect
					.poll(
						async () => {
							using db = new DatabaseSync(
								join(folder, 'epub-screening', 'project.db'),
								{ readOnly: true },
							)
							return db
								.prepare('SELECT count(*) AS n FROM chapter WHERE work_id = ?')
								.get(workId)?.n
						},
						{ timeout: 40_000 },
					)
					.toBeGreaterThan(0)
				// 画风条目：原作彩色插图在创作者没有指定画风时接管画风参考
				// （spec「画风怎么定」第 2 档），定稿时条目转 confirmed——参考图
				// 是两张入选插图经无损 webp 落进 assets/style 的副本，来源标记
				// illustration、描述「原作插图」。这取代确认点 1 时代「主视觉即
				// 画风参考」的旧形状：参考不再经过一次生成，直接衍生自原作插图。
				const style = await project.read(
					projectFiles.style({ level: 'series' }),
				)
				const confirmed = style.entries.find(
					({ status }) => status === 'confirmed',
				)
				expect(confirmed?.source).toEqual({ kind: 'illustration' })
				expect(confirmed?.references).toEqual([
					{
						path: 'assets/style/illustration-illustration-1.webp',
						description: '原作插图',
						origin: 'original',
					},
					{
						path: 'assets/style/illustration-illustration-2.webp',
						description: '原作插图',
						origin: 'original',
					},
				])
				// 参考图衍生自 EPUB 原插图：无损 webp 保住每一个像素——解码后
				// 的位图与原件逐字节一致（无损转换的诚实性证明，替代旧测试里
				// 主视觉对有损覆盖图的字节比对）。
				for (const [index, reference] of (
					confirmed?.references ?? []
				).entries()) {
					const referencePixels = await sharp(
						await project.readFile(reference.path),
					)
						.ensureAlpha()
						.raw()
						.toBuffer()
					const originalPixels = await sharp(
						await project.readFile(
							`source/imports/illustrations/illustration-${index + 1}.png`,
						),
					)
						.ensureAlpha()
						.raw()
						.toBuffer()
					expect(referencePixels.equals(originalPixels)).toBe(true)
				}
				// Ada 的立绘基准已安装进 asset-registry（registry 是作品级文件，
				// 在卷的 work 目录下）：手动覆盖在数据库里落定——visual_current
				// 指针指向第 2 张批量候选（costume-2）而不是 EPUB 默认那张，
				// 安装的 neutral.webp 存在且与候选同尺寸（安装经 saveWebp 重编码，
				// 字节级一致不成立——覆盖的诚实证明是生效指针，不是安装字节）。
				const registryPath = `volumes/${volumeId}/works/${workId}/assets/asset-registry.json`
				const registry = JSON.parse(
					(await project.readFile(registryPath)).toString('utf8'),
				) as { entries: { id: string; status: string; path: string }[] }
				expect(registry.entries).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							id: 'new-character-ada/uniform/neutral',
							status: 'drawn',
						}),
					]),
				)
				// 生效指针的持久真相在工程数据库：覆盖落定在 version 1 的第
				// 2 张候选（candidate_index 2——costume-2.webp，批量候选），
				// 不是第 1 张 EPUB 裁入候选。
				{
					using db = new DatabaseSync(
						join(folder, 'epub-screening', 'project.db'),
						{ readOnly: true },
					)
					const pointer = db
						.prepare(
							`SELECT version, candidate_index AS candidateIndex FROM visual_current
							WHERE work_id = ? AND card_id = 'new-character-ada' AND costume_id = 'uniform'`,
						)
						.get(workId) as
						| { version: number; candidateIndex: number }
						| undefined
					expect(pointer).toEqual({ version: 1, candidateIndex: 2 })
				}
				// 安装的立绘文件按 registry 记录的作品相对路径落盘，与候选同
				// 尺寸（2048×3072 立绘）——它不是 EPUB 默认那一张：数据库里
				// costume-epub 的候选行还在（版本历史完整保留），但生效的是批量
				// 第 2 张。
				const installedEntry = registry.entries.find(
					(entry) => entry.id === 'new-character-ada/uniform/neutral',
				)
				expect(installedEntry).toBeTruthy()
				if (!installedEntry) throw new Error('installed entry missing')
				const installed = await project.readFile(installedEntry.path)
				const { width, height } = await sharp(installed).metadata()
				const chosenMeta = await sharp(
					await project.readFile(
						'candidates/characters/new-character-ada/uniform/costume-2.webp',
					),
				).metadata()
				expect({ width, height }).toEqual({
					width: chosenMeta.width,
					height: chosenMeta.height,
				})
			} finally {
				await app.close()
			}
		} finally {
			// 与 W2–W3 同一约定：KEEP_TEST_TMP=1 保留失败现场（每份约 6MB）。
			if (!process.env.KEEP_TEST_TMP)
				await rm(root, { recursive: true, force: true })
			else console.error('KEEP_TEST_TMP: retained', root)
		}
	})

	test('W3 native quit drains the real creator and the same project resumes after reopening', async () => {
		test.setTimeout(90_000)
		const root = await mkdtemp(join(homedir(), '.m4-gate-quit-'))
		const receipt = join(root, 'shutdown.log')
		const projects = join(root, 'projects')
		await mkdir(projects)
		await writeFile(join(root, '纸船.txt'), first)
		const { app, page } = await launch(root, true)
		const desktopProcess = app.process()
		try {
			await app.evaluate(({ app, utilityProcess }, path) => {
				const fs = process.getBuiltinModule('fs')
				const record = (value: string) => fs.appendFileSync(path, `${value}\n`)
				const fork = utilityProcess.fork
				utilityProcess.fork = (...args) => {
					const worker = fork(...args)
					const send = worker.postMessage.bind(worker)
					worker.postMessage = (message, ports) => {
						if (message?.type === 'shutdown') {
							record('shutdown')
							app.quit()
						}
						return send(message, ports)
					}
					const kill = worker.kill.bind(worker)
					worker.kill = () => {
						record('kill')
						return kill()
					}
					worker.once('exit', (code) => record(`worker-exit:${code}`))
					return worker
				}
				app.on('will-quit', () => record('app-quit'))
			}, receipt)
			const before = await page.evaluate(() => window.novelive.host.appState())
			await page.evaluate(() => window.novelive.host.restartCreator())
			await expect
				.poll(
					async () =>
						(await page.evaluate(() => window.novelive.host.appState()))
							.generation,
				)
				.toBeGreaterThan(before.generation)
			await expect(
				page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
			).toHaveText('创作端已就绪')
			await call(page, 'config.update', configuration)
			await importBook(app, page, join(root, '纸船.txt'), projects)
			await page.getByRole('button', { name: '跳过核对' }).click()
			await page.getByRole('button', { name: '开始制作' }).click()
			await expect(page).toHaveURL(/#\/work\//)
			const project = join(projects, '纸船')
			const {
				workIds: [workId],
			} = await json(join(project, 'volumes/v0001/volume.json'))
			await page.evaluate((id) => {
				location.hash = `/work/${id}/visual`
			}, workId)
			// 视觉设定工作台（task 06）：TXT 没有角色——工作台上只有画风卡。
			// 等它带草稿状态出现即准备落定（首轮候选对 TXT 而言不存在，
			// 定稿画风卡即放行第一章）。
			const styleCard = page.getByRole('region', { name: '画风', exact: true })
			await expect(page.getByRole('heading', { name: /视觉设定/ })).toBeVisible(
				{ timeout: 30_000 },
			)
			await expect(styleCard).toBeVisible({ timeout: 60_000 })
			await expect(styleCard.getByTestId('card-finalize')).toBeVisible({
				timeout: 30_000,
			})
			await app.evaluate(({ dialog }, path) => {
				dialog.showMessageBox = async (
					first: Electron.BaseWindow | Electron.MessageBoxOptions,
					second?: Electron.MessageBoxOptions,
				) => {
					const options = 'message' in first ? first : second
					process
						.getBuiltinModule('fs')
						.appendFileSync(
							path,
							`${options?.buttons?.[1] ?? 'unexpected-prompt'}\n`,
						)
					return { response: 1, checkboxChecked: false }
				}
			}, receipt)
			// 定稿画风卡：唯一的第一章放行条件，这次定稿同时触发主视觉绘制
			// 与第一章开工（无角色卡要定）。工作台弹出去留确认（web 弹窗，
			// 不是原生 showMessageBox）——它只是提示，制作已在后台开工；
			// 点「留下」关掉它再验证烧钱的任务行出现。
			await styleCard.getByTestId('card-finalize').click()
			await page
				.getByRole('dialog')
				.getByRole('button', { name: '留下' })
				.click({ timeout: 15_000 })
			using db = new DatabaseSync(join(project, 'project.db'), {
				readOnly: true,
			})
			await expect
				.poll(
					() =>
						db
							.prepare(
								"SELECT count(*) AS n FROM task WHERE status = 'running'",
							)
							.get()?.n,
				)
				.toBeGreaterThan(0)
			const exited = once(desktopProcess, 'exit')
			await app.evaluate(({ app }) => {
				setImmediate(() => app.quit())
			})
			expect(await exited).toEqual([0, null])
			expect(await readFile(receipt, 'utf8')).toBe(
				'停止并退出\nshutdown\nworker-exit:0\napp-quit\n',
			)
			const reopened = await launch(root, true)
			try {
				const snapshot = () => call(reopened.page, 'production.get', { workId })
				expect((await snapshot()).status).toBe('stopped')
				expect(
					db
						.prepare("SELECT count(*) AS n FROM task WHERE status = 'running'")
						.get()?.n,
				).toBe(0)
				// 队列恢复是异步的：创作者看到作品条目在队列抽屉里以
				// 停止态出现才点继续——恢复还没落地时点击等同于对空气
				// 发命令。等快照透出 stopped 再点（上方已断言一次；这里
				// 轮询到它稳定透出为止——恢复完成后 status 不再翻）。
				await expect
					.poll(async () => (await snapshot()).status, { timeout: 15_000 })
					.toBe('stopped')
				await call(reopened.page, 'production.continue', { workId })
				await expect
					.poll(async () => (await snapshot()).phase, { timeout: 40_000 })
					.toBe('confirm-first')
				expect(
					db
						.prepare(
							"SELECT user_state FROM chapter WHERE work_id = ? AND chapter_id = 'ch0001'",
						)
						.get(workId)?.user_state,
				).toBe('published')
			} finally {
				await reopened.app.close()
			}
		} finally {
			if (
				desktopProcess.exitCode === null &&
				desktopProcess.signalCode === null
			)
				await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})

	test('W1 five formats, EPUB fallback, notes, manual illustrations and scanned PDF', async () => {
		test.setTimeout(90_000)
		const root = await mkdtemp(join(homedir(), '.m4-gate-formats-'))
		const projects = join(root, 'projects')
		await mkdir(projects)
		const books = await writeFormatBooks(root)
		const { app, page } = await launch(root)
		try {
			for (const book of books) {
				const external =
					book.name === 'epub-nav'
						? ['character.png', 'scene.png'].map((name) =>
								join(
									process.cwd(),
									'tests/fixtures/source/epub/synthetic',
									name,
								),
							)
						: []
				await importBook(app, page, book.path, projects, false, external)
				await expect(
					page.locator('[aria-current="step"]', { hasText: '核对信息' }),
				).toBeVisible()
				const projectDir = join(projects, book.name)
				if (book.name.startsWith('epub')) {
					const language = page.getByRole('combobox', { name: /原文语言/ })
					await expect(language).toHaveValue('en-US')
					await expect(language.locator('option:checked')).toHaveText('en-US')
				}
				const report = await json(join(projectDir, 'source/import-report.json'))
				expect(report.structure.volumes).toHaveLength(1)
				expect(report.structure.volumes[0].chapters).toHaveLength(1)
				expect(
					report.structure.volumes[0].chapters[0].paragraphs.length,
				).toBeGreaterThan(0)
				await page.getByRole('button', { name: '下一步', exact: true }).click()
				await expect(
					page.locator('[aria-current="step"]', { hasText: '视觉想法' }),
				).toBeVisible()
				// 视觉想法（task 09）：本机参考图在这一步选取；插图勾选上限 3 张
				// 只数插图，不再和参考图共享。
				if (external.length) {
					await pickVisualReferences(page)
					await expect(page.getByText('character.png')).toBeVisible()
					await expect(page.getByText('scene.png')).toBeVisible()
				}
				const images = page
					.getByRole('group', { name: '插图参考（最多 3 张）' })
					.getByRole('checkbox')
				if (book.name === 'docx' || book.name.startsWith('epub')) {
					await expect(images).toHaveCount(2)
					await expect(images.first()).not.toBeChecked()
					expect(report.visualIdea?.references ?? []).toHaveLength(0)
					await images.first().check()
					// 两张插图都勾得上：参考图不再占用插图的上限。
					await expect(images.last()).toBeEnabled()
					await images.last().check()
					await expect(images.first()).toBeChecked()
					await images.last().uncheck()
				}
				await capture(page, `w1-${book.name}`)
				await page.getByRole('button', { name: '开始制作' }).click()
				await expect(page).toHaveURL(/#\/work\//)
				using project = await Project.open(projectDir)
				const series = await project.read(projectFiles.series)
				const volume = await project.read(
					projectFiles.volume(series.volumeIds[0]),
				)
				const work = await project.read(
					projectFiles.work(volume.volumeId, volume.workIds[0]),
				)
				expect(work.chapterIds).toHaveLength(1)
				if (book.name.startsWith('epub')) expect(work.language).toBe('en-US')
				const text = (
					await project.readFile(projectFiles.chapterText(work.chapterIds[0]))
				).toString()
				expect(text).not.toMatch(/Translator note|www\.example/)
				expect(text).toContain('Last body sentence.')
				expect(
					(
						await project.readFile(
							projectFiles.chapterNotes(work.chapterIds[0]),
						)
					).toString(),
				).toContain('Translator note')
				expect(
					await readFile(
						join(
							projectDir,
							'source',
							`original.${book.name.startsWith('epub') ? 'epub' : book.name}`,
						),
					),
				).toEqual(await readFile(book.path))
				const saved = await json(join(projectDir, 'source/import-report.json'))
				expect(saved.selectedIllustrations).toHaveLength(
					book.name === 'docx' || book.name.startsWith('epub') ? 1 : 0,
				)
				if (book.name.startsWith('epub')) {
					const [selected, skipped] = report.illustrations
					expect(saved.selectedIllustrations).toEqual([selected.id])
					const embedded = `source/references/${selected.id}.png`
					expect(await project.readFile(embedded)).toEqual(
						await project.readFile(selected.cachePath),
					)
					// 本机参考图落在视觉想法的 visual-NN 命名空间，与插图副本错开。
					expect(saved.visualIdea.references).toEqual(
						external.length
							? [
									'source/references/visual-01.png',
									'source/references/visual-02.png',
								]
							: [],
					)
					for (const [index, source] of external.entries())
						expect(
							await project.readFile(saved.visualIdea.references[index]),
						).toEqual(await readFile(source))
					expect(
						await readdir(join(projectDir, 'source/references')),
					).not.toContain(`${skipped.id}.png`)
				}
			}
			await importBook(app, page, join(root, 'scan.pdf'), projects)
			await expect(page.getByText(/扫描版 PDF 暂不支持识别文字/)).toBeVisible()
			await capture(page, 'w1-scanned-pdf')
			const legacySource = join(root, 'legacy.txt')
			await writeFile(legacySource, first)
			const legacy = await call(page, 'import.file', {
				sourcePath: legacySource,
				folder: projects,
				title: '旧版 TXT 入口',
				encoding: 'utf-8',
			})
			expect(legacy).toMatchObject({ status: 'ready', format: 'txt' })
			expect(
				await readFile(
					join(projects, '旧版 TXT 入口', 'source/original.txt'),
					'utf8',
				),
			).toBe(first)
		} finally {
			await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})

	test('W2–W3 continuous series, scheduling, crash recovery, waiting notifications and actual usage', async () => {
		test.setTimeout(180_000)
		const root = await mkdtemp(join(homedir(), '.m4-gate-production-'))
		const projects = join(root, 'projects')
		await mkdir(projects)
		for (const [name, text] of [
			['纸船.txt', first],
			['远行.md', joined],
			['山路.txt', other],
		])
			await writeFile(join(root, name), text)
		const { app, page } = await launch(root, true)
		try {
			await app.evaluate(({ app, Notification, ipcMain, powerSaveBlocker }) => {
				const state = {
					notices: [] as Electron.Notification[],
					waits: [] as unknown[],
					started: [] as number[],
					stopped: [] as number[],
				}
				Object.assign(app, { m4: state })
				Notification.isSupported = () => true
				Notification.prototype.show = function () {
					state.notices.push(this)
				}
				ipcMain.on('novelive:player-waiting', (_event, workId) =>
					state.waits.push(workId),
				)
				const start = powerSaveBlocker.start.bind(powerSaveBlocker)
				const stop = powerSaveBlocker.stop.bind(powerSaveBlocker)
				powerSaveBlocker.start = (type) => {
					const id = start(type)
					state.started.push(id)
					return id
				}
				powerSaveBlocker.stop = (id) => {
					state.stopped.push(id)
					return stop(id)
				}
			})
			await call(page, 'config.update', configuration)
			const projectA = join(projects, '纸船')
			await importBook(app, page, join(root, '纸船.txt'), projects)
			await page.getByRole('button', { name: '跳过核对' }).click()
			await page.getByRole('button', { name: '开始制作' }).click()
			await expect(page).toHaveURL(/#\/work\//)
			const a = (await json(join(projectA, 'volumes/v0001/volume.json')))
				.workIds[0] as string
			const snapshot = (workId: string) =>
				call(page, 'production.get', { workId })
			const queue = () => call(page, 'production.getQueue', {})
			// 视觉设定工作台（task 06）：确认点 1 的三选一被卡片定稿取代。
			// TXT 没有角色——工作台上只有画风卡，定稿它即放行第一章
			// （firstChapterReady 当场成立：开工提交章节行并恢复调度）。
			// visual() 导航进工作台并等准备落定（画风卡草稿出现）；
			// confirm() 定稿画风卡、关掉去留提示、确定性等到开工提交。
			const visual = async (workId: string) => {
				await page.evaluate((id) => {
					location.hash = `/work/${id}/visual`
				}, workId)
				await expect(
					page
						.getByRole('navigation', { name: '作品导航' })
						.getByRole('link', { name: '概览', exact: true }),
				).toHaveAttribute('href', `#/work/${workId}`)
				await expect(page.getByTestId('visual-page')).toBeVisible({
					timeout: 30_000,
				})
				await expect(
					page.getByRole('heading', { name: /视觉设定/ }),
				).toBeVisible({ timeout: 30_000 })
				const styleCard = page.getByRole('region', {
					name: '画风',
					exact: true,
				})
				await expect(styleCard).toBeVisible({ timeout: 60_000 })
				await expect(styleCard.getByTestId('card-finalize')).toBeVisible({
					timeout: 30_000,
				})
			}
			// confirm() 定稿画风卡、关掉去留提示、确定性等到开工提交。
			const confirm = async (workId: string) => {
				await page
					.getByRole('region', { name: '画风', exact: true })
					.getByTestId('card-finalize')
					.click()
				// 触发开工的那次定稿弹去留确认（提示不是闸门，制作已在后台
				// 开工）——点「留下」关掉它，工作台不退役。
				await page
					.getByRole('dialog')
					.getByRole('button', { name: '留下' })
					.click({ timeout: 15_000 })
				// 开工提交即章节行落库：相位离开 preview/confirm-visual 的证明
				// 是 confirm-first 或 producing（confirm-visual 已随确认点 1
				// 废止，永远不会经过）。
				await expect
					.poll(async () => (await snapshot(workId)).phase, { timeout: 40_000 })
					.not.toBe('preview')
			}
			await visual(a)
			await confirm(a)
			await expect
				.poll(async () => (await snapshot(a)).phase, { timeout: 40_000 })
				.toBe('confirm-first')
			// 纯文字兜底作品的画风条目写在作品级（entryOwner 取作品层），主视觉
			// 随之落在作品目录 volumes/v0001/works/<id>/assets/style/main-visual.webp
			// ——task 06 的归属语义，visual-workbench-scheduling 集成测试钉死同一
			// 形状。系列级 assets/style/main-visual.webp 只在一部参照系级条目
			// 画主视觉时才出现，这条 TXT 流程里不存在。
			const protectedFiles = [
				`volumes/v0001/works/${a}/assets/style/main-visual.webp`,
				'volumes/v0001/volume.json',
				`volumes/v0001/works/${a}/work.json`,
			]
			const bibleFiles = async (dir: string): Promise<string[]> =>
				(
					await Promise.all(
						(
							await readdir(dir, { withFileTypes: true })
						).map(async (entry) =>
							entry.isDirectory()
								? bibleFiles(join(dir, entry.name))
								: [join(dir, entry.name)],
						),
					)
				).flat()
			const saved = new Map<string, Buffer>()
			for (const path of [
				...protectedFiles.map((path) => join(projectA, path)),
				...(await bibleFiles(join(projectA, 'bible'))),
			])
				saved.set(path, await readFile(path))
			await importBook(app, page, join(root, '远行.md'), projectA, true, [], {
				volume: '第二卷 远行',
				chapters: ['第三章 海岸', '第四章 灯塔'],
			})
			await expect(page.getByRole('region', { name: '新增卷' })).toContainText(
				'第二卷 远行',
			)
			for (const [path, bytes] of saved)
				expect(await readFile(path)).toEqual(bytes)
			const series = await json(join(projectA, 'series.json'))
			expect(series.volumeIds).toHaveLength(2)
			const v2 = series.volumeIds[1] as string
			const a2 = (await json(join(projectA, `volumes/${v2}/volume.json`)))
				.workIds[0] as string
			// D2 显式开始契约：加入系列不会替创作者开始新卷——成功页的「进入
			// 作品」打开新卷作品页，制作面板的「开始制作」才是唯一起点。这里
			// 发出同一个命令（production.start），和 UI 按钮走完全相同的入口。
			// 新卷复用系列已确认的主视觉（visual inheritance）：它没有自己的
			// 主视觉确认门，准备完成后直接 queue.start 进队。启动后确定性等待
			// 准备行出现（不靠固定 sleep），证明命令真的点燃了准备。
			await call(page, 'production.start', { workId: a2 })
			await expect
				.poll(async () => (await snapshot(a2)).preparation?.status, {
					timeout: 40_000,
				})
				.not.toBeUndefined()
			await page.getByRole('link', { name: '书库', exact: true }).click()
			await importBook(app, page, join(root, '山路.txt'), projects)
			await page.getByRole('button', { name: '跳过核对' }).click()
			await page.getByRole('button', { name: '开始制作' }).click()
			await expect(page).toHaveURL(/#\/work\//)
			const projectB = join(projects, '山路')
			const b = (await json(join(projectB, 'volumes/v0001/volume.json')))
				.workIds[0] as string
			await visual(b)
			// 新卷有两章：第一章做完停在确认点 2 让出制作槽，继续后第二章
			// 还没做——a2 如实排回队列，不会做完离场。b 还停在视觉设定工作台
			// 的草稿卡上：第一章的章节行只在定稿放行后提交，在此之前它从未
			// 进过制作槽——制作槽空着，a2 的第一章正是在这段空档连续做完的
			// （同一时间只有一部作品在制作，a2 与谁都未重叠）。队列如实呈现
			// 两种「不占槽」：a 与 a2 是 awaiting_confirm（成品已出、停确认点），
			// b 是 preparing done（准备跑完、烧钱为零，只等创作者定稿）。
			await expect
				.poll(
					async () =>
						(await queue()).inactive
							.filter((work) => work.status === 'awaiting_confirm')
							.map((work) => work.link.workId)
							.sort(),
					{ timeout: 40_000 },
				)
				// a 与 a2 都停在第一章确认点——停在确认点等处理的作品如实
				// 让出制作槽。b 不在此列：它还没到确认点，它连第一章都还没
				// 开工——这正是「工作台停草稿的作品不阻塞制作调度」的队列形状。
				.toEqual([a, a2].sort())
			// b 的诚实队列形状：准备 done、不占槽、不入队——它烧的钱已经
			// 归零，唯一的门槛是创作者还没定稿画风卡。
			{
				// unavailable 行没有作品链接（绑定都解不开）——过滤出携带
				// link 的队列形状再按 workId 找 b。
				const linked = (await queue()).inactive.filter((work) => 'link' in work)
				const entry = linked.find((work) => work.link.workId === b)
				expect(entry?.status).toBe('preparing')
				expect(
					entry?.status === 'preparing' ? entry.preparation.status : null,
				).toBe('done')
				const q = await queue()
				expect(q.active).toBeNull()
				expect(q.queued.map((work) => work.link.workId)).not.toContain(b)
			}
			await confirm(b)
			// visual inheritance（task 06 工作台形状）：新卷复用系列已确认的
			// 画风——它不注册自己的画风卡（系列级事实不是工作台行），快照的
			// visual.cards 为空而两道放行门都成立（styleFinal 经系列级
			// fallthrough，firstChapterReady 随之）；继承的准备一路跑到开工，
			// 相位不经任何视觉确认点（该相位已随确认点 1 废止）。视觉活动
			// 本身发生过（准备 done + 章节行已提交），所以工作台快照在而
			// 非 null——空卡即继承的诚实形状。
			const inheritedVisual = (await snapshot(a2)).visual
			expect(inheritedVisual).not.toBeNull()
			expect(inheritedVisual?.cards).toEqual([])
			expect(inheritedVisual?.gates).toEqual({
				styleFinal: true,
				firstChapterReady: true,
			})
			expect((await snapshot(a2)).phase).not.toBe('confirm-visual')
			expect(await readFile(join(projectA, protectedFiles[0]))).toEqual(
				saved.get(join(projectA, protectedFiles[0])),
			)
			// 确定性等到 a2 也停在第一章确认点：严格证明继承主视觉的准备一路
			// 跑完、第一章成品产出，而不是凭一次快照猜。
			await expect
				.poll(async () => (await snapshot(a2)).phase, { timeout: 40_000 })
				.toBe('confirm-first')
			// a、a2 与 b 此刻都停在第一章确认点（确认点 1 废止后唯一的停驻点）。
			// 队列编排的诚实新等价：先继续 b——它独占制作槽开做第二章；
			// 再继续 a2、a（enqueueFirst——后继续的更靠前，故先 a2 后 a，
			// a 在队首），两卷都以原顺序 [a, a2] 排进队列、b 仍在制作槽。
			// requeue→入队持久化是异步的，确定性轮询到位而不是读死值。
			await call(page, 'production.continue', { workId: b })
			await expect
				.poll(async () => (await queue()).active?.link.workId, {
					timeout: 40_000,
				})
				.toBe(b)
			await call(page, 'production.continue', { workId: a2 })
			await call(page, 'production.continue', { workId: a })
			await expect
				.poll(
					async () => (await queue()).queued.map((work) => work.link.workId),
					{ timeout: 40_000 },
				)
				.toEqual([a, a2])
			const ordered = await queue()
			expect(ordered.active?.link.workId).toBe(b)
			expect(ordered.queued.map((work) => work.link.workId)).toEqual([a, a2])
			await page.getByRole('button', { name: /全局制作状态/ }).click()
			const queuedRows = page
				.getByRole('list', { name: '排队中' })
				.getByRole('listitem')
			const titles = ordered.queued.map(({ title }) => title)
			await expect(queuedRows).toHaveText(
				titles.map((title) => new RegExp(title)),
			)
			await queuedRows.last().getByRole('button', { name: /提前/ }).click()
			await expect(queuedRows).toHaveText(
				[...titles].reverse().map((title) => new RegExp(title)),
			)
			expect((await queue()).queued.map((work) => work.link.workId)).toEqual([
				a2,
				a,
			])
			await queuedRows.first().getByRole('button', { name: /延后/ }).click()
			await expect(queuedRows).toHaveText(
				titles.map((title) => new RegExp(title)),
			)
			expect((await queue()).queued.map((work) => work.link.workId)).toEqual([
				a,
				a2,
			])
			await queuedRows.last().getByRole('button', { name: /提前/ }).click()
			await expect(queuedRows).toHaveText(
				[...titles].reverse().map((title) => new RegExp(title)),
			)
			expect((await queue()).active?.link.workId).toBe(b)
			await capture(page, 'w2-reordered')
			const before = await page.evaluate(() => window.novelive.host.appState())
			await app.evaluate(({ app }) => {
				const child = app
					.getAppMetrics()
					.find((metric) => metric.name === 'Novelive Creator')
				if (!child) throw new Error('Creator missing')
				process.kill(child.pid, 'SIGKILL')
			})
			await expect
				.poll(
					async () =>
						(await page.evaluate(() => window.novelive.host.appState()))
							.generation,
				)
				.toBeGreaterThan(before.generation)
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await expect
				.poll(
					async () =>
						(await queue()).inactive.filter(
							(work) => work.status === 'paused' && work.reason === 'crashed',
						).length,
				)
				.toBe(3)
			await expect(page.getByText('异常退出后已暂停').first()).toBeVisible()
			const paused = await Promise.all([a, a2, b].map(snapshot))
			const frozen = await queue()
			await page.waitForTimeout(650)
			expect(await queue()).toEqual(frozen)
			expect(await Promise.all([a, a2, b].map(snapshot))).toEqual(paused)
			await capture(page, 'w2-crashed-paused')
			await page
				.getByRole('dialog', { name: '制作队列' })
				.getByRole('button', { name: '关闭', exact: true })
				.click()
			// 崩溃打在第二章制作中途还是排队里无法预知：在槽上的（b）第一次
			// 继续把中断的章节重新做完——若它恰好停在确认点 2 还要再一次继续
			// 才放行；排队里的（a2）一次继续直接把剩余章节做完。两种都是诚实
			// 的恢复，所以每部作品至多两次继续——超出这个上界说明恢复被卡死，
			// 必须报错而不是靠重试把饿死的队列泵蒙混过去。
			for (const id of [b, a2]) {
				for (
					let continues = 0;
					(await snapshot(id)).phase !== 'done' && continues < 2;
					continues++
				) {
					await call(page, 'production.continue', { workId: id })
					if (continues === 0) {
						// 第一次继续必须真的把作品从崩溃暂停里拉出来：它要么占了
						// 制作槽（active），要么如实排进队列（queued）。两者都不见
						// 就是队列泵饿死了——确定性轮询到这个形状，等不出来立即失败，
						// 而不是靠后面的重试蒙混过去。
						await expect
							.poll(
								async () => {
									const q = await queue()
									return (
										q.active?.link.workId === id ||
										q.queued.some((work) => work.link.workId === id)
									)
								},
								{ timeout: 40_000 },
							)
							.toBe(true)
					}
					// 继续是异步的：等这次继续的产物落定（离开制作中、到达确认点
					// 或 done），再决定是否需要第二次继续。
					await expect
						.poll(async () => (await snapshot(id)).phase, { timeout: 40_000 })
						.not.toBe('producing')
				}
				expect(
					(await snapshot(id)).phase,
					`${id} did not finish within 2 continues after the crash — recovery is stuck`,
				).toBe('done')
				expect(
					(await snapshot(id)).chapters.every((c) => c.status === 'published'),
				).toBe(true)
			}
			await page.evaluate((id) => {
				location.hash = `/work/${id}/play`
			}, a)
			await expect(page.locator('canvas')).toBeVisible()
			await expect(page.locator('.nl-text-display')).toHaveText(
				'一只纸船驶向灯火。',
			)
			expect(
				await readFile(join(projectA, 'source/original.txt'), 'utf8'),
			).toBe(first)
			for (let i = 0; i < 3; i++)
				await page.locator('canvas').click({ position: { x: 20, y: 20 } })
			await expect(page.locator('.nl-chapter-wait')).toContainText('下一章')
			await expect
				.poll(() =>
					app.evaluate(
						({ app }) =>
							(app as typeof app & { m4: { waits: unknown[] } }).m4.waits,
					),
				)
				.toContain(a)
			await capture(page, 'w3-real-player-waiting')
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].hide(),
			)
			await call(page, 'production.continue', { workId: a })
			await expect
				.poll(async () => (await snapshot(a)).phase, { timeout: 40_000 })
				.toBe('done')
			const noticeTitles = () =>
				app.evaluate(({ app }) =>
					(
						app as typeof app & { m4: { notices: Electron.Notification[] } }
					).m4.notices
						.filter((notice) => notice.body.startsWith('纸船'))
						.map((notice) => notice.title),
				)
			await expect.poll(noticeTitles).toContain('新章已就绪')
			await expect.poll(noticeTitles).toContain('制作完成')
			await page.evaluate(() => {
				location.hash = '/usage'
			})
			await expect(
				page.getByRole('heading', { name: '用量统计', exact: true }),
			).toBeVisible()
			await app.evaluate(({ app }) =>
				(
					app as typeof app & { m4: { notices: Electron.Notification[] } }
				).m4.notices
					.find((notice) => notice.title === '新章已就绪')
					?.emit('click'),
			)
			await expect(page).toHaveURL(new RegExp(`#/work/${a}/play$`))
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) =>
						BrowserWindow.getAllWindows()[0].isVisible(),
					),
				)
				.toBe(true)
			for (const project of [projectA, projectB]) {
				using db = new DatabaseSync(join(project, 'project.db'), {
					readOnly: true,
				})
				expect(db.prepare('SELECT count(*) AS n FROM chapter').get()?.n).toBe(
					// 纸船 2 章 + 加入的第二卷 2 章（海岸/灯塔）= 4；山路 2 章。
					project === projectA ? 4 : 2,
				)
				expect(
					db
						.prepare('SELECT user_state FROM chapter')
						.all()
						.every((row) => row.user_state === 'published'),
				).toBe(true)
			}
			const usage = await call(page, 'usage.list', {})
			expect(
				usage.records.some(
					({ usage }) => usage.kind === 'text' && usage.inputTokens > 0,
				),
			).toBe(true)
			expect(
				usage.records.some(
					({ usage }) => usage.kind === 'image' && usage.imageCount > 0,
				),
			).toBe(true)
			await page.evaluate(() => {
				location.hash = '/usage'
			})
			await expect(
				page.getByRole('region', { name: '按模型汇总' }),
			).toContainText('devin-swe-2-1')
			await expect(
				page.getByRole('region', { name: '按模型汇总' }),
			).toContainText('offline-art-image')
			await capture(page, 'w3-actual-usage')
			{
				using project = await Project.open(projectA)
				const bible = await readBible(project)
				project.database
					.prepare(
						'INSERT INTO proposal(proposal_id, work_id, kind, prompt, payload, created_at) VALUES (?, ?, ?, ?, ?, 0)',
					)
					.run(
						'河岸过期提醒',
						a,
						'bible',
						'河岸过期提醒',
						JSON.stringify({
							chapterIds: [],
							payload: {
								kind: 'bible',
								volumeId: 'v0001',
								expectedRevision: bibleRevision(bible),
								changes: [
									{
										kind: 'location',
										op: 'update',
										entry: { ...bible.location[0], description: '雨后的河岸' },
									},
								],
							},
						}),
					)
			}
			await page.evaluate((id) => {
				location.hash = `/work/${id}/bible?volume=v0001`
			}, a)
			{
				// 内联冲突复核（取代旧候选与冲突 chip + 接受候选 Drawer）：
				// 头部主操作跳到第一条冲突，对照块就地挂在河岸条目档案内，
				// 渲染提示词与「描述」字段差异，「采用新值」即接受提案。
				const cta = page.getByTestId('bible-conflict-cta')
				await expect(cta).toBeVisible()
				await cta.click()
				const compare = page
					.getByTestId('bible-conflict-compare')
					.filter({ hasText: '河岸过期提醒' })
				await expect(compare).toBeVisible()
				await expect(compare).toContainText('雨后的河岸')
				await compare.getByTestId('bible-adopt-new').click()
			}
			await expect(
				page.getByRole('status').filter({ hasText: '已接受候选' }),
			).toContainText('已标记过期')
			await page.evaluate((id) => {
				location.hash = `/work/${id}/production`
			}, a)
			const staleToggle = page.getByRole('button', { name: /张图过期/ })
			await expect(staleToggle).toBeVisible()
			await staleToggle.click()
			await expect(
				page.getByRole('dialog', { name: '过期图片' }),
			).toContainText('河岸 · Day')
			await capture(page, 'w2-stale-image-reminder')
			await expect
				.poll(() =>
					app.evaluate(({ app, powerSaveBlocker }) => {
						const state = (
							app as typeof app & {
								m4: { started: number[]; stopped: number[] }
							}
						).m4
						return {
							started: state.started.length > 0,
							allStopped: state.started.every(
								(id) =>
									state.stopped.includes(id) && !powerSaveBlocker.isStarted(id),
							),
						}
					}),
				)
				.toEqual({ started: true, allStopped: true })
			expect(
				await readFile(join(root, 'missing.log'), 'utf8').catch(() => ''),
			).toBe('')
		} catch (error) {
			console.error(
				'M4 strict misses:',
				await readFile(join(root, 'missing.log'), 'utf8').catch(() => '(none)'),
			)
			throw error
		} finally {
			await app.close()
			// 失败现场默认也删除：目录在 homedir 下，每个约 6MB，
			// 需要调试现场时显式 KEEP_TEST_TMP=1 保留并打印路径。
			if (!process.env.KEEP_TEST_TMP)
				await rm(root, { recursive: true, force: true })
			else console.error('KEEP_TEST_TMP: retained', root)
		}
	})

	test('W3 real host no-tray, tray reopen and same-profile second instance', async () => {
		// The app under test inherits the suite's shared display (no DISPLAY
		// override in `env`), and its minimize/restore assertions are
		// WM-mediated: on a bare X server `minimize()` is a silent no-op and
		// `isMinimized()` never becomes true.
		const display = process.env.DISPLAY
		if (!display)
			throw new Error('W3 real host requires DISPLAY (run under Xvfb/X11)')
		const wm = await startWindowManager(display)
		try {
			await hostNoTrayTrayReopenAndSecondInstance()
		} finally {
			await wm.close()
		}
	})

	async function hostNoTrayTrayReopenAndSecondInstance() {
		const root = await mkdtemp(join(homedir(), '.m4-gate-host-'))
		await writeFile(join(root, 'gdbus'), '#!/bin/sh\necho "(<false>,)"\n', {
			mode: 0o755,
		})
		const profile = join(root, 'profile')
		const env = {
			...process.env,
			NL_E2E: '1',
			ELECTRON_RENDERER_URL: '',
			NL_REPLAY: 'strict',
			PATH: `${root}:${process.env.PATH}`,
		}
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		try {
			const page = await app.firstWindow()
			await expect(
				page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
			).toHaveText('创作端已就绪')
			const before = await page.evaluate(() => window.novelive.host.appState())
			await app.evaluate(({ app, BrowserWindow, Tray }) => {
				const state = app as typeof app & {
					m4Host: { minimize: number; tray?: Electron.Tray }
				}
				state.m4Host = { minimize: 0 }
				const minimize = BrowserWindow.prototype.minimize
				BrowserWindow.prototype.minimize = function () {
					state.m4Host.minimize++
					minimize.call(this)
				}
				const isDestroyed = Tray.prototype.isDestroyed
				Tray.prototype.isDestroyed = function () {
					state.m4Host.tray = this
					return isDestroyed.call(this)
				}
			})
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].close(),
			)
			await expect
				.poll(() =>
					app.evaluate(
						({ app }) =>
							(app as typeof app & { m4Host: { minimize: number } }).m4Host
								.minimize,
					),
				)
				.toBe(1)
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) => {
						const win = BrowserWindow.getAllWindows()[0]
						return !win.isDestroyed() && win.isMinimized()
					}),
				)
				.toBe(true)
			expect(await call(page, 'debug.sqliteSmoke', {})).toMatchObject({
				ok: true,
			})
			await writeFile(join(root, 'gdbus'), '#!/bin/sh\necho "(<true>,)"\n', {
				mode: 0o755,
			})
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].close(),
			)
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) =>
						BrowserWindow.getAllWindows()[0].isVisible(),
					),
				)
				.toBe(false)
			await app.evaluate(({ app }) =>
				(
					app as typeof app & { m4Host: { tray: Electron.Tray } }
				).m4Host.tray.emit('click'),
			)
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) =>
						BrowserWindow.getAllWindows()[0].isVisible(),
					),
				)
				.toBe(true)
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].hide(),
			)
			const duplicate = spawn(
				require('electron'),
				['apps/desktop', `--user-data-dir=${profile}`],
				{ env, stdio: 'ignore' },
			)
			try {
				await expect.poll(() => duplicate.exitCode).toBe(0)
			} finally {
				if (duplicate.exitCode === null) duplicate.kill()
			}
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) => {
						const window = BrowserWindow.getAllWindows()[0]
						return window.isVisible() && !window.isMinimized()
					}),
				)
				.toBe(true)
			expect(
				(await page.evaluate(() => window.novelive.host.appState())).generation,
			).toBe(before.generation)
			await capture(page, 'w3-host-reopened')
		} finally {
			await app.close()
			await rm(root, { recursive: true, force: true })
		}
	}
})
