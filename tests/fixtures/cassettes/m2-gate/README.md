# M2 gate replay

The committed cassette is synthetic. `author.ts` answers every text and image
endpoint in-process — kernel tool-turns for the scene rewrites and the Agent
chat, Sharp-generated PNGs for the redraws — and cannot call any provider. It
covers the full Electron run of `tests/e2e/m2-gate.spec.ts` against the
two-scene chapter the spec seeds:

- the editor scene rewrite (writing slot on the fixture model), applied with
  only the 慢慢 hunk;
- the Agent conversation on the gemini main slot: the transcript code block
  plus the `propose_rewrite_scene` proposal, the approved rewrite (a second,
  gemini scene.write that keeps the staging line), and the closing
  continuation line;
- one direct image redraw with an instruction and one two-candidate redraw
  whose second candidate is adopted, both after the spec restores the fixture
  configuration.

The kernel-era scene.write requests embed the two-scene chapter context, so
neither the legacy real-provider rows nor the one-scene `m2-revisions`
fallback can answer them; the synthetic rows here are what strict replay
consumes. The two painter briefs are byte-identical requests across both
fixtures, so those keys are shared with `m2-revisions` and the fallback may
serve them first — the responses are interchangeable (the painter prose is
never asserted, the audit always passes). UUIDs and generated NVS line IDs
are normalized in replay identities (`normalizeIds`); prompts, models and
tool schemas remain hashed. This cassette is not evidence of provider
quality.

Regenerate from the repository root:

```sh
NL_REPLAY=strict pnpm exec tsx tests/fixtures/cassettes/m2-gate/author.ts
```

The author replays the spec's model-driving steps against the same fixture
project in-process, so the recorded request identities match what the
Electron run sends. Do not hand-edit `cassette.jsonl`.

Run the gate in real Electron without secrets or directory overrides:

```sh
NL_REPLAY=strict xvfb-run -a pnpm test:e2e --grep 'M2 revise a work'
```
