import { createHash } from 'node:crypto'
import { boundedTextEnd } from '../agent/input-budget'

const maxPageBytes = 4096
const maxPageTokens = 1024

/** Cite the exact rendered revision and range; a changed source invalidates its cursors. */
export function evidencePage(
	source: 'source' | 'script' | 'bible',
	location: string[],
	text: string,
	cursor?: string,
) {
	const locator = location.map(encodeURIComponent).join('/')
	const revision = createHash('sha256')
		.update(source)
		.update('\0')
		.update(locator)
		.update('\0')
		.update(text)
		.digest('hex')
		.slice(0, 24)
	let start = 0
	if (cursor !== undefined) {
		const match = /^([a-f0-9]{24}):([1-9]\d*)$/.exec(cursor)
		if (!match || match[1] !== revision)
			throw new Error(
				'Evidence cursor is invalid or the source revision changed; restart without a cursor.',
			)
		start = Number(match[2])
		const next = text.charCodeAt(start)
		if (start >= text.length || (next >= 0xdc00 && next <= 0xdfff))
			throw new Error(
				'Evidence cursor is outside the current page range; restart without a cursor.',
			)
	}
	const end = boundedTextEnd(text, start, maxPageBytes, maxPageTokens)
	const handle = `ev:${source}/${locator}@${revision}:${start}-${end}`
	const next =
		end < text.length
			? `Continue with the same arguments and cursor "${revision}:${end}".\n`
			: ''
	return {
		content: [
			{
				type: 'text' as const,
				text: `Evidence: ${handle}\n${next}\n${text.slice(start, end)}`,
			},
		],
		details: { evidenceId: handle },
	}
}
