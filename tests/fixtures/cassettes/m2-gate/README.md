# M2 gate replay

The committed cassette is synthetic. `author.ts` answers every text and image
endpoint in-process — kernel tool-turns for the scene rewrites, the Agent chat,
and session titling (`submit_title`), plus Sharp-generated PNGs for the redraws —
and cannot call any provider. It covers the full Electron run of
`tests/e2e/m2-gate.spec.ts` against the two-scene chapter the spec seeds:

- the editor scene rewrite (writing slot on the fixture model), applied with
  only the 慢慢 hunk;
- the Agent conversation on the gemini main slot: the transcript code block
  plus the `propose_rewrite_scene` proposal, session naming (`submit_title`),
  the approved rewrite (a second, gemini `scene.write` that keeps the staging
  line), and the closing continuation line;
- one direct image redraw with an instruction and one two-candidate redraw
  whose second candidate is adopted, both after the spec restores the fixture
  configuration.

The kernel-era scene.write requests embed the two-scene chapter context, so
neither the legacy real-provider rows nor the one-scene `m2-revisions`
cassette can answer them; the synthetic rows here are what strict replay
consumes. The two painter briefs are byte-identical requests across both
fixtures, so those keys are shared with `m2-revisions`; the spec merges the
m2-revisions rows ahead of these rows into one cassette directory at test
time, and the shared responses are interchangeable (the painter prose is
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

## Regenerating

Regenerate whenever the chat loop, tool schemas, context assembly or the image
pipeline change the request bytes. The recorder is fully synthetic and offline:

```sh
NL_REPLAY=strict xvfb-run -a pnpm exec tsx tests/fixtures/cassettes/m2-gate/record.mjs
```

`record.mjs` spawns `relay.mjs` (a loopback mock relay on 127.0.0.1), launches
the real Electron app with `NL_REPLAY=record` pointed at it, and replays the
spec's exact user flow through the UI: editor rewrite, Agent proposal and
confirmation, both image redraws and the candidate selection. Both scripts are
committed here; the cassette must be regenerated as a whole because request
identities chain on the responses before them. The mock relay answers the
agent main loop, kernel finish-tool runs (`submit_title` and friends), the
writer rewrite prompt, painter/audit JSON calls, and image edits with
deterministic valid PNGs whose framing passes the pipeline's checks; it never
contacts a provider and asserts the shape of every request it answers.

Do not hand-edit `cassette.jsonl`; regenerate it instead.
