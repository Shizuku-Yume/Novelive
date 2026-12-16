import {
	defaultWorkSettings,
	projectFiles,
	type Work,
} from '@novelive/format/model'
import type { CommandOutput } from '../../contract'
import type { CreationDefaults } from '../../contract/settings'
import {
	type CrewConfigLike,
	evaluateWorkflowPlan,
	presetStepsByName,
	saveCheckedPlan,
} from '../../crew'
import {
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
} from '../../domain/project'
import {
	effectiveWork,
	ensureRevision,
	type Preferences,
	settingsRevision,
	writePreferences,
} from '../../domain/settings'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

function workSettings(
	project: DomainProject,
	workId: string,
	doc: Work,
	config: CrewConfigLike,
): CommandOutput<'workSettings.get'> {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品。', workId)
	const prefs: Preferences = work.metadata
	const current = effectiveWork(doc, prefs, config.creationDefaults)
	const {
		adaptation,
		stagingDensity,
		requirements,
		outputResolution,
		accent,
		accentSource,
		customMarks,
		fidelityReview,
		styleReview,
	} = current.settings
	const plan = evaluateWorkflowPlan(project, {
		workId,
		volumeId: work.volumeId,
	})
	return {
		revision: settingsRevision(prefs, plan.planRevision, [
			config.creationDefaults,
			doc.settings,
			doc.language,
		]),
		planRevision: plan.planRevision,
		overrides: prefs.settingOverrides ?? {},
		settings: {
			adaptation,
			stagingDensity,
			requirements,
			outputResolution,
			...(accent ? { accent } : {}),
			...(accentSource ? { accentSource } : {}),
			customMarks,
			fidelityReview,
			styleReview,
			language: current.language,
			workflowPreset: plan.preset,
			batchingMode: plan.batchingMode,
		},
	}
}
function workFile(project: DomainProject, workId: string) {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品。', workId)
	return projectFiles.work(work.volumeId, workId)
}
export const workSettingsHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'workSettings',
		register(registry, ctx) {
			registry.register('workSettings.get', ({ workId }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					const doc = await project.read(workFile(project, workId))
					return workSettings(
						project,
						workId,
						doc,
						(await ctx.deps.readCrewConfig?.()) ?? {},
					)
				}),
			)
			registry.register('workSettings.save', (input) =>
				ctx.runWrapped(async () => {
					const { workId, patch } = input
					const project = await ctx.openProjectForWork(workId)
					return project.locks.withLock('settings:' + workId, async () => {
						const config = (await ctx.deps.readCrewConfig?.()) ?? {}
						const file = workFile(project, workId)
						const doc = await project.read(file)
						const before = workSettings(project, workId, doc, config)
						ensureRevision(input.revision, before.revision)
						const { accent, followGlobal, ...fields } = patch
						const overrides: CreationDefaults = {
							...before.overrides,
							...fields,
						}
						for (const key of followGlobal ?? []) delete overrides[key]
						const defaults = {
							...defaultWorkSettings(),
							language: 'zh-CN',
							workflowPreset: 'default',
							batchingMode: 'chapter_by_chapter' as const,
							...config.creationDefaults,
						}
						const next = effectiveWork(
							doc,
							{ settingOverrides: overrides },
							defaults,
						)
						if (accent === null) {
							delete next.settings.accent
							delete next.settings.accentSource
						} else if (accent !== undefined) {
							next.settings.accent = accent
							next.settings.accentSource = 'manual'
						}
						const changed = new Set([
							...Object.keys(fields),
							...(followGlobal ?? []),
						])
						const requested = { ...defaults, ...overrides }
						const altersPlan = [
							'workflowPreset',
							'batchingMode',
							'styleReview',
							'fidelityReview',
						].some((k) => changed.has(k))
						const saved = project.store.getWorkflowPlan(workId, 'work', workId)
						const steps: import('../../domain/project').WorkflowStep[] =
							changed.has('workflowPreset') || !saved
								? presetStepsByName(
										requested.workflowPreset,
										config.workflowPresets,
										requested.batchingMode,
									)
								: saved.steps
						if (changed.has('batchingMode'))
							for (const s of steps)
								s.options = {
									...s.options,
									batchingMode: requested.batchingMode,
								}
						if (changed.has('styleReview') || changed.has('fidelityReview')) {
							let review = steps.find((s) => s.stepId === 'chapter_review')
							if (!review) {
								review = {
									stepId: 'chapter_review',
									role: 'reviewer',
									gate: 'auto',
									enabled: true,
								}
								steps.push(review)
							}
							review.enabled =
								next.settings.fidelityReview || next.settings.styleReview
							review.options = {
								...review.options,
								fidelityReview: next.settings.fidelityReview,
								styleReview: next.settings.styleReview,
							}
						}
						const outline = project.database
							.prepare('SELECT outline_revision FROM work WHERE work_id=?')
							.get(workId)?.outline_revision
						await commitDomainWrite(project, {
							files: [[file.path, JSON.stringify(next, null, '\t') + '\n']],
							record() {
								ensureRevision(
									before.revision,
									workSettings(project, workId, doc, config).revision,
								)
								if (
									project.database
										.prepare(
											'SELECT outline_revision FROM work WHERE work_id=?',
										)
										.get(workId)?.outline_revision !== outline
								)
									throw { code: 'stale_revision', message: '目录已变更。' }
								if (altersPlan)
									saveCheckedPlan(project, {
										workId,
										scopeKind: 'work',
										scopeId: workId,
										steps,
										updatedBy: 'user',
										planRevision: before.planRevision,
									})
								writePreferences(project, workId, {
									settingOverrides: overrides,
								})
							},
						})
						const result = workSettings(project, workId, next, config)
						ctx.deps.onSettingsSaved?.(workId)
						ctx.publishWorkEvent(workId, {
							type: 'crew.settingsChanged',
							payload: {
								workId,
								roles: altersPlan ? ['reviewer'] : [],
								revision: result.revision,
								planRevision: result.planRevision,
								changedFields: [
									...changed,
									...(accent !== undefined ? ['accent'] : []),
								],
							},
						})
						return result
					})
				}),
			)
		},
	}
