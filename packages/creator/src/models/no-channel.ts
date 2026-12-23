/** 中转还在，但这个模型背后没有能用的账号或渠道：重试没用，要换模型或等额度。 */
export const NO_CHANNEL =
	/\b(?:auth_unavailable|model_unavailable|no_available_\w+)\b|no (?:auth|(?:eligible|available) (?:channels?|accounts?|keys?|providers?)|(?:channels?|accounts?) available)|无可用(?:渠道|账号|通道)/i
