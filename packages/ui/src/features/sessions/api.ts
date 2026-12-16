import type {
	Command,
	CommandInput,
	EventEnvelope,
} from '@novelive/creator/contract'
import { formatAttachmentUrl } from '@novelive/creator/contract'
export const call = <K extends Command>(command: K, input: CommandInput<K>) =>
	window.novelive.call(command, input).promise
export const listen = (handler: (data: EventEnvelope) => void) =>
	window.novelive.on('event', handler)
export const attachmentUrl = (workId: string, path: string) =>
	window.novelive.attachmentUrl?.(workId, path) ??
	formatAttachmentUrl(workId, path)
export const imageUrl = (path: string) =>
	/^data:image\/(?:png|webp|jpeg);base64,/.test(path)
		? path
		: window.novelive.resourceUrl(path)
export async function openItems(workId: string) {
	const page = await call('crew.items', { workId, status: 'open' })
	while (page.nextCursor) {
		const next = await call('crew.items', {
			workId,
			status: 'open',
			cursor: page.nextCursor,
		})
		page.items.push(...next.items)
		page.nextCursor = next.nextCursor
	}
	return page.items
}
