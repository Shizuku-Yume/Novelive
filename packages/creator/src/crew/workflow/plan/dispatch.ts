import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { continuationExecutionIds, queuedInputId } from '../../../agent-runtime'
import type { RoleModelBinding } from '../../../contract/settings'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
} from '../../../domain/project'
import type { SceneReceipt } from '../../../domain/screening'
import { readChapterScripts } from '../../../domain/script'
import { contracts, stepKind } from '../../../domain/settings'
import { type EffectiveWorkflowPlan, evaluateWorkflowPlan } from '../plan'
import { isPlainRecord } from '../steps/helpers'
import type { StepRunRoleTurnInput } from '../steps/types'

// A volume-first run still has a write phase and a visual phase. Within either
// phase the current plan, not the executor registry, controls dispatch order.
export function phaseSteps(
	plan: EffectiveWorkflowPlan,
	phase: 'write' | 'visual',
) {
	const split = plan.steps.findIndex((s) => s.stepId === 'chapter_direct')
	return plan.steps.filter(
		(s, index) =>
			(s.options?.kind === 'custom_check' ||
				[
					'chapter_write',
					'chapter_review',
					'chapter_direct',
					'chapter_paint',
					'chapter_inspect',
				].includes(s.stepId)) &&
			(phase === 'write' ? index < split : index >= split),
	)
}
export async function requireInput(
	project: DomainProject,
	chapter: ChapterRecord,
	stepId: string,
) {
	if (stepId === 'chapter_review' || stepId === 'chapter_direct') {
		const { scenes } = await readChapterScripts(project, chapter)
		if (!scenes.length || scenes.some((s) => !s.parsed.length))
			throw new DomainProjectError(
				'invalid_document',
				'此步骤需要先交付有效的本章剧本。',
			)
	}
}

export function dispatchRole(input: StepRunRoleTurnInput) {
	const { project, workId, volumeId, chapterId, isPainterVariant, session } =
		input
	if (input.focus !== undefined && !input.stepId) return {}
	const stepId =
		input.stepId ??
		{
			producer: 'ch1_playtest',
			archivist: 'outline',
			writer: 'chapter_write',
			reviewer: 'chapter_review',
			director: 'chapter_direct',
			painter: chapterId ? 'chapter_paint' : 'first_chapter_visual',
			art_supervisor: 'chapter_inspect',
		}[session.role]
	const plan = evaluateWorkflowPlan(project, { workId, volumeId, chapterId })
	const step = plan.stepMap[stepId]
	const stepBinding = isPainterVariant
		? undefined
		: (step?.options?.modelBinding as RoleModelBinding | undefined)
	return { step, stepId, stepBinding: stepBinding ?? undefined }
}
export function requireCapability(
	step: EffectiveWorkflowPlan['steps'][number] | undefined,
	available: string[],
) {
	if (!step) return
	const kind = stepKind(step)
	const tools = contracts[kind].capabilities.filter((name) =>
		[
			'bible_write',
			'art_paint',
			'art_direct',
			'art_inspect',
			'review_submit',
		].includes(name),
	)
	const missing = tools.find((name) => !available.includes(name))
	if (missing && !['custom_check', 'chapter_write'].includes(kind))
		throw new DomainProjectError(
			'invalid_document',
			'该步骤无法交付：请在职务设置中启用 ' + missing + '。',
		)
}
/** 只承认当前执行链交付的场次。沿用上场的空指令也是显式交付。 */
export class DirectDelivery {
	readonly remaining: Set<string>
	readonly warnings = new Map<string, string>()
	readonly reopened = new Map<string, string>()
	private readonly corrections = new Set<string>()
	revising = false
	reviewed = false
	private readonly targets: Set<string>

	constructor(
		readonly chapterId: string,
		targets: readonly string[],
		readonly automatic = false,
	) {
		this.targets = new Set(targets)
		this.remaining = new Set(this.targets)
	}

	steer() {
		this.revising = true
		this.reviewed = false
	}

	canReplace(sceneId: string) {
		return (
			this.revising ||
			this.reopened.has(sceneId) ||
			this.corrections.has(sceneId)
		)
	}

	applySceneResult(
		scene: SceneReceipt,
		failed: boolean,
		revising = this.revising,
	) {
		const { sceneId, reopen, warning } = scene
		if (!this.targets.has(sceneId)) return
		if (failed) {
			// 普通补交可能重复列出已交场次；只有重排失败才撤回原交付。
			if (revising) {
				this.remaining.add(sceneId)
				this.corrections.add(sceneId)
			}
			return
		}
		this.remaining.delete(sceneId)
		this.corrections.delete(sceneId)
		this.reopened.delete(sceneId)
		for (const item of reopen ?? []) {
			if (!this.targets.has(item.sceneId)) continue
			this.remaining.add(item.sceneId)
			this.reopened.set(item.sceneId, item.message)
		}
		if (warning !== undefined) this.warnings.set(sceneId, warning)
		else this.warnings.delete(sceneId)
	}

	// 前场验收要读取已交后场，不能在重排开始时就把整批当作未交。
	interruptRevision(unfinished: readonly unknown[]) {
		for (const sceneId of unfinished)
			if (typeof sceneId === 'string')
				this.applySceneResult({ sceneId }, true, true)
		this.revising = false
	}

	// 查资料不算答复插话；参数校验失败时，也不能用修改前的交付结算。
	afterMessage(message: unknown) {
		if (!isPlainRecord(message)) return
		if (message.role === 'user' && queuedInputId(message as AgentMessage))
			this.steer()
		else if (message.role === 'assistant' && message.stopReason === 'stop')
			this.revising = false
		else if (
			message.role === 'toolResult' &&
			message.toolName === 'art_direct'
		) {
			const details = isPlainRecord(message.details)
				? message.details
				: undefined
			if (
				details?.chapterId !== undefined &&
				details.chapterId !== this.chapterId
			)
				return
			const failed = message.isError || details?.errorMessage
			// 参数错误可以保留已有的重排机会，但不能凭一次失败取得重排权限。
			if (!failed || this.remaining.size) this.revising = false
		}
	}

	restore(messages: readonly unknown[], pending = false) {
		for (const message of messages) {
			const receipt = directReceipt(message, this.chapterId)
			if (receipt) {
				this.reviewed = receipt.reviewed
				for (const raw of receipt.scenes) {
					const scene = decodeScene(raw)
					if (scene)
						this.applySceneResult(
							scene,
							receipt.failed || !!scene.errorMessage,
							receipt.revising,
						)
				}
				if (receipt.revising && Array.isArray(receipt.unfinished))
					this.interruptRevision(receipt.unfinished)
			}
			this.afterMessage(message)
		}
		if (pending) this.steer()
	}

	get reminder() {
		return [
			`本章（${this.chapterId}）只缺这些场次：${[...this.remaining].join('、')}。请用 art_direct 只补交这些场次，不要重复已完成的操作。沿用原舞台也要列出该场，填 directives: []。`,
			...[...this.reopened].map(
				([id, message]) =>
					`前场调度改变，请复核场景 ${id}（可用 replaceScene 重排）：${message}`,
			),
		].join('\n')
	}

	verify() {
		if (!this.targets.size || this.remaining.size)
			throw new DomainProjectError(
				'invalid_document',
				`分镜导演没有交齐本章演出和资产清单。${this.reminder}`,
			)
	}
}

function decodeScene(raw: unknown): SceneReceipt | undefined {
	if (!isPlainRecord(raw) || typeof raw.sceneId !== 'string') return
	const { sceneId, errorMessage, warning, reopen } = raw
	if (errorMessage !== undefined && typeof errorMessage !== 'string') return
	if (warning !== undefined && typeof warning !== 'string') return
	if (
		reopen !== undefined &&
		(!Array.isArray(reopen) ||
			!reopen.every(
				(item) =>
					isPlainRecord(item) &&
					typeof item.sceneId === 'string' &&
					typeof item.message === 'string',
			))
	)
		return
	return { sceneId, errorMessage, warning, reopen }
}

function directReceipt(message: unknown, chapterId: string) {
	if (
		!isPlainRecord(message) ||
		message.role !== 'toolResult' ||
		message.toolName !== 'art_direct'
	)
		return
	const details = message.details
	if (
		!isPlainRecord(details) ||
		details.chapterId !== chapterId ||
		!Array.isArray(details.plannedAssetIds) ||
		!Array.isArray(details.scenes)
	)
		return
	if ((message.isError || details.errorMessage) && details.revising !== true)
		return
	return {
		chapterRevision: details.chapterRevision,
		failed: Boolean(message.isError || details.errorMessage),
		revising: details.revising === true,
		reviewed: details.reviewed === true,
		unfinished: details.unfinished,
		scenes: details.scenes as unknown[],
	}
}

export function latestDirectionEntries(
	project: DomainProject,
	sessionId: string,
	key?: string,
) {
	const latest = project.database
		.prepare(`SELECT execution_id id, status, json_extract(input_ref,'$.workflowRecoveryKey') key
		FROM task_execution WHERE session_id=? AND task_kind IS NULL ORDER BY rowid DESC LIMIT 1`)
		.get(sessionId)
	if (latest?.status !== 'delivered' || (key && latest.key !== key)) return []
	const scope = continuationExecutionIds(project, sessionId, String(latest.id))
	return project.store
		.listSessionEntries(sessionId)
		.filter(
			(entry) =>
				entry.kind === 'tool' &&
				entry.executionId &&
				scope.has(entry.executionId),
		)
}

/** 输入哈希不含导演自己写入的舞台指令；复用时还须核对最后一次执行和交付后的版本。 */
export function canReuseDirection(
	input: StepRunRoleTurnInput,
	key: string,
	delivery: DirectDelivery,
) {
	const {
		project,
		workId,
		session: { sessionId },
	} = input
	const messages = latestDirectionEntries(project, sessionId, key).map(
		(entry) => entry.content.message,
	)
	if (
		lastDirectRevision(messages, delivery.chapterId) !==
		project.store.getChapter(workId, delivery.chapterId)?.revision
	)
		return false
	const prior = new DirectDelivery(delivery.chapterId, [...delivery.remaining])
	prior.restore(messages)
	return !prior.remaining.size
}

export function lastDirectRevision(
	messages: readonly unknown[],
	chapterId: string,
) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const receipt = directReceipt(messages[i], chapterId)
		if (receipt) return receipt.chapterRevision
	}
}
