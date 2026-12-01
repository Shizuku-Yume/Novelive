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

	it('fills every version placeholder', () => {
		expect(
			renderNotes(
				'{{changes}}\n\n`Novelive-{{version}}.exe` `Novelive-{{version}}.dmg`\n',
				'0.2.0',
				'- 改动',
			),
		).toBe('- 改动\n\n`Novelive-0.2.0.exe` `Novelive-0.2.0.dmg`\n')
	})

	it('has a changelog entry for the current desktop version', async () => {
		const { version } = JSON.parse(
			await readFile('apps/desktop/package.json', 'utf8'),
		) as { version: string }
		const notes = await releaseNotes(version)
		expect(notes).not.toContain('{{')
		expect(notes).toContain(`Novelive-${version}-win-x64.exe`)
	})
})
