import i18next from 'i18next'
import { initReactI18next } from 'react-i18next'
import { type Locale, locales, resources } from '../locales'

export { type Locale, locales }

const storageKey = 'novelive.language'

export const localeNames: Record<Locale, string> = {
	'zh-CN': '简体中文',
	'zh-TW': '繁體中文',
	en: 'English',
	ja: '日本語',
}

const isLocale = (value: unknown): value is Locale =>
	locales.includes(value as Locale)

function stored(): Locale {
	// 渲染进程之外（测试、SSR）没有 localStorage，按默认语言处理；
	// 浏览器里键不存在时 getItem 返回 null（数据而非错误）。
	// 访问本身抛错不在预期之内，不做防御。
	if (typeof localStorage === 'undefined') return 'zh-CN'
	const value = localStorage.getItem(storageKey)
	return isLocale(value) ? value : 'zh-CN'
}

export const i18n = i18next.createInstance()
void i18n.use(initReactI18next).init({
	resources,
	lng: stored(),
	fallbackLng: {
		'zh-TW': ['zh-CN'],
		ja: ['en', 'zh-CN'],
		default: ['zh-CN'],
	},
	keySeparator: false,
	nsSeparator: false,
	returnNull: false,
	interpolation: { escapeValue: false },
	initAsync: false,
})

if (typeof document !== 'undefined')
	document.documentElement.lang = i18n.language

export function setLocale(value: unknown) {
	const locale = isLocale(value) ? value : 'zh-CN'
	if (typeof localStorage !== 'undefined')
		localStorage.setItem(storageKey, locale)
	document.documentElement.lang = locale
	window.dispatchEvent(new CustomEvent('novelive:language', { detail: locale }))
	if (i18n.language !== locale) void i18n.changeLanguage(locale)
}

export const scoped =
	(ns: string) =>
	(key: string, values?: Record<string, unknown>): string =>
		i18n.t(key, { ns, ...values }) as string

export const msg = (key: string) => key
