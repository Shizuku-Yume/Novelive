import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { ImageContent } from '@earendil-works/pi-ai'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { isFsError } from '../../fs-error'
import { assetEntries } from './lookup'
import type { ReadToolsOptions } from './options'
import { maximumLimit, page } from './paging'
import { notFound, toolImage, toolText } from './respond'

/* ---- list_assets ---- */

export function listAssetsTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		type: opt(str()),
		cursor: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
	})
	return {
		name: 'list_assets',
		label: 'list_assets',
		description:
			'List registered art assets (characters, locations, cg, expressions, variants) with draw status. ' +
			'Use it to see what art exists, what is still pending or placeholder, and to get asset ids for view_asset or propose_redraw_image. ' +
			'Filter with type when the list is long.',
		parameters,
		async execute(_id, { type, cursor, limit }) {
			const entries = await assetEntries(options)
			const filtered =
				type === undefined
					? entries
					: entries.filter((entry) => entry.type === type)
			if (!filtered.length)
				return toolText(
					type === undefined
						? 'No art assets are registered yet — production has not staged any chapter.'
						: `No assets of type "${type}". Types present: ${[...new Set(entries.map((entry) => entry.type))].join(', ') || 'none'}.`,
				)
			const { items, cursor: next } = page(filtered, cursor, limit)
			const lines = items.map(
				(entry) =>
					`- ${entry.id} (${entry.type}, ${entry.status}${entry.mattingUnavailableIssue ? ', matting unavailable' : ''})${entry.aliases.length ? ` aka ${entry.aliases.join('/')}` : ''}`,
			)
			if (next) lines.push(`more assets — call again with cursor "${next}"`)
			lines.push('Use view_asset with an asset id to look at the image.')
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- view_asset ---- */

export function viewAssetTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({ assetId: str({ minLength: 1 }) })
	return {
		name: 'view_asset',
		label: 'view_asset',
		description:
			'Look at one drawn art asset image. When the connection supports images the picture is attached to the result — use it to judge likeness, style or quality before proposing a redraw. ' +
			'When the result says the connection cannot see images, never describe the visual content: work from textual evidence only. ' +
			'Use list_assets first to find asset ids.',
		parameters,
		async execute(_id, { assetId }) {
			const entries = await assetEntries(options)
			const entry = entries.find((item) => item.id === assetId)
			if (!entry)
				throw notFound(
					'asset',
					assetId,
					entries.map((item) => item.id),
				)
			if (entry.status === 'pending')
				return toolText(
					`Asset ${assetId} (${entry.type}) has not been drawn yet — there is no image to look at. You may propose propose_redraw_image only after a first version exists.`,
				)
			const meta = `asset ${assetId} (${entry.type}, ${entry.status})${entry.aliases.length ? ` aka ${entry.aliases.join('/')}` : ''}: ${entry.path}`
			const vision = (await options.vision?.()) === true
			if (!vision)
				return toolText(
					`${meta}\n[this connection cannot see images — do not describe what the image looks like; propose changes from textual evidence only]`,
				)
			let bytes: Buffer
			try {
				bytes = await options.project.readFile(entry.path)
			} catch (error) {
				if (isFsError(error, 'ENOENT'))
					return toolText(
						`${meta}\n[image file missing on disk — the asset is registered but its file is gone; propose_redraw_image can regenerate it]`,
					)
				throw error
			}
			const mime = entry.path.endsWith('.png')
				? 'image/png'
				: entry.path.endsWith('.webp')
					? 'image/webp'
					: entry.path.endsWith('.jpg') || entry.path.endsWith('.jpeg')
						? 'image/jpeg'
						: 'image/png'
			const image: ImageContent = {
				type: 'image',
				data: bytes.toString('base64'),
				mimeType: mime,
			}
			return toolImage(
				`${meta}\n[image attached — look at it before judging]`,
				image,
			)
		},
	}
}
