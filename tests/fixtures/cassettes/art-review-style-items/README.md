# Art review style-item recordings (W5, real provider)

Two real provider recordings of the per-item style audit
(`auditImage` in `packages/creator/src/pipeline/art/review.ts`, prompt
`art.review-visual` v3) over OpenAI Chat Completions. Recorded 2026-12-06
with `NL_REPLAY=record` against the owner's relay for task
`visual-direction/02` (spec W5). These are real provider responses — the
rows deliberately do **not** carry the `synthetic` or
`not-a-provider-recording` tags.

The visual model is `gemini-4-neon`, not the whitelisted
`gemini-3.8-flash`: the relay retired `gemini-3.8-flash` (`unknown
provider for model`), and `gemini-4-neon` is the current flash-tier gemini
vision model in its `/v1/models` catalog. The stored response bodies keep
the real model id rather than being normalized to a whitelisted one —
normalizing would falsify which model produced the verdicts, and the replay
key covers only the request, so the response `model` field does not affect
matching.

| Row | Audited candidate                                                                                              | Verdict                                                                                            |
| --- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1   | Round-1 no-reference default-style baseline sprite of 爱蜜莉雅 (`preset-r1/images/baseline-emilia.png`)        | `style` fails (score 0.38); failing items `skin` and `shadowDepth`, both named in `feedback`       |
| 2   | Round-9 production sprite of 林夏 (`preset-r9/images/prod-linxia-1.png`), drawn with the same style references | `failedChecks` empty; all four items (`lineWeight`, `skin`, `shadowDepth`, `fragmentTexture`) pass |

Both audits compare against the four female yuzusoft style references
(`preset-r4/refs/`: wakana, meguru, nene, nanao) — at most 4 same-gender
references, as production selects them. Briefs, painter slots and the
compiled image prompts are the ones the respective rounds actually used
(copied verbatim from `preset-r1/run.ts` and `preset-r9/run.ts`); the audit
image preprocessing (edge binding in `paint.ts`, solid `#e5e5e5` light-gray
flattening of transparent images in `review.ts`) and the audit-time prompt
compilation with `firstReference = 2` follow production `pipeline/art/` exactly. Raw audits,
compiled prompts and briefs are in the main checkout at
`.workflow/evidence/visual-direction/task02/`.

## Why the keys are rebased onto placeholder images

The strict replay key hashes the full canonical request body, and the audit
request embeds its images inline as base64 data URLs — so the recorded key
covers the real image bytes. Those bytes can never enter the repository:
the references are proprietary yuzusoft artwork and the candidates are
generated sprites, both barred by the same rule that keeps book text and
EPUB illustrations out of the repo (`图片本体不进仓库`).

The cassette therefore keeps the real provider **response** bodies verbatim
(each row's `reqHash` still integrity-pins the original recorded request),
while each row's lookup `key` is rebased onto the request that the replay
test produces with placeholder images. `tests/unit/art-review-style-items.test.ts`
regenerates those placeholders bit-for-bit with the pinned sharp (flat-color
PNG candidate and references), drives the real `auditImage` path, and the
emitted request hashes to exactly the rebased key. Matching is not weakened:
the key still covers the complete canonical request — every text block, the
tool schema, and the placeholder image bytes — and any change to the images
or the prompt misses the cassette (verified by a negative control during
authoring).

The verdicts are evidence about the real artwork (the model saw the real
images at record time); the replay proves the pipeline transmits, parses
and verdict-maps those responses correctly. Do not re-record these rows
against synthetic or stand-in artwork: the responses would stop being
evidence for W5.
