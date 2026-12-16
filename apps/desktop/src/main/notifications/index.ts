import { crewAlertEvent } from '@novelive/creator/contract'
import {
	type BrowserWindow,
	type IpcMainEvent,
	ipcMain,
	type NativeImage,
	Notification,
} from 'electron'
import { msg, t } from '../i18n'
import {
	remapLegacyNotificationPath,
	resolveCrewAlertDeepLink,
} from './deep-links'
import { notificationPolicy, readNotificationPreferences } from './preferences'

export {
	inferAttentionRoleFromSnapshot,
	remapLegacyNotificationPath,
	resolveCrewAlertDeepLink,
	resolveSnapshotDeepLink,
} from './deep-links'

const titles = {
	confirm: msg('等待确认'),
	attention: msg('需要处理'),
	done: msg('制作完成'),
	chapter: msg('新章已就绪'),
} as const

const labels = {
	confirm: msg('第一章试玩'),
	attention: msg('制作'),
	chapter: msg('新章'),
	done: msg('全部章节'),
} as const

export function cleanText(value: string) {
	return value
		.replace(/<[^>]*>/g, '')
		.replace(/[\r\n\t]+/g, ' ')
		.slice(0, 1000)
}

export function installNotifications(
	window: () => BrowserWindow | undefined,
	show: () => void,
	icon?: NativeImage,
	dataDir?: string,
) {
	const notifications = new Set<Notification>()
	let waiting: string | undefined
	const onPlayerWaiting = (event: IpcMainEvent, workId: unknown) => {
		if (event.sender !== window()?.webContents) return
		if (workId === null) waiting = undefined
		else if (
			typeof workId === 'string' &&
			workId.length > 0 &&
			workId.length <= 1000
		)
			waiting = workId
	}
	ipcMain.on('novelive:player-waiting', onPlayerWaiting)
	function notify(
		kind: keyof typeof titles,
		body: string,
		path: string,
		silent: boolean,
	) {
		if (!Notification.isSupported()) return
		const notification = new Notification({
			title: t(titles[kind]),
			body: cleanText(body),
			silent,
			...(icon && process.platform !== 'darwin' ? { icon } : {}),
		})
		notifications.add(notification)
		notification.once('close', () => notifications.delete(notification))
		notification.once('failed', () => notifications.delete(notification))
		notification.once('click', () => {
			show()
			// The builders below already produce current shell routes; the remap
			// is the safety net for clicks on notifications raised by an older
			// build that still targeted `/confirm`, `/production` or `/visual`.
			window()?.webContents.send(
				'novelive:locate',
				remapLegacyNotificationPath(path),
			)
			notifications.delete(notification)
		})
		notification.show()
	}
	// Explicit crew alerts differ from the snapshot diff above: the crew
	// runtime raises them the moment a role needs the creator, so the payload
	// already names the owning role, session and anchor — the deep link is a
	// direct function of the payload rather than an inference from state.
	const onCrewAlert = (event: IpcMainEvent, input: unknown) => {
		if (event.sender !== window()?.webContents) return
		// Same discipline as production snapshots: an invalid alert is logged
		// with its validation errors and dropped, never delivered — a corrupt
		// deep link would route the creator into the wrong work or role.
		if (!crewAlertEvent.check(input)) {
			console.error(
				'Novelive dropped an invalid crew alert event',
				crewAlertEvent.errors(input),
			)
			return
		}
		const payload = input.payload
		if (payload.workId.length > 1000 || (payload.title?.length ?? 0) > 1000)
			return
		if (
			payload.route.workId !== payload.workId ||
			payload.itemId !== payload.route.itemId
		) {
			console.error('Novelive dropped a mismatched notification target')
			return
		}
		let policy: ReturnType<typeof notificationPolicy>
		try {
			policy = notificationPolicy(
				payload.kind,
				dataDir ? readNotificationPreferences(dataDir) : {},
			)
		} catch (error) {
			console.error(
				'Novelive could not read notification preferences',
				error instanceof Error ? error.name : 'invalid config',
			)
			return
		}
		if (!policy.enabled) return
		const title = payload.title ?? t('作品')
		const path = resolveCrewAlertDeepLink(payload)
		if (payload.kind === 'chapter_ready') {
			if (waiting !== payload.workId && window()?.isFocused()) return
			if (waiting === payload.workId) waiting = undefined
		}
		const kind =
			payload.kind === 'chapter_ready'
				? 'chapter'
				: payload.kind === 'work_done'
					? 'done'
					: payload.kind
		notify(
			kind,
			`${title} · ${payload.chapterTitle && kind === 'chapter' ? payload.chapterTitle : cleanText(payload.summary).trim() || t(labels[kind])}`,
			path,
			policy.silent,
		)
	}
	ipcMain.on('novelive:crew-alert', onCrewAlert)
	return () => {
		for (const notification of notifications) notification.close()
		notifications.clear()
		ipcMain.removeListener('novelive:player-waiting', onPlayerWaiting)
		ipcMain.removeListener('novelive:crew-alert', onCrewAlert)
	}
}
