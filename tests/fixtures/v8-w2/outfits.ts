import type { Character } from '@novelive/format/model'
import { kernelSse } from '../kernel-sse'
import { assistant, chapterId, inspect } from '../v8-k6'

export const bo: Character = {
	id: 'bo',
	name: '苍伯',
	major: true,
	aliases: [],
	status: 'confirmed',
	appearance: { description: '青色长衫' },
}

export function firstChapterCast(withLeads: boolean): Character[] {
	const people: Character[] = [
		{
			id: 'boatman',
			name: '渡船人',
			major: false,
			aliases: [],
			status: 'confirmed',
		},
		{
			id: 'later',
			name: '远客',
			major: true,
			firstSeenChapter: 'ch-2',
			aliases: [],
			status: 'confirmed',
		},
	]
	if (withLeads)
		people.push(bo, {
			id: 'xiaoman',
			name: '小满',
			major: true,
			firstSeenChapter: chapterId,
			aliases: [],
			status: 'confirmed',
			costumes: [
				{ id: 'coat', description: '雨衣' },
				{ id: 'shirt', description: '布衫', fromChapter: chapterId },
				{ id: 'dress', description: '礼裙', fromChapter: 'ch-2' },
			],
		})
	return people
}

// 只应答真正派发的画师、监修请求，不预先登记任何造型。
export function offlineOutfitTurn(n: number, raw: string) {
	const last = JSON.parse(raw).messages.at(-1)
	if (last.role === 'user') {
		const prompt =
			typeof last.content === 'string'
				? last.content
				: last.content.map((c: { text?: string }) => c.text).join('\n')
		const paint = prompt.match(/美术资产「([^」]+)」/)
		if (paint)
			return kernelSse('art_paint', {
				// 画师编的造型编号不作数，画哪张由任务锁定。
				assetId: paint[1].replace(/\/[^/]+\//u, '/made_up/'),
				kind: 'character',
				subject: prompt.match(
					/画面描述要点（色调和笔法以下面的画风为准，样貌和服装以设定为准）：(.+)/u,
				)?.[1],
				pose: '自然站立',
				mood: '平和',
			})
		const check = prompt.match(/验收资产「([^」]+)」的候选版本「([^」]+)」/)
		if (check) return inspect(check[1], check[2], 'pass')
	}
	return assistant(n, raw)
}
