import { createHash } from 'node:crypto'

export function hash(value: string | Uint8Array) {
	return createHash('sha256').update(value).digest('hex')
}

function sortJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortJson)
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([key, nested]) => [key, sortJson(nested)]),
		)
	}
	return value
}

function encodedOrigin(origin: string) {
	const pattern = Array.from(origin, (character) => {
		const hex = character.charCodeAt(0).toString(16).padStart(2, '0')
		const literal = character.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
		const slash = character === '/' ? '|\\\\/' : ''
		return `(?:${literal}${slash}|\\\\u00${hex}|%${hex})`
	}).join('')
	return new RegExp(pattern, 'gi')
}

export async function requestIdentity(
	request: Request,
	normalizeIds = false,
	rebindIds = false,
) {
	const ids: string[] = []
	// Writer allocates fresh eight-hex scene IDs on import. Bind only IDs
	// introduced by script_read_chapter, tool arguments and art_direct receipts, not
	// arbitrary eight-hex content (colours, checksums or asset names).
	const scenes: string[] = []
	function sceneRef(id: string) {
		const index = scenes.indexOf(id)
		return index < 0 ? id : `[replay-scene-${index}]`
	}
	function sceneRefs(text: string) {
		if (!scenes.length) return text
		return text.replace(
			/(场景 |\\?"sceneId\\?"\s*:\s*\\?")([0-9a-f]{8})(?=：| 已排好| 没有写入|\\?")/g,
			(_, prefix, id) => prefix + sceneRef(id),
		)
	}
	const url = new URL(request.url)
	const secrets = [
		request.headers.get('authorization')?.replace(/^\S+\s+/, ''),
		request.headers.get('x-api-key'),
		request.headers.get('api-key'),
	]
	const query = Array.from(url.searchParams.entries())
	url.search = ''
	for (const [name, value] of query) {
		const secret =
			/^(?:api[-_]?key|key|token|access_token|authorization)$/i.test(name)
		if (secret) secrets.push(value)
		url.searchParams.append(name, secret ? '[redacted]' : value)
	}
	url.searchParams.sort()
	const relayOrigin =
		url.origin === 'null' ? undefined : encodedOrigin(url.origin)
	function scrub(text: string) {
		for (const secret of secrets) {
			if (secret) text = text.replaceAll(secret, '[redacted]')
		}
		text = relayOrigin
			? text.replace(relayOrigin, 'https://relay.invalid')
			: text
		for (const [index, id] of ids.entries())
			text = text.replaceAll(id, `[replay-uuid-${index}]`)
		return sceneRefs(text)
	}
	const path = scrub(url.pathname + url.search)
	const method = request.method
	const imageRequest =
		method === 'POST' && /\/images\/(?:generations|edits)$/.test(url.pathname)
	let canonical: string | Uint8Array
	if (request.headers.get('content-type')?.startsWith('multipart/form-data;')) {
		const form = await request.clone().formData()
		const counts = imageRequest ? form.getAll('n') : []
		if (counts.length === 1 && counts[0] === '1') form.delete('n')
		const parts = await Promise.all(
			Array.from(form, async ([name, value]) => [
				name,
				typeof value === 'string'
					? value
					: {
							name: value.name,
							type: value.type,
							sha: hash(new Uint8Array(await value.arrayBuffer())),
						},
			]),
		)
		canonical = scrub(JSON.stringify(parts))
	} else {
		const body = Buffer.from(await request.clone().arrayBuffer())
		canonical = body
		try {
			const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
			try {
				const value = JSON.parse(text)
				if (imageRequest && value?.n === 1) delete value.n
				// prompt_cache_key is a cache-routing hint derived from the
				// caller's session id (spec §2.3), not semantic request content:
				// chat sessions and run scopes generate fresh ids per run, so the
				// key would otherwise make every cassette identity volatile.
				if (
					value &&
					typeof value === 'object' &&
					'prompt_cache_key' in (value as Record<string, unknown>)
				)
					(value as Record<string, unknown>).prompt_cache_key =
						'[prompt-cache-key]'
				canonical = JSON.stringify(sortJson(value))
			} catch (error) {
				// A non-JSON text body is hashed as text.
				if (!(error instanceof SyntaxError)) throw error
				canonical = text
			}
			canonical = scrub(canonical)
		} catch (error) {
			// A body that is not valid UTF-8 is hashed as bytes.
			if (!(error instanceof TypeError)) throw error
		}
	}
	if (normalizeIds && typeof canonical === 'string') {
		if (rebindIds)
			ids.push(
				...new Set(
					canonical.match(
						/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
					) ?? [],
				),
			)
		if (rebindIds) {
			scenes.push(
				...new Set(
					Array.from(
						canonical.matchAll(/--- 场景 ([0-9a-f]{8})：/g),
						(match) => match[1],
					),
				),
			)
			canonical = sceneRefs(canonical)
			// The director brief lists scene IDs after each speaker, before the
			// script. Only bind the list columns, never the speaker or story text.
			if (scenes.length)
				canonical = canonical.replace(
					/### 全章说话人与明确登场（按角色编号归并，不等于要求画立绘）(?:\\n[\w-]+：[0-9a-f]{8}(?:、[0-9a-f]{8})*(?=\\n|"))+/g,
					(table) => table.replace(/(?<=[：、])[0-9a-f]{8}/g, sceneRef),
				)
		}
		canonical = canonical
			.replace(
				/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
				'[uuid]',
			)
			.replace(/ #[0-9a-f]{4}\b/g, ' #[line]')
	}
	const key = createHash('sha256')
		.update(method)
		.update(path)
		.update(canonical)
		.digest('hex')
		.slice(0, 16)
	const restore = (text: string) =>
		text
			.replace(
				/\[replay-scene-(\d+)\]/g,
				(token, index) => scenes[Number(index)] ?? token,
			)
			.replace(
				/\[replay-uuid-(\d+)\]/g,
				(token, index) => ids[Number(index)] ?? token,
			)
	return { key, method, path, reqHash: hash(canonical), scrub, restore }
}
