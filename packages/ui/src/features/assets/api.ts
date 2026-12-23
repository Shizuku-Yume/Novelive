import type { CommandOutput, CrewItem } from '@novelive/creator/contract'
import { lookName } from '@novelive/format/model'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useJob } from '../../hooks/useJob'
import { bible, outline } from '../review'
import { openItems } from '../sessions'
import { call, onCreatorEvent } from '../studio'
export type Target = CommandOutput<'crew.rework.scope'>['targets'][number]

async function read(workId: string) {
	const [book, shape, scope, items] = await Promise.all([
		bible(workId),
		outline(workId),
		call('crew.rework.scope', { workId }),
		openItems(workId),
	])
	return {
		book,
		shape,
		targets: scope.targets,
		issues: items.filter(
			(i) => i.sourceKind === 'asset_failure' && i.failedAttemptId,
		),
	}
}
export type PictureData = Awaited<ReturnType<typeof read>>
export function usePictures(workId: string) {
	const [data, set] = useState<PictureData>()
	const [version, reload] = useState(0)
	const refresh = useCallback(() => reload((n) => n + 1), [])
	const { fail } = useJob()
	const [error, report] = useState(false)
	useEffect(() => {
		let live = true
		void version
		void read(workId).then(
			(snapshot) => {
				if (live) {
					set(snapshot)
					report(false)
				}
			},
			(reason) => {
				if (live) {
					fail(reason)
					report(true)
				}
			},
		)
		return () => {
			live = false
		}
	}, [workId, version, fail])
	useEffect(
		() =>
			onCreatorEvent(({ event: { type, payload } }) => {
				if (
					(type === 'crew.itemsChanged' ||
						type === 'workflow.assetChanged' ||
						type === 'asset.changed' ||
						type === 'asset.candidatesChanged') &&
					payload.workId === workId
				)
					refresh()
			}),
		[refresh, workId],
	)
	return { data, refresh, error }
}
export function useLabels(data: PictureData) {
	const { t } = useTranslation('assets')
	const { book, shape, targets } = data
	const kinds: Record<string, string> = {
		style: t('画风'),
		character: t('立绘'),
		expression: t('表情'),
		location: t('背景'),
		variant: t('变体'),
		cg: t('剧情插画'),
		illustration: t('原书插图'),
	}
	function chapter(id?: string) {
		return shape.chapters.find((c) => c.chapterId === id)?.title
	}
	function label(id: string) {
		const given = book.assets.find((a) => a.assetId === id)?.name
		if (given) return given
		const target = targets.find((row) => row.targetId === id)
		const kind = target?.kind ?? book.assets.find((a) => a.assetId === id)?.kind
		const [base, look, pose] = id.split('/')
		const owner = book.bible.character.find((c) => c.id === base)
		const place = book.bible.location.find((c) => c.id === base)
		const variant =
			owner?.costumes?.find((c) => c.id === look) ??
			place?.variants?.find((v) => v.id === look)
		const detail = variant && lookName(variant)
		const expression =
			kind === 'expression'
				? lookName(owner?.expressions?.find((x) => x.id === pose) ?? {})
				: undefined
		const num =
			targets
				.filter((x) => x.kind === kind)
				.findIndex((x) => x.targetId === id) + 1
		return [
			owner?.name ?? place?.name,
			detail,
			(expression || kinds[kind ?? '']) ?? t('画面'),
			num > 1 ? num : undefined,
		]
			.filter(Boolean)
			.join(' · ')
	}
	function uses(target?: Target) {
		const list = target ? [...target.uses, ...target.sharedUses] : []
		const unique = [
			...new Map(list.map((x) => [x.chapterId + ':' + x.sceneId, x])).values(),
		]
		return shape.chapters.flatMap((c) => {
			const rows = unique.filter((x) => x.chapterId === c.chapterId)
			return rows.length
				? [c.title + ' · ' + t('{{count}} 场', { count: rows.length })]
				: []
		})
	}
	return { chapter, label, uses }
}

type Scene = CommandOutput<'workflow.chapter.chain'>['scenes'][number]

function issuePlacement(data: PictureData, item: CrewItem) {
	const target = data.targets.find(
		({ targetId }) => targetId === item.target.id,
	)
	const refs = target ? [...target.uses, ...target.sharedUses] : []
	const chapterIds = new Set(refs.map(({ chapterId }) => chapterId))
	const chapterId =
		item.chapterId ??
		item.ownerRoute.chapterId ??
		item.ownerRoute.focus?.chapterId ??
		(chapterIds.size === 1
			? refs[0].chapterId
			: chapterIds.size === 0
				? target?.inputRef.chapterId
				: undefined)
	return { chapterId, refs }
}

export function useIssueLocations(data: PictureData, workId: string) {
	const { t } = useTranslation('assets')
	const { fail } = useJob()
	const [chapters, set] = useState(new Map<string, Scene[]>())
	useEffect(() => {
		let live = true
		const ids = new Set(
			data.issues.map((item) => issuePlacement(data, item).chapterId),
		)
		void Promise.all(
			data.shape.chapters
				.filter(({ chapterId }) => ids.has(chapterId))
				.map(async ({ chapterId }) => {
					const { scenes } = await call('workflow.chapter.chain', {
						workId,
						chapterId,
					})
					return [chapterId, scenes] as const
				}),
		).then(
			(rows) => {
				if (live) set(new Map(rows))
			},
			(reason) => {
				if (live) fail(reason)
			},
		)
		return () => {
			live = false
		}
	}, [data, fail, workId])

	return (item: CrewItem) => {
		const { refs, chapterId } = issuePlacement(data, item)
		const chapter = data.shape.chapters.find(
			(row) => row.chapterId === chapterId,
		)
		const sceneId = item.ownerRoute.focus?.sceneId
		const scenes = chapterId ? chapters.get(chapterId) : undefined
		const matched =
			scenes?.flatMap((scene, index) =>
				(
					sceneId
						? scene.sceneId === sceneId
						: scene.assetIds.includes(item.target.id) ||
							refs.some(
								(use) =>
									use.chapterId === chapterId && use.sceneId === scene.sceneId,
							)
				)
					? [{ scene, number: index + 1 }]
					: [],
			) ?? []
		const location = [
			chapter?.title,
			...(matched.length === 1
				? [t('第 {{n}} 场', { n: matched[0].number })]
				: matched.length > 1
					? [t('{{count}} 场', { count: matched.length })]
					: []),
		]
			.filter(Boolean)
			.join(' · ')
		return {
			location,
			chapterId,
			sceneIds: matched.map(({ scene }) => scene.sceneId),
		}
	}
}
