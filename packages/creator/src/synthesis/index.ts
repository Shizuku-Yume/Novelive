/**
 * Public entry of the volume synthesis module. External callers import the
 * orchestrator, the result document shape, the fingerprint helper and the
 * patch-filter seam from here; everything else stays internal to the module.
 */
export {
	buildVisionModelTolerant,
	type SynthesisOptions,
	synthesisFiles,
	synthesisInputFingerprint,
	type VolumeSynthesis,
} from './fingerprint'
export { filterValidPatchItems } from './patch-filter'
export { synthesizeVolume } from './volume'
