"""Explicit Word entry points. Text-only projects do not create a Word workspace."""
import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory



def arguments(parser):
    actions = parser.add_subparsers(dest="word_action", required=True)
    init = actions.add_parser("init", help="从已有 Word 建立独立工作稿")
    init.add_argument("file", type=Path)
    export = actions.add_parser("export", help="由指定文本稿次建立送审 Word 工作区")
    export.add_argument("--chapter", required=True)
    export.add_argument("--version", default="working", help="working、live 或具体稿次 ID")
    export.add_argument("--workspace", required=True, type=Path)
    export.add_argument("--rendered", type=Path, help="该稿次由原项目排版的 .docx")
    candidate = actions.add_parser("candidate", help="把已核对的回稿文字发布为原格式候选")
    candidate.add_argument("--workspace", type=Path, required=True)
    candidate.add_argument("--returned", required=True)
    candidate.add_argument("--parent", required=True)
    candidate.add_argument("--input", type=Path, required=True)
    receive = actions.add_parser("import", help="将导师回传的 Word 登记为新底本")
    receive.add_argument("file", type=Path)
    receive.add_argument("--sent", required=True, help="当时实际发给审阅人的 Word 稿号")
    receive.add_argument("--parent", required=True, help="当前 Word 工作稿号")
    start = actions.add_parser("serve", help="打开 Word 工作台")
    start.add_argument("--no-open", action="store_true")
    actions.add_parser("status", help="列出 Word 稿次和对应文本版本")
    doc = actions.add_parser("document", help="读取指定版本的文本、位置及可编辑范围")
    doc.add_argument("--version")
    batch = actions.add_parser("batch", help="读取批注交接单")
    batch.add_argument("id")
    for action in ["apply", "publish-word"]:
        cmd = actions.add_parser(action, help="登记局部修改清单或整份修订 Word")
        cmd.add_argument("file", type=Path)
        cmd.add_argument("--parent", required=True)
        cmd.add_argument("--batch")
        cmd.add_argument("--resolved", nargs="+")
        cmd.add_argument("--name", default="批注修改稿")


def read_word(file):
    if file.suffix.lower() != ".docx" or file.stat().st_size > 128 * 1024 ** 2:
        raise ValueError("请选择 128 MB 以内的 .docx 文件。")
    return file.read_bytes()


def export_text(app, args):
    from . import workspace as w
    from renderer import pandoc_command
    from project import load_manifest, guess_format

    chapter = args.chapter
    raw = app.store.read_source(chapter)
    live = "live:" + w.digest(raw)
    version = args.version
    if version == "working":
        active = app.store.round_info(chapter)
        version = active["latest"] if active else live
    elif version == "live":
        version = live
    raw = app.store.read_version(chapter, version)
    if args.rendered:
        docx = read_word(args.rendered)
    else:
        config = load_manifest(app.root) or {}
        formats = {item["path"]: item["format"] for item in config.get("documents", [])}
        fmt = formats.get(chapter, guess_format(chapter))
        reader = {"markdown": "markdown", "quarto": "markdown", "latex": "latex"}.get(fmt)
        command = pandoc_command()
        if not reader or not command:
            raise ValueError("请安装 Pandoc 或 Quarto，或通过 --rendered 指定由相同稿次生成的 Word。")
        # Work from the selected snapshot, including its frozen illustrations.
        with TemporaryDirectory() as scratch:
            root = Path(scratch)
            source = root / chapter
            source.parent.mkdir(parents=True, exist_ok=True)
            source.write_bytes(raw)
            assets = app.store.version_assets(chapter, version)
            if assets is None:
                assets = app.renderer.snapshot_assets(raw.decode("utf-8"), chapter)
            for rel, sha in assets.items():
                dest = (root / rel).resolve()
                if not dest.is_relative_to(root.resolve()):
                    raise ValueError("插图路径超出项目。")
                data = (app.data / "resources" / (sha + dest.suffix.lower())).read_bytes()
                if w.digest(data) != sha:
                    raise ValueError("版本插图校验失败：" + rel)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
            target = root / "review.docx"
            result = subprocess.run([*command, "-f", reader, "-t", "docx", "--fail-if-warnings",
                                     "-o", str(target), str(source)], cwd=source.parent, capture_output=True)
            if result.returncode:
                raise ValueError("转换未完成，可使用 --rendered。\n" + result.stderr.decode(errors="replace"))
            docx = target.read_bytes()
    origin = dict(project=str(app.root), reviewData=str(app.data), chapter=chapter, version=version, sha256=w.digest(raw), bytes=raw)
    return w.initialize(args.workspace, docx, Path(chapter).stem + ".docx", origin)


def run(args, application, default_data):
    from . import workspace as w
    if args.word_action == "export":
        app = application(args.root, args.data or default_data(args.root))
        result = export_text(app, args)
    elif args.word_action == "candidate":
        w.configure(args.workspace)
        with w.locked() as state:
            source = state.get("source")
            if not source or Path(source["project"]) != args.root.resolve():
                raise ValueError("此 Word 工作区与所选文本项目没有送审记录。")
            returned = w.get_version(state, args.returned)
            if returned["id"] != state["active"] or returned["id"] == "V001":
                raise ValueError("请核对当前 Word 工作稿后再发布候选。")
            w.archive_bytes(returned)
            chapter = source["chapter"]
            if args.input.suffix.lower() != Path(chapter).suffix.lower():
                raise ValueError("请提供与送审文稿同格式的已核对文本。")
            app = application(args.root, args.data or default_data(args.root))
            if str(app.data) != source["reviewData"]:
                raise ValueError("请使用原送审工作台的审阅数据目录。")
            candidate = args.input.read_bytes()
            if candidate == app.store.read_version(chapter, args.parent):
                raise ValueError("候选与当前父稿相同，没有要发布的文字修改。")
            result = app.store.publish(chapter, args.input, args.parent, start_from_live=True)
    elif args.word_action == "init":
        result = w.initialize(args.root, read_word(args.file), args.file.name)
    else:
        w.configure(args.root)
        if args.word_action == "serve":
            from .server import serve
            return serve(not args.no_open)
        with w.locked() as s:
            if args.word_action == "status":
                result = dict(active=s["active"], base=s["base"], source=s.get("source"),
                              currentWord=str(w.CURRENT), versions=s["versions"], batches=s["batches"])
            elif args.word_action == "document":
                result = w.document(w.get_version(s, args.version or s["active"]))
            elif args.word_action == "batch":
                entry = next((b for b in s["batches"] if b["id"] == args.id), None)
                if not entry:
                    raise ValueError("找不到这个批次。")
                result = w.read_json(w.ROOT / entry["path"])
            elif args.word_action == "import":
                w.active(s, args.parent)
                result = w.import_word(s, read_word(args.file), args.file.name, sent_version=args.sent)
            elif args.word_action == "apply":
                result = w.edit(s, dict(version=args.parent, name=args.name, batch=args.batch,
                                       resolvedIds=args.resolved, edits=w.read_json(args.file)))
            else:
                result = w.import_word(s, read_word(args.file), args.file.name, working=True,
                                       parent=args.parent, batch=args.batch, ids=args.resolved)
    print(json.dumps(result, ensure_ascii=False, indent=2))
