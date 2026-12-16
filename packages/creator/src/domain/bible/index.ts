export { assetUses, biblePage, relatedPeople } from './page'
export {
	type BibleCollectionName,
	type BibleProvenance,
	type GlossaryEntry,
	type ResolvedBible,
	readScopedBible,
	resolveEffectiveCharacter,
	resolveEffectiveLocation,
	resolveInheritedBible,
	type ScopedBible,
	scopeLevels,
} from './resolve'
export {
	computeStalePrefixes,
	propagateVisualStaleness,
	type StaleAssetFamily,
	type StalePrefix,
	type VisualBibleSnapshot,
} from './staleness'
export {
	applyManualBibleEdit,
	type BibleEntryByCollection,
	BibleEntryValidationError,
	type BibleWriteOptions,
	type ManualBibleEditInput,
	type ManualBibleEditResult,
	saveCharacterOverride,
	saveForeshadowingOverride,
	saveGlossaryOverride,
	saveLocationOverride,
	saveRelationOverride,
	saveStyleOverride,
	saveTimelineOverride,
	type WorkTarget,
} from './write'
