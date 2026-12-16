import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))

/**
 * Body of the `## [version]` section of a Keep a Changelog file, without its
 * heading. Throws when the version has no section or the section is empty, so
 * a release cannot ship without its changelog entry.
 */
export function changelogSection(changelog, version) {
	const lines = changelog.split(/\r?\n/)
	const start = lines.findIndex((line) => line.startsWith(`## [${version}]`))
	if (start === -1)
		throw new Error(`CHANGELOG.md has no "## [${version}]" section`)
	const end = lines.findIndex(
		(line, index) => index > start && /^## \[/.test(line),
	)
	const body = lines
		.slice(start + 1, end === -1 ? undefined : end)
		.filter((line) => !/^\[[^\]]+\]: /.test(line))
		.join('\n')
		.trim()
	if (!body) throw new Error(`CHANGELOG.md section ${version} is empty`)
	return body
}

export function renderNotes({ template, version, changelog }) {
	const section = changelogSection(changelog, version)
	const [intro, first, en, second, zh, ...extra] = section
		.split(/^(###(?:[ \t].*)?)$/m)
		.map((part) => part.trim())
	const hasChanges = (body) =>
		!/^(?:#{1,2}|#{5,6})(?:[ \t]|$)/m.test(body) &&
		body.replace(/^####(?:[ \t].*)?$/gm, '').trim() !== ''
	if (
		intro ||
		first !== '### English' ||
		second !== '### 简体中文' ||
		extra.length ||
		!hasChanges(en) ||
		!hasChanges(zh)
	)
		throw new Error(
			`CHANGELOG.md section ${version} requires ### English then ### 简体中文, each with changes and only #### subheadings`,
		)

	const values = { version, changes_en: en, changes_zh: zh }
	return `${template
		.replace(
			/\{\{(version|changes_en|changes_zh)\}\}/g,
			(_, key) => values[key],
		)
		.trim()}\n`
}

export async function releaseNotes(version) {
	const [changelog, template] = await Promise.all([
		readFile(`${root}CHANGELOG.md`, 'utf8'),
		readFile(`${root}.github/release-notes.md`, 'utf8'),
	])
	return renderNotes({ template, version, changelog })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [version, output] = process.argv.slice(2)
	if (!version)
		throw new Error('Usage: node tools/release/notes.mjs <version> [output]')
	const notes = await releaseNotes(version)
	if (output) await writeFile(output, notes)
	else process.stdout.write(notes)
}
