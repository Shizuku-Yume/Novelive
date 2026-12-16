# 原创三章短篇《纸鸢渡》

`short-book.txt` 是为本仓库测试原创的中文短篇（约 1800 字，三章），人物（江小满、苍伯、骆星）与地点（栖风镇、鹰愁岭）均为虚构，不取自任何已有作品，可随仓库分发。真实模型验收（W6）用它做导入原文：TXT 走纯文本导入，`short-book.epub` 走带插图筛选的导入。

## 文件

- `short-book.txt`：原文，每段一行，`第N章 标题` 单独成行。
- `short-book.epub`：同一内容的 EPUB 3，第二章「夜试」内嵌一张 PNG 插图（红鲤纸鸢飞在暮色镇子上空，与正文场景对应），含 EPUB 3 导航文档。
- `build-epub.mjs`：生成脚本。插图是脚本内手写 SVG 经 `sharp` 栅格化的 PNG，不下载任何外部图片。

## 重建 EPUB

在仓库根目录（依赖已随 `packages/creator` 安装：`sharp`、`@zip.js/zip.js`）：

```sh
node tests/fixtures/real-short-book/build-epub.mjs
```

脚本从 `short-book.txt` 重新分章、生成 XHTML 与导航、重绘插图并写出 `short-book.epub`；第二章找不到插图锚点段落（「钻进暮色里」）会直接报错，不会产出错位插图。

## 校验

仓库自身解析器（`packages/creator` 的 `extractEpub` / `parseTxt`）读取结果：EPUB 导航方式为 `nav`，检出 1 卷 3 章（第一章 风起 / 第二章 夜试 / 第三章 纸鸢渡），无 findings；插图位于第二章（`chapter: 1`）段落 6，PNG 字节随 `images` 返回。TXT 按 `numbered` 规则检出 3 章，无 findings。
