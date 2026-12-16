export type EpubImportErrorCode =
	| 'invalid_epub'
	| 'epub_encrypted'
	| 'epub_limit_exceeded'
	| 'epub_doctype'
	| 'epub_no_text'

export class EpubImportError extends Error {
	override name = 'EpubImportError'
	constructor(
		readonly code: EpubImportErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options)
	}
}

export type PdfImportErrorCode = 'invalid_pdf' | 'no_body_text'

export class PdfImportError extends Error {
	override name = 'PdfImportError'
	constructor(
		readonly code: PdfImportErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options)
	}
}
