import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type {
	CommandInput,
	CommandOutput,
	CrewRoleDto,
	SessionEntryDto,
} from '@novelive/creator/contract'
import type { Page } from '@playwright/test'
import type { Call } from '../fixtures/v8-w2/recording'
import { visibleLeaks } from './evidence'
import { Blocked, requireFact } from './real-wire'

export function creator(page: Page): Call {
	return (command, payload) =>
		page
			.evaluate(
				({ command, payload }) =>
					window.novelive.call(command, payload as CommandInput<typeof command>)
						.promise,
				{ command, payload },
			)
			.catch(() => {
				throw new Blocked(`创作端命令失败：${command}`)
			})
}

export async function until<T>(
	read: () => Promise<T | undefined>,
	message: string,
	timeout = 20_000,
) {
	const end = performance.now() + timeout
	do {
		const result = await read()
		if (result !== undefined) return result
		await delay(250)
	} while (performance.now() < end)
	throw new Blocked(message)
}

// 对未识别的内容也默认遮挡。包括书名、原文、自由文本、媒体、模型名和报错，不能只按已知密钥替换。
// 截图保留控件、图标、选择与布局；候选图解码、可读性与播放正文在遮罩前分别核对。
const protection = [
	'*, *::before, *::after, *::placeholder { -webkit-text-security: disc !important; text-shadow: none !important; background-image: none !important; }',
	'img, video, canvas, iframe, object, embed, svg text, svg image { visibility: hidden !important; }',
	'::selection { background: transparent !important; color: transparent !important; }',
].join('\n')

export class Audit {
	stage = '准备'
	shots: string[] = []
	errors: string[] = []
	facts: Record<string, unknown> = {}
	pageErrors = 0
	consoleErrors = 0
	constructor(readonly directory: string) {}

	failure(error: unknown) {
		const reason =
			error instanceof Blocked
				? error.message
				: error instanceof Error && error.name === 'TimeoutError'
					? '界面操作超时。'
					: error instanceof Error &&
							'code' in error &&
							/^(ENOENT|ENOSPC|EACCES|EPERM|EIO)$/.test(String(error.code))
						? String(error.code)
						: '操作失败，原始异常可能含私密数据，不导出。'
		this.errors.push(`${this.stage}：${reason}`)
	}

	async save(name: string, data: unknown) {
		await writeFile(
			join(this.directory, `${name}.json`),
			`${JSON.stringify(data, null, 2)}\n`,
			{
				flag: 'wx',
				mode: 0o600,
			},
		)
	}

	async shot(page: Page, name: string) {
		const image = await page.screenshot({
			style: protection,
			animations: 'disabled',
			caret: 'hide',
			timeout: 15_000,
			mask: [
				page.locator(
					'input:visible, textarea:visible, select:visible, [contenteditable=true]:visible',
				),
			],
		})
		const file = `${String(this.shots.length + 1).padStart(3, '0')}-${name}.png`
		await writeFile(join(this.directory, file), image, {
			flag: 'wx',
			mode: 0o600,
		})
		this.shots.push(file)
	}
}

function summarize(entry: SessionEntryDto) {
	return {
		seq: entry.seq,
		kind: entry.kind,
		speaker: entry.messageRole,
		isError: !!entry.isError,
		textLength: entry.text?.length ?? 0,
		summaryLength: entry.displaySummary?.length ?? 0,
		card: !!entry.card,
		attachments: entry.attachments?.length ?? 0,
		thinkingMs: entry.thinkingDurationMs,
	}
}

/** 翻完每个会话的所有页；仅导出逐条结构、长度和状态，不能把提示、推理、原文或媒体带出临时档案。 */
export async function exportSessions(call: Call, workId: string, audit: Audit) {
	const sessions = []
	const seen = new Set<string>()
	const byRole = new Map<
		CrewRoleDto,
		{ sessionId: string; ordinal: number }[]
	>()
	let cursor: string | null = null
	do {
		const list: CommandOutput<'session.list'> = await call('session.list', {
			workId,
			...(cursor ? { cursor } : {}),
		})
		for (const session of list.sessions) {
			const { sessionId, role, status } = session
			requireFact(!seen.has(sessionId), '会话分页重复。')
			seen.add(sessionId)
			const entries: ReturnType<typeof summarize>[] = []
			let beforeSeq: number | null = null
			do {
				const part: CommandOutput<'session.get'> = await call('session.get', {
					workId,
					sessionId,
					...(beforeSeq ? { beforeSeq } : {}),
				})
				entries.unshift(...part.entries.map(summarize))
				requireFact(
					part.nextBeforeSeq === null ||
						(part.nextBeforeSeq > 0 &&
							(beforeSeq === null || part.nextBeforeSeq < beforeSeq)),
					'会话条目分页未前进。',
				)
				beforeSeq = part.nextBeforeSeq
			} while (beforeSeq !== null)
			requireFact(
				entries.every((entry, i) => !i || entry.seq > entries[i - 1].seq),
				'会话条目重复或乱序。',
			)
			const ordinal = seen.size
			sessions.push({ ordinal, role, status, entries })
			const group = byRole.get(role) ?? []
			group.push({ sessionId, ordinal })
			byRole.set(role, group)
		}
		requireFact(
			!list.nextCursor ||
				(list.sessions.length > 0 && list.nextCursor !== cursor),
			'会话列表分页未前进。',
		)
		cursor = list.nextCursor
	} while (cursor !== null)
	await audit.save('sessions', sessions)
	return {
		count: sessions.length,
		byRole,
		entries: sessions.reduce((n, s) => n + s.entries.length, 0),
		max: Math.max(0, ...sessions.map((s) => s.entries.length)),
	}
}

export async function inspectSessions(
	page: Page,
	audit: Audit,
	sessions: Awaited<ReturnType<typeof exportSessions>>,
) {
	requireFact(sessions.count && sessions.entries, '没有可核对的实际会话记录。')
	const panel = page.getByTestId('shell-session')
	const button = (name: string) =>
		panel.getByRole('button', { name, exact: true })
	const list = panel.getByTestId('session-list')
	const rows = list.locator('[data-interactive=true]')
	const timeline = panel.getByTestId('timeline')
	const findings: {
		ordinal: number
		characters: number
		problems: string[]
	}[] = []
	audit.facts.readability = findings
	await page.keyboard.press('Control+j')
	for (const [role, group] of sessions.byRole) {
		await button('切换角色').click()
		await panel.getByTestId(`session-role-${role}`).getByRole('button').click()
		await timeline.waitFor()
		for (const { sessionId, ordinal } of group) {
			await button('切换会话').click()
			await until(
				async () => ((await rows.count()) === group.length ? true : undefined),
				'界面成员会话数与导出不一致。',
			)
			await list
				.getByTestId(`session-row-${sessionId}`)
				.getByRole('button')
				.click()
			await timeline.waitFor()
			for (let n = 0; await button('加载较早消息').isVisible(); n++) {
				requireFact(n < sessions.max, '会话早期记录未能全部展开。')
				await button('加载较早消息').click()
				await delay(300)
			}
			const text = (await timeline.allInnerTexts()).join('\n')
			const problems = new Set<string>()
			for (const hit of visibleLeaks(text)) problems.add(hit.split(' ')[0])
			if (/<(?:think|reasoning)>|https?:\/\/|\bBearer\s+/iu.test(text))
				problems.add('推理标签或接口信息')
			findings.push({
				ordinal,
				characters: text.trim().length,
				problems: [...problems],
			})
			await audit.shot(page, 'session')
		}
	}
	await page.keyboard.press('Escape')
	await panel.waitFor({ state: 'hidden' })
	requireFact(
		findings.length === sessions.count &&
			findings.some((f) => f.characters > 0) &&
			findings.every((f) => !f.problems.length),
		'可见会话为空或存在内部信息、工具名、JSON 或英文推理。',
	)
}
