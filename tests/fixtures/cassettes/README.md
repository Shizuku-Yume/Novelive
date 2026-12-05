# M0 W3 Settings recordings

Use `NL_REPLAY=strict NL_CASSETTE_DIR="$PWD/tests/fixtures/cassettes" pnpm dev`
from the repository root. Use `https://relay.invalid` as the base URL for
Anthropic Messages and `https://relay.invalid/v1` for both OpenAI formats and
images. Use a nonempty placeholder API key.

| Case                              | Settings configuration                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `messages`                        | Fast: Anthropic Messages, `deepseek-v4.1-flash`, context window `1000000`                            |
| `responses`                       | Main: OpenAI Responses, `devin-swe-2-1`, context window `256000`                                     |
| `chat-vision`                     | Visual: OpenAI Chat Completions, `gemini-3.8-flash`, context window `1000000`                        |
| `generate`, `transparent`, `edit` | Image: `gpt-image-2.6-sunburst`, high quality, 1536 native long edge                                 |
| `auth`                            | Writing: OpenAI Chat Completions, `gemini-3.8-flash`, context window `1000000` (no image attachment) |
| `moderation`                      | Visual: OpenAI Chat Completions, `offline-moderation`, context window `1000000`                      |

Turn off fast-slot inheritance for independently configured slots and use the
automatic compatibility preset. The `auth` case replays a real 401 made with an
intentionally wrong key. Use the Writing slot so its text-only request has a
different replay key from the image-bearing success. Enter the context window
after the model name. In particular, `offline-moderation` is not a catalog model
and has no automatic context window. Its response is synthetic: the live check
returned without a moderation block.

The current vision smoke entry reuses the same live response as `chat-vision`.

## Pseudo model ids

Model ids that never reach a provider use the single `offline-*` family
(`offline-preview`, `offline-art-image`, `offline-moderation`, …). They exist
because the replay key hashes the request body, so scenarios that would
otherwise send byte-identical requests — the synthetic error/retry sequences
in `tests/fixtures/text-models/build-synthetic.ts`, the scripted failure
variants in the `m1a`/`m1b`/`m2`/`m4` author responders — need a distinct id
per scenario for their cassette rows not to collapse onto one key. The author
responders also dispatch scripted behavior on them. They are never catalog
models, never user-facing, and never reach a real endpoint; cassette request
bodies that carry them are synthetic (`not-a-provider-recording`). Do not
replace them with whitelisted ids (the keys would collapse) and do not
introduce new `fixture-*` names. Real provider recordings always use the
whitelisted ids (`gpt-image-2.6-sunburst`, `devin-swe-2-1`,
`deepseek-v4.1-flash`, `gemini-3.8-flash`), and cassette response bodies are
normalized so provider-echoed variants of those ids (vendor prefixes,
suffixed revisions) are stored as the requested whitelisted id. When the
relay retires a whitelisted id, a recording may use its current successor
instead — but only when the cassette's own README documents the deviation,
the way `art-review-style-items/` records with `gemini-4-neon` in place of
the retired `gemini-3.8-flash`.
