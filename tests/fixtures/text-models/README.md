# Text-model connection fixtures

Two cassettes power the text-model connection tests. Both are consumed only in
strict replay mode; requests that do not match a recorded key fail closed.

## `smoke/` — real provider recordings

Recorded live against the relay with the three whitelisted smoke models
(`gemini-3.8-flash` over OpenAI Chat Completions, `devin-swe-2-1` over OpenAI
Responses, `deepseek-v4.1-flash` over Anthropic Messages). These entries are the
only proof in the suite that the configured transport shape is one real
providers accept. The e2e settings specs replay them when exercising the
"测试" connection check end to end.

The cassette additionally carries `synthetic`/`probe`-tagged entries authored
offline (the same responder technique as `build-synthetic.ts`): the
capability-probe request shapes (`probeCapabilities: true` — connectivity
without image, plus the forced-tool call per format) that the welcome
onboarding flow exercises. They are not live recordings and prove nothing
about provider acceptance; they exist so strict replay can answer the probe
sequence deterministically. Regenerate them after any intentional change to
the probe request shapes in `models/text/probe.ts`.

Re-record after any intentional change to the connection-probe request shape
(the transport, prompt, or parameters of `testTextConnection`). From the
repository root, with the relay credentials loaded read-only:

```sh
set -a; source .env.local; set +a   # supplies NL_IMAGE_BASE_URL / NL_IMAGE_API_KEY
rm tests/fixtures/text-models/smoke/cassette.jsonl
HOME=<scratch> NL_REPLAY=record NL_CASSETTE_DIR="$PWD/tests/fixtures/text-models/smoke" \
  pnpm exec tsx tests/fixtures/text-models/smoke.ts
```

`smoke.ts` requires `NL_IMAGE_BASE_URL`/`NL_IMAGE_API_KEY` in record mode,
restricts itself to one HTTP call per profile, refuses requests that leave the
configured relay origin, and appends one row per model to the usage ledger at
`<HOME>/memory/poke_5b9601/files/novelive/usage.csv` (create it first). Only the
whitelisted smoke models in `smoke-config.ts` may be used.

The replay scrubber redacts the API key and rewrites the relay origin to
`https://relay.invalid` before writing. After recording, verify the cassette
carries no secrets:

```sh
grep -c "$(echo "$NL_IMAGE_API_KEY")" tests/fixtures/text-models/smoke/cassette.jsonl   # must be 0 (or grep fails)
grep -c "authorization\|Bearer\|x-api-key" tests/fixtures/text-models/smoke/cassette.jsonl
```

## `synthetic/` — authored fixtures

`build-synthetic.ts` regenerates `synthetic/cassette.jsonl` offline against an
in-process responder. It covers the same three success shapes plus error and
retry sequences (auth, missing model, moderation, transient failure, empty
replies) that cannot be reproduced on demand against a live provider. Entries
are tagged `synthetic`/`not-a-provider-recording`; they exercise serialization,
error mapping, and retry behavior only. Regenerate after request-shape changes:

```sh
NL_REPLAY=strict pnpm exec tsx tests/fixtures/text-models/build-synthetic.ts
```

`tests/unit/m0-text.test.ts` replays `synthetic/` by default because it needs
the error sequences; the e2e settings success path uses `smoke/` so a real
provider response drives the UI.
