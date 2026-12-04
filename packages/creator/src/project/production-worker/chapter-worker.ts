import type { Work } from '@novelive/format/model'
import type { AgentEvent } from '../../agent/index.js'
import { ArtProduction } from '../../pipeline/art'
import { createReplayFetch, type ReplayOptions } from '../../replay'
import type { ProductionWorker } from '../../scheduler/chapter'
import { usageMethods } from '../../usage'
import type { RunBudget } from '../../usage/spend'
import type { Project } from '../index'
import { drawStep, isDrawn, pickAssetCandidate, placeholder } from './draw'
import { adoptImage, redraw, rewriteScene } from './editor'
import type { ProductionModels } from './models'
import { stageStep } from './stage'
import type { WorkerState } from './state'
import { reviewStep, writeStep } from './write-review'

/**
 * Chapter worker factory: assembles the worker state owner object (live model
 * set, frozen per-chapter rules, art service factory) and wires the chapter
 * step implementations from the step modules. The scheduler drives the
 * returned ProductionWorker through write/review/stage/draw.
 */
export function chapterWorker(
	project: Project,
	volumeId: string,
	work: Work,
	models: ProductionModels,
	replay?: ReplayOptions,
	runBudget?: RunBudget | (() => RunBudget | undefined),
	cacheDir?: string,
) {
	const state: WorkerState = {
		project,
		volumeId,
		work,
		replay,
		models,
		frozenRules: new Map(),
		fetch: createReplayFetch(replay),
		currentBudget: () =>
			typeof runBudget === 'function' ? runBudget() : runBudget,
		art: (
			signal?: AbortSignal,
			imageGenerationReplay?: ReplayOptions,
			drawingReplay = replay,
			// Image-only desensitization (spec §4.9): text moderation rewrites the
			// single blocked scene inside the write step and never re-runs the
			// chapter writer with a desensitized flag.
			desensitized = false,
		) =>
			usageMethods(
				new ArtProduction(project, {
					main: state.models.main,
					portrait: state.models.portrait,
					fast: state.models.fast,
					visual: state.models.visual,
					image: state.models.image,
					replay: drawingReplay,
					imageGenerationReplay,
					desensitized,
					signal,
					// 经 state.work 读分辨率：作品设置保存后 session refresh 换上新
					// work 对象，此后开始的出图任务用新分辨率（PRD-7）。
					resolution: state.work.settings.outputResolution,
					readScope: { level: 'work', volumeId, workId: work.workId },
					...(cacheDir !== undefined ? { cacheDir } : {}),
				}),
				project,
				work.workId,
				'draw',
			),
		ref: (chapterId: string) => ({
			volumeId,
			workId: work.workId,
			chapterId,
		}),
	}
	const worker: ProductionWorker = {
		write: (ctx) => writeStep(state, ctx),
		review: (ctx) => reviewStep(state, ctx),
		stage: (ctx) => stageStep(state, ctx),
		isDrawn: (workId, job) => isDrawn(state, workId, job),
		draw: (job, ctx) => drawStep(state, job, ctx),
		pickAssetCandidate: (workId, assetId, candidateId, attempt) =>
			pickAssetCandidate(state, workId, assetId, candidateId, attempt),
		placeholder: (job, issue, signal) => placeholder(state, job, issue, signal),
	}
	return {
		worker: usageMethods(worker, project, work.workId, 'write'),
		art: state.art,
		imageConcurrency: () => state.models.image.concurrency,
		rewriteScene: (
			chapterId: string,
			scene: {
				sourceIds: readonly string[]
				nvs: string
				instruction: string
			},
			signal: AbortSignal,
			events?: (event: AgentEvent) => void,
		) => rewriteScene(state, chapterId, scene, signal, events),
		redraw: (
			assetId: string,
			target: { path: string; instruction?: string },
			signal: AbortSignal,
		) => redraw(state, assetId, target, signal),
		adoptImage: (
			...args: Parameters<ReturnType<WorkerState['art']>['adopt']>
		) => adoptImage(state, ...args),
		setModels(next: ProductionModels) {
			state.models = next
		},
		// 作品设置保存后 session refresh 换上新 work 对象：之后开始的任务
		// （写出图都一样）读到新设置；进行中的任务仍按原冻结输入跑完。
		setWork(next: Work) {
			state.work = next
		},
	}
}
