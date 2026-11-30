import {
	Clock,
	Eye,
	Handshake,
	Languages,
	type LucideIcon,
	Mountain,
	Palette,
	Users,
} from 'lucide-react'
import { msg } from '../../i18n'

/* 设定集的分类元数据：条目类别顺序、本地化名和图标。类别键同时是
 * bibleHelpers 各列表的键，视图/投影层都按这里声明的顺序遍历。 */

export const categories = [
	['characters', msg('角色')],
	['relations', msg('关系')],
	['locations', msg('地点')],
	['timeline', msg('时间线')],
	['foreshadowing', msg('伏笔')],
	['styles', msg('风格')],
	['glossary', msg('术语')],
] as const
export type CategoryKey = (typeof categories)[number][0]

export const icons: Record<CategoryKey, LucideIcon> = {
	characters: Users,
	relations: Handshake,
	locations: Mountain,
	timeline: Clock,
	foreshadowing: Eye,
	styles: Palette,
	glossary: Languages,
}
