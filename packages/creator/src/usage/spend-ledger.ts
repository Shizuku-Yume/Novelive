import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isFsError } from '../fs-error'
import { cap, object, quoteSpend, type RunBudget } from '../infra/usage'

export function spendLedger(database: DatabaseSync) {
	database.exec(`CREATE TABLE IF NOT EXISTS spend_reservation (
		id INTEGER PRIMARY KEY,
		tokens INTEGER NOT NULL,
		images INTEGER NOT NULL,
		actual_tokens INTEGER,
		actual_images INTEGER,
		run_id TEXT
	) STRICT`)
	if (
		!database
			.prepare(
				"SELECT 1 FROM pragma_table_info('spend_reservation') WHERE name = 'run_id'",
			)
			.get()
	)
		database.exec('ALTER TABLE spend_reservation ADD COLUMN run_id TEXT')
}

export function includeLegacyReservations(
	database: DatabaseSync,
	runId: string | null,
	usageCsv: string | undefined,
) {
	const csv = usageCsv
	if (
		!runId ||
		!database
			.prepare('SELECT 1 FROM spend_reservation WHERE run_id IS NULL LIMIT 1')
			.get()
	)
		return false
	database.exec(
		'CREATE TABLE IF NOT EXISTS spend_window (run_id TEXT PRIMARY KEY, include_legacy INTEGER NOT NULL) STRICT',
	)
	const selection = database.prepare(
		'SELECT include_legacy FROM spend_window WHERE run_id = ?',
	)
	const previous = selection.get(runId)
	if (previous) return previous.include_legacy === 1
	const includeLegacy = !csv || hasBillableUsage(csv)
	database
		.prepare('INSERT INTO spend_window VALUES (?, ?) ON CONFLICT DO NOTHING')
		.run(runId, Number(includeLegacy))
	return selection.get(runId)?.include_legacy === 1
}

function hasBillableUsage(csv: string) {
	try {
		return readFileSync(csv, 'utf8')
			.split(/\r?\n/)
			.some((line) => {
				const [tokens, images] = line.split(',').slice(3, 5)
				return Number(tokens) > 0 || Number(images) > 0
			})
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return false
		throw error
	}
}

export function spendRunId(budget: RunBudget | undefined) {
	const csv = budget?.usageCsv
	return (
		budget?.runId ||
		(csv && createHash('sha256').update(resolve(csv)).digest('hex')) ||
		null
	)
}

const replayImageAdmissions = new Map<string, Map<string, number>>()
const inMemoryReplayAdmissions = new WeakMap<
	DatabaseSync,
	Map<string, number>
>()

function replayAdmissions(database: DatabaseSync, create = false) {
	const location = database.location()
	const existing = location
		? replayImageAdmissions.get(location)
		: inMemoryReplayAdmissions.get(database)
	if (existing || !create) return existing
	const windows = new Map<string, number>()
	if (location) replayImageAdmissions.set(location, windows)
	else inMemoryReplayAdmissions.set(database, windows)
	return windows
}

export async function noteReplayedImage(
	database: DatabaseSync,
	request: Request,
	response: Response,
	budget?: RunBudget,
) {
	const runId = spendRunId(budget)
	if (
		!runId ||
		request.method !== 'POST' ||
		!/\/images\/(generations|edits)\/?$/.test(new URL(request.url).pathname)
	)
		return
	// An ok replayed image response must carry valid JSON; a parse failure
	// means a corrupt cassette or response, and the error propagates to the
	// replay dispatch instead of falling back to the reserved image count.
	const actual = response.ok
		? returnedImageCount(await response.clone().json())
		: undefined
	const images = actual ?? (await quoteSpend(request, budget)).images
	const windows = replayAdmissions(database, true)
	windows?.set(runId, (windows.get(runId) ?? 0) + images)
}

export function chapterImageBudget(
	database: DatabaseSync,
	workId: string,
	budget?: RunBudget,
) {
	if (!budget) return
	const runId = spendRunId(budget)
	if (!runId) return
	const imageCap = cap(budget.images, 'images')
	spendLedger(database)
	const includeLegacy = includeLegacyReservations(
		database,
		runId,
		budget.usageCsv,
	)
	const { images } = database
		.prepare(
			'SELECT COALESCE(SUM(COALESCE(actual_images, images)), 0) AS images FROM spend_reservation WHERE run_id = ? OR (? AND run_id IS NULL)',
		)
		.get(runId, Number(includeLegacy)) as { images: number }
	const { chapters } = database
		.prepare(
			"SELECT COUNT(*) AS chapters FROM chapter WHERE work_id = ? AND published = 0 AND status <> 'published'",
		)
		.get(workId) as { chapters: number }
	if (chapters)
		return Math.max(
			0,
			Math.floor(
				(imageCap -
					images -
					(replayAdmissions(database)?.get(runId) ?? 0) -
					5) /
					chapters,
			),
		)
}

export function returnedImageCount(value: unknown) {
	const { data } = object(value)
	return Array.isArray(data)
		? data.filter((entry) => {
				const { b64_json, url } = object(entry)
				return (
					(typeof b64_json === 'string' && b64_json.length) ||
					(typeof url === 'string' && url.length)
				)
			}).length || undefined
		: undefined
}

export type LiveImageSpend = { runId: string | null; done: Promise<void> }
export const liveImageSpend = new Map<
	string | DatabaseSync,
	Map<number, LiveImageSpend>
>()

export function trackImageSpend(
	database: DatabaseSync,
	id: number,
	runId: string | null,
) {
	const key = database.location() ?? database
	const live = liveImageSpend.get(key) ?? new Map<number, LiveImageSpend>()
	liveImageSpend.set(key, live)
	const done = Promise.withResolvers<void>()
	live.set(id, { runId, done: done.promise })
	return {
		[Symbol.dispose]() {
			live.delete(id)
			if (!live.size) liveImageSpend.delete(key)
			done.resolve()
		},
	}
}

export async function waitForSettlement(
	live: LiveImageSpend[],
	signal: AbortSignal,
) {
	signal.throwIfAborted()
	const abort = Promise.withResolvers<never>()
	using _listener = addAbortListener(signal, () => abort.reject(signal.reason))
	await Promise.race([...live.map(({ done }) => done), abort.promise])
	signal.throwIfAborted()
}

export async function settledChapterImageBudget(
	database: DatabaseSync,
	workId: string,
	signal: AbortSignal,
	budget?: RunBudget,
) {
	if (!budget) return
	const runId = spendRunId(budget)
	if (!runId) return
	for (;;) {
		const live = Array.from(
			liveImageSpend.get(database.location() ?? database)?.values() ?? [],
		).filter((entry) => entry.runId === runId)
		if (!live.length) return chapterImageBudget(database, workId, budget)
		await waitForSettlement(live, signal)
	}
}
