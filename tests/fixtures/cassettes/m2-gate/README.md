# M2 gate replay

`cassette.jsonl` is a synthetic recording: the byte identities come from the
real Electron app driving the exact `tests/e2e/m2-gate.spec.ts` flow, but every
response is generated in-process by a deterministic mock relay. No provider
traffic or paid model is involved at any point, matching the `m2-chat` and
`m2-revisions` author pattern. It is not evidence of provider quality.

The cassette covers the Agent `propose_rewrite_scene` turn with a Chinese code
block, the continuation after the creator confirms the card, the confirmed
scene rewrite on the writing slot, and the session-title kernel run. The
initial editor rewrite and the redraw pipeline (painter rewrite, image edits,
visual audits) are served at replay time from the committed M2/07 fixture
through the production fallback — their requests are byte-identical to that
fixture's, and the redraw chain stays inside it because each fallback response
seeds the next request exactly as in `m2-revisions`. Image-pipeline rows still
land in this cassette when recording, because record mode bypasses the
fallback for image generation; they are inert duplicates of the fallback
chain and are kept so the cassette is exactly what regeneration produces.
UUIDs and generated NVS line IDs are normalized only in request identities;
model, prompts and tool schemas remain hashed.

From the repository root, without secrets or directory overrides:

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
