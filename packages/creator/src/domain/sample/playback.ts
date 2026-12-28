import { formatVersion } from '@novelive/format/model'
import {
	compileScript,
	parseScript,
	withExtraSpeakers,
} from '@novelive/format/script'
import type { SampleResult } from '../../contract/sample'
import { plannedAssetName, resolveInheritedAssetRegistry } from '../assets'
import { resolveInheritedBible } from '../bible'
import type { DomainProject } from '../project'
import { nameplateRules } from '../publication'
import type { ArtPlan } from './art'
import type { SampleSource } from './source'

export async function playback(
	project: DomainProject,
	source: SampleSource,
	script: string,
	paragraphIds: string[],
	plan?: ArtPlan,
): Promise<SampleResult['playback'] | undefined> {
	const { workId, volumeId, chapterId, title } = source.chapter
	const scope = { level: 'work' as const, workId, volumeId }
	const [{ registry }, bible] = await Promise.all([
		resolveInheritedAssetRegistry(project, scope),
		resolveInheritedBible(project, scope),
	])
	if (plan) {
		const ready = plan.targets.filter((t): t is typeof t & { path: string } =>
			Boolean(t.path),
		)
		for (const { target, path, subject } of ready) {
			registry.entries = registry.entries.filter((e) => e.id !== target.assetId)
			registry.entries.push({
				id: target.assetId,
				type: target.kind === 'background' ? 'location' : 'character',
				path,
				aliases: [],
				status: 'drawn',
				stature: subject.character?.stature,
			})
		}
		const lines = script.split('\n')
		const bg = ready.find((t) => t.target.kind === 'background')
		let previous: string[] = []
		for (const scene of plan.scenes) {
			const actions: string[] = []
			if (
				bg &&
				scene === plan.scenes[0] &&
				!scene.lines.some((l) => l.type === 'action' && l.name === 'bg')
			)
				actions.push(`@bg ${bg.target.assetId}`)
			if (
				!scene.lines.some(
					(l) =>
						l.type === 'action' &&
						['show', 'face', 'hide', 'costume'].includes(l.name),
				)
			) {
				const cast = ready.filter(
					({ subject }) =>
						subject.kind === 'character' &&
						scene.lines.some(
							(l) =>
								l.type === 'text' &&
								l.kind === 'dialogue' &&
								l.speaker &&
								subject.speakerIds?.includes(l.speaker),
						),
				)
				for (const actor of previous) actions.push(`@hide ${actor}`)
				previous = cast.map(({ target }) => target.assetId.split('/')[0])
				for (const [i, { target }] of cast.entries())
					actions.push(
						`@show ${target.assetId} ${cast.length === 1 ? 'center' : i ? 'right' : 'left'}`,
					)
			}
			if (actions.length)
				lines[scene.source.line - 1] += `\n${actions.join('\n')}`
		}
		script = lines.join('\n')
	}
	const customMarks = Object.keys(source.customMarks)
	const { scenes } = parseScript(script, { customMarks })
	const speakerNames = withExtraSpeakers(
		nameplateRules(project, workId, bible).speakerNames(chapterId),
		scenes,
		(id) => plannedAssetName(project, workId, id),
	)
	const speakers = Object.keys(speakerNames)
	const compiled = compileScript(script, {
		paragraphIds,
		assets: registry.entries,
		speakers,
		customMarks,
	})
	if (
		!compiled.ok ||
		compiled.diagnostics.some((d) => d.code === 'W_SOURCE_COVERAGE') ||
		!compiled.scenes.some((s) =>
			s.beats.some(
				(b) =>
					b.line?.type === 'text' &&
					b.line.content.some(
						(part) => part.type === 'text' && part.text.trim(),
					),
			),
		)
	)
		return
	const used = new Set<string>()
	for (const scene of compiled.scenes)
		for (const beat of scene.beats)
			for (const action of beat.actions)
				for (const asset of action.assets) used.add(asset.id)
	return {
		linked: false,
		chapters: [
			{ chapterId, title, playable: true, published: false, progress: '' },
		],
		chapter: {
			formatVersion,
			chapterId,
			title,
			paragraphIds,
			sceneIds: compiled.scenes.map((s) => s.scene.id as string),
			cg: [],
		},
		script,
		speakers,
		speakerNames,
		customMarks: source.customMarks,
		registry: {
			formatVersion,
			entries: registry.entries.filter((e) => used.has(e.id)),
		},
	}
}
