import { describe, expect, it } from 'vitest'
import {
	importErrorCodes,
	issueKinds,
	projectErrorCodes,
	shareErrorCodes,
	stateErrorCodes,
} from '../../packages/creator/src/contract'
import { advanceActivity } from '../../packages/ui/src/features/sessions/activity-model'
import {
	formatAssetLabel,
	humanizeSlug,
} from '../../packages/ui/src/format/asset'
import {
	chapterNumberLabel,
	formatChapterLabel,
	formatChapterLabelFor,
	formatChapterNumeral,
	formatChapterRange,
	formatParagraphLabel,
	formatParagraphRange,
	formatSceneLabel,
	formatVolumeLabel,
	paragraphOrdinal,
} from '../../packages/ui/src/format/chapter'
import { formatCost } from '../../packages/ui/src/format/cost'
import {
	formatConfigErrorReason,
	formatUnreadableProjectReason,
	humanizeError,
	localizedMessage,
} from '../../packages/ui/src/format/errors'
import { formatLanguage } from '../../packages/ui/src/format/language'
import {
	collapseHome,
	formatPath,
	middleEllipsis,
} from '../../packages/ui/src/format/path'
import { testError } from '../../packages/ui/src/format/test-error'
import { formatTime } from '../../packages/ui/src/format/time'
import {
	formatWorkTitle,
	workTitlesFromList,
} from '../../packages/ui/src/format/work'
import { locales } from '../../packages/ui/src/locales'

describe('chapter labels', () => {
	it('formats index and title together with half-width spaces', () => {
		expect(formatChapterLabel({ index: 3, title: '雨夜' })).toBe(
			'第 3 章 · 雨夜',
		)
	})

	it('does not double-prefix titles that already carry a chapter marker', () => {
		expect(formatChapterLabel({ index: 1, title: '第1章 雾' })).toBe('第1章 雾')
		expect(formatChapterLabel({ index: 1, title: '第一章 末班车的汽笛' })).toBe(
			'第一章 末班车的汽笛',
		)
		expect(formatChapterLabel({ index: 1, title: '序章' })).toBe('序章')
		expect(formatChapterLabel({ index: 1, title: '楔子' })).toBe('楔子')
		expect(formatChapterLabel({ index: 2, title: '尾声' })).toBe('尾声')
		expect(formatChapterLabel({ index: 3, title: '番外 雨后' })).toBe(
			'番外 雨后',
		)
		// 标题与生成前缀相同也直接返回，不出现「第 2 章 · 第 2 章」
		expect(formatChapterLabel({ index: 2, title: '第 2 章' })).toBe('第 2 章')
	})
	it('只省略与目录顺位相同的原题章号，调序后保留两者', () => {
		expect(chapterNumberLabel('第十二章 风雪', '12')).toBe('')
		expect(chapterNumberLabel('第十二章 风雪', '04')).toBe('04')
		expect(chapterNumberLabel('Chapter 3', '03')).toBe('')
		expect(chapterNumberLabel('Chapter 3', '01')).toBe('01')
	})

	it('falls back to the ordinal when the title is missing', () => {
		expect(formatChapterLabel({ index: 3 })).toBe('第 3 章')
		expect(formatChapterLabel({ index: 3, title: '  ' })).toBe('第 3 章')
	})

	it('uses the title alone when no ordinal exists', () => {
		expect(formatChapterLabel({ title: '序章' })).toBe('序章')
	})

	it('never returns a raw id and falls back to a generic name', () => {
		expect(formatChapterLabel({})).toBe('未命名章节')
	})

	it('resolves ids through the chapter list without leaking them', () => {
		const chapters = [
			{ chapterId: 'ch0001', title: '雨夜' },
			{ chapterId: 'ch0002' },
		]
		expect(formatChapterLabelFor(chapters, 'ch0001')).toBe('第 1 章 · 雨夜')
		expect(formatChapterLabelFor(chapters, 'ch0002')).toBe('第 2 章')
		expect(formatChapterLabelFor(chapters, 'ch9999')).toBe('未命名章节')
		expect(formatChapterLabelFor(chapters, undefined)).toBe('未命名章节')
		expect(formatChapterLabelFor([], 'ch0001')).not.toContain('ch0001')
	})

	it('pads the row numeral column', () => {
		expect(formatChapterNumeral(0)).toBe('01')
		expect(formatChapterNumeral(11)).toBe('12')
	})

	it('formats chapter ranges', () => {
		expect(formatChapterRange(1, 5)).toBe('第 1–5 章')
	})
})

describe('paragraph labels', () => {
	it('parses pNNNN ids into ordinals', () => {
		expect(formatParagraphLabel('p0007')).toBe('第 7 段')
		expect(formatParagraphLabel('p0123')).toBe('第 123 段')
		expect(formatParagraphLabel(7)).toBe('第 7 段')
	})

	it('never returns the raw id on a miss', () => {
		expect(formatParagraphLabel('xyz')).toBe('')
		expect(formatParagraphLabel('p0000')).toBe('')
		expect(paragraphOrdinal('abc')).toBeUndefined()
	})

	it('formats ranges from ids or ordinals', () => {
		expect(formatParagraphRange('p0001', 'p0005')).toBe('第 1–5 段')
		expect(formatParagraphRange(1, 5)).toBe('第 1–5 段')
		expect(formatParagraphRange('bad', 'p0005')).toBe('')
	})
})

describe('volume and scene labels', () => {
	it('formats volume labels with fallbacks', () => {
		expect(formatVolumeLabel({ index: 2, title: '夏日篇' })).toBe(
			'第 2 卷 · 夏日篇',
		)
		expect(formatVolumeLabel({ index: 2 })).toBe('第 2 卷')
		expect(formatVolumeLabel({ title: '夏日篇' })).toBe('夏日篇')
		expect(formatVolumeLabel({})).toBe('未命名卷')
	})

	it('does not double-prefix volume titles or echo TOC boilerplate', () => {
		expect(formatVolumeLabel({ index: 1, title: '第一卷 风起' })).toBe(
			'第一卷 风起',
		)
		expect(formatVolumeLabel({ index: 2, title: '第2部 雪' })).toBe('第2部 雪')
		expect(formatVolumeLabel({ index: 2, title: '第 2 卷' })).toBe('第 2 卷')
		expect(formatVolumeLabel({ index: 2, title: 'CONTENTS' })).toBe('第 2 卷')
		expect(formatVolumeLabel({ index: 2, title: 'Table of Contents' })).toBe(
			'第 2 卷',
		)
		expect(formatVolumeLabel({ index: 2, title: '目录' })).toBe('第 2 卷')
		expect(formatVolumeLabel({ index: 2, title: '目次' })).toBe('第 2 卷')
		expect(formatVolumeLabel({ index: 2, title: 'もくじ' })).toBe('第 2 卷')
	})

	it('formats scene ordinals and drops the segment when unknown', () => {
		expect(formatSceneLabel(3)).toBe('第 3 场')
		expect(formatSceneLabel(undefined)).toBe('')
		expect(formatSceneLabel(0)).toBe('')
	})
})

describe('path formatting', () => {
	it('collapses the home directory', () => {
		expect(collapseHome('/home/ada/novelive/work', '/home/ada')).toBe(
			'~/novelive/work',
		)
		expect(collapseHome('/home/ada', '/home/ada')).toBe('~')
		expect(collapseHome('/home/adam/work', '/home/ada')).toBe('/home/adam/work')
	})

	it('collapses Windows home directories with backslash separators', () => {
		expect(
			collapseHome('C:\\Users\\ada\\Documents\\novelive', 'C:\\Users\\ada'),
		).toBe('~\\Documents\\novelive')
		expect(collapseHome('C:\\Users\\ada', 'C:\\Users\\ada')).toBe('~')
		// 兄弟目录（前缀相同但不是同一路径）不折叠
		expect(collapseHome('C:\\Users\\adam\\work', 'C:\\Users\\ada')).toBe(
			'C:\\Users\\adam\\work',
		)
		// 盘符大小写不敏感
		expect(collapseHome('c:\\users\\ada\\work', 'C:\\Users\\ada')).toBe(
			'~\\work',
		)
		// 混合分隔符：路径里的斜杠方向决定折叠后的分隔符
		expect(collapseHome('C:/Users/ada/work', 'C:\\Users\\ada')).toBe('~/work')
	})

	it('strips trailing slashes', () => {
		expect(collapseHome('/home/ada/work/')).toBe('/home/ada/work')
		expect(formatPath('/home/ada/work///')).toBe('/home/ada/work')
	})

	it('middle-truncates long paths keeping head and tail', () => {
		const long = '/home/ada/novelive/projects/some-series/volume-one/work'
		const out = formatPath(long, '/home/ada', 30)
		expect(out.length).toBeLessThanOrEqual(30)
		expect(out).toContain('…')
		expect(out.startsWith('~/')).toBe(true)
		expect(out.endsWith('work')).toBe(true)
	})

	it('leaves short paths untouched', () => {
		expect(formatPath('/tmp/x', '/home/ada')).toBe('/tmp/x')
		expect(middleEllipsis('short', 20)).toBe('short')
	})
})

describe('cost formatting', () => {
	it('rounds to cents', () => {
		expect(formatCost(Math.PI)).toBe('$3.14')
		expect(formatCost(12.5)).toBe('$12.50')
		expect(formatCost(0)).toBe('$0.00')
	})

	it('uses the floor for tiny positive amounts', () => {
		expect(formatCost(0.001)).toBe('< $0.01')
		expect(formatCost(0.009)).toBe('< $0.01')
		expect(formatCost(0.01)).not.toContain('<')
	})
})

describe('asset labels', () => {
	const info = {
		characters: { ada: 'Ada' },
		costumes: { 'ada/uniform': '校服' },
		expressions: { 'ada/neutral': '平常' },
		locations: { room: '活动室' },
		variants: { 'room/day': '白天' },
	}

	it('resolves portraits through bible names and descriptions', () => {
		expect(formatAssetLabel('ada/uniform/neutral', info)).toBe(
			'Ada · 校服 · 平常',
		)
	})

	it('resolves backgrounds through location names and variant descriptions', () => {
		expect(formatAssetLabel('room/day', info)).toBe('活动室 · 白天')
	})

	it('uses Chinese fallbacks instead of humanized English when the bible lookup misses', () => {
		expect(formatAssetLabel('school-rooftop/night')).toBe('场景 · 夜晚')
		expect(formatAssetLabel('ada/uniform/neutral')).toBe('角色 · 制服 · 常态')
	})

	it('translates known slug words and keeps the generic fallback for unknown ones', () => {
		expect(formatAssetLabel('room/rain/dusk')).toBe('角色 · 雨天 · 黄昏')
		expect(formatAssetLabel('someone/robe')).toBe('场景 · 长袍')
	})

	it('never returns raw separator keys and uses one separator', () => {
		const label = formatAssetLabel('ada/uniform/neutral', info)
		expect(label).not.toContain('/')
		expect(formatAssetLabel('room/day', info)).not.toContain('/')
	})

	it('labels cg keys from descriptions or a generic name', () => {
		expect(formatAssetLabel('cg-9f2e', { cgs: { 'cg-9f2e': '祭典' } })).toBe(
			'祭典',
		)
		expect(formatAssetLabel('cg-school-festival')).toBe('插画')
		expect(formatAssetLabel('cg-dusk-rain')).toBe('黄昏·雨天')
		expect(formatAssetLabel('cg-')).toBe('插画')
	})

	it('humanizes slugs', () => {
		expect(humanizeSlug('school-rooftop')).toBe('School rooftop')
		expect(humanizeSlug('night_air')).toBe('Night air')
		expect(humanizeSlug('')).toBe('')
	})
})

describe('work titles', () => {
	const works = [
		{ workId: 'a', title: '纸飞机', published: 1, chapters: 2 },
		{ workId: 'b', title: '纸飞机', published: 1, chapters: 2 },
		{ workId: 'c', title: '夜航', published: 1, chapters: 2 },
	].map((work) => ({
		...work,
		reviewPending: false,
		imported: false,
		lastActivityAt: 0,
	}))

	it('disambiguates duplicate titles by volume when available', () => {
		const withProject = works.map((work) => ({
			...work,
			project: {
				directory: '/x',
				seriesId: 's',
				seriesTitle: '系列',
				volumeId: 'v',
				volumeTitle: work.workId === 'a' ? '第一卷' : '第二卷',
				volumeIndex: 1,
			},
		}))
		const titles = workTitlesFromList(withProject)
		expect(titles.get('a')).toBe('纸飞机 · 第一卷')
		expect(titles.get('b')).toBe('纸飞机 · 第二卷')
		expect(titles.get('c')).toBe('夜航')
	})

	it('falls back to a localized deleted-work label, never the UUID', () => {
		const titles = workTitlesFromList(works.map((work) => ({ ...work })))
		expect(formatWorkTitle(titles, 'c')).toBe('夜航')
		const missing = formatWorkTitle(titles, 'missing')
		expect(missing).toBe('已删除的作品')
		expect(formatWorkTitle(titles, undefined)).toBe('已删除的作品')
	})
})

describe('language names', () => {
	it('localizes known codes and passes unknown data through', () => {
		expect(formatLanguage('zh-CN')).toBe('简体中文')
		expect(formatLanguage('ko')).toBe('韩语')
		expect(formatLanguage('fr')).toBe('fr')
	})
})

describe('humanizeError', () => {
	it('returns a localized non-raw message for every exported kind and code', () => {
		const rawish = /^[a-z_]+$|\b(?:id|nvs|uuid)\b/i
		for (const kind of issueKinds) {
			const result = humanizeError(kind)
			expect(result.message, kind).not.toBe('')
			expect(result.message, kind).not.toBe(kind)
			expect(result.message, kind).not.toMatch(rawish)
			expect(result.message, kind).not.toContain(kind)
		}
		for (const code of projectErrorCodes) {
			const result = humanizeError(code)
			expect(result.message, code).not.toBe('')
			expect(result.message, code).not.toBe(code)
			expect(result.message, code).not.toContain(code)
		}
		for (const code of importErrorCodes) {
			const result = humanizeError(code)
			expect(result.message, code).not.toBe('')
			expect(result.message, code).not.toBe(code)
			expect(result.message, code).not.toContain(code)
		}
		for (const code of shareErrorCodes) {
			const result = humanizeError(code)
			expect(result.message, code).not.toBe('')
			expect(result.message, code).not.toBe(code)
			expect(result.message, code).not.toContain(code)
		}
		for (const code of stateErrorCodes) {
			const result = humanizeError(code)
			expect(result.message, code).not.toBe('')
			expect(result.message, code).not.toBe(code)
			expect(result.message, code).not.toContain(code)
		}
	})

	it('prefers the actionable Chinese message of state-gate errors over the generic code copy', () => {
		// 状态门禁错误（invalid_state / visual_style_not_final / visual_busy）
		// 的 message 是抛出方写好的可操作中文指引——它比码映射的通用句具体，
		// 创作者读到的是「先做什么」，不是「当前状态不支持」。
		const gate = humanizeError({
			code: 'invalid_state',
			message: '还没有确认任何样本，先在样本区挑出要保留的样本再确认入库',
		})
		expect(gate.message).toBe(
			'还没有确认任何样本，先在样本区挑出要保留的样本再确认入库',
		)
		expect(gate.message).not.toContain('当前状态不支持')
		// message 丢失或非中文时退回码映射的通用本地化句，绝不露枚举值。
		const blank = humanizeError({ code: 'invalid_state', message: '' })
		expect(blank.message).toBe('当前状态不支持这个操作，请稍后重试。')
		const english = humanizeError({
			code: 'visual_busy',
			message: 'redraw in flight',
		})
		expect(english.message).toBe('视觉工作台正在出图，等这一批画完再操作。')
		expect(english.message).not.toContain('redraw in flight')
		expect(english.message).not.toContain('visual_busy')
		const styleGate = humanizeError({
			code: 'visual_style_not_final',
			message: '',
		})
		expect(styleGate.message).toContain('画风定稿')
	})

	it('reads issue objects with kind and detail', () => {
		const result = humanizeError({ kind: 'network', detail: 'socket reset' })
		expect(result.message).toBe('无法连接模型服务，请检查网络后重试。')
		expect(result.detail).toBe('socket reset')
		expect(result.message).not.toContain('network')
	})

	it('reads command errors with code and message', () => {
		const result = humanizeError({
			code: 'epub_doctype',
			message: 'DOCTYPE is not supported',
		})
		expect(result.message).toBe('这份 EPUB 的格式不受支持，无法导入。')
		expect(result.detail).toBe('DOCTYPE is not supported')
	})

	it('splits command-level internal and not_found from their model-flavoured kinds', () => {
		// `{ code }` 形状的命令错误不是模型调用：`internal` 绝不能说成
		// 「模型返回了无法理解的回复」，`not_found` 也不是「找不到所选模型」。
		const commandInternal = humanizeError({
			code: 'internal',
			message: 'disk full',
		})
		expect(commandInternal.message).toBe('无法完成操作，请重试。')
		expect(commandInternal.message).not.toContain('模型')
		expect(commandInternal.detail).toBe('disk full')
		const commandNotFound = humanizeError({
			code: 'not_found',
			message: 'no such work',
		})
		expect(commandNotFound.message).toBe('找不到相关内容，请刷新后重试。')
		expect(commandNotFound.message).not.toContain('模型')
		// issue kind（字符串或 `{ kind }`）仍是模型口吻
		expect(humanizeError('internal').message).toBe(
			'模型返回了无法理解的回复，请重试。',
		)
		expect(humanizeError({ kind: 'internal' }).message).toBe(
			'模型返回了无法理解的回复，请重试。',
		)
		expect(humanizeError({ kind: 'not_found' }).message).toBe(
			'无法找到所选模型，请在设置中检查模型配置。',
		)
		// 导入／工程错误码在命令形状下仍按自身文案走
		expect(
			humanizeError({ code: 'invalid_join_target', message: 'x' }).message,
		).toBe('无法加入，所选文件夹不是有效的工程。')
	})

	it('reads code-bearing Error subclasses before the message fallback', () => {
		const failure = Object.assign(new Error('DOCTYPE is not supported'), {
			code: 'epub_doctype' as const,
		})
		const result = humanizeError(failure)
		expect(result.message).toBe('这份 EPUB 的格式不受支持，无法导入。')
		expect(result.detail).toBe('DOCTYPE is not supported')
	})

	it('parses legacy [code] prefixed Error messages', () => {
		const result = humanizeError(
			new Error('[network] Model connection interrupted or unavailable'),
		)
		expect(result.message).toBe('无法连接模型服务，请检查网络后重试。')
		expect(result.detail).toBe('Model connection interrupted or unavailable')
	})

	it('interpolates issue counts for placeholder and matting copy', () => {
		expect(humanizeError({ kind: 'placeholder', count: 3 }).message).toBe(
			'无法生成 3 张图像，已先用占位图代替。',
		)
		expect(
			humanizeError({ kind: 'matting_unavailable', count: 2 }).message,
		).toBe('无法把 2 张立绘处理成透明底。')
		// 没有 count 时退回不带数量的句子
		expect(humanizeError({ kind: 'placeholder' }).message).toBe(
			'无法生成图像，已先用占位图代替。',
		)
		expect(humanizeError({ kind: 'placeholder', count: 0 }).message).toBe(
			'无法生成图像，已先用占位图代替。',
		)
	})

	it('hints recovery where the table provides one', () => {
		expect(humanizeError('budget_paused').hint).toBe(
			'提高预算上限或更换模型后可继续制作。',
		)
		expect(humanizeError('network').hint).toBeUndefined()
	})

	it('falls back to a generic sentence for unknown input, never echoing it', () => {
		const generic = humanizeError('some_unlisted_code')
		expect(generic.message).toBe('无法完成操作，请重试。')
		expect(generic.detail).toBe('some_unlisted_code')
		expect(humanizeError(new Error('weird failure')).message).toBe(
			'无法完成操作，请重试。',
		)
		expect(humanizeError(undefined).message).toBe('无法完成操作，请重试。')
		expect(humanizeError(null).detail).toBeUndefined()
		expect(humanizeError({}).message).toBe('无法完成操作，请重试。')
	})

	it('keeps the curated mapping authoritative even for localized backend messages', () => {
		// 后端 message 即使是中文也不压过码文案：code 的策展映射在全应用
		// 范围内是权威（设置页的模型测试除外，见 testError）。
		const localized = humanizeError({
			code: 'unsupported',
			message: '图片编辑能力不支持；请换图片模型或调低原生长边上限。',
		})
		expect(localized.message).toBe('无法完成此操作，当前版本不支持。')
		expect(localized.detail).toBe(
			'图片编辑能力不支持；请换图片模型或调低原生长边上限。',
		)
		// invalid_config 的中文本地化 message 按场景直接透出，不被通用
		// 「配置无效」句覆盖；显式 localized 标记同样走透传。
		const flagged = humanizeError({
			code: 'invalid_config',
			localized: true,
			message: '请输入不小于 1 的整数。',
		})
		expect(flagged.message).toBe('请输入不小于 1 的整数。')
		// 未知码退回通用句，原文进 detail
		const unlisted = humanizeError({
			code: 'unlisted_code',
			message: '作品设置已改变。',
		})
		expect(unlisted.message).toBe('无法完成操作，请重试。')
		expect(unlisted.detail).toBe('作品设置已改变。')
	})

	it('renders structured invalid_config machine strings naming the role', () => {
		// CFG-5：后端抛出机器串 invalid_config:problem=<problem>:role=<role>:slot=<slot>
		// （key=value 定段编码），文案指明角色与具体问题，不再出现英文句子或泛泛的
		// 「配置无效」。
		const missing = humanizeError({
			code: 'invalid_config',
			message: 'invalid_config:problem=missing_model:role=writer:slot=writing',
		})
		expect(missing.message).toBe(
			'「编剧」角色的模型配置不完整：没有填写模型名称。',
		)
		expect(missing.hint).toBe('请到「设置 → 模型角色」中修复后重试。')
		// 机器串被完全消费，不落入 detail 的英文技术细节。
		expect(missing.detail).toBeUndefined()
	})

	it('renders structured invalid_config from production issue kind/detail shape', () => {
		// 制作章节 issue 是 {kind, detail} 形状，机器串在 detail 里——
		// 正是审计里「折叠的英文细节」那条表面，现在直接给出指明角色的正文。
		const issue = humanizeError({
			kind: 'invalid_config',
			detail:
				'invalid_config:problem=missing_url:role=art_supervisor:slot=visual',
		})
		expect(issue.message).toBe(
			'「美术监修」角色的模型配置不完整：接口地址无效。',
		)
		expect(issue.detail).toBeUndefined()
	})

	it('renders structured vision_unsupported machine strings naming the role', () => {
		const vision = humanizeError({
			code: 'vision_unsupported',
			message:
				'vision_unsupported:problem=vision_required:role=art_supervisor:slot=visual',
		})
		expect(vision.message).toBe(
			'「美术监修」角色的模型配置不完整：所选模型不支持图片输入。',
		)
	})

	it('falls back to generic copy for unstructured invalid_config messages', () => {
		// 非机器串（旧后端、手写 detail）仍走通用码映射，原文进 detail。
		const generic = humanizeError({
			code: 'invalid_config',
			message: 'Enter a model, API key, and HTTP(S) endpoint',
		})
		expect(generic.message).toBe('模型请求的配置无效，请在设置中检查模型参数。')
		expect(generic.detail).toBe('Enter a model, API key, and HTTP(S) endpoint')
		// 角色缺失的机器串给出通用配置句加问题，不硬拼角色位置。
		const roleless = humanizeError({
			code: 'invalid_config',
			message: 'invalid_config:problem=missing_context:role=-:slot=-',
		})
		expect(roleless.message).toBe('模型配置不完整：缺少上下文长度。')
	})

	it('extracts localized messages with localizedMessage', () => {
		expect(localizedMessage({ code: 'x', message: '图片测试已取消。' })).toBe(
			'图片测试已取消。',
		)
		expect(localizedMessage({ localized: true, message: '请输入整数。' })).toBe(
			'请输入整数。',
		)
		expect(
			localizedMessage({ code: 'x', message: 'socket reset' }),
		).toBeUndefined()
		expect(localizedMessage({ code: 'x' })).toBeUndefined()
		expect(localizedMessage(undefined)).toBeUndefined()
		expect(localizedMessage('string')).toBeUndefined()
	})
})

describe('backend reason enums', () => {
	it('localizes every config error reason without leaking the machine code', () => {
		expect(formatConfigErrorReason('unreadable')).toBe('无法读取配置文件。')
		expect(formatConfigErrorReason('invalid_json')).toBe(
			'配置文件不是有效的 JSON。',
		)
		expect(formatConfigErrorReason('invalid_fields')).toBe('配置字段无效。')
		expect(formatConfigErrorReason('decrypt_failed')).toBe(
			'无法解密保存的 API Key，请在设置中重新填写。',
		)
		for (const reason of [
			'unreadable',
			'invalid_json',
			'invalid_fields',
			'decrypt_failed',
		] as const)
			expect(formatConfigErrorReason(reason)).not.toContain(reason)
	})

	it('localizes every unreadable project reason without leaking the machine code', () => {
		expect(formatUnreadableProjectReason('moved')).toBe('项目已移动或删除')
		expect(formatUnreadableProjectReason('unreadable')).toBe('项目无法读取')
	})
})

describe('testError', () => {
	it('overlays connection-test copy on generic command errors', () => {
		// 模型测试的连接检查指向接口地址、API Key 和模型名，
		// 与生成语境的模型口吻文案不同。
		const network = testError({
			code: 'network',
			message: 'Model connection interrupted or unavailable',
		})
		expect(network.message).toBe(
			'连接中断或服务暂不可用，请检查接口地址、API Key 和模型名后重试。',
		)
		expect(network.code).toBe('network')
		expect(network.detail).toBe('Model connection interrupted or unavailable')
		expect(testError({ code: 'cancelled' }).message).toBe('已取消测试。')
		expect(testError({ code: 'creator_down', message: 'x' }).message).toBe(
			'创作端已断开，重新连接后可再测试。',
		)
		expect(testError({ code: 'auth', message: 'HTTP 401' }).message).toBe(
			'鉴权失败，请检查接口地址、API Key 和模型名。',
		)
	})

	it('keeps backend-localized messages over the test copy', () => {
		// 后端按能力给出的具体文案（已本地化）优先于测试语境的通用句。
		const result = testError({
			code: 'unsupported',
			message: '图片编辑能力不支持；请换图片模型或调低原生长边上限。',
		})
		expect(result.message).toBe(
			'图片编辑能力不支持；请换图片模型或调低原生长边上限。',
		)
		// 正文与 detail 同源时 detail 不再重复
		expect(result.detail).toBeUndefined()
		// 表单校验抛出的 localized 标记文案同样优先
		const flagged = testError({
			code: 'invalid_config',
			localized: true,
			message: '请输入不小于 1 的整数。',
		})
		expect(flagged.message).toBe('请输入不小于 1 的整数。')
		expect(flagged.detail).toBeUndefined()
	})

	it('keeps the test copy authoritative for non-passthrough codes', () => {
		// network 等码即使后端 message 是中文也用测试措辞——与 readableError
		// 的逐码优先级一致；已本地化的原文只是正文文案的另一种措辞，
		// 不再进 detail，英文技术细节才进。
		const result = testError({
			code: 'network',
			message: '图片服务暂时不可用，请检查接口地址、Key 和模型名后重试。',
		})
		expect(result.message).toBe(
			'连接中断或服务暂不可用，请检查接口地址、API Key 和模型名后重试。',
		)
		expect(result.detail).toBeUndefined()
		const english = testError({ code: 'network', message: 'socket reset' })
		expect(english.detail).toBe('socket reset')
		expect(
			testError({ code: 'cancelled', message: '图片测试已取消。' }).message,
		).toBe('已取消测试。')
	})

	it('falls back to humanizeError copy for codes outside the test table', () => {
		// 导入／工程错误码不可能出现在模型测试里，真出现时落到通用文案
		const result = testError({ code: 'invalid_docx', message: 'x' })
		expect(result.message).toBe('无法读取这份 DOCX，文件可能已损坏。')
		expect(result.code).toBe('invalid_docx')
	})

	it('defaults the code to internal for non-command input', () => {
		expect(testError(undefined).code).toBe('internal')
		expect(testError(undefined).message).toBe('无法完成操作，请重试。')
	})

	it('uses humanizeError wording for codes whose copy was a duplicate', () => {
		// stale_revision 与 internal 的旧设置文案和通用文案同义不同词，
		// 统一采用 humanizeError 的措辞；vision_unsupported 因行内状态只显示
		// 一句话而保留合并单句。
		expect(testError({ code: 'stale_revision', message: 'x' }).message).toBe(
			'内容刚在别处更新过，请刷新后重试。',
		)
		expect(testError({ code: 'internal', message: 'x' }).message).toBe(
			'无法完成操作，请重试。',
		)
		expect(
			testError({ code: 'vision_unsupported', message: 'x' }).message,
		).toBe(
			'该角色所选模型不支持图片输入，请在模型设置中开启识图或更换支持识图的模型。',
		)
	})
})

describe('formatTime', () => {
	// 24 小时制，按界面语言取 Intl 部件顺序；各语言下都输出
	// `HH:MM` 形态且不带 12 小时制标记。
	const afternoon = new Date(2026, 5, 15, 14, 5)
	const dawn = new Date(2026, 5, 15, 2, 5)
	const ampm = /[AP]M|上午|下午|午前|午後|오전|오후/i

	for (const locale of locales) {
		it(`${locale} 输出 24 小时制 HH:MM`, () => {
			const fmt = formatTime(locale)
			expect(fmt(afternoon)).toMatch(/(^|\D)14:05/)
			expect(fmt(dawn)).toMatch(/(^|\D)02:05/)
			expect(fmt(afternoon)).not.toMatch(ampm)
		})
	}

	it('缺省时间戳返回空串，不抛错', () => {
		const fmt = formatTime('zh-CN')
		expect(fmt(0)).toBe('')
		expect(fmt(Number.NaN)).toBe('')
	})

	it('时间戳与 Date 输入输出一致', () => {
		const fmt = formatTime('en')
		expect(fmt(afternoon.getTime())).toBe(fmt(afternoon))
	})
})

it('clears abandoned activity on one automatic retry and a later terminal error', () => {
	const payload = {
		workId: 'work-a',
		sessionId: 'session-a',
		role: 'writer' as const,
		updatedAt: 1,
	}
	const draft = advanceActivity({}, { ...payload, thinkingDurationMs: 123 })
	const retrying = advanceActivity(draft, {
		...payload,
		status: 'running',
		recovery: { state: 'retrying', attempt: 2, limit: 2, code: 'timeout' },
	})
	expect(retrying).toEqual({
		recovery: { state: 'retrying', attempt: 2, limit: 2, code: 'timeout' },
	})
	const recovered = advanceActivity(retrying, {
		...payload,
		recovery: { state: 'recovered', attempt: 2, limit: 2, code: 'timeout' },
	})
	expect(advanceActivity(recovered, { ...payload, done: true })).toEqual(
		recovered,
	)
	expect(advanceActivity(recovered, { ...payload, status: 'error' })).toEqual(
		{},
	)
	expect(advanceActivity(recovered, { ...payload, status: 'running' })).toEqual(
		{},
	)
})
