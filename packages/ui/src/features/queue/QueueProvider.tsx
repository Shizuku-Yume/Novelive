import { createContext, type ReactNode, useContext } from 'react'
import { useProductionQueue } from './useProductionQueue'

const QueueContext =
	createContext<ReturnType<typeof useProductionQueue>>(undefined)

export function QueueProvider({
	ready,
	children,
}: {
	ready: boolean
	children: ReactNode
}) {
	const snapshot = useProductionQueue(ready)
	return (
		<QueueContext.Provider value={snapshot}>{children}</QueueContext.Provider>
	)
}

export const useQueueSnapshot = () => useContext(QueueContext)
