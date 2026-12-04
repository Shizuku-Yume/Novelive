import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
	type ConfigStore,
	createConfigStore,
} from '../../packages/creator/src/config'
import { importFileProject } from '../../packages/creator/src/import/wizard'
import type { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import type { Work } from '../../packages/format/src/model'
import { configuration } from '../fixtures/cassettes/m4-gate/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequest,
	kernelSse,
} from '../fixtures/kernel-sse'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * Legacy-config regression (rework 04-A): pre-role-model creators carry a
 * config.json that fills only the legacy fast/main/writing/visual/image slots
 * — no providers, no assignments, no per-role roleModels. Baseline resolution
 * fell back to those legacy slots for every production role; the role-model
 * rewrite must keep that fallback: `production.start` with a legacy-only
 * config resolves the organizer role to the fast slot and genuinely starts
 * (the preparation's first preview unit reaches the wire carrying the legacy
 * fast model id). The chapter worker is scripted exactly as in the other
 * series-production tests; the resolution path under test
 * (`productionModels` → `resolveRoleModel` → `textModel`) is the real one.
 */

const workers = new Map<string, ScriptedWorker>()

vi.mock(
	'../../packages/creator/src/project/production-worker',
	async (importActual) => {
		const actual =
			await importActual<
				typeof import('../../packages/creator/src/project/production-worker')
			>()
		return {
			...actual,
			chapterWorker: (_project: Project, _volumeId: string, work: Work) => ({
				art: () => ({
					candidates: async () => ({
						mainVisuals: [],
						characters: [],
						supplemental: [],
					}),
					confirmVisual: async () => ({
						id: 'style',
						status: 'confirmed',
						description: 'Approved',
					}),
				}),
				worker: workers.get(work.workId),
				setModels: () => {},
				setWork: () => {},
			}),
		}
	},
)

let root: string
let hosts: ReturnType<typeof createProduction>[]
let requests: { model: unknown; preview: boolean }[]

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'novelive-legacy-fallback-'))
	hosts = []
	requests = []
})

afterEach(async () => {
	for (const host of hosts) await host.close()
	workers.clear()
	await rm(root, { recursive: true, force: true })
})

const synthetic: typeof fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const request = kernelRequest(body)
	const preview = isPreviewSegmentRequest(body)
	requests.push({ model: request.body.model, preview })
	if (preview)
		return kernelSse('submit_preview', {
			summary: 'Arrival',
			characters: [],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	if (isDigestRequest(body))
		return kernelSse('submit_digest', { summary: 'Earlier digest' })
	if (request.tools.includes('submit_volume_arcs'))
		return kernelSse('submit_volume_arcs', {
			arcs: [
				{
					id: 'arrival_arc',
					title: 'Arrival',
					summary: 'Arrival',
					firstChapterId: 'ch0001',
					lastChapterId: 'ch0001',
				},
			],
			timeline: [],
			foreshadowing: [],
			glossary: [],
		})
	throw new Error(
		`Unexpected request tools: ${request.tools.join(',')} — ${request.text.slice(0, 80)}`,
	)
}

test('production.start with legacy-only slots resolves the organizer role and starts', async () => {
	const profile = join(root, 'profile')
	const config: ConfigStore = createConfigStore(
		profile,
		createTestCipher(),
		true,
	)
	// The exact shape a pre-role-model creator's config carries: legacy slots
	// only, no providers/assignments/roleModels anywhere.
	await config.update(configuration)
	const stored = await config.get()
	if ('configError' in stored) throw new Error('Expected a readable config')
	expect(stored.providers).toEqual([])
	expect(stored.assignments).toEqual({})
	expect(stored.production.roleModels).toEqual({})
	// The organizer role has no explicit assignment anywhere in this config;
	// resolution must fall back to the legacy fast slot exactly as baseline did.
	const organizer = await config.resolveRoleModel('organizer')
	expect(organizer.model).toBe(configuration.models.fast.model)

	const sourcePath = join(root, 'book.txt')
	await writeFile(sourcePath, '第一章 门\n她推开了门。\n')
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: '旧配置',
		references: [],
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Expected ready')
	const [workId] = imported.workIds
	workers.set(workId, new ScriptedWorker())

	const host = createProduction(
		profile,
		config,
		{ mode: 'record', directory: join(root, 'cassettes'), fetch: synthetic },
		() => {},
		() => {},
	)
	hosts.push(host)
	await host.remember(workId, imported.projectDir)
	const session = await host.get(workId)
	// The explicit start must resolve, not reject with invalid_config: every
	// production role falls back to the filled legacy slots.
	await session.start()
	// And the start is genuine, not an answered-too-early success: preparation's
	// first preview unit already reached the wire carrying the legacy fast
	// model id — the organizer role's effective binding.
	await vi.waitFor(() =>
		expect(
			requests.some(
				(request) =>
					request.preview && request.model === configuration.models.fast.model,
			),
		).toBe(true),
	)
})
