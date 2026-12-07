# 用 Word 送审、接回导师修改

如果平时直接在 QMD、Markdown 或 LaTeX 中写作，照常使用现有工作台即可。需要 Word 的项目可让本机写作助手按下面的方式接入。命令中的 `PY` 代表工具虚拟环境里的 Python。

## 从哪里开始

**已有 Word 初稿**。指定一个工作目录和一份现成的 .docx。

```sh
PY review.py --root "/稿件/Word审阅" word init "/来稿/初稿.docx"
PY launch.py --word "/稿件/Word审阅"
```

**从文本稿送审**。选定一篇文稿与稿次，每次新送审使用一个独立 Word 工作目录。首次送审会归档所发的原格式文本及 Word，记录文件名、稿次和校验值。可以把以下命令中的 `working` 换成 `live` 或 `status` 列出的具体版本 ID。

```sh
PY review.py --root "/我的书" word export --chapter "正文/序章.md" --version working --workspace "/送审/序章第一轮"
PY launch.py --word "/送审/序章第一轮"
```

自动导出单篇使用 Pandoc 或 Quarto 自带的 Pandoc。它适合普通段落、标题、简单表格和本地图。带引用处理、跨章图表编号、代码执行、LaTeX 宏或特定排版的项目，请先用原项目工具链从**同一稿次**生成 Word，再在导出命令末尾加 `--rendered "/送审文件/序章.docx"`。工具将原件按字节归档；助手需核对这份文件确由所选稿次生成。原生 Word 工作区不需要 Pandoc。

## 一轮怎么用

1. 在阅读页圈选文字写批注，或点段落进行局部编辑。段落修改可以先暂存，点「生成新版 Word」才会得到下一稿。批量意见可提交给助手。
2. 打开「Word 稿件 → 下载所看 Word」交给导师。每次下载对应当前所看的稿号，包括历史稿。「打开 Word 所在位置」可找到磁盘文件。最新可交付副本是工作目录的 `当前工作稿.docx`。
3. 导师发回文件后，点「导入 Word」，选择「导师发回的 Word，设为新底本」，并选**当时实际发出的稿号**。页面用它与回稿对照。下一次修改直接基于导师回稿，导师对图片、段落、页眉页脚和样式的调整随文件保留。
4. 如果是在 Word 里自己排图、调整格式，导入时选「继续本轮」。这次修改会增加一个稿次，仍能和本轮底本比较。收回旧稿时，较新工作稿仍可从历史版本中查看。
5. 网页适合文字、表格与对象的审阅。批注或修订标记、受保护内容及复杂对象可能只读。需要接受修订、改变环绕或检查准确分页时，用 Word 修改副本，再导入。Word 原生批注与 DraftPair 交接批次各自保存。

`launch.py --word <目录> --remember` 可以显式设为下次双击的项目。用 `launch.py --root <文本项目> --remember` 切回；`launch.py --word <目录> --stop` 停止对应服务。Word 历史和批注保存在该工作目录的 `.draftpair-word/`，备份时请连同这个隐藏目录一起保留。

## 给写作助手

进入工具目录执行。用 `word status` 确认当前 Word 稿次，`word document --version V002` 读取段落 ID、原文和可编辑范围，`word batch B001` 读取带来源稿和定位的交接单。局部修改清单是 JSON 数组，例如：

```json
[{"id":"p2","old":"傍晚开始下雨。","text":"傍晚，雨落了下来。"}]
```

```sh
PY review.py --root "/稿件/Word审阅" word apply edits.json --parent V002 --batch B001
```

部分完成用 `--resolved <批注ID> ...`。助手也可用 `word import <导师回稿.docx> --sent V001 --parent V002` 接收较早送审稿的回复。

修改图片或其他需在 Word 中处理的对象时，从父稿副本开始，完成后用 `word publish-word <修改稿.docx> --parent V002` 登记；同样可以指定批次。发布要求父稿仍是当前版本。

## 把导师的文字改动带回 QMD、Markdown 或 LaTeX

适用于通过 `word export` 建立的工作区。告诉助手：

> 请比较这次实际送出的 Word 和导师回稿，再与我现在的源稿核对。保留引用键、图表标签和后续修改，把采纳的文字发布为候选稿；同一处有不同改法时列给我决定。

1. `word status` 的 `source` 记录送审时的文本项目、篇名和稿号。初次发出的 Word 是 V001；导师回稿的 `sentVersion` 是实际送出的 Word 稿号。使用两份 Word 及工作区中 `.draftpair-word/source.<原扩展名>` 核对改动。
2. 在文本项目确认**当前父稿**，从它另存一份原格式文件并局部修改。遇到两边都改了同一句，保留两种措辞请作者决定。Word 的版式和图片调整保留在 Word 版本中；论文源里的格式、引用或插图改动需另行核对。
3. 执行下面的命令，`--returned` 指已核对的当前 Word 版本，`--parent` 为文本工作台的当前版本 ID。尚无修订轮时，用 `live:<当前源文件的 SHA-256>`。原项目使用自定义审阅数据目录时，导出和发布都要在 `word` 前加同一个 `--data`。

```sh
PY review.py --root "/我的书" word candidate --workspace "/送审/序章第一轮" --returned V002 --parent "<文本父稿ID>" --input "/临时工作/核对稿.md"
```

候选会出现在原文本工作台的对照页。回稿导入、Word 下载和候选发布都不会写回正式文本。作者确认后，沿用原有的按篇合并流程。
