// Event summaries can contain transport codes or old, serialized tool responses.
// Never echo those identifiers, even when opening an older project.
export function display(value?: string | null, alternative = '') {
	if (
		!value?.trim() ||
		/(?:^\s*[[{]|^scene |#\d{4}\b|\b(?:ch|v)\d{4}\b|cg-ch\d+|\b[a-z]+\/[a-z]+\/[a-z]+|[\da-f]{8}-[\da-f-]{27,}|\b[\da-f]{24,}\b|\b[a-z]+(?:_[a-z\d]+)+\b|\b[A-Z_]{3,}\b|\{"\w+":|\b(?:[a-z]+\.)+[a-z]+\b)/u.test(
			value,
		)
	)
		return alternative
	return value
}
