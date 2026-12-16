import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import {
	changelogSection,
	releaseNotes,
	renderNotes, // @ts-expect-error plain ESM release tool
} from '../../tools/release/notes.mjs'

const changelog = `# 更新日志

## [Unreleased]

## [0.2.0] - 2027-01-10

### 修复

- 二版修复

## [0.1.0] - 2026-12-01

首个版本。

### 新增

- 一版功能

[0.1.0]: https://github.com/Shizuku-Yume/Novelive/releases/tag/v0.1.0
`

describe('release notes', () => {
	it('takes only the requested version section', () => {
		expect(changelogSection(changelog, '0.2.0')).toBe('### 修复\n\n- 二版修复')
		expect(changelogSection(changelog, '0.1.0')).toBe(
			'首个版本。\n\n### 新增\n\n- 一版功能',
		)
	})

	it('refuses a version without a changelog entry', () => {
		expect(() => changelogSection(changelog, '0.3.0')).toThrow('0.3.0')
		expect(() => changelogSection(changelog, 'Unreleased')).toThrow('empty')
	})

	const template = '## English\n{{changes_en}}\n## 简体中文\n{{changes_zh}}'
	const render = (body: string) =>
		renderNotes({
			template,
			version: '0.3.0',
			changelog: `## [0.3.0]\n${body}\n## [0.2.0]\n旧版`.replaceAll(
				'\n',
				'\r\n',
			),
		})

	it('keeps only CRLF changes isolated and replacement text literal', () => {
		const en = '#### Added\n- $& $$ $1 {{changes_zh}}'
		const zh = '#### 新增\n- $& $$ $1 {{version}}'
		expect(render(`### English\n\n${en}\n\n### 简体中文\n\n${zh}`)).toBe(
			`## English\n${en}\n## 简体中文\n${zh}\n`,
		)
	})

	it.each([
		'### English\nAdded',
		'### 简体中文\n新增',
		'### 简体中文\n新增\n### English\nAdded',
		'### English\n \n### 简体中文\n新增',
		'### English\nAdded\n### 简体中文\n#### 新增',
		'### English\nAdded\n### 简体中文\n新增\n### English\nMore',
		'### English\n### Added\nItem\n### 简体中文\n新增',
	])('rejects incomplete or misordered changes: %s', (body) => {
		expect(() => render(body)).toThrow('0.3.0')
	})

	it('lists the current desktop installers in both languages, English first', async () => {
		const { version } = JSON.parse(
			await readFile('apps/desktop/package.json', 'utf8'),
		) as { version: string }
		const notes = await releaseNotes(version)
		expect(notes).not.toContain('{{')
		expect(notes.match(/^## (?:English|简体中文)$/gm)).toEqual([
			'## English',
			'## 简体中文',
		])
		const [, en, zh] = notes.split(/^## (?:English|简体中文)$/m)
		for (const section of [en, zh]) {
			expect(section).toContain(`Novelive-${version}-win-x64.exe`)
			expect(section).toContain(`Novelive-${version}-mac-arm64.dmg`)
			expect(section).toContain(`Novelive-${version}-linux-x86_64.AppImage`)
		}
	})
})
