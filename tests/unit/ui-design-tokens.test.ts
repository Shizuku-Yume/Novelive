import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/*
 * 设计/动效基线的静态守卫（D5/D6，任务 02）：
 * 这些约束一旦回退，行为测试很难捕捉到——`transition: all` 是在
 * 「颜色 + 变换 + 尺寸」一起被拖拽时产生粘滞/抖动的根源，CJK 500/700
 * 字重缺失会让浏览器合成假粗体。这里只保留有牙的守卫：跨整份文件
 * 文本扫描（不吃单行格式的亏），或断言真实文件存在，不回声字面量源码。
 */

const root = join(__dirname, '..', '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')

function componentCssFiles(): string[] {
	// kit 原语的 CSS Module 按 controls/content/… 分子目录，递归收集
	const kit = join(root, 'packages/ui/src/kit')
	const out: string[] = []
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name)
			if (entry.isDirectory()) walk(path)
			else if (entry.name.endsWith('.css')) out.push(path)
		}
	}
	walk(kit)
	return out
}

describe('transition: all 禁令（D6）', () => {
	it('packages/ui/src/kit 下没有任何 transition: all / transition-property: all', () => {
		const offenders: string[] = []
		for (const file of componentCssFiles()) {
			// 跨整份文件匹配：声明值可能折行，逐行扫描会漏掉
			//   transition:\n    all … 这类写法；\s 涵盖换行与缩进
			const text = readFileSync(file, 'utf8')
			for (const pattern of [
				/transition\s*:\s*all\b/,
				/transition-property\s*:\s*all\b/,
			]) {
				if (pattern.test(text)) offenders.push(file)
			}
		}
		expect(offenders).toEqual([])
	})
})

describe('reduced-motion 单一全局覆写（D6）', () => {
	it('base.css 有全局收敛块，且 kit 下没有第二处局部覆写', () => {
		const base = read('packages/ui/src/styles/base.css')
		const mediaIndex = base.indexOf('@media (prefers-reduced-motion: reduce)')
		expect(mediaIndex).toBeGreaterThanOrEqual(0)
		// 收敛必须是 token 归零 + 时长压平，二者缺一就不是「唯一全局覆写」
		const collapseTokens = base.indexOf('--dur-move: 0ms', mediaIndex)
		expect(collapseTokens).toBeGreaterThan(mediaIndex)
		const collapseDuration = base.indexOf('transition-duration: 0s', mediaIndex)
		expect(collapseDuration).toBeGreaterThan(mediaIndex)
		// 共享组件层不得各自再写局部 reduce 覆写（页面层是任务 02 范围外的既有事实）
		const offenders: string[] = []
		for (const file of componentCssFiles()) {
			const lines = readFileSync(file, 'utf8').split('\n')
			lines.forEach((line, index) => {
				if (
					line.includes('@media') &&
					line.includes('prefers-reduced-motion')
				) {
					offenders.push(`${file}:${index + 1}`)
				}
			})
		}
		expect(offenders).toEqual([])
	})
})

describe('CJK 真实字重（D5）', () => {
	it('main.tsx 引入的 500/700 字重文件在 node_modules 里真实存在', () => {
		const main = read('packages/ui/src/main.tsx')
		const fontImports = [
			...main.matchAll(/import\s+['"](@fontsource\/[^'"]*[567]00[^'"]*)['"]/g),
		].map((match) => match[1])
		// 简中/繁中/日文三族各自都必须有 500 与 700，缺一则浏览器合成假粗体
		for (const family of [
			'noto-sans-sc/chinese-simplified',
			'noto-sans-tc/chinese-traditional',
			'noto-sans-jp/japanese',
		]) {
			for (const weight of ['500', '700']) {
				const entry = `@fontsource/${family}-${weight}.css`
				expect(fontImports, `main.tsx missing import ${entry}`).toContain(entry)
			}
		}
		const missing = fontImports.filter(
			(entry) => !existsSync(join(root, 'node_modules', `${entry}`)),
		)
		expect(missing).toEqual([])
	})
})
