import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, dialog } from 'electron'
import { t } from '../i18n'

export function parsePackageArg(arg: string, cwd: string) {
	// `file:` arguments come from the OS or another app's association launch.
	// `fileURLToPath` throws on URIs it cannot express as a local path
	// (non-file hosts, embedded null bytes); the throw is the rejection and
	// the boundary in `collect` turns it into a visible launch-time error.
	if (/^file:\/\//i.test(arg)) return fileURLToPath(arg)
	return resolve(cwd, arg)
}

export function collectPackageOpens(notify: () => void) {
	const files: string[] = []
	function enqueue(path: string) {
		if (!/\.novelive$/i.test(path)) return
		files.push(path)
		notify()
	}
	function collect(args: string[], cwd: string) {
		const rejected: string[] = []
		for (const arg of args) {
			if (arg.startsWith('-')) continue
			try {
				const path = parsePackageArg(arg, cwd)
				if (path) enqueue(path)
			} catch (error) {
				// Boundary of an OS-driven launch: one malformed argument must not
				// crash the main process or lose the remaining package paths, so
				// the rejection is surfaced per-arg and collection continues.
				console.error('Novelive could not open a package argument', arg, error)
				rejected.push(arg)
			}
		}
		if (!rejected.length) return
		// `collect` first runs from the main entry's module scope after
		// `initLocale` has applied the persisted language, so these strings
		// already resolve in the user's language even on first launch. The
		// dialog itself chains onto readiness because the app is not ready at
		// module load; a failure to even show it joins the log line above as
		// a visible error rather than an unobserved rejection.
		const options = {
			type: 'error' as const,
			title: t('无法打开作品包'),
			message: t('以下作品包路径无法识别，未打开：'),
			detail: rejected.join('\n'),
			buttons: [t('确定')],
			noLink: true,
		}
		void app
			.whenReady()
			.then(() => dialog.showMessageBox(options))
			.catch((error: unknown) =>
				console.error(
					'Novelive could not show the package error dialog',
					error,
				),
			)
	}
	app.on('open-file', (event, path) => {
		event.preventDefault()
		enqueue(path)
	})
	collect(process.argv.slice(1), process.cwd())
	return {
		collect,
		take: () => files.shift() ?? null,
		hasFiles: () => files.length > 0,
	}
}
