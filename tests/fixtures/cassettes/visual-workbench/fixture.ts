import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const directory = import.meta.dirname

/**
 * 视觉设定工作台 e2e 回放的磁带组合（与 polish-journey 同一条约定）：
 * - 本磁带：EPUB 导入后的准备（预览/综合/裁切/二次综合）、画风与造型候选、
 *   「在这张基础上改」重画批次、第一章制作开工后的写/审/演出/出图
 *   （一路跑到 confirm-first），以及纯文字兜底旅程的画风样张批；
 * - m1b-art 目录：出图管线里提示词逐字节一致时直接复用的图像响应
 *   （重用是机会性的——本作画风句与 m1b-art 的「柔和赛璐璐插画」不同，
 *   绝大多数图像请求落在本磁带的新行上，实测每次录制中 3 行）。
 */
export async function combineWorkbenchCassettes(target: string) {
	const indexes = await Promise.all(
		[directory, join(directory, '../m1b-art')].map((dir) =>
			readFile(join(dir, 'cassette.jsonl'), 'utf8'),
		),
	)
	await writeFile(join(target, 'cassette.jsonl'), indexes.join('\n'))
}

/**
 * e2e 可以稳定依赖的 id 面（磁带录制时由合成 responder 固定）：
 * - 角色 id 是综合管线按设定集 slug 规则生成的确定值（`new-<kind>-<slug>`，
 *   纯 ascii 名字直取 slug）：Ada → 'new-character-ada'，Bob → 'new-character-bob'；
 *   e2e 不硬编码它们，而是枚举 visual-rail-item-* 前缀（spec 已是这么做的），
 *   这里记录真值供断言对照。
 * - 造型 id 来自 entity card 的 responder 输出：ada → 'uniform'，bob → 'workwear'。
 * - 章节/卷/段 id 是导入管线的确定布局：v0001、ch0001（p0001-p0005）、ch0002（p0001-p0004）。
 * - workId 是 randomUUID——磁带经 normalizeIds/rebindIds 归一与重绑，
 *   e2e 运行时从 URL 现读，不可硬编码。
 */
export const workbenchIds = {
	ada: 'new-character-ada',
	bob: 'new-character-bob',
	costumes: { ada: 'uniform', bob: 'workwear' },
	chapters: { first: 'ch0001', second: 'ch0002' },
	volume: 'v0001',
} as const
