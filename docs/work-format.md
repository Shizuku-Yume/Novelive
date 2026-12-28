# 作品格式

`.novelive` 作品包、工程文件夹和剧本语言的规则，供手改剧本或编写配套工具时参考。

作品包和工程用同一套文件：剧本是文本文件（`.nvs`），设定集、术语表和作品信息是 JSON，图片是 WebP，配乐是 WAV、MP3 或 OGG。播放器在加载时编译剧本，包里没有编译产物。

## 内容层级

分四级：**系列 → 卷 → 作品 → 章节**，章节由若干场景组成。一个工程对应一个系列；单部作品就是只有一卷、一部作品的系列。

## 剧本语言

### 场景文件

```text
scene 教室的黄昏
source p0012-p0018

@bg classroom/dusk fade 1.5
@show lin-xiao/uniform/angry left
lin-xiao: {whisper}其实……{/whisper}{wait 0.6}我一直在等你。 #a3f9
lin-xiao (inner): 为什么偏偏是今天。 #b81c
: 窗外的蝉声停了。 #c02d
@caption 七月十四日 傍晚 #e5a1
@shake strong 0.4
lin-xiao as 神秘少女: 你终于来了。 #d77e
```

- **场景头**：`scene` 后写场景标题，`source` 写这个场景对应的原文段落范围，用于原文对照和跳转。`source` 指向的段落必须在本章里存在。
- **段落编号**：`source` 引用的 `pNNNN` 在导入时分配，章内从 1 起、至少四位零填充，记在 `chapter.json`。各场景的范围是闭区间，应按顺序覆盖本章每段一次；有重叠或断档只给警告。`source p0001` 是 `source p0001-p0001` 的简写。
- **指令词和名字用英文**：指令词（`@bg`、`@show`、`inner`）和角色、地点、素材名都用英文，剧本语言和作品语言分开；显示名写在设定集里。

### 文字

| 写法 | 文本类型 |
| --- | --- |
| `lin-xiao: …` | 对白 |
| `lin-xiao (inner): …` | 内心独白 |
| `: …` | 旁白 |
| `@caption …` | 字幕 |

`lin-xiao as 神秘少女: …` 给这一句单独指定显示名，内部仍认作 `lin-xiao`。设定集没有的路人自拟一个英文 ID，写成 `shopkeeper as 水果店老板: …`。

多人远景或画外对白可在本句名字条上标出声音来自哪里。`lin-xiao as 神秘少女 · 〔楼下〕: …` 保留本句别名；`lin-xiao as 〔楼下〕 · 林晓: …` 跟随设定集改名，末尾的名字供旧版阅读器显示。分隔符是两边各有一个空格的 ` · `，方位放在 `〔〕` 内。普通括号仍是显示名的一部分。声源不改变说话人，也不延续到后一句。

句子长度没有上限，装不下一个对话框时播放器会分页。预计超过一页时给出警告 `W_LINE_LONG`（中日韩字符按 1 计、半角字符按 0.5 计，超过 90）。

在「剧本 → 编辑行细节」中选「旁白」，可把整句改为书信、署名或报幕。书信和字条用同一种纸面，署名单独靠右显示，报幕居中。只标记纸上实际写着的文字，不要把读信人的动作也放进信里。人物心声仍用 `(inner)`，不用给信件指定说话人。

```text
: 她把信展开。
: {form letter}明天我会在{b}老地方{/b}等你。{/form}
: {form signature}小林{/form}
: {form announcement}第二幕{/form}
```

`{form …}` 只能包住整句旁白，每句单独写。里面可以用行内标签，`cont` 和句子 ID 写在 `{/form}` 后面。和普通旁白一样，默认等点击；不改变 `@caption` 的推进方式。作品样式可以用 `.nl-player-textbox[data-form="letter"]`、`[data-form="signature"]` 和 `[data-form="announcement"]` 分别指定外观。

### 行内标签

一句话中的文本标记、注音、停顿和变速写成行内标签：

```text
{whisper}其实……{/whisper}{wait 0.6}我{speed 0.5}一直{/speed}在{ruby ま}等{/ruby}你。
```

- **内置标记**：`em` 强调、`b` 加粗、`dim` 弱化、`whisper` 小声、`shout` 大喊、`glitch` 扭曲、`hl` 高亮。
- **自定义标记**：作品自己命名（英文），样式见下文“自定义样式”。
- **注音**：`{ruby 读音}字{/ruby}`。
- **停顿**：`{wait 秒数}`，非负，为单标签。
- **变速**：`{speed 倍率}…{/speed}`，倍率大于零。
- 字面的 `{` 写成 `{{`。

除 `wait` 外，标签都要在同一句中按嵌套顺序闭合。`ruby` 的读音允许空格；自定义标记必须在作品设置中登记。

### 演出指令

演出指令以 `@` 开头，写意图：只写“谁、做什么、在哪”，坐标、时长、缓动等由编译器给默认值；需要时可以在后面写参数覆盖（如上例的 `fade 1.5`、`strong 0.4`）。剧本里不写逐条的行内演出指令；一句话说到一半要发生的演出拆成两句写。

指令全集。保存时必填项按表中顺序写，可选项写成空格分隔的 `key value`（例如 `@bg classroom/dusk transition fade duration 1.5`）。解析时带名可选项可在必填项前后出现，也接受表中顺序的无名参数。`@zoom` 的无名参数不按位置，而按类型归位——数字先填倍率、倍率已有归属后再填时长，`stage`/`left`/`center`/`right` 归 `target`，缓动词归 `easing`，所以 `@zoom center 1.08 1.0 ease-out` 与带名写法等价。

其余指令的无名参数按序绑定到尚未指定的参数；越界值不会落到后一参数。只想填写后面的参数时请使用带名写法，例如 `@shake duration 1.2`。

`@hide` 中的角色 ID 可以和可选参数同名。当前词既可作必填 ID 又可作参数名时，仅当后面的值合法且剩余词数足够填写必填项，才将它读为参数名；例如 `@hide duration duration 1` 隐去角色 `duration`。

| 指令 | 必填参数 | 可选参数和默认值 | 生效类型 |
| --- | --- | --- | --- |
| `@sound` | `rain\|wind\|crowd\|fire\|insects\|none` | — | 场景环境声 |
| `@music` | `<本作曲目 ID>` 或 `none` | — | 场景配乐 |
| `@bg` | `<place/variant>` | `transition fade`（同地点变体默认 `none`），`duration 0.4` | 设置型 |
| `@fg` | `<素材 ID>` 或 `none`（清除） | — | 设置型 |
| `@show` | `<char/costume/expr> <slot>` | `transition none duration 0.2` | 设置型 |
| `@hide` | `<slot>` 或 `<角色 ID>`（隐去该角色所在槽位） | `transition none duration 0.2` | 设置型 |
| `@move` | `<slot> <target>`（只改变位置，不改变槽位身份） | `easing ease-in-out duration 0.3` | 设置型 |
| `@face` | `<char/costume/expr>` 或 `<char/expr>`（按在场角色的当前造型查表） | `duration 0.2` | 设置型 |
| `@costume` | `<char/costume>` | `duration 0.2` | 设置型 |
| `@shadow` | `<角色 ID> on\|off`（暂时遮住面容或恢复原色） | — | 设置型 |
| `@cg` | `<cg-id>` 或 `none`（清除） | — | 设置型 |
| `@camera` | `sway\|push-in\|pull-out\|reset` | `easing ease-in-out duration 0.5` | 设置型 |
| `@zoom` | `<倍率>`（大于零） | `target center duration 0.4 easing ease-out`；目标还可用 `stage`、`left`、`right` | 设置型 |
| `@shake` | — | `strength 0.35 duration 0.3 easing ease-out`；强度 0–1，`strong` 为 1 | 设置型 |
| `@particle` | `rain\|snow\|sakura\|none`（停止） | `intensity 0.5 speed 1 angle 0`；强度 0–1，速度非负，角度 −360–360 度 | 设置型 |
| `@mask` | `vignette\|letterbox\|none`（清除） | `strength 0.5`，范围 0–1 | 设置型 |
| `@filter` | `blur\|brightness\|sepia\|glitch\|none`（清除） | `value 0.5`，非负 | 设置型 |
| `@caption` | `<text...>` | 行尾 `wait`、`#id` | 文本型 |
| `@wait` | — | 裸写等点击，`@wait N` 停 N 秒自动往下走；行尾可加 `#id` | 文本型 |

已定的参数词表：

- **转场**（`@bg`、立绘进出场等）：`fade`（经黑场）、`dissolve`（交叉淡化）、`wipe-left`/`wipe-right`/`wipe-up`/`wipe-down`、`slide`、`push`、`iris`、`zoom`、`none`。
- **缓动**（`@move`、镜头、`@shake` 等）：`linear` / `ease` / `ease-in` / `ease-out` / `ease-in-out`。
- **数值**：有限十进制数，不用科学计数法；时长和停顿以秒计且非负。
- **粒子**：`rain`、`snow`、`sakura`，参数只有强度、速度、风向角度。
- **画面滤镜**：`blur`、`brightness`、`sepia`、`glitch`。
- **槽位规则**：立绘按位置槽管理，槽位枚举 `left` / `center` / `right`，身份是“素材名 + 槽位”。`@show` 在同一槽位换表情或造型时，保留该立绘已有的位置、变换和层级。同一个人只占一个槽位，换槽位登场时原位置空出。
- **画面朝向与非对称细节**：视觉验收时，美术监修按观众看到的左右方向判断主立绘的朝向，并检查单侧伤疤、武器、衣饰和文字等细节。正式采用后，在设定集的「造型与表情」中可以分别核正两项，也可以选「未知」或「未判断」。记录只对同一套造型的同一张图生效，换图不会沿用旧图的判断。导演可以参考这些信息安排站位；程序不会翻转图片或改写站位。
- **暂时看不清面容**：在 `@show` 之后写 `@shadow visitor on`，只压暗已登场的 `visitor`，保留衣服轮廓。在能看清脸的第一句前写 `@shadow visitor off`。移动、换表情或换装时遮光仍在，退场或换槽重新登场后清除。关闭「角色光照」时显示原图，重新开启后按当前剧情恢复。
- **让不在台上的人换表情**：对不在台上的人写 `@face` 或 `@costume`，等同于让他登场：优先回到上次的槽位，否则找空位；台上站满时不登场。
- **换地点清场**：舞台状态按**整章累积**，场景边界本身不重置。唯一的自动清场规则是：某场首个 `@bg` 的 location 与上一场结束时不同时，上一场的立绘随换景一起退场（编译期在该 `@bg` 之后自动插入 `@hide`，瞬时无转场）。同一地点续场不清场，需要让角色退场时仍要显式写 `@hide`。上一场的 CG 没有收起、本场从头到尾没写 `@cg` 却开始摆背景或立绘时，CG 随之退出（自动插入 `@cg none`）。

### 环境声和配乐

```text
scene 夜雨
source p0001
@sound rain
@bg room/night
@music music_0123456789abcdef01234567
: 窗上的水痕连成了线。

scene 天明
source p0002
@sound none
@music music_0123456789abcdef01234567
: 雨停了。
```

- 环境声和配乐各自独立，每场各写零次或一次。写在 `source` 之后、第一句文字、字幕或 `@wait` 之前，可以和布景指令交错。声音不占节拍，不需要额外点击。
- `@sound` 可选雨声 `rain`、风声 `wind`、人群 `crowd`、炉火 `fire`、夜虫 `insects`。声音由播放器合成，画面上的雨雪不会自动发声。
- `@music` 用本作曲目清单里的 ID。上例的 ID 仅作示范，需换成已导入的曲目 ID，不能写文件名、路径或网址。没有曲目时可不写配乐。
- 不写某一路或写 `none` 都会停止这一路。相邻两场选同一首曲子时连续播放，如上例只停雨声。换曲时自动淡出、淡入，指令不带时长。回看或读档时按目标场景恢复声音。
- 玩家可一键静音，也可分别开关环境声和配乐。环境声默认关闭，配乐默认开启。

### 推进节奏

- 每一句对白、内心独白、旁白等一次点击。
- 写在一句话前面的指令和这句话同时生效。
- 只有演出、没有文字的段落（比如单独展示一张 CG）用裸 `@wait` 显式等点击；不写就直接接下一句。
- 字幕默认不等点击，加 `wait` 才等；字幕也是句子，带句子 ID。
- 对白、独白、旁白行尾写 `cont`（在句子 ID 前）表示这句播完不停顿、直接接下一句，用于抢话、半句切演出这类衔接。

编译产生按顺序播放的节拍：设置型指令合入随后第一条文本型指令，场景末尾仅有设置型指令时产出自动推进的节拍。字幕、`cont` 和定时等待按各自规则推进，不隐式等待点击。整章内跨场景保留舞台状态以解析省略的造型。

### 解析与诊断

解析接受开头 BOM、CRLF，以及一对外围 Markdown 反引号围栏（无语言或 `nvs`、`text`、`txt`）；保存为无围栏 LF 文本。诊断为 `{code, line, col, message, hint}`，行与列从 1 开始，按原输入定位（列以 UTF-16 码元计，开头 BOM 不计）。

| 诊断码 | 含义 |
| --- | --- |
| `E_FENCE` | 围栏没有成对或位于正文 |
| `E_SCENE` / `E_SOURCE` | 场景头缺失，或原文范围行格式错误 |
| `E_SOURCE_RANGE` | 段落不存在或顺序颠倒 |
| `E_LINE` / `E_COMMAND` / `E_ARGUMENT` | 无效剧本行、指令名或参数 |
| `E_ID` / `E_DUPLICATE_ID` / `E_ID_EXHAUSTED` | ID 格式错误、重复或没有可分配的 ID |
| `E_TAG` | 未登记或不配对的标签，或参数不合法 |
| `E_SPEAKER` / `E_ASSET` | 说话人无法识别，或素材未登记、有歧义、种类不符 |
| `W_SOURCE_COVERAGE` | 场景的原文范围有重叠、断档，或没有覆盖到章末 |
| `W_STAGE` | 指令引用了不在台上的角色，不起作用 |
| `W_ASSET` | 播放时缺少素材，跳过该指令 |
| `W_LINE_LONG` | 文字可能超过一页 |

`E_` 是错误，阻止编译；`W_` 是警告。

素材引用用登记表校验，登记过的未绘制项也合法。别名映射到登记表的正式 ID；歧义别名报错。编译结果包含默认参数和正式素材 ID，保存文本仍保留显式参数和原素材名。

## ID 与命名

- **场景**：8 位小写十六进制，也是文件名。
- **句子**：4 位小写十六进制，写在行尾（如 `#a3f9`），每句文字和每个 `@wait` 都有。手写时可以不写，保存时自动补上。改写已有的行时请保留原 ID：存档和已读记录靠它对应。
- **素材**：用可读的英文名，创建后不改。地点 `place/variant`、角色 `character/costume/expression`、CG `cg-<id>`，全部登记在素材登记表里。说话人 ID 查设定集的角色，不查这张表。

## 自定义样式

样式写在 `styles.css`，可以带动画关键帧，跟着系列、卷、作品的层级走。

- **自定义标记**：在作品设置里登记。打开“逐字”后每个字单独套样式，可以做波浪、跳字等动画。
- **游戏界面**：对话框、名字牌和快捷按钮都可以用 CSS 改。
- **字体**：woff2 文件放在 `assets/fonts/`，用 `@font-face` 引用，随包分发。

## 目录结构

```text
<工程>/
  series.json                系列信息
  bible/  glossary.json  styles.css  assets/        系列共用
  volumes/<卷 ID>/
    volume.json
    bible/  glossary.json  styles.css  assets/      本卷覆盖（可选）
    works/<作品 ID>/
      work.json              作品信息与设置
      bible/  glossary.json  styles.css  assets/    本作覆盖（可选）
      chapters/<章节 ID>/
        chapter.json         标题、场景顺序、段落编号、CG 描述
        <场景 ID>.nvs        场景剧本
  source/                    原文与导入产物（导出时可选）
  project.db                 制作进度、对话和用量记录（不导出）
  candidates/                候选图（不导出）
  attachments/               对话里附上的图片（不导出）
  stories/                   “进入故事”里走过的故事线（不导出）
```

```text
assets/
  asset-registry.json        素材登记表
  characters/<角色>/<造型>/<表情>.webp
  locations/<地点>/<变体>.webp
  cg/<CG>.webp
  style/                     画风参考图；其中 local/ 是原图，不导出
  fonts/                     作品字体（woff2）
  music/<内容哈希>.<扩展名>    本作导入的配乐（wav、mp3、ogg）
```

- **系列共享**：下级有同 ID 的条目时，整条替换上级的；没有就沿用上级。设定集、术语表、样式和素材登记表都按这条规则。
- **素材登记表**：每条记录 ID、类型、文件路径、状态、别名，角色另有身高比例 `stature`。
- **图片**：默认存为有损 WebP（质量 90，保留透明通道），可在设置里改为无损。
- **`work.json`**：`workId` 不变；`version` 每次导出加一；`derivedFrom` 记录来源作品。
- **本作配乐**：只导入你有权使用和分发的本地音频，每首最多 32 MiB。`work.json` 的可选数组 `music` 记录曲目 `id`、标题 `title`、情绪 `mood`、文件内容的 SHA-256 小写十六进制值 `contentId`、扩展名 `extension` 和字节数 `bytes`。文件按内容去重，保存在本作的 `assets/music/`，不记录原文件路径。曲目不从系列或卷继承，也不登记为图片。

工程文件夹可以整个拷走，换一台机器后用书库的“打开工程文件夹”放回书库。

## 作品包

`.novelive` 是 ZIP 文件，目录结构与工程相同，可以导出单部作品、整卷或整个系列；单部或整卷会带上它继承的上级内容。包里只有文本、JSON、WebP、CSS、字体和配乐，没有可执行内容。

- **原文**：默认不包含，导出时可勾选。
- **配乐**：发布时保存该章实际引用的曲目。之后从工程里修改或删除曲目，不会改变已发布章节。导出时只带已发布章节用到的曲目及音频，可离线播放。环境声不占用音频文件。
- **不会导出的内容**：你上传的参考图、画风原图和对话附件，无论是否勾选原文都不会进包。
- **条目顺序与压缩**：第一条是 `mimetype`，不压缩，内容为 `application/vnd.novelive+zip`。`.webp` 和配乐文件不压缩，其余用 DEFLATE。
- **条目名**：UTF-8。含 `..`、空段、盘符、反斜杠、控制字符，以空格或点结尾，使用 Windows 保留设备名，或忽略大小写后重名的包会被拒绝。

### 格式版本

每个 JSON 文件都带 `formatVersion`（当前为 1）。`work.json` 另有 `minReaderVersion`，表示阅读这部作品所需的最低播放器版本。已发布的剧本使用 `@shadow` 或 `{form …}` 旁白时，导出包中这部作品的 `minReaderVersion` 至少为 2；使用 `@sound` 或 `@music`（包括 `none`）时至少为 3。仅导入曲目而未使用新指令不会提高版本要求。版本高于应用支持的范围时，会提示升级应用。未知字段会保留，不报错。

### 更新与再编辑

- **更新**：导入同一 `workId` 的新版本会替换旧版。存档和已读记录按场景和句子 ID 对应，对不上的旧存档保留。
- **卸载**：删除安装内容，保留存档和已读记录。
- **继续编辑**：作品包可以导入为新工程。再导出时是一部新作品，有新的 `workId`。
