import { readdirSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import { ALL_CREW_TOOL_NAMES } from '../../packages/creator/src/crew/tools'
import type { StageDeadline } from './stage-deadline'

const TOOL_NAMES = new RegExp(
	`\\b(?:${ALL_CREW_TOOL_NAMES.join('|')})\\b`,
	'giu',
)
const PATTERNS = [
	[
		'JSON',
		/\{\s*"[^"\r\n]*"?|"(?:[^"\\\r\n]|\\.)*"\s*:|\{\s*(?:[\w-]+\s*:|\})|(?:详情\s*[:：]|^|\n)\s*\[\s*(?:[\]"{]|(?:true|false|null|-?\d+(?:\.\d+)?)(?=\s*[,\]]))/giu,
	],
	[
		'英文段落',
		/\b[A-Za-z]{2,}(?:['’-][A-Za-z]+)?(?:(?:[\s,;:.!?]+)[A-Za-z]+(?:['’-][A-Za-z]+)?){4,}[.!?]?/gu,
	],
	['工具名', TOOL_NAMES],
	[
		'内部 ID',
		/\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?:ch|p|vol|sc)\d{4,})\b/giu,
	],
	[
		'内部错误码',
		/\b(?:ENOENT|ECONNREFUSED|SQLITE_\w+|TypeError|SyntaxError|tool_loop_stall|model_stream_idle|model_repetition_stall|context_overflow|auth_failed|insufficient_balance|content_policy|model_unsupported|network_error|invalid_config|invalid_state|missing_model|missing_key)\b/gu,
	],
	[
		'内部流程措辞',
		/门禁|步骤表|流程调度|触发原因|无需人工干预|放行|定位焦点/gu,
	],
	[
		'剧本原文',
		/^\s*scene\s+\S[^\n]*\n\s*source\s+\S|^\s*source\s+p\d{3,}|^\s*@[a-z]+(?:\s|$)|#\d{4}\b/gmu,
	],
] as const

export function secretValues() {
	const key = process.env.NL_IMAGE_API_KEY?.trim() ?? ''
	const origin = process.env.NL_IMAGE_BASE_URL?.trim().replace(/\/+$/, '') ?? ''
	const baseUrl = origin.endsWith('/v1') ? origin : `${origin}/v1`
	const values = [key, origin]
	if (origin) {
		values.push(baseUrl)
		if (URL.canParse(origin)) {
			const url = new URL(origin)
			values.push(url.host, url.hostname)
		}
	}
	const literals = [
		...new Set(
			values
				.filter(Boolean)
				.flatMap((value) => [
					value,
					encodeURIComponent(value),
					JSON.stringify(value).slice(1, -1),
				]),
		),
	].sort((a, b) => b.length - a.length)
	return {
		key,
		baseUrl,
		origin,
		literals,
		redact(text: string) {
			return literals.reduce(
				(value, literal) => value.replaceAll(literal, '〔已遮挡〕'),
				text,
			)
		},
	}
}

export function failureMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error)
}

export function* visibleLeaks(text: string) {
	for (const [kind, pattern] of PATTERNS) {
		for (const [match] of text.matchAll(pattern)) {
			yield `${kind} ${match.replace(/\s+/g, ' ').trim()}`
		}
	}
}

function currentRole(page: Page) {
	return (
		new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('role') ??
		'producer'
	)
}

async function expandDisclosures(page: Page, deadline: StageDeadline) {
	const collapsed = page
		.locator('button[aria-expanded="false"]:visible')
		.and(page.getByRole('button', { name: /^(思考过程|详细信息|展开详情)$/ }))
	while (await collapsed.count()) {
		// DOM click keeps inspection from scrolling old messages or moving focus.
		await collapsed
			.first()
			.evaluate(
				(button: HTMLButtonElement) => button.click(),
				undefined,
				deadline.options(3000),
			)
	}
}

/**
 * 经 location.hash 直达某个路由参数组合：与 inspectCrew 收尾恢复 URL 的方式
 * 一致，不依赖会被持续重渲染替换的列表节点。
 */
async function navigateHash(
	page: Page,
	updates: Record<string, string>,
	deadline: StageDeadline,
) {
	await page.locator('html').evaluate(
		(_html, changes) => {
			const [path, query = ''] = location.hash.split('?')
			const search = new URLSearchParams(query)
			for (const [key, value] of Object.entries(changes)) {
				if (value) search.set(key, value)
				else search.delete(key)
			}
			const qs = search.toString()
			const next = qs ? `${path}?${qs}` : path
			if (location.hash !== next) location.hash = next
		},
		updates,
		deadline.options(3000),
	)
}

// 该函数整体序列化进页面执行，必须自包含，不能引用模块内其他符号。
function scanRenderedDom(body: HTMLElement) {
	const visible = (element: HTMLElement) =>
		element.checkVisibility({ visibilityProperty: true }) &&
		!element.closest('[inert], [aria-hidden="true"]')
	const text = (element: HTMLElement) =>
		String(Reflect.get(element, 'innerText')).trim()
	const timeline = body.querySelector('[data-testid="crew-timeline"]')
	// 「正在处理中…」实时行挂在最后一条 assistantRow 里，与已持久化条目分开统计。
	const live = timeline
		?.querySelector<HTMLElement>('[class*="workingBar"]')
		?.closest<HTMLElement>('[class*="assistantRow"]')
	const rows = [
		...(timeline?.querySelectorAll<HTMLElement>(
			':scope > div:is([class*="assistantRow"], [class*="userRow"], [class*="syncRow"], [class*="divider"])',
		) ?? []),
	]
		.filter((row) => row !== live && visible(row))
		.map(text)
		.filter(Boolean)
	return {
		body: text(body),
		rows,
		latest: rows.at(-1),
		live: live && visible(live) ? text(live) : '',
		errors: [
			...body.querySelectorAll<HTMLElement>(
				'[role="alert"], [class*="Toast_toast"]',
			),
		]
			.filter(visible)
			.map(text)
			.filter(Boolean),
		inputs: [
			...body.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
				'input:not([type="password"]), textarea',
			),
		]
			.filter(visible)
			.map((field) => field.value || field.placeholder),
	}
}

async function scanRendered(page: Page) {
	return page.locator('body').evaluate(scanRenderedDom, undefined, {
		timeout: 2000,
	})
}

/** 当前会话时间线里可见的持久化条目文本（不含「正在处理中…」实时行）。 */
export async function timelineEntries(page: Page) {
	if (page.isClosed()) return { rows: [] as string[], live: '' }
	const rendered = await scanRendered(page)
	return { rows: rendered.rows, live: rendered.live }
}
export class RealEvidence {
	action = '初始化'
	reached = '尚未到达'
	latest = ''
	latestLive = ''
	profile = '未创建。'
	private readonly renderedErrors = new Set<string>()
	readonly steps: string[] = []
	readonly errors: string[] = []
	readonly probe: string[] = []
	/** 点击与直达路由都打不开、或打开后检查中断而未能扫描的会话。 */
	readonly unscanned: string[] = []
	readonly leaks = new Map<string, string>()
	readonly secrets = secretValues()

	constructor(readonly directory: string) {}

	async observe(page: Page, updateLatest = true) {
		if (page.isClosed()) return
		const role = currentRole(page)
		const rendered = await scanRendered(page)
		if (updateLatest && rendered.latest)
			this.latest = this.secrets.redact(`[${role}] ${rendered.latest}`)
		if (updateLatest) this.latestLive = this.secrets.redact(rendered.live)
		const scope = `${this.action}${(await page.getByTestId('crew-timeline').count()) ? ` · ${role}` : ''}`
		for (const error of rendered.errors) {
			const clean = this.secrets.redact(error)
			if (this.renderedErrors.has(clean)) continue
			this.renderedErrors.add(clean)
			this.errors.push(`${scope} · 界面提示：${clean}`)
		}
		for (const hit of visibleLeaks(
			this.secrets.redact([rendered.body, ...rendered.inputs].join('\n')),
		)) {
			const key = `${scope} · ${hit}`
			if (!this.leaks.has(key)) this.leaks.set(key, key)
		}
	}

	async inspectDisclosures(
		page: Page,
		deadline: StageDeadline,
		updateLatest = true,
	) {
		await expandDisclosures(page, deadline)
		await this.observe(page, updateLatest)
	}

	async inspectCrew(page: Page, deadline: StageDeadline) {
		const original = page.url()
		const sideToggle = page.getByTestId('sidebar-crew-toggle')
		const sessionToggle = page.getByTestId('crew-rail-toggle')
		const roles = page.getByTestId(/^sidebar-crew-role-/)
		const rail = page.getByTestId('crew-session-rail')
		const sessions = rail.getByTestId(/^crew-session-item-/)
		const timeline = page.getByTestId('crew-timeline')
		const sideWasClosed =
			(await sideToggle.getAttribute('aria-expanded', deadline.options())) !==
			'true'
		const railWasClosed =
			(await sessionToggle.getAttribute(
				'aria-expanded',
				deadline.options(),
			)) !== 'true'
		if (sideWasClosed) await sideToggle.click(deadline.options())
		if (railWasClosed) await sessionToggle.click(deadline.options())
		await expect(roles.first()).toBeVisible(deadline.options())
		await expect(rail).toBeVisible(deadline.options())
		const ids = await roles.evaluateAll((nodes) =>
			nodes.map((node) => node.getAttribute('data-testid') ?? ''),
		)
		const settle = async () => {
			await expect(rail.locator('[class*="skeletonList"]')).toHaveCount(
				0,
				deadline.options(),
			)
			await expect(timeline.locator('[class*="skeletonCol"]')).toHaveCount(
				0,
				deadline.options(),
			)
		}
		try {
			for (const id of ids) {
				const role = id.slice('sidebar-crew-role-'.length)
				if (currentRole(page) !== role) {
					await page.getByTestId(id).click(deadline.options())
					await expect
						.poll(() => currentRole(page), deadline.options())
						.toBe(role)
				}
				await settle()
				const visited = new Set<string>()
				let observedSessionCount = 0
				while (!deadline.expired) {
					const items = await sessions.evaluateAll((nodes) =>
						nodes.map((node) => node.getAttribute('data-testid') ?? ''),
					)
					observedSessionCount = Math.max(observedSessionCount, items.length)
					if (items.length === 0) {
						await this.inspectDisclosures(page, deadline, false)
						break
					}
					const currentSession = new URLSearchParams(
						new URL(page.url()).hash.split('?')[1],
					).get('session')
					const next = items.find(
						(item) =>
							item.length > 0 &&
							!visited.has(item) &&
							item.slice('crew-session-item-'.length) !== currentSession,
					)
					if (!next) break
					visited.add(next)
					const sessionId = next.slice('crew-session-item-'.length)
					const sessionUrl = new RegExp(`(?:\\?|&)session=${sessionId}(?:&|$)`)
					// 运行中的会话收到新条目会重渲染列表项，标准 click 的稳定性等待可能
					// 始终等不到元素稳定（实跑中已观察到 15 秒持续 detach；React 换掉
					// 节点后，对已分离节点的 click 也不再冒泡到根监听）。先做有界 DOM
					// click，仍不生效时改用与收尾恢复 URL 相同的 location.hash 直达
					// 路由——两条路都打不开就记入 unscanned，本次泄漏扫描判失败，
					// 绝不再静默跳过整条会话。
					const button = rail.getByTestId(next).getByRole('button').first()
					let navigated = false
					for (
						let attempt = 0;
						attempt < 2 && !navigated && !deadline.expired;
						attempt++
					) {
						try {
							if (!(await button.count())) break
							await button.evaluate(
								(node: HTMLElement) => node.click(),
								undefined,
								deadline.options(3000),
							)
							await expect(page).toHaveURL(sessionUrl, deadline.options(5000))
							navigated = true
						} catch {
							// detach 或跳转超时：落入直达路由重试。
						}
					}
					for (
						let attempt = 0;
						attempt < 2 && !navigated && !deadline.expired;
						attempt++
					) {
						try {
							await navigateHash(page, { session: sessionId }, deadline)
							await expect(page).toHaveURL(sessionUrl, deadline.options(5000))
							navigated = true
						} catch {
							// 直达路由也可能撞上重渲染/加载窗口，有界重试。
						}
					}
					if (!navigated) {
						this.unscanned.push(`${role} · ${sessionId}`)
						this.steps.push(
							`泄漏扫描 · ${next} 点击与直达路由均未生效，该会话未扫描。`,
						)
						continue
					}
					try {
						await settle()
						await this.inspectDisclosures(page, deadline, false)
					} catch (error) {
						if (deadline.expired) throw error
						this.unscanned.push(`${role} · ${sessionId}（扫描中断）`)
						this.steps.push(
							`泄漏扫描 · ${next} 打开后检查中断：${failureMessage(error)}`,
						)
					}
				}
				this.steps.push(`泄漏扫描 · ${role} · ${observedSessionCount} 个会话。`)
			}
		} finally {
			if (!deadline.expired) {
				if (page.url() !== original) {
					await page.locator('html').evaluate(
						(_html, hash) => {
							location.hash = hash
						},
						new URL(original).hash,
						deadline.options(),
					)
					await expect(page).toHaveURL(original, deadline.options())
					await settle()
				}
				if (railWasClosed) await sessionToggle.click(deadline.options())
				if (sideWasClosed) await sideToggle.click(deadline.options())
			}
		}
		await this.inspectDisclosures(page, deadline)
	}

	async screenshot(page: Page, name: string, timeout = 5000) {
		const path = join(this.directory, `${name}.png`)
		// Match live input values and rendered echoes, not just value attributes.
		await page.locator('body').evaluate(
			(body, literals) => {
				const sensitive = (text: string) =>
					literals.some((literal) => text.includes(literal))
				const mark = (node: Element | null) =>
					node?.setAttribute('data-nl-secret', '')
				for (const input of body.querySelectorAll<
					HTMLInputElement | HTMLTextAreaElement
				>('input, textarea')) {
					if (sensitive(input.value) || sensitive(input.placeholder))
						mark(input)
				}
				for (const element of body.querySelectorAll('[title]')) {
					if (sensitive(element.getAttribute('title') ?? '')) mark(element)
				}
				const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
				for (let node = walker.nextNode(); node; node = walker.nextNode()) {
					if (sensitive(node.textContent ?? '')) mark(node.parentElement)
				}
			},
			this.secrets.literals,
			{ timeout },
		)
		const mask = [
			page.locator(
				'[data-nl-secret], input[type="password"], input[aria-label="API Key"], input[placeholder="https://…/v1"]',
			),
		]
		await page.screenshot({ path, mask, animations: 'allow', timeout })
		return path
	}

	async creatorSummary(profile: string | undefined) {
		if (!profile) return '应用未生成独立 creator.log。'
		try {
			const file = (
				await readFile(join(profile, 'logs', 'creator.log'), 'utf8')
			).trim()
			if (!file) return 'creator.log 为空。'
			const lines = this.secrets.redact(file).split('\n')
			return [
				`共 ${lines.length} 行，末尾 25 行如下。`,
				...lines.slice(-25),
			].join('\n')
		} catch (error) {
			if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
				return '应用未生成独立 creator.log。'
			return `无法读取 creator.log：${failureMessage(error)}`
		}
	}

	async report(creatorLog: string, processLog: string, failure: string) {
		const summary = this.secrets
			.redact(processLog)
			.trim()
			.split('\n')
			.slice(-25)
			.join('\n')
		const list = (entries: Iterable<string>) =>
			[...entries]
				.map((entry) => `- ${entry.replaceAll('\n', '\n  ')}`)
				.join('\n') || '无。'
		const content = [
			'# 真实模型短篇实跑',
			`到达阶段：${this.reached}\n\n最后动作：${this.action}\n\n最近已持久化会话条目：${this.latest || '没有可见记录'}\n\n最后可见实时行：${this.latestLive || '无'}\n\n用户数据目录：${this.profile}\n\n${failure ? `失败原因：${failure}` : '已走到本次指定阶段。'}`,
			`## 步骤与截图\n\n${list(this.steps)}`,
			`## 可见文本泄漏\n\n${list(this.leaks.values())}`,
			`## 渲染端控制台与页面错误\n\n${list(this.errors)}`,
			`## 创作端日志摘要\n\n${creatorLog}\n\nElectron 进程输出末尾（含共享的子进程标准流，若有）：\n\n${summary || '无输出。'}`,
			`## 停止探针\n\n${this.probe.length ? list(this.probe) : '未启用。'}`,
		].join('\n\n')
		await writeFile(
			join(this.directory, 'report.md'),
			`${this.secrets.redact(content)}\n`,
		)
	}
}

export function projectDatabase(root: string): string | undefined {
	for (const entry of readdirSync(root, {
		withFileTypes: true,
		recursive: true,
	})) {
		if (entry.isFile() && entry.name === 'project.db')
			return join(entry.parentPath, entry.name)
	}
	return undefined
}
