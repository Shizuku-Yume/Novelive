import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../format/display'
import { humanizeError } from '../format/errors'
import { useToast } from '../kit'

export function useJob() {
	const [busy, setBusy] = useState(false)
	const toast = useToast()
	const { t } = useTranslation('review')
	const fail = useCallback(
		(reason: unknown) => {
			console.error(reason)
			toast(
				display(
					humanizeError(reason).message,
					t('操作失败，请检查当前版本后重试'),
				),
			)
		},
		[t, toast],
	)
	const run = useCallback(
		async (task: () => Promise<unknown>, onError = fail) => {
			setBusy(true)
			try {
				await task()
			} catch (e) {
				onError(e)
			} finally {
				setBusy(false)
			}
		},
		[fail],
	)
	return { run, busy, fail }
}
