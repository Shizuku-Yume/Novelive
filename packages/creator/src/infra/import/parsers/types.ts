export interface ExtractedIllustrationLocation {
	archivePath: string
	volume: number
	chapter: number
	paragraph?: number
	position?: 'before' | 'after'
}

export interface ExtractedChapter {
	title: string
	paragraphs: string[]
	notes: string[]
}

export interface ExtractedVolume {
	title: string
	chapters: ExtractedChapter[]
}

export interface ExtractedBookMetadata {
	author?: string
	title?: string
	language?: string
}

export type EpubNavigationMethod = 'nav' | 'ncx' | 'heading' | 'spine'

export type ExtractedBook =
	| {
			format: 'epub'
			navigation: EpubNavigationMethod
			metadata: ExtractedBookMetadata
			volumes: ExtractedVolume[]
			illustrations: ExtractedIllustrationLocation[]
	  }
	| {
			format: 'docx'
			metadata: ExtractedBookMetadata
			volumes: ExtractedVolume[]
			illustrations: ExtractedIllustrationLocation[]
	  }
	| {
			format: 'markdown' | 'pdf'
			metadata: ExtractedBookMetadata
			volumes: ExtractedVolume[]
	  }

export type ImportExtraction =
	| { status: 'ready'; book: ExtractedBook }
	| {
			status: 'unsupported'
			format: 'pdf'
			reason: 'no_extractable_text'
	  }
