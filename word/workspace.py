"""在本目录内保存 Word 快照、批注和交接记录。"""
from __future__ import annotations

from file_lock import file_lock
import hashlib
import json
import os
import re
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime
from functools import lru_cache
from pathlib import Path

from . import word_engine

def configure(root):
    global ROOT, RECORDS, VERSIONS, HANDOFFS, INDEX, PENDING, CURRENT
    ROOT = root.resolve()
    RECORDS = ROOT / ".draftpair-word"
    VERSIONS = RECORDS / "versions"
    HANDOFFS = RECORDS / "batches"
    INDEX = RECORDS / "state.json"
    PENDING = RECORDS / "pending.json"
    CURRENT = ROOT / "当前工作稿.docx"


class Conflict(ValueError):
    pass


def now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".写入-", delete=False) as temp:
        name = temp.name
        try:
            temp.write(data)
            temp.flush()
            os.fsync(temp.fileno())
        except BaseException:
            Path(name).unlink(missing_ok=True)
            raise
    try:
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def json_bytes(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode()


def read_json(path):
    return json.loads(path.read_bytes())


def get_version(s, vid):
    for version in s["versions"]:
        if version["id"] == vid:
            return version
    raise ValueError("找不到指定的 Word 版本。")


def archive_path(version):
    return VERSIONS / version["filename"]


def archive_bytes(version):
    data = archive_path(version).read_bytes()
    if digest(data) != version["sha256"]:
        raise Conflict("这份历史 Word 在工具外被改动过。请从备份恢复历史原件，另行导入修改版。")
    return data


@lru_cache(maxsize=5)
def _inspect(path, sha, stamp):
    data = path.read_bytes()
    if digest(data) != sha:
        raise Conflict("历史 Word 的内容与登记时不同。请检查该文件。")
    return word_engine.inspect_doc(data)


def document(version):
    path = archive_path(version)
    return _inspect(path, version["sha256"], path.stat().st_mtime_ns)


def blocks(version):
    return {b["id"]: b for b in document(version)["blocks"]}


def recover():
    if PENDING.exists():
        pending = read_json(PENDING)
        state = pending["state"]
        version = get_version(state, state["active"])
        current_hash = digest(CURRENT.read_bytes()) if CURRENT.exists() else None
        if current_hash not in (None, pending["before"], version["sha256"]):
            # Word 在上次写入中断后另行保存过，先逐字节留下副本。
            copy = RECORDS / "中断时保留的Word" / (current_hash + ".docx")
            atomic(copy, CURRENT.read_bytes())
        if current_hash != version["sha256"]:
            atomic(CURRENT, archive_bytes(version))
        atomic(INDEX, json_bytes(state))
        PENDING.unlink()


def initialize(root, data, name, source=None):
    configure(root)
    word_engine.inspect_doc(data)
    with file_lock(RECORDS / "write.lock"):
        recover()
        if INDEX.exists() or CURRENT.exists() or any(VERSIONS.glob("*.docx")):
            raise Conflict("此目录已有 Word 工作稿。请打开已有项目，或指定新的工作目录。")
        atomic(RECORDS / ".gitignore", b"*\n")
        state = dict(revision=0, active="", base="", versions=[], annotations=[], batches=[],
                     stagedEdits={}, workspaceId=uuid.uuid4().hex, currentFilename=CURRENT.name)
        if source:
            suffix = Path(source["chapter"]).suffix
            atomic(RECORDS / ("source" + suffix), source["bytes"])
            state["source"] = {k: v for k, v in source.items() if k != "bytes"}
        return new_version(state, data, Path(name).stem, "initial", source=name)


@contextmanager
def locked():
    if not RECORDS.is_dir():
        raise ValueError("请先使用 word init 或 word export 建立 Word 工作区。")
    with file_lock(RECORDS / "write.lock"):
        recover()
        if not INDEX.is_file():
            raise ValueError("Word 工作区尚未初始化。")
        s = read_json(INDEX)
        s.setdefault("stagedEdits", {})
        for batch in s["batches"]:
            batch["handoff"] = handoff_text(batch["id"], batch["version"], batch["path"])
        yield s


def save(s):
    s["revision"] += 1
    atomic(INDEX, json_bytes(s))


def expect(s, revision, parent=None):
    if type(revision) is not int or revision != s["revision"]:
        raise Conflict("工作台已有新记录。请刷新后核对当前版本，再保存这次操作。")
    if parent is not None and parent != s["active"]:
        raise Conflict("当前工作稿已切换，请在最新版本上继续。历史稿仍可查看。")


def label(value, fallback):
    name = re.sub(r'[\x00-\x1f\x7f/\\:*?"<>|]', " ", str(value or "")).strip(" .")
    return name[:60] or fallback


def new_version(s, data, name, kind, source=None, batch=None, sent_version=None):
    previous = get_version(s, s["active"]) if s["active"] else None
    sha = digest(data)
    current_data = CURRENT.read_bytes() if CURRENT.exists() else None
    current_hash = digest(current_data) if current_data is not None else None
    expected = previous["sha256"] if previous else None
    lock_names = {"~$" + CURRENT.name, "~$" + CURRENT.name[1:], "~$" + CURRENT.name[2:]}
    if current_hash != sha and any((ROOT / n).exists() for n in lock_names):
        raise Conflict("Word 正打开根目录的「当前工作稿」。请在 Word 中保存、关闭该文档后重试。")
    if current_hash not in (None, expected, sha):
        if kind != "import" or previous is None:
            raise Conflict("根目录的「当前工作稿」已在 Word 中另存修改。请先在 Word 保存并关闭，再用「导入 Word」选择这份文件，按排版工作稿接回。")
        # 用户选了新底本，同时留存前一轮还没来得及登记的本机排版稿。
        word_engine.inspect_doc(current_data)
        vid = f"V{len(s['versions'])+1:03d}"
        title = "接收回稿前的手工修改"
        preserved = dict(id=vid, name=title, filename=f"{vid} {title}.docx", time=now(), kind="word",
                         parent=previous["id"], base=previous["base"], sha256=current_hash,
                         source=CURRENT.name, batch=None)
        atomic(archive_path(preserved), current_data)
        s["versions"].append(preserved)
        s["active"] = vid
    number = len(s["versions"]) + 1
    vid = f"V{number:03d}"
    title = label(name, "工作稿")
    filename = f"{vid} {title}.docx"
    base = vid if kind in ("initial", "import", "adopt") else s["base"]
    v = dict(id=vid, name=title, filename=filename, time=now(), kind=kind,
             parent=s["active"] or None, base=base, sha256=sha, source=source, batch=batch)
    if sent_version:
        v["sentVersion"] = sent_version
    atomic(archive_path(v), data)
    s["active"], s["base"] = vid, base
    s["versions"].append(v)
    s["revision"] += 1
    atomic(PENDING, json_bytes(dict(before=current_hash, state=s)))
    recover()
    return v


def active(s, parent):
    if not isinstance(parent, str) or parent != s["active"]:
        raise Conflict("当前工作稿已切换。请先核对新版，旧批次不会自动套用到新底本。")
    return get_version(s, parent)


def note_segments(note):
    if "segments" in note:
        return note["segments"]
    return [{k: note.get(k) for k in ("block", "start", "end", "quote")}]


def checked_segments(note, source_blocks):
    segments = note_segments(note)
    if not isinstance(segments, list) or not segments or len(segments) > len(source_blocks):
        raise ValueError("选区需要包含至少一个有效的来源段落。")
    order = {key: i for i, key in enumerate(source_blocks)}
    previous = -1
    clean = []
    for part in segments:
        if not isinstance(part, dict) or not isinstance(part.get("block"), str):
            raise ValueError("批注来源段落无效。")
        key = part["block"]
        index = order.get(key, -1)
        if index <= previous:
            raise Conflict("选区中的段落无效、重复或顺序已变化，请在原稿中重新选择。")
        previous = index
        text = source_blocks[key]["text"]
        start, end, quote = (part.get(k) for k in ("start", "end", "quote"))
        if not (type(start) is int and type(end) is int and 0 <= start <= end <= len(text)
                and text[start:end] == quote):
            raise Conflict("选区与来源 Word 的原句不一致，请重选文字。")
        clean.append(dict(block=key, start=start, end=end, quote=quote))
    if (any(note.get(k) != clean[0][k] for k in ("block", "start", "end"))
            or note.get("quote") != "\n\n".join(p["quote"] for p in clean)):
        raise Conflict("跨段选文与所选各段不一致，请重新选择。")
    return clean


def note(s, payload):
    version = active(s, payload.get("version"))
    source = get_version(s, payload.get("sourceVersion", version["id"]))
    if payload.get("sourceSha256", source["sha256"]) != source["sha256"]:
        raise Conflict("来源稿件与选文时的记录不同，请重新选择。")
    segments = checked_segments(payload, blocks(source))
    kind, status = payload.get("type"), payload.get("status")
    quote, message = payload.get("quote"), payload.get("note")
    if kind not in ("comment", "replace") or status not in ("draft", "ready"):
        raise ValueError("批注类型或保存状态无效。")
    if not isinstance(message, str) or len(message) > 100000:
        raise ValueError("请检查批注内容及长度。")
    if re.search(r"[\ud800-\udfff]", message):
        raise ValueError("批注中含有未完整编码的字符，请重新输入该处文字。")
    if kind == "comment" and status == "ready" and not message.strip():
        raise ValueError("请先写下修改意见。")
    if kind == "replace" and not any(p["quote"] for p in segments):
        raise ValueError("逐字替换需要选中原文。")
    chapter = payload.get("chapter", "")
    if not isinstance(chapter, str) or len(chapter) > 500 or re.search(r"[\ud800-\udfff]", chapter):
        raise ValueError("章节标题无效。")
    existing = None
    if payload.get("id"):
        existing = next((a for a in s["annotations"] if a["id"] == payload["id"]), None)
        if not existing or existing["version"] != version["id"] or existing["status"] not in ("ready", "draft"):
            raise Conflict("这条批注已提交或不属于当前版本。")
        if existing.get("sourceVersion", existing["version"]) != source["id"]:
            raise Conflict("编辑现有批注时应保留原选文的来源稿。")
        chapter = existing.get("chapter", "") or chapter
    if chapter and kind != "comment":
        raise ValueError("整章意见请作为文字批注提交。")
    if existing is None:
        existing = dict(id="N" + uuid.uuid4().hex[:12], time=now(), batch=None)
        s["annotations"].append(existing)
    first = segments[0]
    existing.update(version=version["id"], sourceVersion=source["id"], sourceSha256=source["sha256"],
                    segments=segments, block=first["block"], quote=quote, start=first["start"], end=first["end"],
                    note=message, type=kind, status=status)
    if chapter:
        existing["chapter"] = chapter
    save(s)
    return existing["id"]


def delete_note(s, nid):
    for a in s["annotations"]:
        if a["id"] == nid and a["status"] in ("draft", "ready") and a["version"] == s["active"]:
            s["annotations"].remove(a)
            save(s)
            return
    raise Conflict("这条批注已提交或不属于当前工作稿。")


def select_notes(s, ids, version, allowed):
    if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids) or len(ids) != len(set(ids)):
        raise ValueError("批注清单无效。")
    selected = {a["id"]: a for a in s["annotations"] if a["version"] == version and a["status"] in allowed}
    if any(i not in selected for i in ids):
        raise Conflict("有批注已处理或不属于指定版本。")
    return [selected[i] for i in ids]


def handoff_text(bid, parent, relative):
    return (f"请处理 DraftPair Word 工作区的批注批次 {bid}，父稿 {parent}。"
            f"打开「{ROOT}」里的「{relative}」，按 DraftPair 的 docs/word.md 在父稿上修改，"
            "每条批注的 sourceVersion 标明选文来源。若引自旧稿，请先在指定父稿定位并复核，"
            "保留父稿中导师已经修改的文字和版式，再将修改后的 Word 登记回工具。")


def submit(s, parent, ids):
    v = active(s, parent)
    notes = select_notes(s, ids, parent, ("ready",))
    if not notes:
        raise ValueError("请先保存至少一条批注。")
    bid = f"B{len(s['batches'])+1:03d}"
    filename = f"{bid}-{parent}-修改意见.json"
    path = HANDOFFS / filename
    detailed = []
    sources = {}
    for n in notes:
        sid = n.get("sourceVersion", parent)
        if sid not in sources:
            source = get_version(s, sid)
            sources[sid] = source, blocks(source)
        source, bmap = sources[sid]
        if n.get("sourceSha256", source["sha256"]) != source["sha256"]:
            raise Conflict("批注的来源 Word 与保存选文时的版本不一致。")
        parts = []
        for part in checked_segments(n, bmap):
            block = bmap[part["block"]]
            parts.append(dict(part, paragraph=block["text"], location=block.get("label"),
                              kind=block.get("kind"), editable=block["editable"],
                              images=block.get("images", [])))
        first = parts[0]
        detailed.append(dict(n, sourceVersion=sid, sourceSha256=source["sha256"],
                             sourceWord=str(archive_path(source).relative_to(ROOT)), segments=parts,
                             paragraph=first["paragraph"], location=first["location"], editable=first["editable"],
                             requiresManualAlignment=(sid != parent or len(parts) > 1)))
    envelope = dict(batch=bid, version=parent, sha256=v["sha256"], base=v["base"],
                    word=str(archive_path(v).relative_to(ROOT)), annotations=detailed)
    atomic(path, json_bytes(envelope))
    relative = str(path.relative_to(ROOT))
    prompt = handoff_text(bid, parent, relative)
    s["batches"].append(dict(id=bid, version=parent, time=now(), ids=ids, path=relative, handoff=prompt))
    for a in notes:
        a.update(status="submitted", batch=bid)
    save(s)
    return prompt


def mark_resolved(s, parent, ids, batch):
    if not (ids or batch):
        return
    note_version = parent
    if batch:
        b = next((b for b in s["batches"] if b["id"] == batch), None)
        if not b:
            raise Conflict("找不到指定的交接批次。")
        note_version = b["version"]
        if note_version != parent:
            if ids is None or get_version(s, note_version)["base"] != get_version(s, parent)["base"]:
                raise Conflict("批次属于早先的稿件。同一轮续改时，请在当前父稿上复核旧意见，并用 --resolved 明确列出本次完成项。导师新底本需重新批注。")
        if ids is None:
            ids = [a["id"] for a in s["annotations"] if a["batch"] == batch and a["status"] == "submitted"]
        if not isinstance(ids, list) or any(i not in b["ids"] for i in ids):
            raise ValueError("处理清单含有批次外的意见。")
    for a in select_notes(s, ids, note_version, ("submitted",) if batch else ("ready", "submitted")):
        a["status"] = "resolved"


def stage(s, vid, edits):
    version = get_version(s, vid)
    if not isinstance(edits, list) or not all(isinstance(e, dict) for e in edits):
        raise ValueError("暂存段落清单无效。")
    if vid != s["active"] and any(e not in s["stagedEdits"].get(vid, []) for e in edits):
        raise Conflict("历史稿的暂存可回看或撤销。请在当前工作稿上另行修改。")
    model = blocks(version)
    clean = []
    seen = set()
    for e in edits:
        key = e.get("id")
        b = model.get(key)
        if not b or key in seen or not b["editable"] or e.get("old") != b["text"]:
            raise Conflict("暂存的选段与这份 Word 不一致，请重新打开段落。")
        seen.add(key)
        new = e.get("text")
        if not isinstance(new, str) or len(new) > 500000:
            raise ValueError("暂存文字的长度或格式无效。")
        if b["text"] != new:
            clean.append(dict(id=key, old=b["text"], text=new))
    if clean:
        s["stagedEdits"][vid] = clean
    else:
        s["stagedEdits"].pop(vid, None)
    save(s)


def edit(s, payload):
    v = active(s, payload.get("version"))
    edits = payload.get("edits")
    if not isinstance(edits, list) or not edits or not all(isinstance(e, dict) for e in edits):
        raise ValueError("没有可以生成 Word 的段落改动。")
    if payload.get("resolvedIds") and not payload.get("batch"):
        for n in select_notes(s, payload["resolvedIds"], v["id"], ("ready", "submitted")):
            if n["type"] == "replace" and (n.get("sourceVersion", v["id"]) != v["id"] or len(note_segments(n)) != 1):
                raise Conflict("跨段或引自其他稿件的替换需要提交交接单，由 Codex 对照当前父稿处理。")
    original = archive_bytes(v)
    data = word_engine.apply_edits(original, edits)
    if data == original:
        raise ValueError("文字与当前工作稿相同。")
    remaining = [e for e in s["stagedEdits"].get(v["id"], []) if e not in edits]
    if remaining:
        s["stagedEdits"][v["id"]] = remaining
    else:
        s["stagedEdits"].pop(v["id"], None)
    mark_resolved(s, v["id"], payload.get("resolvedIds"), payload.get("batch"))
    return new_version(s, data, payload.get("name") or "文字修改稿", "edit", batch=payload.get("batch"))


def import_word(s, data, filename, working=False, parent=None, batch=None, ids=None, sent_version=None):
    if not filename or not filename.lower().endswith(".docx"):
        raise ValueError("请选择 .docx 格式的 Word 文档。")
    if not working:
        get_version(s, sent_version or s["active"])
        sent_version = sent_version or s["active"]
    if working:
        current = active(s, parent)
        if batch:
            # An unchanged quotation source is never the deliverable of a review on a later parent.
            incoming = digest(data)
            if incoming != current["sha256"]:
                for n in s["annotations"]:
                    if n.get("batch") == batch:
                        source = get_version(s, n.get("sourceVersion", n["version"]))
                        if source["id"] != parent and incoming == source["sha256"]:
                            raise Conflict("要登记的文件正是批注引用的旧稿。请在指定父稿的副本上修改，再登记本批次的 Word。")
    word_engine.inspect_doc(data)
    if working:
        mark_resolved(s, parent, ids, batch)
    source = Path(filename).name
    return new_version(s, data, Path(source).stem, "word" if working else "import",
                       source=source, batch=batch, sent_version=sent_version)


def adopt(s, parent):
    v = active(s, parent)
    if parent == s["base"]:
        raise ValueError("当前版本已经是本轮底本。")
    return new_version(s, archive_bytes(v), v["name"] + "（新一轮）", "adopt")
