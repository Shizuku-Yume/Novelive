import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import sharp from 'sharp'
import { build } from 'vite'
import { Project } from '../../packages/creator/src/project'
import { projectFiles } from '../../packages/format/src/model'
import {
	playerRef,
	playerWorkId,
	seedPlayerProject,
} from '../fixtures/minimal-player'
import { skipOnboarding } from './support/profile'

declare global {
	interface Window {
		fixtureCalls: {
			command: string
			input: {
				chapterId?: string
				edit?: { next: string }
				edits?: { edit: { next: string; kind?: string } }[]
			}
		}[]
		fixtureMode?: string
		fixtureStaleResolved?: boolean
	}
}

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const evidence = 'test-results/evidence/m2-editor'
const firstScene =
	'scene 空屋\nsource p0001\n: 第一句。 #0001\n: 第二句。 #0002\n'
const secondScene = 'scene 门外\nsource p0002\n: 门外的风。 #0003\n'

async function enterAdvancedMode(page: Page) {
	const toggle = page.getByRole('button', { name: '高级模式', exact: true })
	if ((await toggle.getAttribute('aria-pressed')) !== 'true')
		await toggle.click()
}

async function jumpTo(page: Page, line: number | string) {
	await page.getByRole('button', { name: '快捷位置', exact: true }).click()
	await page.getByRole('menuitem', { name: new RegExp(`^${line} ·`) }).click()
}

async function editAndPreview(page: Page, _secondLine = 4) {
	await expect(
		page.getByRole('heading', { name: '编辑器', exact: true }),
	).toBeVisible()
	await expect(page.getByText('这一场的句子', { exact: true })).toBeVisible()
	await expect(page.getByRole('textbox', { name: '剧本文本' })).toHaveCount(0)
	const firstCard = page
		.locator('.editor-sentence-trigger')
		.filter({ hasText: '第一句。' })
	const secondCard = page
		.locator('.editor-sentence-trigger')
		.filter({ hasText: '第二句。' })
	await expect(firstCard).toHaveAttribute('aria-expanded', 'true')
	await secondCard.click()
	await expect(secondCard).toHaveAttribute('aria-expanded', 'true')
	await expect(
		page.getByRole('button', { name: '撤销', exact: true }),
	).toBeDisabled()
	const lineInput = page.getByRole('textbox', { name: '文本', exact: true })
	await lineInput.fill('第二句。 ')
	await expect(
		page.getByRole('button', { name: '保存', exact: true }).first(),
	).toBeEnabled()
	await page.getByRole('button', { name: '放弃修改' }).first().click()
	await expect(
		page.getByRole('button', { name: '保存', exact: true }),
	).toHaveCount(0)
	await expect(
		page.getByRole('button', { name: '撤销', exact: true }),
	).toBeDisabled()
	await page.getByRole('button', { name: '原文对照' }).click()
	const source = page.getByRole('button', { name: '门外原文。', exact: true })
	await source.click()
	await expect(
		page.locator('.editor-sentence-trigger').filter({ hasText: '门外的风。' }),
	).toBeVisible()
	await expect(source).toHaveAttribute('aria-pressed', 'true')
	// 内部 id（p0001 / #0001）不作为可见文本出现在原文对照面板里
	await expect(page.locator('.editor-source-panel')).not.toContainText(
		/p000\d|#[0-9a-f]{4}\b/,
	)
	await page.getByLabel('场景', { exact: true }).selectOption('0')
	await expect(
		page.getByRole('button', { name: '空屋原文。', exact: true }),
	).toHaveAttribute('aria-pressed', 'true')
	await secondCard.click()
	await expect(secondCard).toHaveAttribute('aria-expanded', 'true')
	await lineInput.fill('改过的第二句。')
	await page.getByRole('button', { name: '保存', exact: true }).first().click()
	await expect(
		page.getByRole('button', { name: '保存', exact: true }),
	).toHaveCount(0)
	await expect(
		page.getByRole('button', { name: '撤销', exact: true }),
	).toBeEnabled()
	await page.getByRole('button', { name: '从当前句预览' }).click()
	await expect(page.locator('.nl-text-display')).toHaveText('改过的第二句。')
	await page.getByRole('button', { name: '撤销', exact: true }).click()
	await expect(
		page.locator('.editor-sentence-trigger').filter({ hasText: '改过的' }),
	).toHaveCount(0)
	await secondCard.click()
	await page.getByRole('button', { name: '从当前句预览' }).click()
	await expect(page.locator('.nl-text-display')).toHaveText('第二句。')
	await mkdir(evidence, { recursive: true })
}

test('M2 editor preview locates source and current line, edits, undoes and previews a fixed project', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-m2-editor-'))
	try {
		const root = join(directory, 'project')
		const profile = join(directory, 'profile')
		const png = await sharp({
			create: { width: 32, height: 32, channels: 3, background: '#203060' },
		})
			.png()
			.toBuffer()
		await seedPlayerProject(root, png, png)
		{
			using project = await Project.open(root)
			await project.write(projectFiles.chapter(playerRef), {
				formatVersion: 1,
				chapterId: playerRef.chapterId,
				title: '固定编辑章',
				paragraphIds: ['p0001', 'p0002'],
				sceneIds: ['aaaabbbb', 'ccccdddd'],
				cg: [],
			})
			await project.writeFile(
				projectFiles.chapterText(playerRef.chapterId),
				'空屋原文。\n\n门外原文。',
			)
			await project.writeFile(
				projectFiles.scene(playerRef, 'aaaabbbb'),
				firstScene.replace('source p0001\n', 'source p0001\n@bg room/dusk\n'),
			)
			await project.writeFile(
				projectFiles.scene(playerRef, 'ccccdddd'),
				secondScene.replace('source p0002\n', 'source p0002\n@bg future/day\n'),
			)
		}
		await mkdir(join(profile, 'projects'), { recursive: true })
		await writeFile(join(profile, 'projects', playerWorkId), root)
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: [
				'apps/desktop',
				'--enable-unsafe-swiftshader',
				'--use-gl=angle',
				'--use-angle=swiftshader',
				`--user-data-dir=${profile}`,
			],
			env: {
				...process.env,
				NL_E2E: '1',
				NL_REPLAY: 'strict',
				ELECTRON_RENDERER_URL: '',
				// 宿主是 Wayland 会话时，泄漏的 WAYLAND_DISPLAY / XDG_SESSION_TYPE
				// 会让 Electron 按宿主合成器的分数缩放（如 1.667x）渲染，xvfb 里的
				// 画布纹理被二次重采样，像素断言不再纯净。强制 x11 会话保持 1:1。
				WAYLAND_DISPLAY: '',
				XDG_SESSION_TYPE: 'x11',
				ELECTRON_OZONE_PLATFORM_HINT: 'x11',
			},
		})
		try {
			const page = await app.firstWindow()
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000),
			)
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.evaluate(({ workId, chapterId }) => {
				window.location.hash = `/work/${workId}/edit?chapterId=${chapterId}`
			}, playerRef)
			await editAndPreview(page, 5)
			await expect
				.poll(async () => {
					const { data, info } = await sharp(
						await page.locator('canvas').screenshot(),
					)
						.raw()
						.toBuffer({ resolveWithObject: true })
					// The textbox overlays and clips the bottom of the preview
					// canvas (clipPath on the stage viewport), so only the top strip
					// is guaranteed to show the background. Sample within that strip.
					const offset =
						(Math.floor(info.height * 0.04) * info.width +
							Math.floor(info.width * 0.1)) *
						info.channels
					return Array.from(data.subarray(offset, offset + 3))
				})
				.toEqual([32, 48, 96])
			await page.screenshot({ path: `${evidence}/05-editor-preview.png` })
			const opened = await page.evaluate(
				({ workId, chapterId }) =>
					window.novelive.call('editor.open', { workId, chapterId }).promise,
				playerRef,
			)
			expect(
				opened.registry.entries.find((entry) => entry.id === 'room/dusk')?.path,
			).toMatch(/^editor\/[a-f0-9]{64}\.png$/)
			expect(
				opened.registry.entries.find((entry) => entry.id === 'future/day')
					?.path,
			).toMatch(/^editor\/unavailable\/[a-f0-9]{64}\.png$/)
			const saved = await page.evaluate(
				({ opened, workId }) =>
					window.novelive.call('editor.saveRules', {
						workId,
						target: { scope: 'work' },
						expectedRevision: opened.settingsRevision,
						previous: opened.settings.rules,
						next: ['保留原文'],
					}).promise,
				{ opened, workId: playerWorkId },
			)
			expect(saved.rules).toEqual(['保留原文'])
			await page.evaluate(
				({ editorId, workId, chapterId }) =>
					window.novelive.call('editor.close', { editorId, workId, chapterId })
						.promise,
				{ ...playerRef, editorId: opened.editorId },
			)
			const history = await page.evaluate(
				(input) => window.novelive.call('editor.history', input).promise,
				{ workId: playerWorkId },
			)
			expect(history.entries.map((entry) => entry.origin)).toEqual([
				'creator',
				'undo',
				'creator',
			])
			expect(history.entries.map((entry) => entry.kind)).toEqual([
				'rules',
				'text',
				'text',
			])
			await page.evaluate(() => {
				window.location.hash = '/'
			})
			await expect(
				page.getByRole('heading', { name: '编辑器', exact: true }),
			).toHaveCount(0)
			await page.evaluate(({ workId, chapterId }) => {
				window.location.hash = `/work/${workId}/edit?chapterId=${chapterId}`
			}, playerRef)
			await expect(
				page
					.locator('.editor-sentence-trigger')
					.filter({ hasText: '第二句。' }),
			).toBeVisible()
			await expect(
				page.getByRole('button', { name: '撤销', exact: true }),
			).toBeDisabled()
			await page.getByLabel('场景', { exact: true }).selectOption('1')
			await page.getByRole('button', { name: '从当前句预览' }).click()
			// 错误提示保留原因明细（Details 展开内容），断言用户可见的主信息
			await expect(page.getByRole('alert')).toContainText('无法加载舞台素材')
		} finally {
			await app.close()
		}
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test.describe('contract-render', () => {
	let fixtureJs = ''
	let fixtureCss = ''
	test.beforeAll(async () => {
		const editor = fileURLToPath(
			new URL(
				'../../packages/ui/src/pages/editor/EditorPage.tsx',
				import.meta.url,
			),
		)
		const contract = fileURLToPath(
			new URL('../../packages/creator/src/contract/index.ts', import.meta.url),
		)
		const model = fileURLToPath(
			new URL('../../packages/format/src/model/index.ts', import.meta.url),
		)
		const tokens = fileURLToPath(
			new URL('../../packages/ui/src/styles/tokens.css', import.meta.url),
		)
		const shell = fileURLToPath(
			new URL('../../packages/ui/src/styles/shell.css', import.meta.url),
		)
		const scrollbar = fileURLToPath(
			new URL(
				'../../packages/ui/src/components/ScrollArea.tsx',
				import.meta.url,
			),
		)
		const toast = fileURLToPath(
			new URL('../../packages/ui/src/components/Toast.tsx', import.meta.url),
		)
		const result = await build({
			configFile: false,
			logLevel: 'silent',
			define: { 'process.env.NODE_ENV': JSON.stringify('production') },
			plugins: [
				{
					name: 'editor-contract-fixture',
					resolveId: (id) =>
						id.endsWith('virtual:editor-fixture')
							? '\0editor-fixture'
							: undefined,
					load: (id) =>
						id === '\0editor-fixture'
							? `
		import React from 'react';
		import {createRoot} from 'react-dom/client';
		import {MemoryRouter, Routes, Route} from 'react-router-dom';
		import {compile} from '@earendil-works/pi-schema';
		import {EditorPage} from ${JSON.stringify(editor)};
		import {commands} from ${JSON.stringify(contract)};
		import {defaultWorkSettings} from ${JSON.stringify(model)};
		import ${JSON.stringify(tokens)};
		import ${JSON.stringify(shell)};
		import '@fontsource/noto-sans-sc/chinese-simplified-400.css';
		import {ScrollArea} from ${JSON.stringify(scrollbar)};
		import {ToastProvider} from ${JSON.stringify(toast)};
		const workId = ${JSON.stringify(playerWorkId)};
		let chapter = {workId, chapterId:'ch1', revision:'r1', title:'固定编辑章', paragraphs:[{id:'p0001',text:'空屋原文。'},{id:'p0002',text:'门外原文。'}], scenes:[{sceneId:'aaaabbbb',sourceIds:['p0001'],nvs:${JSON.stringify(firstScene)}},{sceneId:'ccccdddd',sourceIds:['p0002'],nvs:${JSON.stringify(secondScene)}}], markSuggestions:[{id:'mark1',name:'glow',css:'color: var(--color-primary)',perChar:false},{id:'mark2',name:'shade',css:'opacity: 0.5',perChar:true}]};
		if (window.fixtureMode === 'empty') chapter.scenes = [];
		if (window.fixtureMode === 'crlf') chapter.scenes.forEach(scene => scene.nvs = scene.nvs.replaceAll(${JSON.stringify('\n')}, ${JSON.stringify('\r\n')}));
		if (window.fixtureMode === 'leading') chapter.scenes.forEach(scene => scene.nvs = ${JSON.stringify('\n\n')} + scene.nvs);
		if (window.fixtureMode === 'effects') chapter.scenes[0].nvs = ${JSON.stringify('scene 空屋\nsource p0001\n  @caption 标题 wait #0001\n\t:旁白 #0002\n:你好 #0003\n  hero (inner) as 来客:\t你好 #0004\n')};
		if (window.fixtureMode === 'long') chapter.scenes[0].nvs = ${JSON.stringify(`scene 空屋\nsource p0001\n${Array.from({ length: 34 }, (_, i) => `: 第${i + 1}句。 #${(i + 1).toString(16).padStart(4, '0')}`).join('\n')}\n`)};
		let history = [], revision = 1;
		window.fixtureCalls = [];
		window.novelive = {call(command, input) {
			window.fixtureCalls.push({command,input});
			const promise = Promise.resolve().then(() => {
				if (!compile(commands[command].input).check(input)) throw Error('fixture input schema: ' + command);
				if (window.fixtureMode === 'failure') throw Error('[stale_revision] 版本已改变');
				if ((window.fixtureMode === 'stale' || window.fixtureMode === 'stalelatest') && command === 'editor.editLines' && !window.fixtureStaleResolved) {
					window.fixtureStaleResolved = true;
					// 模拟外部改动：第一句被别处改掉了——对比视图左侧应显示它。
					chapter = structuredClone(chapter);
					chapter.scenes[0].nvs = chapter.scenes[0].nvs.replace('第一句。', '外部改过的第一句。');
					chapter.revision = 'r'+(++revision);
					throw {code:'stale_revision',message:'章节已改变，请刷新后重试。'};
				}
				let result;
				if (command === 'editor.open') {
					if (window.fixtureMode === 'unpublished')
						throw {code:'unpublished',message:'章节尚未发布。'};
					history=[]; result={editorId:'opening1',chapter,registry:{formatVersion:1,entries:[]},speakerNames:{},settings:defaultWorkSettings(),settingsRevision:'s1',undoLines:[]}; }
				else if (command === 'editor.close') result={closed:true};
				else if (command === 'editor.editLine' || command === 'editor.editLines') {
					const edits = command === 'editor.editLines' ? input.edits : [{sceneId: input.sceneId, edit: input.edit}];
					const changedAny = edits.some(({edit}) => edit.kind !== 'text' || edit.previous.trim() !== edit.next.trim());
					if (changedAny) {
						history.push({snapshot: structuredClone(chapter), redoEdits: edits.map(({sceneId: sid, edit}) => ({sceneId: sid, edit: {...edit}}))});
						chapter = structuredClone(chapter);
						for (const {sceneId: sid, edit} of edits) {
							const scene = chapter.scenes.find(s=>s.sceneId===sid);
							if (!scene) continue;
							if (edit.kind === 'text') scene.nvs = scene.nvs.replace(edit.previous, edit.next);
							else if (edit.kind === 'insert') {
								const rows = scene.nvs.split('\\n');
								const at = edit.afterLineId === null ? rows.findIndex(r=>/ #[0-9a-f]{4}/.test(r)) : rows.findIndex(r=>r.includes('#'+edit.afterLineId));
								const reinsert = edit.lineId && edit.text.trimEnd().endsWith('#'+edit.lineId);
								const id = reinsert ? edit.lineId : 'f' + Math.floor(Math.random()*0xfff).toString(16).padStart(3,'0');
								const lineText = reinsert ? edit.text.trim() : edit.text + ' #' + id;
								rows.splice(at < 0 ? rows.length : at + (edit.afterLineId === null ? 0 : 1), 0, lineText);
								scene.nvs = rows.join('\\n');
							}
							else if (edit.kind === 'delete') scene.nvs = scene.nvs.split('\\n').filter(r=>!r.includes('#'+edit.lineId)).join('\\n');
							else if (edit.kind === 'move') {
								const rows = scene.nvs.split('\\n');
								const blockIds = edit.block && edit.block.length ? edit.block : [edit.lineId];
								const moved = [];
								for (const moveId of blockIds) {
									const at = rows.findIndex(row=>row.includes('#'+moveId));
									if (at >= 0) moved.push(rows.splice(at, 1)[0]);
								}
								if (moved.length) {
									const anchorAt = edit.afterLineId === null
										? rows.findIndex(row=>/^source(?:\\s|$)/.test(row))
										: rows.findIndex(row=>row.includes('#'+edit.afterLineId));
									rows.splice(anchorAt + 1, 0, ...moved);
								}
								scene.nvs = rows.join('\\n');
							}
						}
						// 与后端 undo 输出一致：insert 重做条目规范化成
						// 带原 id 的重插（lineId 加 id 文本后缀）。
						const top = history[history.length - 1];
						if (top?.redoEdits) {
							for (const entry of top.redoEdits) {
								if (entry.edit.kind !== 'insert' || entry.edit.lineId) continue;
								const scene = chapter.scenes.find(s=>s.sceneId===entry.sceneId);
								const baseText = entry.edit.text.trim();
								const hit = scene?.nvs.split('\\n').find(r=>r.trim().startsWith(baseText));
								const allocated = hit?.match(/ #([0-9a-f]{4})\\s*$/)?.[1];
								if (allocated) entry.edit = {...entry.edit, lineId: allocated, text: baseText + ' #' + allocated};
							}
						}
						chapter.revision='r'+(++revision);
					}
					result=chapter;
				}
				else if (command === 'editor.undo') {
					const popped = history.pop();
					const redoEdits = popped?.redoEdits ?? [];
					chapter = popped?.snapshot ?? chapter;
					chapter.revision='r'+(++revision);
					result={chapter, undoLines: history.map(()=>'aaaabbbb:0001'), undone: redoEdits};
				}
				else if (command === 'editor.resolveMark') { chapter={...chapter,revision:'r'+(++revision),markSuggestions:chapter.markSuggestions.filter(mark=>mark.id!==input.suggestionId)}; result=chapter; }
				else if (command === 'editor.rewriteScene') {
					const proposal={workId,chapterId:'ch1',sceneId:input.sceneId,expectedRevision:input.expectedRevision,proposalId:'rewrite1',hunks:[{id:'h1',afterLineId:null,before:[': 第一句。 #0001'],after:[': 重写第一句。 #0001']},{id:'h2',afterLineId:'0001',before:[': 第二句。 #0002'],after:[': 重写第二句。 #0002']}]};
					window.fixturePendingRewrites=[{kind:'rewrite',pendingId:'pending1',chapterId:'ch1',sceneId:input.sceneId,instruction:'重写要求',createdAt:'2026-12-04T03:00:00Z',hunks:proposal.hunks.length,proposal}];
					result=proposal;
				}
				else if (command === 'editor.applyRewrite') { chapter=structuredClone(chapter); for(const h of input.hunkIds) chapter.scenes[0].nvs=chapter.scenes[0].nvs.replace(h==='h1'?'第一句。':'第二句。',h==='h1'?'重写第一句。':'重写第二句。'); chapter.revision='r'+(++revision); window.fixturePendingRewrites=[]; result=chapter; }
				else if (command === 'editor.pendingResults') result={results:window.fixturePendingRewrites??[]};
				else if (command === 'editor.discardPending') { window.fixturePendingRewrites=[]; result={discarded:true}; }
				else if (command === 'usage.assetRefs') result={sceneCount:0,chapterCount:0};
				else if (command === 'editor.snapshot') result={chapter,settings:defaultWorkSettings(),settingsRevision:'s1',undoLines:history.map(()=>'aaaabbbb:0001')};
				else if (command === 'editor.history') {
					const rewriteBefore = ${JSON.stringify('scene 空屋\nsource p0001\n: 第一句。 #0001\n: 第二句。 #0002\n')};
					const rewriteAfter = rewriteBefore.replace('第一句。','重写后的第一句。').replace('第二句。','重写后的第二句。');
					result={entries:[
						{id:'he3',at:'2026-12-04T03:00:02Z',origin:'agent',kind:'image',chapterId:'ch1',assetId:'bg/room',previous:'history/assets/bgroom/old.webp',next:'assets/bgroom/new.webp'},
						{id:'he2',at:'2026-12-04T03:00:01Z',origin:'agent',kind:'rewrite',chapterId:'ch1',sceneId:'aaaabbbb',previous:rewriteBefore,next:rewriteAfter},
						{id:'he1',at:'2026-12-04T03:00:00Z',origin:'creator',kind:'text',chapterId:'ch1',sceneId:'aaaabbbb',lineId:'0001',previous:': 第一句。',next:': 第一句！'},
					]};
				}
				else if (command === 'editor.resolveHistoryAsset') result={cachePath:'editor/history/abc123.webp'};
				else if (command === 'library.list') result={works:[{workId,title:'固定作品',published:1,chapters:1,reviewPending:false,imported:false,lastActivityAt:0}],unreadable:[]};
				else if (command === 'production.get') result={workId,phase:'producing',status:'producing',visual:null,spend:{inputTokens:0,outputTokens:0,images:0,referenceCostUsd:null},chapters:[{chapterId:'ch1',status:window.fixtureMode==='producing'?'producing':'published',priority:false,...(window.fixtureMode==='producing'?{step:'write'}:{})}]};
				else if (command === 'production.playerStatus') result={chapters:window.fixtureMode==='nochapters'?[]:[{chapterId:'ch1',title:'固定编辑章',published:true,progress:'已发布'}]};
				else throw Error('unhandled fixture command '+command);
				if (!compile(commands[command].output).check(result)) throw Error('fixture output schema: '+command);
				return result;
			}); return {promise,cancel(){}};
		},resourceUrl:path=>path,on(){return ()=>{}}};
		const root=document.createElement('div');root.id='root';document.body.append(root);
		createRoot(root).render(React.createElement(ToastProvider,null,React.createElement(ScrollArea,{style:{height:'100%'}},React.createElement(MemoryRouter,{initialEntries:['/work/'+workId+'/edit'+(window.fixtureMode==='firstchapter'||window.fixtureMode==='nochapters'?'':'?chapterId=ch1')]},React.createElement(Routes,null,React.createElement(Route,{path:'/work/:id/edit',element:React.createElement(EditorPage)}))))));
	`
							: undefined,
				},
			],
			build: {
				write: false,
				lib: {
					entry: 'virtual:editor-fixture',
					name: 'editorFixture',
					formats: ['iife'],
				},
			},
		})
		const bundle = Array.isArray(result) ? result[0] : result
		if (!bundle || !('output' in bundle))
			throw new Error('Missing editor fixture bundle')
		fixtureJs = bundle.output
			.filter((item) => item.type === 'chunk')
			.map((item) => item.code)
			.join('\n')
		fixtureCss = bundle.output
			.flatMap((item) =>
				item.type === 'asset' && item.fileName.endsWith('.css')
					? [String(item.source)]
					: [],
			)
			.join('\n')
	})

	for (const mode of [
		'normal',
		'empty',
		'failure',
		'stale',
		'stalelatest',
		'crlf',
		'leading',
		'effects',
		'long',
		'firstchapter',
		'nochapters',
		'structural',
		'ctrls',
		'history',
		'pendingbanner',
		'unpublished',
		'producing',
	]) {
		test(`M2 editor contract fixture ${mode}`, async () => {
			const profile = await mkdtemp(
				join(tmpdir(), 'novelive-editor-component-'),
			)
			let app: ElectronApplication | undefined
			try {
				skipOnboarding(profile)
				app = await electron.launch({
					executablePath: require('electron'),
					args: ['apps/desktop', `--user-data-dir=${profile}`],
					env: {
						...process.env,
						NL_REPLAY: 'strict',
						ELECTRON_RENDERER_URL: '',
					},
				})
				// 先等主窗口就绪：之后的 window 事件一定属于 fixture 窗口，
				// 不会和主窗口的创建事件竞争。
				await app.firstWindow()
				// about:blank / data: 文档是 opaque origin，Blink 连 localStorage
				// 属性访问本身都会抛 SecurityError；改用一个真实的 file: 页面
				// 承载 fixture，保证 bundle 在带源的文档里初始化。
				const fixturePage = fileURLToPath(
					new URL('./support/editor-fixture.html', import.meta.url),
				)
				const [page] = await Promise.all([
					// 主窗口已在上面 firstWindow() 就绪，此刻唯一的新窗口就是 fixture。
					app.waitForEvent('window'),
					app.evaluate(({ BrowserWindow }, path) => {
						const window = new BrowserWindow({ width: 1400, height: 1440 })
						void window.loadFile(path)
					}, fixturePage),
				])
				await page.evaluate((mode) => {
					Object.assign(window, { fixtureMode: mode })
				}, mode)
				page.on('pageerror', (error) =>
					console.error('Editor fixture:', error.message),
				)
				await page.addStyleTag({ content: fixtureCss })
				await page.addScriptTag({ content: fixtureJs })
				if (mode === 'firstchapter') {
					// 无 chapterId 参数：清单返回后自动落到第一章，编辑器照常打开
					await expect(
						page.getByRole('heading', { name: '编辑器', exact: true }),
					).toBeVisible()
					await expect(
						page
							.locator('.editor-sentence-trigger')
							.filter({ hasText: '第一句。' }),
					).toBeVisible()
					const openCalls = await page.evaluate(() =>
						window.fixtureCalls.filter((c) => c.command === 'editor.open'),
					)
					expect(openCalls).toHaveLength(1)
					expect(openCalls[0].input.chapterId).toBe('ch1')
					// URL 里不得回显章节 id 之外的内部 id，也不得出现 ch0001
					await expect(page.locator('body')).not.toContainText('ch0001')
					return
				}
				if (mode === 'nochapters') {
					// 作品没有章节且未深层链接：展示共享空状态，不打开编辑器
					await expect(page.getByText('这部作品还没有章节')).toBeVisible()
					const openCalls = await page.evaluate(() =>
						window.fixtureCalls.filter((c) => c.command === 'editor.open'),
					)
					expect(openCalls).toHaveLength(0)
					await expect(page.locator('body')).not.toContainText('ch0001')
					return
				}
				if (mode === 'empty') {
					await expect(page.getByText('本章还没有剧本')).toBeVisible()
					await expect(
						page.getByRole('button', { name: '从当前句预览' }),
					).toBeDisabled()
					return
				}
				if (mode === 'failure') {
					const alert = page.getByRole('alert')
					await expect(alert).toContainText('内容刚在别处更新过')
					await expect(alert.locator('pre')).toContainText('版本已改变')
					return
				}
				if (mode === 'long') {
					await enterAdvancedMode(page)
					const trigger = page.getByRole('button', {
						name: '快捷位置',
						exact: true,
					})
					await trigger.click()
					const menu = page.getByRole('menu', { name: '快捷位置', exact: true })
					await expect(menu.getByRole('menuitem')).toHaveCount(34)
					const viewport = menu.locator('[data-scroll-viewport]')
					await expect(viewport).toHaveCSS('scrollbar-width', 'none')
					expect(
						await viewport.evaluate((el) => el.scrollHeight > el.clientHeight),
					).toBe(true)
					await expect(menu.locator('[data-active]')).toHaveCount(1)
					await page.keyboard.press('End')
					await expect(menu.getByRole('menuitem').last()).toBeFocused()
					await page.keyboard.press('Enter')
					await expect(
						page.getByText('当前行 36', { exact: true }),
					).toBeVisible()
					await expect(menu).not.toBeVisible()
					await trigger.press('ArrowDown')
					await expect(menu.getByRole('menuitem').first()).toBeFocused()
					await page.keyboard.press('Escape')
					await expect(trigger).toBeFocused()
					await trigger.click()
					await menu.getByRole('menuitem').last().scrollIntoViewIfNeeded()
					await page.screenshot({ path: `${evidence}/05-editor-jump-menu.png` })
					await menu.getByRole('menuitem').last().click()
					await expect(
						page.getByText('当前行 36', { exact: true }),
					).toBeVisible()
					const scroller = page.locator('.editor-code .cm-scroller')
					expect(
						await scroller.evaluate((el) => el.scrollHeight > el.clientHeight),
					).toBe(true)
					const track = page.locator('.editor-code > [data-active]')
					await expect(track).toHaveCount(1)
					await scroller.evaluate((el) => {
						el.scrollTop = 0
					})
					await expect(track).toHaveAttribute('data-active', 'true')
					await page.screenshot({ path: `${evidence}/05-editor-scrollbar.png` })
					return
				}
				if (mode === 'effects') {
					await enterAdvancedMode(page)
					const editor = page.getByRole('textbox', { name: '剧本文本' })
					await expect(editor).toContainText('标题')
					for (const [line, next] of [
						// next 是去掉行首缩进的纯内容（协议按 trim 后的文本传输，
						// 后端落盘时保留原缩进）。
						['3', '@caption {em}{/em}标题 wait #0001'],
						['4', ':{em}{/em}旁白 #0002'],
						['5', ':{em}{/em}你好 #0003'],
						['6', 'hero (inner) as 来客:\t{em}{/em}你好 #0004'],
					]) {
						await jumpTo(page, line)
						await page
							.getByRole('button', { name: '强调', exact: true })
							.click()
						await expect(editor).toContainText('{em}{/em}')
						await page
							.getByRole('button', { name: '保存', exact: true })
							.click()
						await expect(
							page.getByRole('button', { name: '保存', exact: true }),
						).toHaveCount(0)
						const calls = await page.evaluate(() => window.fixtureCalls)
						// 多行批次保存（ED-3）：保存走 editor.editLines，
						// 编辑详情在 edits[0].edit 里。
						expect(
							calls.filter((call) => call.command === 'editor.editLines').at(-1)
								?.input.edits?.[0]?.edit.next,
						).toBe(next)
						await page
							.getByRole('button', { name: '撤销', exact: true })
							.click()
						await expect(editor).not.toContainText('{em}{/em}')
					}
					return
				}
				if (mode === 'leading') {
					await enterAdvancedMode(page)
					await expect(
						page.getByRole('textbox', { name: '剧本文本' }),
					).toContainText('第一句。')
					for (const [line, text] of [
						['5', '第一句。'],
						['6', '第二句。'],
					]) {
						await jumpTo(page, line)
						await page.getByRole('button', { name: '从当前句预览' }).click()
						await expect(page.locator('.nl-text-display')).toHaveText(text)
					}
					await page.getByLabel('场景', { exact: true }).selectOption('1')
					await page.getByRole('button', { name: '从当前句预览' }).click()
					await expect(page.locator('.nl-text-display')).toHaveText(
						'门外的风。',
					)
					return
				}
				if (mode === 'crlf') {
					await expect(
						page
							.locator('.editor-sentence-trigger')
							.filter({ hasText: '第一句。' }),
					).toBeVisible()
					await expect(
						page.getByRole('button', { name: '保存', exact: true }),
					).toHaveCount(0)
					await editAndPreview(page)
					return
				}
				if (mode === 'stale') {
					await enterAdvancedMode(page)
					const editor = page.getByRole('textbox', { name: '剧本文本' })
					await expect(editor).toContainText('第一句。')
					await jumpTo(page, 3)
					await editor.press('End')
					await editor.press('Home')
					await editor.press('ArrowRight')
					await editor.press('ArrowRight')
					await page.keyboard.insertText('草稿')
					await page.getByRole('button', { name: '保存', exact: true }).click()
					// ED-7：stale 不再是报错绝境——弹出对比视图，左边最新版本、
					// 右边我的草稿；两种解法都要走通。
					const dialog = page.getByRole('dialog')
					await expect(
						dialog.getByText('本章已被修改，对照两个版本'),
					).toBeVisible()
					await expect(
						dialog.locator('.editor-compare-column').first(),
					).toContainText('外部改过的第一句。')
					await expect(
						dialog.locator('.editor-compare-column').last(),
					).toContainText('草稿')
					await mkdir(evidence, { recursive: true })
					await page.screenshot({ path: `${evidence}/s2-compare-view.png` })
					// 采用我的版本：以最新 revision 重放草稿差异，落盘的是草稿内容。
					await dialog
						.getByRole('button', {
							name: '采用我的版本（覆盖他们的改动）',
							exact: true,
						})
						.click()
					await expect(dialog).toHaveCount(0)
					await expect(editor).toContainText('草稿')
					const savedCalls = await page.evaluate(() => window.fixtureCalls)
					expect(
						savedCalls.filter((call) => call.command === 'editor.editLines')
							.length,
					).toBeGreaterThanOrEqual(2)
					return
				}
				if (mode === 'stalelatest') {
					await enterAdvancedMode(page)
					const editor = page.getByRole('textbox', { name: '剧本文本' })
					await expect(editor).toContainText('第一句。')
					await jumpTo(page, 3)
					await editor.press('End')
					await editor.press('Home')
					await editor.press('ArrowRight')
					await editor.press('ArrowRight')
					await page.keyboard.insertText('草稿')
					await page.getByRole('button', { name: '保存', exact: true }).click()
					const dialog = page.getByRole('dialog')
					await expect(
						dialog.getByText('本章已被修改，对照两个版本'),
					).toBeVisible()
					// 载入最新版本：草稿复制到剪贴板，编辑器采用服务器版本。
					await dialog
						.getByRole('button', { name: '载入最新版本（草稿复制到剪贴板）' })
						.click()
					await expect(dialog).toHaveCount(0)
					await expect(editor).toContainText('外部改过的第一句。')
					await expect(editor).not.toContainText('草稿')
					return
				}
				if (mode === 'unpublished') {
					// ED-5/S1：深层链接到尚未制作完成的章节——编辑器不开，
					// 空态明确告诉创作者去制作状态页，而不是丢一个通用错误。
					await expect(
						page.getByText('还没有可以编辑的内容', { exact: true }),
					).toBeVisible()
					await expect(
						page.getByText('本章尚未制作完成', { exact: true }),
					).toBeVisible()
					const link = page.getByRole('link', { name: '前往制作状态页' })
					await expect(link).toBeVisible()
					await expect(link).toHaveAttribute('href', /\/work\/.+\/production/)
					await mkdir(evidence, { recursive: true })
					await page.screenshot({ path: `${evidence}/s1-unpublished.png` })
					return
				}
				if (mode === 'producing') {
					// ED-2/S1：章节正在制作流水线上——编辑器照常打开，
					// 但顶部出现只读警示横幅，且编辑动作被锁住。
					await expect(
						page.getByRole('heading', { name: '编辑器', exact: true }),
					).toBeVisible()
					await expect(
						page.getByText('本章正在重新制作，编辑可能在制作完成时被覆盖'),
					).toBeVisible()
					await mkdir(evidence, { recursive: true })
					await page.screenshot({
						path: `${evidence}/s1-producing-banner.png`,
					})
					return
				}
				if (mode === 'pendingbanner') {
					// IPC-02 会话内刷新：重写结果完成后直接关闭对话框，
					// 待处理横幅不重新进章节也必须出现；应用消耗的提案
					// 不能留在横幅里让人再点出 not_found。
					await expect(
						page.getByRole('heading', { name: '编辑器', exact: true }),
					).toBeVisible()
					await page
						.getByRole('button', { name: '让 Agent 重写本场景' })
						.click()
					await page.getByRole('textbox', { name: '重写要求' }).fill('更抒情')
					await page
						.getByRole('button', { name: '重写场景', exact: true })
						.click()
					const diffs = page.getByRole('region', { name: '重写差异' })
					await expect(diffs.getByRole('checkbox')).not.toHaveCount(0)
					// 结果在屏，关闭对话框——结果保留为待处理，横幅当场出现。
					await page.keyboard.press('Escape')
					const banner = page.locator('.editor-pending-rewrite')
					await expect(
						banner.getByText('有一份未处理的重写结果', { exact: false }),
					).toBeVisible()
					await mkdir(evidence, { recursive: true })
					await page.screenshot({ path: `${evidence}/s3-pending-banner.png` })
					// 查看 → 应用全部差异 → 已消耗的行必须立刻从横幅消失。
					await banner
						.getByRole('button', { name: '查看', exact: true })
						.click()
					const reopened = page.getByRole('region', { name: '重写差异' })
					await expect(reopened.getByRole('checkbox')).not.toHaveCount(0)
					await reopened.getByRole('button', { name: '应用勾选差异' }).click()
					await expect(page.locator('.editor-pending-rewrite')).toHaveCount(0)
					await expect(
						page.getByText('有一份未处理的重写结果', { exact: false }),
					).toHaveCount(0)
					return
				}
				if (mode === 'structural') {
					// ED-3 句子模式结构编辑：插入一句 → 输入文本 → Ctrl+S 保存 →
					// 删除另一句 → 保存 → 撤销恢复。句子模式是默认模式。
					await expect(
						page
							.locator('.editor-sentence-trigger')
							.filter({ hasText: '第一句。' }),
					).toBeVisible()
					// 打开第一句的句子操作菜单，在下方插入一句。
					const firstRow = page
						.locator('.editor-sentence-trigger')
						.filter({ hasText: '第一句。' })
						.locator('..')
					await firstRow.getByRole('button', { name: '句子操作' }).click()
					await page.getByRole('menuitem', { name: '在下方插入一句' }).click()
					// 插入的空旁白行出现在列表里，成为当前句。
					const lineInput = page.getByRole('textbox', {
						name: '文本',
						exact: true,
					})
					await expect(lineInput).toBeVisible()
					await lineInput.fill('插入的新句子。')
					// 多行编辑（ED-3）：不保存直接点另一行——草稿不丢。
					const secondCard = page
						.locator('.editor-sentence-trigger')
						.filter({ hasText: '第二句。' })
					await secondCard.click()
					await expect(
						page.getByRole('textbox', { name: '文本', exact: true }),
					).toBeVisible()
					await page
						.getByRole('textbox', { name: '文本', exact: true })
						.fill('改过的第二句。')
					// Ctrl+S 一次保存两行修改 + 一行插入（一个原子批次）。
					await page.keyboard.press('Control+s')
					const editCalls = await page.evaluate(() => window.fixtureCalls)
					const batch = editCalls
						.filter((call) => call.command === 'editor.editLines')
						.at(-1)
					expect(batch?.input.edits?.length).toBeGreaterThanOrEqual(2)
					expect(
						batch?.input.edits?.some(
							(item) => item.edit.kind === ('insert' as string),
						),
					).toBe(true)
					// 已保存 toast 反馈（ED-13）。
					await expect(page.getByRole('status').first()).toContainText('已保存')
					await mkdir(evidence, { recursive: true })
					await page.screenshot({ path: `${evidence}/s2-insert-ctrls.png` })
					// 删除第二句：菜单操作 + 保存，行消失。
					const updatedSecond = page
						.locator('.editor-sentence-trigger')
						.filter({ hasText: '改过的第二句。' })
					await expect(updatedSecond).toBeVisible()
					await updatedSecond
						.locator('..')
						.getByRole('button', { name: '句子操作' })
						.click()
					await page.getByRole('menuitem', { name: '删除这句' }).click()
					await expect(
						page
							.locator('.editor-sentence-trigger')
							.filter({ hasText: '改过的第二句。' }),
					).toHaveCount(0)
					await page
						.getByRole('button', { name: '保存', exact: true })
						.first()
						.click()
					const deleteCalls = await page.evaluate(() => window.fixtureCalls)
					const deleteBatch = deleteCalls
						.filter((call) => call.command === 'editor.editLines')
						.at(-1)
					expect(
						deleteBatch?.input.edits?.some(
							(item) => item.edit.kind === ('delete' as string),
						),
					).toBe(true)
					// 撤销恢复删除的行（ED-3 结构编辑可撤销）。
					await page.getByRole('button', { name: '撤销', exact: true }).click()
					await expect(
						page
							.locator('.editor-sentence-trigger')
							.filter({ hasText: '改过的第二句。' }),
					).toBeVisible()
					// 移动（ED-3）：把「改过的第二句」上移一位——UI 手势 →
					// move 编辑 → 夹具落盘的完整链路。连续下移两次则两行同锚
					// 逆序发射（顺序保真回归）。
					const movable = page
						.locator('.editor-sentence-trigger')
						.filter({ hasText: '改过的第二句。' })
					await movable
						.locator('..')
						.getByRole('button', { name: '句子操作' })
						.click()
					await page.getByRole('menuitem', { name: '上移一句' }).click()
					await page
						.getByRole('button', { name: '保存', exact: true })
						.first()
						.click()
					const moveCalls = await page.evaluate(() => window.fixtureCalls)
					const moveBatch = moveCalls
						.filter((call) => call.command === 'editor.editLines')
						.at(-1)
					const moveEdits = (moveBatch?.input.edits ?? []).filter(
						(item) => item.edit.kind === ('move' as string),
					)
					expect(moveEdits.length).toBeGreaterThanOrEqual(1)
					// 移动后「改过的第二句」排在「插入的新句子」之前。
					const order = await page
						.locator('.editor-sentence-trigger')
						.allTextContents()
					const secondAt = order.findIndex((row) =>
						row.includes('改过的第二句'),
					)
					const insertedAt = order.findIndex((row) =>
						row.includes('插入的新句子'),
					)
					expect(secondAt).toBeGreaterThanOrEqual(0)
					expect(insertedAt).toBeGreaterThanOrEqual(0)
					expect(secondAt).toBeLessThan(insertedAt)
					// 撤销移动恢复原顺序（ED-3 结构编辑可撤销）。
					await page.getByRole('button', { name: '撤销', exact: true }).click()
					const restored = await page
						.locator('.editor-sentence-trigger')
						.allTextContents()
					expect(
						restored.findIndex((row) => row.includes('改过的第二句')),
					).toBeGreaterThan(
						restored.findIndex((row) => row.includes('插入的新句子')),
					)
					return
				}
				if (mode === 'ctrls') {
					// Ctrl/⌘+S 在文本框里也生效（ED-12）：焦点在文本域里按键保存。
					const firstCard = page
						.locator('.editor-sentence-trigger')
						.filter({ hasText: '第一句。' })
					await expect(firstCard).toBeVisible()
					const lineInput = page.getByRole('textbox', {
						name: '文本',
						exact: true,
					})
					await lineInput.click()
					await lineInput.fill('键盘保存的句子。')
					await lineInput.press('Control+s')
					await expect(page.getByRole('status').first()).toContainText('已保存')
					const ctrlCalls = await page.evaluate(() => window.fixtureCalls)
					expect(
						ctrlCalls.filter((call) => call.command === 'editor.editLines')
							.length,
					).toBeGreaterThanOrEqual(1)
					// 保存后按钮消失（无脏状态）。
					await expect(
						page.getByRole('button', { name: '保存', exact: true }),
					).toHaveCount(0)
					return
				}
				if (mode === 'history') {
					// ED-10 历史抽屉：重写条目显示逐行 diff，换图条目显示前后对照。
					await expect(
						page.getByRole('heading', { name: '编辑器', exact: true }),
					).toBeVisible()
					await page.getByRole('button', { name: '更多', exact: true }).click()
					await page.getByRole('menuitem', { name: '修改历史' }).click()
					const drawer = page.locator('.editor-history-list')
					await expect(drawer).toBeVisible()
					// 重写 diff：删除行与新增行都以句子形式呈现，不含内部 id。
					await expect(drawer).toContainText('重写')
					const diff = drawer.locator('.editor-history-diff').first()
					await expect(diff).toBeVisible()
					await expect(diff).toContainText('第一句。')
					await expect(diff).toContainText('重写后的第一句。')
					await expect(diff).not.toContainText(/#[0-9a-f]{4}\b/)
					// 换图对照：替换前/替换后两个缩略图位。
					await expect(drawer).toContainText('图片')
					await expect(drawer).toContainText('替换前')
					await expect(drawer).toContainText('替换后')
					const historyCalls = await page.evaluate(() => window.fixtureCalls)
					expect(
						historyCalls.filter(
							(call) => call.command === 'editor.resolveHistoryAsset',
						).length,
					).toBeGreaterThanOrEqual(1)
					await mkdir(evidence, { recursive: true })
					await page.screenshot({ path: `${evidence}/s2-history-diff.png` })
					return
				}
				await editAndPreview(page)
				await page
					.getByRole('region', { name: '新标记提议' })
					.filter({ hasText: 'glow' })
					.getByRole('button', { name: '拒绝标记' })
					.click()
				await page.getByRole('button', { name: '接受标记' }).click()
				await expect(
					page.getByRole('region', { name: '新标记提议' }),
				).toHaveCount(0)
				await enterAdvancedMode(page)
				await jumpTo(page, 3)
				await page.getByRole('button', { name: '强调', exact: true }).click()
				await expect(
					page.getByRole('textbox', { name: '剧本文本' }),
				).toContainText('{em}{/em}')
				await page.getByRole('button', { name: '撤销', exact: true }).click()
				await page.getByRole('button', { name: '让 Agent 重写本场景' }).click()
				await page.getByRole('textbox', { name: '重写要求' }).fill('只改第一句')
				await page
					.getByRole('button', { name: '重写场景', exact: true })
					.click()
				await page.locator('label').filter({ hasText: '第 2 处' }).click()
				// 重写差异里不出现行尾 id / h 序号等内部标识
				await expect(page.locator('.editor-diffs')).not.toContainText(
					/#[0-9a-f]{4}\b|\bh\d\b/,
				)
				await page.locator('label').filter({ hasText: '第 1 处' }).click()
				await expect(
					page.getByRole('button', { name: '应用勾选差异' }),
				).toBeDisabled()
				await page.locator('label').filter({ hasText: '第 1 处' }).click()
				await page.getByRole('button', { name: '应用勾选差异' }).click()
				await expect(
					page.getByRole('textbox', { name: '剧本文本' }),
				).toContainText('重写第一句。')
				await expect(
					page.getByRole('textbox', { name: '剧本文本' }),
				).not.toContainText('重写第二句。')
				await page.evaluate(async () => {
					await document.fonts.ready
					document.querySelector('[data-scroll-viewport]')?.scrollTo(0, 0)
				})
				await page.screenshot({
					path: `${evidence}/05-editor-contract-fixture.png`,
				})
			} finally {
				await app?.close()
				await rm(profile, { recursive: true, force: true })
			}
		})
	}
})
