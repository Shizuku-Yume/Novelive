import type {
	Command,
	CommandInput,
	EventEnvelope,
} from '@novelive/creator/contract'
export const queueCommand = <K extends Command>(
	command: K,
	input: CommandInput<K>,
) => window.novelive.call(command, input).promise
export const readQueue = () => queueCommand('crew.queue', {})
export const onCreatorEvent = (listener: (event: EventEnvelope) => void) =>
	window.novelive.on('event', listener)
