import type {
	Advance,
	Beat,
	CompiledAction,
	CompiledScene,
	Inline,
	TextLine,
} from '../script'

import { nameplate } from '../script/speakers'

export {
	cameraProjection,
	direct,
	emptyStage,
	type StageView,
	slotX,
	stageCover,
	stageView,
} from './stage'

export interface SentenceRef {
	chapterId: string
	sceneId: string
	sentenceId: string
}

export interface PlayerText {
	kind: TextLine['kind']
	speaker?: string
	displayName?: string
	content: readonly Inline[]
}

export type BeatCue =
	| { kind: 'text'; position: SentenceRef; text: PlayerText }
	| { kind: 'wait'; lineId: string }
	| { kind: 'stage' }

export interface PlaybackBeat {
	sceneId: string
	actions: readonly CompiledAction[]
	cue: BeatCue
	advance: Advance
}

function playbackCue(
	chapterId: string,
	sceneId: string,
	line: Beat['line'],
	speakerNames: Readonly<Record<string, string>>,
): BeatCue {
	if (!line) return { kind: 'stage' }
	if (line.id === undefined) throw new Error('编译后的台词或等待缺少 ID')
	if (line.type === 'wait') return { kind: 'wait', lineId: line.id }
	const { kind, speaker, content } = line
	const displayName = nameplate(
		line,
		speaker !== undefined && Object.hasOwn(speakerNames, speaker)
			? speakerNames[speaker]
			: (line.voiceSource?.fallback ?? speaker),
	)
	return {
		kind: 'text',
		position: { chapterId, sceneId, sentenceId: line.id },
		text: {
			kind,
			content,
			...(speaker === undefined ? {} : { speaker }),
			...(displayName === undefined ? {} : { displayName }),
		},
	}
}

export function toPlaybackBeats(
	chapterId: string,
	scenes: readonly CompiledScene[],
	speakerNames: Readonly<Record<string, string>>,
): PlaybackBeat[] {
	return scenes.flatMap(({ scene, beats }) => {
		const sceneId = scene.id
		if (sceneId === undefined) throw new Error('编译后的场景缺少 ID')
		return beats.map(({ actions, line, advance }) => ({
			sceneId,
			actions,
			cue: playbackCue(chapterId, sceneId, line, speakerNames),
			advance,
		}))
	})
}

export type AssetId = CompiledAction['assets'][number]['id']
export type StageSlot = NonNullable<CompiledAction['assets'][number]['slot']>

export interface SpriteState {
	assetId: AssetId
	shadow?: true
	position: StageSlot
	transform: {
		x: number
		y: number
		scaleX: number
		scaleY: number
		rotation: number
	}
	layer: number
}

export interface StageState {
	background: {
		assetId: AssetId
		transition: {
			fromAssetId: AssetId | null
			name: string
			durationSeconds: number
		} | null
	} | null
	sprites: Partial<Record<StageSlot, SpriteState>>
	cg: AssetId | null
	foreground: AssetId | null
	camera: {
		motion: 'sway' | 'push-in' | 'pull-out' | 'reset'
		zoom: { scale: number; target: StageSlot | 'stage' }
		shake: { strength: number } | null
	}
	particle: {
		effect: 'rain' | 'snow' | 'sakura'
		intensity: number
		speed: number
		angle: number
	} | null
	mask: { shape: 'vignette' | 'letterbox'; strength: number } | null
	filter: {
		effect: 'blur' | 'brightness' | 'sepia' | 'glitch'
		value: number
	} | null
	text: PlayerText | null
}

export type ActivePerformance =
	| { restore: 'replay-state'; action: CompiledAction }
	| { restore: 'restart-text' }
	| { restore: 'skip-relative' }

export interface StageSnapshot {
	position: SentenceRef
	stage: StageState & { text: PlayerText }
	active: readonly ActivePerformance[]
}

export type SaveSlot = { kind: 'quick' } | { kind: 'manual'; slot: number }

export interface SaveEntry {
	slot: SaveSlot
	savedAt: string
	snapshot: StageSnapshot
	thumbnailRef: string
	/** 创作者给存档起的名字；未命名时界面退回「存档 N」。 */
	label?: string
}

export interface WorkProgress {
	mainline: SentenceRef | null
	read: readonly SentenceRef[]
	saves: readonly SaveEntry[]
}

export interface LegacySaveGroup {
	version: number
	saves: readonly SaveEntry[]
}

export interface ProgressMigrationInput {
	workId: string
	fromVersion: number
	toVersion: number
	positions: readonly SentenceRef[]
	progress: WorkProgress
	legacySaves: readonly LegacySaveGroup[]
}

export interface ProgressMigrationResult {
	progress: WorkProgress
	legacySaves: readonly LegacySaveGroup[]
}
