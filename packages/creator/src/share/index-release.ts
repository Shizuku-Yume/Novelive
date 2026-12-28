import { randomUUID } from 'node:crypto'
import { rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { arr, compile } from '@earendil-works/pi-schema'
import {
	type AssetRegistry,
	type Chapter,
	type MusicTrack,
	musicTrack,
	projectFiles,
	type Work,
	type WorkSettings,
} from '@novelive/format/model'
import { PackageCodecError } from '@novelive/format/package/codec'
import { parseScript, sceneAudio } from '@novelive/format/script'
import { readPublishedMusic, workMusicPath } from '../domain/music'
import { type ImportedImage, indexImportedSource } from '../domain/source'
import type { Project } from '../project'

const checkMusic = compile(arr(musicTrack))

type Document = Chapter & {
	publication?: {
		publicationId: string
		chapterRevision: number
		placeholderIds: string[]
		assets: AssetRegistry['entries']
		music?: MusicTrack[]
		speakers: string[]
		speakerNames: Record<string, string>
		customMarks: WorkSettings['customMarks']
	}
	original?: {
		path: string
		locations: {
			paragraphId: string
			bytes: number
			images: {
				position: 'before' | 'after'
				contentRef: { contentId: string; path: string }
			}[]
		}[]
	}
}
// 安装保留发布身份；另存重映射作品、章节与发布，场景和句子仍在各自章节内寻址。
export async function indexRelease(
	project: Project,
	volumeId: string,
	work: Work,
	workId: string,
) {
	const fork = work.workId !== workId
	const ids: string[] = []
	const chapters = []
	const images: ImportedImage[] = []
	const tracks = new Map(work.music?.map((track) => [track.id, track]))
	const used = new Set<string>()
	const verified = new Set<string>()
	project.registerWork({ workId, title: work.title, volumeId, status: 'done' })
	const db = project.database
	const now = Date.now()
	for (const [ord, sourceChapterId] of work.chapterIds.entries()) {
		const chapterId = fork ? randomUUID() : sourceChapterId
		ids.push(chapterId)
		const ref = { workId, volumeId, chapterId }
		const old = projectFiles.chapter({ ...ref, chapterId: sourceChapterId })
		const file = projectFiles.chapter(ref)
		const { publication, original, ...doc }: Document = await project.read(old)
		const publicationId = publication
			? fork
				? randomUUID()
				: publication.publicationId
			: null
		const chapter = {
			...doc,
			chapterId,
			published: !!publication,
			...(fork
				? { sourceChapterId, sourcePublicationId: publication?.publicationId }
				: {}),
		}
		if (fork) {
			await rename(
				join(project.root, dirname(old.path)),
				join(project.root, dirname(file.path)),
			)
			await project.write(file, chapter)
		}
		const revision = publication?.chapterRevision ?? 1
		db.prepare(
			'INSERT INTO chapter(work_id,chapter_id,volume_id,title,seq,status,published,publication_id,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
		).run(
			workId,
			chapterId,
			volumeId,
			doc.title,
			ord + 1,
			publication ? 'published' : 'pending',
			publication ? 1 : 0,
			publicationId,
			revision,
			now,
			now,
		)
		if (publication) {
			const script = (
				await Promise.all(
					doc.sceneIds.map(async (id) =>
						(
							await project.readFile(projectFiles.scene(ref, id))
						).toString('utf8'),
					),
				)
			).join('\n\n')
			const { speakers, speakerNames, customMarks, placeholderIds } =
				publication
			const music = publication.music ?? []
			if (!checkMusic.check(music))
				throw new PackageCodecError('corrupt_package', '章节配乐清单无效。')
			if (music.length || /@(?:music|sound)/.test(script)) {
				const { scenes, diagnostics } = parseScript(script, {
					customMarks: Object.keys(customMarks),
					musicIds: new Set(music.map((track) => track.id)),
				})
				const audio = scenes.map(sceneAudio)
				if (
					diagnostics.some((d) => d.code.startsWith('E_')) ||
					(work.minReaderVersion < 3 && audio.some(Boolean))
				)
					throw new PackageCodecError('corrupt_package', '章节声音指令无效。')
				const referenced = new Set(audio.map((cue) => cue?.music))
				for (const track of music) {
					const expected = tracks.get(track.id)
					if (
						!referenced.delete(track.id) ||
						expected?.contentId !== track.contentId ||
						expected.extension !== track.extension ||
						expected.bytes !== track.bytes
					)
						throw new PackageCodecError(
							'corrupt_package',
							'章节配乐与作品清单不符。',
						)
					used.add(track.id)
					const path = workMusicPath(volumeId, workId, track)
					if (verified.has(path)) continue
					if (!(await readPublishedMusic(project, path, track)))
						throw new PackageCodecError(
							'corrupt_package',
							'配乐文件缺失或损坏。',
						)
					verified.add(path)
				}
			}
			const assets = publication.assets.map((asset) => {
				const prefix = `volumes/${volumeId}/works/${work.workId}/assets/published/`
				if (
					!asset.path.startsWith(prefix) ||
					!/^([a-f0-9]{64})\.webp$/.test(asset.path.slice(prefix.length))
				)
					throw new PackageCodecError('corrupt_package', '发布素材路径无效。')
				return {
					...asset,
					path: asset.path.replace(
						`/works/${work.workId}/`,
						`/works/${workId}/`,
					),
				}
			})
			db.prepare(
				'INSERT INTO chapter_publication(publication_id,work_id,chapter_id,chapter_revision,scene_refs,asset_refs,placeholder_ids,created_at) VALUES(?,?,?,?,?,?,?,?)',
			).run(
				publicationId,
				workId,
				chapterId,
				revision,
				JSON.stringify({
					chapter,
					...(music.length ? { music } : {}),
					script,
					speakers,
					speakerNames,
					customMarks,
				}),
				JSON.stringify(assets),
				JSON.stringify(placeholderIds),
				now,
			)
		}
		if (fork && original && publication) {
			if (
				original.path !==
				`source/chapters/${work.workId}-${sourceChapterId}.txt`
			)
				throw new PackageCodecError('corrupt_package', '原文路径与章节不符。')
			const bytes = await project.readFile(original.path)
			let offset = 0
			const paragraphs = original.locations.map(
				({ paragraphId: id, bytes: size, images: refs }, paragraph) => {
					for (const image of refs)
						images.push({
							id: image.contentRef.contentId,
							volume: 0,
							chapter: chapters.length,
							paragraph,
							cachePath: image.contentRef.path,
							position: image.position,
						})
					const text = bytes.subarray(offset, offset + size).toString('utf8')
					offset += size + 2
					return { id, text }
				},
			)
			chapters.push({ chapterId, title: chapter.title, paragraphs })
			await project.writeFile(projectFiles.chapterText(chapterId), bytes)
			await project.removeFile(original.path)
		}
	}
	if (used.size !== tracks.size)
		throw new PackageCodecError('corrupt_package', '作品包包含未使用的配乐。')
	if (chapters.length)
		indexImportedSource(db, [{ workId, volumeId, chapters }], images)
	return ids
}
