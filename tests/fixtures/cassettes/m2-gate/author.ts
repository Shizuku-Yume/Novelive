import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { projectChat } from '../../../../packages/creator/src/chat/project'
import { createConfigStore } from '../../../../packages/creator/src/config'
import { ProjectEditor } from '../../../../packages/creator/src/editor/history'
import { CreativeRevisions } from '../../../../packages/creator/src/editor/revisions'
import {
	chapterWorker,
	productionModels,
} from '../../../../packages/creator/src/project/production-worker'
import {
	kernelRequest,
	kernelSse,
	kernelSseTurn,
	textSse,
} from '../../kernel-sse'
import { createTestCipher } from '../../test-cipher'
import { picture } from '../m1b-art/fixture'
import { configuration } from '../m1b-gate/fixture'
import {
	chapterId,
	instruction,
	revisionProject,
	rewritten,
	sceneId,
} from '../m2-revisions/fixture'

const directory = import.meta.dirname

// The m2-gate cassette serves one Electron end-to-end run of
// tests/e2e/m2-gate.spec.ts: the editor scene rewrite, the Agent chat
// proposal/resolution/continuation, and the image redraws — all against the
// two-scene chapter the spec seeds. The kernel-era scene.write requests embed
// that two-scene context, so neither the legacy real-provider rows nor the
// one-scene m2-revisions cassette can answer them. This author scripts every
// response in-process (synthetic, deterministic, no provider), then replays
// the spec's model-driving steps against the same fixture project so the
// recorded request identities match what the Electron run sends.
//
// Regenerate from the repository root:
//
//   NL_REPLAY=strict pnpm exec tsx tests/fixtures/cassettes/m2-gate/author.ts
//
// The author itself runs with the replay mode blanked so the inner replay
// layer stays transparent; the explicit record options carry the cassette.
process.env.NL_REPLAY = ''

const agentInstruction =
	'将第一句改为「暮色里，一只纸船缓缓漂过。」并在结尾增加「远处传来笛声。」保留第二句及所有演出指令'

// The editor rewrite reuses the m2-revisions outcome: the instruction asks
// for 慢慢, so the staging line is dropped and the first sentence gains it.
// The chat rewrite keeps the staging line because its instruction says to.
const chatRewritten = [
	'scene 纸船',
	'source p0001-p0001',
	'',
	'@show ada/uniform/neutral center',
	': 暮色里，一只纸船缓缓漂过。',
	': 桥下很安静。',
	': 远处传来笛声。',
].join('\n')

const imageLog: string[] = []
const chatLog: string[] = []

// Synthetic SSE and images generated in-process; never contacts a provider.
const synthetic: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const url = new URL(request.url)
	assert.equal(url.origin, 'https://relay.invalid')
	if (url.pathname.startsWith('/v1/images/')) {
		const form = url.pathname.endsWith('/edits')
			? Object.fromEntries(await request.formData())
			: await request.json()
		const [width, height] = String(form.size).split('x').map(Number)
		imageLog.push(`${url.pathname} ${form.size}`)
		return Response.json({
			data: [
				{
					b64_json: (
						await picture(width, height, form.background === 'transparent')
					).toString('base64'),
				},
			],
			usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
		})
	}
	assert.equal(url.pathname, '/v1/chat/completions')
	const body = await request.json()
	const { tools, toolResults, text } = kernelRequest(body)

	// Kernel-era scene rewrite (spec §4.3): the editor entry and the chat
	// approval both run a single-scene write against the two-scene chapter.
	// First turn checks the draft, second submits it. The chat rewrite keeps
	// the staging line and applies 缓缓; the editor rewrite drops the staging
	// line and uses 慢慢. The assignment text embedded in the request tells
	// them apart.
	if (tools.includes('submit_scene')) {
		const forChat = text.includes('保留第二句及所有演出指令')
		const nvs = forChat ? chatRewritten : rewritten
		chatLog.push(
			`scene.write results=${toolResults} chat=${forChat ? 'yes' : 'no'}`,
		)
		if (toolResults === 0)
			return kernelSseTurn('Rewriting the scene.', [
				{ name: 'check_nvs', args: { nvs } },
			])
		return kernelSseTurn('The rewrite compiles; submitting.', [
			{ name: 'submit_scene', args: { nvs, proposedMarks: [] } },
		])
	}
	if (tools.includes('submit_ledger'))
		return kernelSseTurn('Recording the chapter delta.', [
			{
				name: 'submit_ledger',
				args: { facts: [], injuries: [], openThreads: [] },
			},
		])
	if (tools.includes('submit_title'))
		return kernelSseTurn('Naming the session.', [
			{ name: 'submit_title', args: { title: '纸船改写' } },
		])

	// The Agent conversation on the main slot: the first turn answers with
	// the transcript code block and the rewrite proposal; once the proposal
	// resolution is in the transcript the agent closes with the confirmation
	// line.
	if (tools.includes('propose_rewrite_scene')) {
		if (toolResults > 0) {
			chatLog.push('chat continuation')
			return textSse('已生成，请勾选差异')
		}
		chatLog.push('chat proposal')
		return kernelSseTurn('```text\n纸船与灯火\n```', [
			{
				name: 'propose_rewrite_scene',
				args: {
					chapterId,
					sceneId,
					instruction: agentInstruction,
					reason: '增加声音',
				},
			},
		])
	}

	if (tools.includes('submit_image_slots'))
		return kernelSse('submit_image_slots', {
			subject: '柔和的暮光照着 Ada。',
			pose: 'standing',
			camera: 'portrait framing',
			lighting: 'dusk light',
			mood: 'quiet',
		})
	if (tools.includes('submit_visual_audit'))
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
	const content = body.messages?.at(-1)?.content
	const prompt: string =
		typeof content === 'string'
			? content
			: Array.isArray(content)
				? (content[0]?.text ?? '')
				: ''
	throw new Error(
		`m2-gate author: unscripted request (tools: ${tools.join(', ') || 'none'}; prompt: ${prompt.slice(0, 80)})`,
	)
}

const replayOptions = {
	mode: 'record' as const,
	directory,
	normalizeIds: true,
	fetch: synthetic,
	case: 'm2-gate',
	tags: ['synthetic', 'not-a-provider-recording'],
}

const sleep = (ms: number) => {
	const { promise, resolve } = Promise.withResolvers<void>()
	setTimeout(resolve, ms)
	return promise
}

const root = await mkdtemp(join(homedir(), '.m2-gate-author-'))
try {
	await rm(join(directory, 'cassette.jsonl'), { force: true })
	await rm(join(directory, 'cassette-files'), { recursive: true, force: true })

	// Seed the exact project the spec seeds: the revision fixture with the
	// chapter row published, the work done, and a second scene appended.
	const fixture = await revisionProject(root, replayOptions)
	const { workId, project } = fixture
	project.database
		.prepare(
			"INSERT INTO chapter (work_id, chapter_id, ord, user_state) VALUES (?, ?, 0, 'published')",
		)
		.run(workId, chapterId)
	project.database
		.prepare("UPDATE work SET status = 'done' WHERE work_id = ?")
		.run(workId)
	const secondSceneId = '11223344'
	const volumeId = 'v0001'
	const chapterRef = { volumeId, workId, chapterId }
	const chapterRecord = await project.read(projectFiles.chapter(chapterRef))
	await project.write(projectFiles.chapter(chapterRef), {
		...chapterRecord,
		paragraphIds: ['p0001', 'p0002'],
		sceneIds: [sceneId, secondSceneId],
	})
	await project.writeFile(
		projectFiles.chapterText(chapterId),
		'暮色中，一只纸船从桥下漂过。\n\n夜风吹过岸边。',
	)
	await project.writeFile(
		projectFiles.scene(chapterRef, secondSceneId),
		'scene 岸边\nsource p0002\n\n: 夜风吹过岸边。 #0003\n',
	)

	// Mirror the spec's config timeline exactly, because every text/image
	// request embeds its model and sampling parameters in the replay identity:
	// 1. the editor rewrite runs with the fixture configuration untouched
	//    (writing slot devin-swe-2-1);
	// 2. the Agent conversation runs with the main slot on gemini-3.8-flash
	//    (12000-token window, 1024 max output) and writing patched to gemini
	//    only after the editor rewrite is applied — the chat-triggered rewrite
	//    therefore also uses gemini;
	// 3. the image redraws run after the spec restores the full fixture
	//    configuration, so painter/audit/image slots are the fixture defaults.
	const config = createConfigStore(root, createTestCipher(), true)
	await config.update(configuration)

	const target = { workId, chapterId }
	const editor = new ProjectEditor(project, volumeId, workId)
	const worker = async () => {
		const { rewriteScene, redraw, adoptImage } = chapterWorker(
			project,
			volumeId,
			work,
			await productionModels(config),
			replayOptions,
		)
		return new CreativeRevisions(project, workId, editor, {
			rewriteScene,
			redraw,
			adoptImage,
			redo: async () => {},
		})
	}
	const work = await project.read(projectFiles.work(volumeId, workId))

	// 1. The editor rewrite: 让结尾多一点声音 against the first scene, with
	// the writing slot still on the fixture model. The spec ticks the 慢慢
	// hunk back on after unticking everything, so apply exactly that hunk
	// here to reach the state the chat rewrite starts from.
	const opened = await editor.open(target)
	const editorProposal = await (await worker()).rewriteScene({
		...target,
		sceneId,
		expectedRevision: opened.chapter.revision,
		instruction,
	})
	assert.ok(editorProposal.hunks.length, 'editor rewrite produced no hunks')
	const editorSelected = editorProposal.hunks.filter(({ after }) =>
		after.some((line) => line.includes('慢慢')),
	)
	assert.ok(editorSelected.length, 'editor rewrite has no 慢慢 hunk')
	await (await worker()).applyRewrite({
		...target,
		sceneId,
		proposalId: editorProposal.proposalId,
		expectedRevision: editorProposal.expectedRevision,
		hunkIds: editorSelected.map(({ id }) => id),
	})

	// 2. The spec now patches the main slot for the Agent and the writing
	// slot for the rewrite, both gemini-3.8-flash.
	await config.update({
		models: {
			main: {
				...configuration.models.main,
				model: 'gemini-3.8-flash',
				contextWindow: 12_000,
				maxOutputTokens: 1024,
			},
			writing: {
				...configuration.models.writing,
				model: 'gemini-3.8-flash',
				maxOutputTokens: 1024,
			},
		},
	})

	// 2. The Agent conversation: the creator sends the prompt, the scripted
	// model proposes the rewrite, the creator approves, and the agent
	// continues with the confirmation line. projectChat wires the same
	// service the desktop runtime serves, minus the transport.
	const chatRevisions = await worker()
	const chat = await projectChat(
		project,
		workId,
		config,
		join(root, 'cache'),
		replayOptions,
		() => {},
		chatRevisions,
	)
	const session = chat.create()
	const sessionId = session.session.sessionId
	chat.send(
		{
			workId,
			sessionId,
			expectedHeadId: null,
			parentId: null,
			position: {
				kind: 'editor',
				chapterId,
				sceneId,
				sourceIds: ['p0001'],
			},
			content: {
				text: '先输出 text 代码块，内容仅为「纸船与灯火」。对当前位置调用 propose_rewrite_scene 一次：instruction=将第一句改为「暮色里，一只纸船缓缓漂过。」并在结尾增加「远处传来笛声。」保留第二句及所有演出指令, reason=增加声音。确认后只回复「已生成，请勾选差异」。',
				attachmentIds: [],
			},
		},
		new AbortController().signal,
	)
	const deadline = Date.now() + 20_000
	const proposalOf = () =>
		chat
			.get(sessionId)
			.entries.flatMap((entry) => (entry.kind === 'message' ? entry.parts : []))
			.find((part) => part.type === 'proposal')
	for (;;) {
		const card = proposalOf()
		if (card && card.type === 'proposal') break
		if (Date.now() > deadline) throw new Error('chat proposal never parked')
		await sleep(25)
	}
	const card = proposalOf()
	assert.ok(card && card.type === 'proposal')
	const resolved = await chat.resolve(
		{
			workId,
			proposalId: card.proposal.id,
			decision: { kind: 'approve' },
		},
		new AbortController().signal,
	)
	assert.equal(resolved.status, 'resolved')
	if (!('rewrite' in resolved) || !resolved.rewrite)
		throw new Error('The approved chat rewrite returned no diff')
	for (;;) {
		const current = chat.get(sessionId)
		const text = current.entries
			.flatMap((entry) => (entry.kind === 'message' ? entry.parts : []))
			.flatMap((part) => (part.type === 'text' ? [part.text] : []))
			.join('\n')
		if (current.status === 'idle' && text.includes('已生成，请勾选差异')) break
		if (Date.now() > deadline)
			throw new Error('chat continuation never finished')
		await sleep(25)
	}

	// 3. The chat rewrite is applied the way the spec applies it: only the
	// hunk carrying 笛声.
	const chatRewrite = resolved.rewrite
	const chatSelected = chatRewrite.hunks.filter(({ after }) =>
		after.some((line) => line.includes('笛声')),
	)
	assert.ok(chatSelected.length, 'chat rewrite has no 笛声 hunk')
	await chatRevisions.applyRewrite({
		...target,
		sceneId,
		proposalId: chatRewrite.proposalId,
		expectedRevision: chatRewrite.expectedRevision,
		hunkIds: chatSelected.map(({ id }) => id),
	})

	// 4. The image redraws run after the spec restores the full fixture
	// configuration, so the painter, audit and image slots are the fixture
	// defaults again. In spec order: one direct replacement with an
	// instruction, then one two-candidate run whose second candidate the
	// creator picks.
	await config.update(configuration)
	const imageRevisions = await worker()
	const assetId = 'ada/uniform/neutral'
	const redrawn = await imageRevisions.regenerateImage({
		workId,
		assetId,
		expectedRevision: await imageRevisions.imageRevision(assetId),
		instruction: '光线更柔和',
		count: 1,
	})
	assert.equal(redrawn.status, 'applied')
	const choices = await imageRevisions.regenerateImage({
		workId,
		assetId,
		expectedRevision: await imageRevisions.imageRevision(assetId),
		count: 2,
	})
	assert.equal(choices.status, 'candidates')
	if (choices.status === 'candidates')
		await imageRevisions.selectImage({
			workId,
			assetId,
			expectedRevision: await imageRevisions.imageRevision(assetId),
			candidateId: choices.candidates[1].id,
		})

	await chat.close()
	project.close()
	console.log(`image requests: ${imageLog.length} :: ${imageLog.join(' | ')}`)
	console.log(`chat/scene requests: ${chatLog.join(' | ')}`)
	console.log('m2-gate cassette authored')
} finally {
	await rm(root, { recursive: true, force: true })
}
