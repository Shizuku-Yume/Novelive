export const readLibrary = () => window.novelive.call('library.list', {})
export const hostState = () => window.novelive.host.appState()
export const onCreatorReady = (callback: () => void) =>
	window.novelive.on('creator.ready', callback)
export const onCreatorEvent = (
	callback: Parameters<typeof window.novelive.on<'event'>>[1],
) => window.novelive.on('event', callback)

export const readInstalled = () => window.novelive.host.installed?.list()
