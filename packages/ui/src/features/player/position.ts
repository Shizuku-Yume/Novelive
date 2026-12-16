import type { MessageFocusDto } from '@novelive/creator/contract'
import type { CompiledScene } from '@novelive/format/script'
import type { SentenceRef, StageSnapshot } from '@novelive/player/contract'
import { scoped } from '../../i18n'

const t = scoped('player')

export function nearby(
	before: readonly CompiledScene[],
	after: readonly CompiledScene[],
	position?: SentenceRef,
) {
	if (!position) return
	const lines = (scenes: readonly CompiledScene[]) =>
		scenes.flatMap(({ scene, beats }) =>
			beats.flatMap(({ line }) =>
				scene.id && line?.id
					? [
							{
								chapterId: position.chapterId,
								sceneId: scene.id,
								sentenceId: line.id,
							},
						]
					: [],
			),
		)
	const old = lines(before)
	const next = lines(after)
	const inNew = new Map(next.map((line) => [line.sentenceId, line]))
	const sameSentence = inNew.get(position.sentenceId)
	if (sameSentence) return sameSentence

	const sceneLines = old.filter((line) => line.sceneId === position.sceneId)
	const sceneRank = sceneLines.findIndex(
		(line) => line.sentenceId === position.sentenceId,
	)
	if (sceneRank >= 0) {
		const ordered = [
			...sceneLines.slice(sceneRank + 1),
			...sceneLines.slice(0, sceneRank).reverse(),
		]
		for (const line of ordered) {
			const current = inNew.get(line.sentenceId)
			if (current?.sceneId === position.sceneId) return current
		}
	}
	// A replaced scene may have new sentence IDs; prefer it over another scene.
	const currentScene = next.filter((line) => line.sceneId === position.sceneId)
	if (currentScene.length)
		return currentScene[
			Math.max(0, Math.min(sceneRank, currentScene.length - 1))
		]
	const previousIndex = before.findIndex(
		({ scene }) => scene.id === position.sceneId,
	)
	for (let distance = 1; distance <= before.length; distance++) {
		for (const index of [previousIndex + distance, previousIndex - distance]) {
			const sceneId = before[index]?.scene.id
			if (sceneId) {
				const neighbor = next.find((line) => line.sceneId === sceneId)
				if (neighbor) return neighbor
			}
		}
	}
	return next[0]
}

export function stageLayers(snapshot?: StageSnapshot) {
	const layers: MessageFocusDto[] = []
	if (snapshot) {
		const { stage, position } = snapshot
		const add = (label: string, assetId?: string | null) => {
			if (assetId && !layers.some((layer) => layer.assetId === assetId))
				layers.push({ ...position, kind: 'asset', id: assetId, assetId, label })
		}
		add(t('CG'), stage.cg)
		add(t('背景'), stage.background?.assetId)
		const sprites = Object.values(stage.sprites).filter(Boolean)
		for (const [index, sprite] of sprites.entries()) {
			add(
				t('立绘') + (sprites.length > 1 ? ' ' + (index + 1) : ''),
				sprite?.assetId,
			)
		}
		add(t('前景'), stage.foreground)
	}
	return layers
}
