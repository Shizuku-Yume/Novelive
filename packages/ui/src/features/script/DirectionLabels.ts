import type { CommandOutput } from '@novelive/creator/contract'
import { lookName } from '@novelive/format/model'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { useToast } from '../../kit'
import { bible } from '../review'
import { useAudioLabels } from './cueLabels'
import type { Editor } from './document'

export function useDirectionLabels(workId: string, editor: Editor) {
	const { t } = useTranslation('script')
	const { audio } = useAudioLabels(editor)
	const [book, setBook] = useState<CommandOutput<'bibleAssets.list'>>()
	const toast = useToast()
	useEffect(() => {
		let live = true
		void bible(workId).then(
			(value) => {
				if (live) setBook(value)
			},
			(cause) => {
				if (live) toast(humanizeError(cause).message)
			},
		)
		return () => {
			live = false
		}
	}, [workId, toast])
	const slot: Record<string, string> = {
		left: t('左侧'),
		center: t('中央'),
		right: t('右侧'),
		stage: t('全景'),
	}
	const transitions: Record<string, string> = {
		none: t('直接切换'),
		fade: t('淡入淡出'),
		dissolve: t('溶解'),
		'wipe-left': t('向左擦除'),
		'wipe-right': t('向右擦除'),
		'wipe-up': t('向上擦除'),
		'wipe-down': t('向下擦除'),
		slide: t('滑动'),
		push: t('推进'),
		iris: t('光圈'),
		zoom: t('缩放'),
	}
	const names: Record<string, string> = {
		bg: t('背景'),
		show: t('登场'),
		hide: t('退场'),
		move: t('移动'),
		face: t('表情'),
		costume: t('换装'),
		camera: t('运镜'),
		zoom: t('镜头焦点'),
		shake: t('短促冲击'),
		wait: t('停顿'),
		cg: t('剧情插图'),
		fg: t('前景'),
		particle: t('环境'),
		mask: t('遮罩'),
		filter: t('滤镜'),
	}
	const motions: Record<string, string> = {
		reset: t('恢复全景'),
		sway: t('摇镜'),
		'push-in': t('推近'),
		'pull-out': t('拉远'),
	}
	function asset(id: string, short = false) {
		const [base, look, expression] = id.split('/')
		const character = book?.bible.character.find((c) => c.id === base)
		const location = book?.bible.location.find((l) => l.id === base)
		const outfit =
			character?.costumes?.find((c) => c.id === look) ??
			location?.variants?.find((v) => v.id === look)
		const face = character?.expressions?.find((x) => x.id === expression)
		const name = character?.name ?? editor.speakerNames[base]
		const costume = outfit && lookName(outfit)
		const expressionName = face && lookName(face)
		const parts = [
			short ? location?.name : (name ?? location?.name),
			costume,
			expressionName,
		].filter(Boolean)
		const given = book?.assets.find((a) => a.assetId === id)?.name
		if (costume && (!expression || expressionName)) return parts.join(' · ')
		if (given) {
			const detail =
				short && name && given.startsWith(name)
					? given.slice(name.length).replace(/^[\s·：:–-]+/u, '')
					: given
			if (detail) return detail
		}
		const index = editor.registry.entries.findIndex((a) => a.id === id)
		return [
			...parts,
			index >= 0 ? t('画面 {{n}}', { n: index + 1 }) : t('画面'),
		].join(' · ')
	}
	function cue(raw: string, needs?: { assetId: string; name: string }[]) {
		const [head, first, second, ...rest] = raw.trim().split(/\s+/)
		const kind = head.slice(1)
		if (kind === 'music' || kind === 'sound') return audio(kind, first)
		const args = [first, second, ...rest]
		const option = (key: string) =>
			args.includes(key) ? args[args.indexOf(key) + 1] : undefined
		const transition = option('transition')
		const duration = kind === 'wait' ? first : option('duration')
		let detail: string | undefined
		if (['bg', 'show', 'face', 'costume', 'cg', 'fg'].includes(kind))
			detail =
				first === 'none'
					? t('移除')
					: (needs?.find((need) => need.assetId === first)?.name ??
						asset(first))
		if (kind === 'hide') detail = editor.speakerNames[first] ?? slot[first]
		if (kind === 'shadow')
			return [
				second === 'on' ? t('隐藏面容') : t('恢复面容'),
				editor.speakerNames[first] ??
					book?.bible.character.find((c) => c.id === first)?.name,
			]
				.filter(Boolean)
				.join(' · ')
		if (kind === 'move') detail = [slot[first], slot[second]].join(' → ')
		if (kind === 'camera') detail = motions[first]
		if (kind === 'zoom')
			detail = [slot[option('target') ?? 'center'], first + '×'].join(' ')
		if (kind === 'shake' && option('strength'))
			detail = [
				t('强度'),
				option('strength') === 'strong' ? t('强') : option('strength'),
			].join(' ')
		return [
			names[kind] ?? t('演出指令'),
			detail,
			kind === 'show' && slot[second],
			transition && transitions[transition],
			duration && !duration.startsWith('#') && t('{{n}} 秒', { n: duration }),
		]
			.filter(Boolean)
			.join(' · ')
	}
	return { cue, asset, slot, transitions }
}
