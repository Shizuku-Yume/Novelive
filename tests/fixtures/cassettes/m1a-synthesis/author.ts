import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Project } from '../../../../packages/creator/src/project'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { synthesizeVolume } from '../../../../packages/creator/src/synthesis'
import { projectFiles } from '../../../../packages/format/src/model'
import {
	kernelFinishTools,
	kernelRequestText,
	kernelSse,
} from '../../kernel-sse'
import {
	adaCard,
	arcsSubmission,
	candidateTower,
	chapters,
	connection,
	scope,
	seed,
	towerCard,
	visionConnection,
} from './fixture'

// Local synthetic SSE only; never contacts a provider.
//
// Volume synthesis runs on the agent kernel as a map-reduce: entity cards are
// `runAgent` loops whose replies must be `submit_entity_card` tool calls, the
// volume-level arcs pass is a `runStructured` whose reply is one
// `submit_volume_arcs` call. This responder answers every request with the
// finish call for its finish tool, scripted per entity: the card requests
// carry `Entity: <name> (<kind>, id <id>)` in their context, so the cassette
// can return a per-entity card. Scripted variants exercise the contract
// surface: an invalid card whose relation references a character that does
// not exist (validation rejects the whole patch item set), and a cross-volume
// foreshadowing resolution.
const fetch: typeof globalThis.fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const tools = kernelFinishTools(body)
	const text = kernelRequestText(body)

	if (tools.includes('submit_entity_card')) {
		const entityLine = /^Entity: (.+) \((\w+), id ([\w-]+)\)$/m.exec(text)
		assert.ok(
			entityLine,
			`entity card request lacks the entity line: ${text.slice(0, 400)}`,
		)
		const [, name, kind] = entityLine
		// Crop-bearing characters are authored by the vision run: the request
		// must carry the crop images as image_url blocks introduced by their
		// labels, or the cassette answer is meaningless.
		if (name === 'Ada') {
			const serialized = JSON.stringify(body.messages)
			assert.ok(
				serialized.includes('Illustration crop — full body of Ada:'),
				'Ada card request lacks the full-body crop label',
			)
			assert.ok(
				serialized.includes('image_url'),
				'Ada card request carries no image blocks',
			)
		}
		if (body.model === 'offline-synthesis-invalid' && name === 'Ada') {
			// A card whose relation targets a roster entry of the wrong kind:
			// roster verification passes (the id exists), but validatePatch
			// rejects the relation because its endpoint is not a character, so
			// the item is filtered out of the applied patch — invalid
			// references never publish, while the rest of the card still does.
			const location = /^- ([\w-]+) \(location\): .+$/m.exec(text)
			assert.ok(location, 'invalid scenario needs a location in the roster')
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: `${name} with an invented relation.`,
				evidence: [{ chapterId: 'c1', paragraphId: 'p0001' }],
				relations: [
					{
						targetId: location[1],
						targetName: 'Paper Tower',
						description: 'Invented tie',
						evidence: [],
					},
				],
			})
		}
		if (name === 'Ada') return kernelSse('submit_entity_card', adaCard)
		if (name === 'Paper Tower')
			return kernelSse('submit_entity_card', towerCard)
		// Any further entity (scripted extra seeds) gets a minimal grounded card.
		return kernelSse('submit_entity_card', {
			aliases: [],
			description: `${name} appears in this volume.`,
			...(kind === 'character'
				? { figure: { gender: 'male', age: 'adult' } }
				: {}),
			evidence: [{ chapterId: 'c1', paragraphId: 'p0001' }],
			relations: [],
		})
	}

	if (tools.includes('submit_volume_arcs')) {
		if (body.model === 'offline-synthesis-invalid') {
			// A timeline entry citing a chapter that does not exist in this
			// volume: per-item verification rejects exactly that entry and the
			// kernel feeds the rejection back. Like a real model, the corrected
			// resubmission drops the invented entry — the first submission of
			// the run (no tool messages yet) still carries it.
			const retried = body.messages.some(
				(message: { role?: string }) => message.role === 'tool',
			)
			return kernelSse('submit_volume_arcs', {
				...arcsSubmission,
				timeline: [
					...arcsSubmission.timeline,
					...(retried
						? []
						: [
								{
									id: 'invented_event',
									chapterId: 'c99',
									event: 'An event in a chapter that does not exist.',
								},
							]),
				],
			})
		}
		if (body.model === 'offline-synthesis-cross-volume') {
			return kernelSse('submit_volume_arcs', {
				...arcsSubmission,
				foreshadowing: [
					{
						id: 'old-key',
						description: 'The key foreshadows opening the tower.',
						plantedChapter: 'earlier',
						resolvedChapter: 'c2',
					},
				],
			})
		}
		return kernelSse('submit_volume_arcs', arcsSubmission)
	}

	if (tools.includes('submit_importance_verdicts')) {
		// Borderline candidates are adjudicated one shard per run. The context
		// lists them as `<id> (<kind>, "<name>")` lines under the
		// `Borderline candidates:` heading — keep them all, since the cassette
		// never exercises the drop path.
		const section = text.split('Borderline candidates:\n')[1] ?? ''
		const candidates = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
			(match) => match[1],
		)
		assert.ok(candidates.length, 'importance request lists no candidates')
		return kernelSse('submit_importance_verdicts', {
			verdicts: candidates.map((id) => ({
				id,
				keep: true,
				reason: 'plot-relevant',
			})),
		})
	}
	if (tools.includes('submit_disambiguation')) {
		// Merge: the base fixture never produces ambiguous clusters, but a
		// scripted variant may. Answer merge so the cluster stays whole.
		return kernelSse('submit_disambiguation', {
			verdict: 'merge',
			canonicalName: 'Merged',
			reason: 'Same entity across chapters.',
			evidence: [],
		})
	}

	throw new Error(
		`Unexpected synthesis request; finish tools: ${tools.join(', ') || '(none)'}`,
	)
}

const directory = await mkdtemp(join(tmpdir(), 'novelive-synthesis-author-'))
try {
	const cassette = import.meta.dirname
	await rm(join(cassette, 'cassette.jsonl'), { force: true })
	for (const [scenario, model, crossVolume] of [
		['base', 'offline-synthesis', false],
		['invalid', 'offline-synthesis-invalid', false],
		['cross-volume', 'offline-synthesis-cross-volume', true],
		['existing-candidate', 'offline-synthesis', false],
	] as const) {
		const root = join(directory, scenario)
		await seed(root, crossVolume)
		using project = await Project.open(root)
		if (scenario === 'existing-candidate')
			await project.write(projectFiles.location(scope, 'tower'), {
				formatVersion: 1,
				entries: [candidateTower],
			})
		const result = await synthesizeVolume(project, 'v1', chapters, {
			incremental: scenario === 'cross-volume',
			language: 'en',
			connection: { ...connection, model },
			// Crop-bearing cards run on the vision connection, mirroring the
			// production wiring: their requests carry `offline-synthesis-visual`
			// in the body, so the cassette keys them apart from the text-only
			// card requests of the other entities.
			visionConnection,
			fetch: createReplayFetch({
				mode: 'record',
				directory: cassette,
				fetch,
				case: scenario,
				tags: ['synthetic', 'not-a-provider-recording'],
			}),
		})
		if (scenario === 'base') {
			// A rerun with identical inputs makes no further requests — but the
			// rerun:true variant re-authors everything; record it so the contract
			// test can assert both halves.
			await synthesizeVolume(project, 'v1', chapters, {
				language: 'en',
				connection: { ...connection, model },
				visionConnection,
				rerun: true,
				fetch: createReplayFetch({
					mode: 'record',
					directory: cassette,
					fetch,
					case: 'rerun',
					tags: ['synthetic', 'not-a-provider-recording'],
				}),
			})
		}
		assert.ok(result.biblePatch.length > 0, `${scenario} produced no patch`)
	}
} finally {
	await rm(directory, { recursive: true, force: true })
}
