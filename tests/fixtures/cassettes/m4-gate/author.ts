import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createConfigStore } from '../../../../packages/creator/src/config'
import { importFileProject } from '../../../../packages/creator/src/import/wizard'
import { createProduction } from '../../../../packages/creator/src/project/production'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { entitySlug } from '../../../../packages/creator/src/synthesis/cluster'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequest,
	kernelRequestText,
	kernelSse,
	kernelSseTurn,
} from '../../kernel-sse'
import { createTestCipher } from '../../test-cipher'
import { picture } from '../m1b-art/fixture'
import { writeScreeningEpub } from './books'
import {
	configuration,
	directory,
	first,
	joined,
	other,
	screeningDirectory,
	screeningReason,
} from './fixture'

process.env.NL_REPLAY = ''
const screening = process.argv.includes('--epub')
const gateRoomId = `new-location-${entitySlug('河岸')}`
const target = screening ? screeningDirectory : directory

// Authored synthetic responses only: this fetch never delegates to a network.
const synthetic: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	assert.equal(new URL(request.url).origin, 'https://relay.invalid')
	const body = request.headers.get('content-type')?.startsWith('multipart/')
		? Object.fromEntries(await request.formData())
		: await request.json()
	if (new URL(request.url).pathname.includes('/images/')) {
		const [width, height] = String(body.size).split('x').map(Number)
		return Response.json({
			data: [
				{
					b64_json: (
						await picture(width, height, body.background === 'transparent')
					).toString('base64'),
				},
			],
			usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
		})
	}
	// Kernel-era screening, writer/review, and synthesis requests declare their
	// finish tool on the request body.
	const kernel = kernelRequest(body)
	if (kernel.tools.includes('submit_screening')) {
		const isScene = kernel.text.includes('Archive path: scene.png')
		return kernelSse('submit_screening', {
			label: isScene ? 'character' : 'irrelevant',
			...(isScene ? { characterId: 'new-character-ada' } : {}),
			reason: screeningReason,
		})
	}
	if (kernel.tools.includes('submit_plan'))
		return kernelSse('submit_plan', {
			scenes: [
				{
					title: 'Scene',
					from: 'p0001',
					to: screening ? 'p0005' : 'p0001',
					cast: [],
					beats: ['adapt the single paragraph'],
					targetLines: 1,
				},
			],
		})
	if (kernel.tools.includes('submit_scene')) {
		const nvs = `scene 启程\nsource ${screening ? 'p0001-p0005' : 'p0001-p0001'}\n\n: 一只纸船驶向灯火。`
		if (kernel.toolResults === 0) {
			const probe = kernelSseTurn('Drafting the scene, then checking it.', [
				{ name: 'check_nvs', args: { nvs } },
			])
			// The scheduling-window gate measures a slow writer turn: the '山路'
			// chapter's first scene.write answer carries a long SSE comment
			// preamble before the tool call frames.
			if (kernel.text.includes('旅人走过山路'))
				return new Response(
					`: synthetic scheduling window\n\n${await probe.text()}`,
					{ headers: probe.headers },
				)
			return probe
		}
		return kernelSseTurn('The draft compiles; submitting the scene.', [
			{ name: 'submit_scene', args: { nvs, proposedMarks: [] } },
		])
	}
	if (kernel.tools.includes('submit_review')) {
		if (kernel.toolResults === 0)
			return kernelSseTurn('Checking the chapter context before judging.', [
				{ name: 'read_preview', args: {} },
			])
		return kernelSseTurn('The adaptation covers the source faithfully.', [
			{ name: 'submit_review', args: { issues: [] } },
		])
	}
	if (kernel.tools.includes('submit_style_review'))
		return kernelSse('submit_style_review', { issues: [] })
	if (kernel.tools.includes('submit_ledger'))
		return kernelSse('submit_ledger', {
			facts: [],
			injuries: [],
			openThreads: [],
		})
	if (
		body.tools?.some(
			(tool: { function: { name: string } }) =>
				tool.function.name === 'submit_staging',
		)
	) {
		const alreadyDeclared =
			kernel.text.includes('Chapter 2') ||
			kernel.text.includes('第二章') ||
			kernel.text.includes('第三章')
		return kernelSse('submit_staging', {
			directives: [
				{ afterLineId: '', op: 'bg', args: { asset: `${gateRoomId}/day` } },
			],
			newAssets: alreadyDeclared
				? []
				: [
						{
							id: `${gateRoomId}/day`,
							kind: 'location',
							description: '安静的河岸',
							reason: '首次出现',
						},
					],
			merges: {},
		})
	}
	// Kernel-era painter slots and visual audit answer through finish tools.
	if (
		body.tools?.some(
			(tool: { function: { name: string } }) =>
				tool.function.name === 'submit_image_slots',
		)
	)
		return kernelSse('submit_image_slots', {
			subject: '安静的河岸，远处一点灯火。',
			pose: 'empty',
			camera: 'wide',
			lighting: 'dusk light',
			mood: 'quiet',
		})
	if (
		body.tools?.some(
			(tool: { function: { name: string } }) =>
				tool.function.name === 'submit_visual_audit',
		)
	)
		return kernelSse('submit_visual_audit', {
			identity: 1,
			anchors: 1,
			description: 1,
			style: 1,
			artifacts: 1,
			styleItems: {
				lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
				skin: { pass: true, reason: '肤色与参考一致。' },
				shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
				fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
			},
			failedChecks: [],
			feedback: '',
		})
	if (isPreviewSegmentRequest(body))
		return kernelSse('submit_preview', {
			summary: '纸船启程。',
			characters: screening
				? [
						{
							name: 'Ada',
							aliases: [],
							description: '黑发、蓝眼',
							evidence: ['p0001', 'p0002', 'p0003', 'p0004', 'p0005'],
						},
					]
				: [],
			locations: screening
				? []
				: [
						{
							name: '河岸',
							aliases: [],
							description: '安静的河岸',
							evidence: ['p0001'],
						},
					],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	if (isDigestRequest(body))
		return kernelSse('submit_digest', { summary: '纸船继续前行。' })
	if (kernel.tools.includes('submit_disambiguation'))
		return kernelSse('submit_disambiguation', {
			verdict: 'merge',
			canonicalName: 'Ada',
			reason: 'Same entity',
			evidence: [],
		})
	if (kernel.tools.includes('submit_importance_verdicts')) {
		const section = kernel.text.split('Borderline candidates:\n')[1] ?? ''
		const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map((m) => m[1])
		return kernelSse('submit_importance_verdicts', {
			verdicts: ids.map((id) => ({ id, keep: true, reason: 'gate fixture' })),
		})
	}
	if (kernel.tools.includes('submit_entity_card')) {
		const name = /^Entity: (.+) \(/m.exec(kernel.text)?.[1] ?? ''
		if (name === 'Ada')
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: '黑发、蓝眼的少女。',
				evidence: [{ chapterId: 'ch0001', paragraphId: 'p0001' }],
				relations: [],
				visual: {
					anchors: ['黑发', '发卡'],
					colors: {
						hair: 'black hair',
						eyes: 'blue eyes',
						outfit: 'blue uniform',
					},
					costumes: [{ id: 'uniform', description: '蓝色制服' }],
				},
			})
		const chapterId =
			/^Appears in chapters:\s*([\w-]+)/m.exec(kernel.text)?.[1] ?? 'ch0001'
		if (name === '河岸')
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: '安静的河岸',
				evidence: [{ chapterId, paragraphId: 'p0001' }],
				relations: [],
			})
		return kernelSse('submit_entity_card', {
			aliases: [],
			description: `${name || 'Entity'}。`,
			evidence: [{ chapterId, paragraphId: 'p0001' }],
			relations: [],
		})
	}
	if (kernel.tools.includes('submit_volume_arcs'))
		return kernelSse('submit_volume_arcs', {
			arcs: [],
			timeline: [],
			foreshadowing: [],
			glossary: [],
		})
	throw new Error(
		`Unexpected m4-gate request; finish tools: ${kernel.tools.join(', ') || '(none)'}`,
	)
}

const root = await mkdtemp(join(homedir(), '.m4-gate-author-'))
try {
	const config = createConfigStore(root, createTestCipher(), true)
	await config.update(configuration)
	await rm(join(target, 'cassette.jsonl'), { force: true })
	const record = createReplayFetch({
		mode: 'record',
		directory: target,
		normalizeIds: true,
		rebindIds: true,
		reuseRecorded: true,
		fetch: synthetic,
		case: 'm4-gate',
		tags: ['synthetic', 'no-provider'],
	})
	const production = createProduction(
		root,
		config,
		{ fetch: record },
		() => {},
		() => {},
	)
	try {
		if (screening) {
			const sourcePath = await writeScreeningEpub(root)
			const imported = await importFileProject({
				sourcePath,
				title: 'epub-screening',
				folder: root,
				references: [],
			})
			assert.equal(imported.status, 'ready')
			await production.remember(imported.workId, imported.projectDir)
			const session = await production.get(imported.workId)
			// D2 explicit start, same contract as the production units below:
			// opening the session only opens the lazy session, so the screening
			// preparation begins with the explicit start command and runs as
			// service-level background work — poll the snapshot until the
			// confirm-visual pool assembles.
			await session.start()
			for (let spins = 0; !session.snapshot().visual && spins < 3000; spins++) {
				const preparation = session.snapshot().preparation
				if (preparation?.status === 'failed')
					throw new Error(
						`Preparation failed while authoring: ${JSON.stringify(preparation.error)}`,
					)
				const { promise, resolve } = Promise.withResolvers<void>()
				setTimeout(resolve, 20)
				await promise
			}
			assert.ok(
				session.snapshot().visual,
				`confirm-visual pool never assembled: ${JSON.stringify(session.snapshot().preparation)}`,
			)
			const visual = session.snapshot().visual?.importedIllustrations
			assert.deepEqual(visual?.recommended, ['illustration-1'])
			assert.equal(visual?.candidates.length, 2)
			const group = session.snapshot().visual?.characters[0]
			assert.equal(group?.candidates[0].id, 'costume-epub')
			await session.confirm({
				workId: imported.workId,
				mainVisualId: 'illustration-2',
				supplementalIds: [],
				characters: [
					{
						characterId: group.characterId,
						costumeId: group.costumeId,
						candidateId: 'costume-epub',
					},
				],
			})
			await session.queue.idle()
			assert.notEqual(session.snapshot().phase, 'confirm-visual')
		}
		for (const [title, text] of screening
			? []
			: [
					['纸船', first],
					['山路', other],
				]) {
			const sourcePath = join(root, `${title}.txt`)
			await writeFile(sourcePath, text)
			const imported = await importFileProject({
				sourcePath,
				title,
				folder: root,
				encoding: 'utf-8',
				references: [],
			})
			if (imported.status !== 'ready') throw new Error('Expected ready')
			await production.remember(imported.workId, imported.projectDir)
			const complete = async (workId: string) => {
				const session = await production.get(workId)
				// D2 显式开始契约：get 只打开惰性会话，准备要显式 start 点燃。
				// start 在第一个准备单元真正派发后返回；主视觉候选是准备的
				// 收尾，轮到 confirm 时快照的 visual 已经组装好——先等它出现。
				await session.start()
				// 主视觉候选是准备的收尾：确认前等快照把它组装出来（加入系列
				// 继承主视觉的卷没有候选，visual 一直是 null，直接落到 confirm-first）。
				for (
					let spins = 0;
					!session.snapshot().visual &&
					session.snapshot().phase !== 'confirm-first' &&
					spins < 6000;
					spins++
				) {
					const { promise, resolve } = Promise.withResolvers<void>()
					setTimeout(resolve, 10)
					await promise
				}
				const visual = session.snapshot().visual
				if (visual)
					await session.confirm({
						workId,
						mainVisualId: visual.mainVisuals[0].id,
						characters: [],
						supplementalIds: [],
					})
				await session.queue.idle()
				assert.equal(
					session.snapshot().phase,
					'confirm-first',
					JSON.stringify(session.snapshot()),
				)
				await session.continue()
				await session.queue.idle()
				assert.equal(
					session.snapshot().phase,
					'done',
					JSON.stringify(session.snapshot()),
				)
			}
			await complete(imported.workId)
			if (title === '纸船') {
				const target = await (
					await import('../../../../packages/creator/src/import/wizard/join')
				).readImportTarget(imported.projectDir)
				const path = join(root, 'joined.md')
				await writeFile(path, joined)
				const appended = await importFileProject({
					sourcePath: path,
					title: '远行',
					folder: root,
					references: [],
					join: { projectDir: imported.projectDir, seriesId: target.seriesId },
				})
				if (appended.status !== 'joined') throw new Error('Expected joined')
				await production.remember(appended.workId, imported.projectDir)
				await complete(appended.workId)
			}
		}
	} finally {
		await production.close()
	}
	console.log(
		'Authored synthetic M4 cassettes for three production units, including normal-model chapter two; no provider calls.',
	)
} finally {
	await rm(root, { recursive: true, force: true })
}
