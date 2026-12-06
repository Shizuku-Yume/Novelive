# 插图裁切合成用例

`tests/unit/illustration-crops.test.ts` 使用本目录验证插图人物裁切管线
（`import/wizard/illustration-crops.ts`）：视觉模型框选 → `sharp` 裁切 →
裁切索引持久化。不含真书、第三方作品图、私有数据或网络资源。

- `solo.png` / `duo.png` / `plain.png`：程序绘制的纯色块小图（单人、
  双人、无人物），不依赖机器字体，重新生成后请求字节不变。
- `cassette.jsonl`：纯本地 SSE 脚本的合成 cassette
  （`not-a-provider-recording`），模型 id `offline-illustration-crops`
  属 `offline-*` 族，永不触达真实供应商（见
  `tests/fixtures/cassettes/README.md`「Pseudo model ids」）。键由一次性
  录制线束对齐：录制模式跑通真实内核 + replay 层后，把请求体按 replay
  的规范化规则（JSON 键排序、`prompt_cache_key` 归一、密钥打码）重算出
  `key`/`reqHash`，再把响应体替换为脚本化 SSE。这些用例只验证裁切管线
  的代码行为，不证明模型视觉质量。

脚本报文对应的逐图 verdict 见 `index.ts` 的 `cropFixtureVerdicts`，框用模型
线束契约的归一化 0–1000 网格（`{ymin, xmin, ymax, xmax}`），管线验收后换算
回像素：单人图 ada（置信度 0.9，彩色）、双人图 ada（0.6）+ bob（0.95，黑白）、
无人物图空列表——驱动「多人拆分」「最优裁图按置信度 / 面积确定性挑选」
「彩色 / 黑白标记」等断言。
