import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
	expect,
	type Locator,
	type Page,
	type TestInfo,
} from '@playwright/test'
import { readLocale } from '../../../tools/i18n/locales'
import { type RenderedLocale, scanRenderedCopy } from '../../unit/leak-scan'
import { callCreator } from './project'
import { waitFontsAndImages } from './shoot'

export const languages = {
	'zh-CN': '简体中文',
	'zh-TW': '繁體中文',
	en: 'English',
	ja: '日本語',
} satisfies Record<RenderedLocale, string>

// 使用应用已注册的哈希路由，不改路由状态或选择对象，不替换 Creator IPC。
export const visit = (page: Page, path: string) =>
	page.evaluate((hash) => {
		location.hash = hash
	}, path)

export const namedButton = (page: Page | Locator, name: string) =>
	page.getByRole('button', { name, exact: true })

export async function changeLanguage(page: Page, locale: RenderedLocale) {
	await visit(page, '/settings')
	const form = page.getByTestId('settings')
	const tab = form.getByRole('tab', { name: languages[locale], exact: true })
	await expect(tab).toBeVisible()
	if ((await tab.getAttribute('aria-selected')) !== 'true') {
		await tab.click()
		await form
			.getByRole('button', { name: /^(保存|Save|儲存)$/, exact: true })
			.click()
	}
	await expect(page.locator('html')).toHaveAttribute('lang', locale)
	await expect
		.poll(async () => await callCreator(page, 'config.get', {}))
		.toMatchObject({ language: locale })
	await expect(
		namedButton(form, readLocale(locale, 'settings').保存),
	).toBeDisabled()
}

export function renderAudit(page: Page, info: TestInfo) {
	const captures: {
		locale: RenderedLocale
		screen: string
		characters: number
		findings: readonly { label: string; line: number }[]
	}[] = []
	return {
		async take(locale: RenderedLocale, screen: string, ready: Locator) {
			await expect(ready, screen).toBeVisible()
			await expect(page.locator('html')).toHaveAttribute('lang', locale)
			await waitFontsAndImages(page)
			// 读实际可见文本、键盘可访问文案、提示与可见输入，不读 DOM 属性里的路由 ID。
			const text = await page.locator('body').evaluate((el) => {
				const copy: string[] = []
				const options = { opacityProperty: true, visibilityProperty: true }
				const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
				const range = document.createRange()
				for (let node = walker.nextNode(); node; node = walker.nextNode()) {
					const value = node.textContent?.trim()
					const parent = node.parentElement
					if (!value || !parent?.checkVisibility(options)) continue
					range.selectNodeContents(node)
					if (range.getClientRects().length) copy.push(value)
				}
				for (const node of el.querySelectorAll<HTMLElement>(
					'[aria-label], [aria-description], [aria-valuetext], [title], img[alt], input, textarea',
				)) {
					if (!node.checkVisibility(options)) continue
					for (const key of [
						'aria-label',
						'aria-description',
						'aria-valuetext',
						'title',
						'alt',
					]) {
						const label = node.getAttribute(key)
						if (label) copy.push(label)
					}
					if (
						node instanceof HTMLTextAreaElement ||
						(node instanceof HTMLInputElement &&
							['text', 'search', 'url', 'email', 'number'].includes(node.type))
					) {
						if (node.value) copy.push(node.value)
						if (node.placeholder) copy.push(node.placeholder)
					}
				}
				return copy.join('\n')
			})
			expect(text.trim().length, screen).toBeGreaterThan(0)
			// 工程位置本就要显示；测试目录的随机后缀碰巧全小写时会被当成素材键。
			const findings = scanRenderedCopy(
				text.replaceAll(/\S*\/v8-library-\w{6}/g, ''),
			)
			captures.push({ locale, screen, characters: text.length, findings })
			expect.soft(findings, `${locale} / ${screen}`).toEqual([])
		},
		async finish(
			screens: readonly string[],
			locales: readonly RenderedLocale[],
		) {
			expect(captures.map(({ locale, screen }) => [locale, screen])).toEqual(
				locales.flatMap((locale) => screens.map((screen) => [locale, screen])),
			)
			const path = info.outputPath('render-copy-audit.json')
			await mkdir(dirname(path), { recursive: true })
			await writeFile(path, JSON.stringify(captures, null, 2) + '\n')
			await info.attach('render-copy-audit', {
				path,
				contentType: 'application/json',
			})
		},
	}
}
