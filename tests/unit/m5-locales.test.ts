import { describe, expect, it } from 'vitest'
import { i18n, scoped } from '../../packages/ui/src/i18n'
import { locales, namespaces, resources } from '../../packages/ui/src/locales'
import {
	collect,
	placeholders,
	readLocale,
	sourceLocale,
	targetLocales,
	translationModel,
} from '../../tools/i18n/locales'

const { messages, scopes, stray } = collect()
const cjk = /[\u3400-\u9fff]/

describe('M5 locales', () => {
	it('routes every Simplified Chinese interface string through the catalog', () => {
		expect(stray).toEqual([])
		expect(scopes.filter(({ scope, expected }) => scope !== expected)).toEqual(
			[],
		)
		expect([...namespaces].sort()).toEqual(Object.keys(messages).sort())
		expect(locales).toEqual([sourceLocale, ...targetLocales])
		for (const locale of locales)
			expect(Object.keys(resources[locale]).sort()).toEqual(
				[...namespaces].sort(),
			)
	})

	it('keeps the source catalog identical to the source copy', () => {
		for (const [ns, keys] of Object.entries(messages))
			expect(readLocale(sourceLocale, ns), ns).toEqual(
				Object.fromEntries(keys.map((key) => [key, key])),
			)
	})

	it.each(targetLocales)(
		'%s covers every key with matching placeholders',
		(locale) => {
			for (const [ns, keys] of Object.entries(messages)) {
				const table = readLocale(locale, ns)
				const localeKeys = Object.keys(table)
				const pluralKeys = localeKeys.filter((key) => /_(one|other)$/.test(key))
				const regularKeys = localeKeys.filter(
					(key) => !/_(one|other)$/.test(key),
				)
				expect(regularKeys.sort(), `${locale}/${ns}`).toEqual(keys)
				for (const key of pluralKeys) {
					const base = key.replace(/_(one|other)$/, '')
					expect(keys, `${locale}/${ns}: ${key} base`).toContain(base)
					expect(
						table[`${base}_one`],
						`${locale}/${ns}: ${base}_one`,
					).toBeDefined()
					expect(
						table[`${base}_other`],
						`${locale}/${ns}: ${base}_other`,
					).toBeDefined()
				}
				for (const key of localeKeys) {
					const base = key.replace(/_(one|other)$/, '')
					const value = table[key]
					expect(value.trim(), `${locale}/${ns}: ${key}`).not.toBe('')
					expect(placeholders(value), `${locale}/${ns}: ${key}`).toEqual(
						placeholders(base),
					)
					if (locale === 'en')
						expect(value, `en/${ns}: ${key}`).not.toMatch(cjk)
				}
			}
		},
	)

	it('switches language at runtime and falls back to the source copy', async () => {
		const shell = scoped('shell')
		const studio = scoped('studio')
		const idle = '空闲成员（{{count}}）'
		const labels = {
			shell: '通知',
			welcome: '选择界面语言',
			library: '书库',
			studio: '制作台',
			queue: '制作队列',
			settings: '跟随系统',
		}
		try {
			for (const locale of locales) {
				await i18n.changeLanguage(locale)
				for (const [ns, key] of Object.entries(labels)) {
					expect(scoped(ns)(key), `${locale}/${ns}: ${key}`).toBe(
						readLocale(locale, ns)[key],
					)
				}
				expect(studio(idle, { count: 2 })).toBe(
					readLocale(locale, 'studio')[idle].replace('{{count}}', '2'),
				)
			}
			await i18n.changeLanguage('en')
			expect(shell('未登记的文案')).toBe('未登记的文案')
		} finally {
			await i18n.changeLanguage(sourceLocale)
		}
	})

	it('rejects a translation model outside the whitelist before any paid call', () => {
		// The default is whitelisted.
		expect(translationModel({})).toBe('devin-swe-2-1')
		// Whitelisted env override passes through.
		expect(
			translationModel({ NL_TRANSLATE_MODEL: 'deepseek-v4.1-flash' }),
		).toBe('deepseek-v4.1-flash')
		// Anything else throws before a request is ever sent.
		expect(() =>
			translationModel({ NL_TRANSLATE_MODEL: 'claude-opus' }),
		).toThrow(/not on the eval whitelist/)
		expect(() => translationModel({ NL_TRANSLATE_MODEL: 'gpt-6' })).toThrow(
			/not on the eval whitelist/,
		)
	})
})
