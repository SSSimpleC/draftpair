"""Read a Word review model and patch only selected paragraphs in the original OPC package."""
from __future__ import annotations

import bisect
import difflib
import hashlib
import io
import posixpath
import re
import zipfile
from collections import defaultdict
from urllib.parse import unquote, urlsplit
from xml.dom import Node, minidom
from xml.parsers import expat

WORD_NS = {
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
}
REL_NS = {
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
}
MAIN = "word/document.xml"
XML = "http://www.w3.org/XML/1998/namespace"
MIB = 1024 * 1024
RANGES = {
    "commentRange": "Word 批注",
    "perm": "编辑权限范围",
    "moveFromRange": "移动修订",
    "moveToRange": "移动修订",
    "customXmlInsRange": "修订范围",
    "customXmlDelRange": "修订范围",
    "customXmlMoveFromRange": "修订范围",
    "customXmlMoveToRange": "修订范围",
}
GRAPHICS = {"drawing", "pict", "object", "AlternateContent"}
REVISION = {"ins", "del", "moveFrom", "moveTo", "rPrChange", "pPrChange",
            "tblPrChange", "cellIns", "cellDel", "cellMerge"}


def _elements(node):
    return (n for n in node.childNodes if n.nodeType == Node.ELEMENT_NODE)


def _child(node, ns, name):
    if node is None:
        return None
    return next((c for c in _elements(node) if c.namespaceURI == ns and c.localName == name), None)


def _att(node, ns, name):
    return node.getAttributeNS(ns, name) if node is not None else ""


def _value(node, ns, name):
    return _att(_child(node, ns, name), ns, "val")


def _characters(node):
    return "".join(n.data for n in node.childNodes if n.nodeType in (Node.TEXT_NODE, Node.CDATA_SECTION_NODE))


def _set_text(node, text):
    if _characters(node) == text:
        return
    for child in list(node.childNodes):
        node.removeChild(child)
    node.appendChild(node.ownerDocument.createTextNode(text))
    if text.startswith(" ") or text.endswith(" "):
        node.setAttributeNS(XML, "xml:space", "preserve")


def _package(data):
    try:
        z = zipfile.ZipFile(io.BytesIO(data) if isinstance(data, (bytes, bytearray)) else data)
    except (zipfile.BadZipFile, OSError) as e:
        raise ValueError("请导入可正常打开的 .docx 文档。加密文档需先在 Word 中另存。") from e
    infos = z.infolist()
    if (len(infos) > 8000 or sum(i.file_size for i in infos) > 512 * MIB
            or any(i.file_size > 256 * MIB or i.flag_bits & 1 for i in infos)):
        z.close()
        raise ValueError("文档过大或已加密，无法载入。")
    names = [i.filename for i in infos]
    if len(set(names)) != len(names) or MAIN not in names or "[Content_Types].xml" not in names:
        z.close()
        raise ValueError("文件缺少有效的 Word 文档结构。")
    return z


def _decode_xml(raw):
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"<\x00"):
        return "utf-16-le", raw.decode("utf-16-le")
    if raw.startswith(b"\xfe\xff") or raw.startswith(b"\x00<"):
        return "utf-16-be", raw.decode("utf-16-be")
    return "utf-8", raw.decode("utf-8")


def _xml(z, part):
    if z.getinfo(part).file_size > 32 * MIB:
        raise ValueError("单个文档 XML 部件过大。")
    raw = z.read(part)
    try:
        _, source = _decode_xml(raw)
        if "<!DOCTYPE" in source or "<!ENTITY" in source:
            raise ValueError("文档含有不受支持的 XML 实体声明。")
        return minidom.parseString(raw)
    except (UnicodeError, expat.ExpatError, LookupError) as e:
        raise ValueError("无法解析 Word 文档的 XML。") from e


def _relationships(z):
    name = "word/_rels/document.xml.rels"
    if name not in z.NameToInfo:
        return {}
    root = _xml(z, name)
    rels = {}
    for rel in _elements(root.documentElement):
        if rel.getAttribute("TargetMode").lower() == "external":
            continue
        target = unquote(rel.getAttribute("Target"))
        url = urlsplit(target)
        if url.scheme or url.netloc or "\\" in target:
            continue
        part = posixpath.normpath(target.lstrip("/") if target.startswith("/")
                                  else posixpath.join("word", target))
        if part in z.NameToInfo and not part.startswith("../"):
            rels[rel.getAttribute("Id")] = (rel.getAttribute("Type").rsplit("/", 1)[-1], part)
    return rels


def _image_mime(header):
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith((b"GIF89a", b"GIF87a")):
        return "image/gif"
    if header.startswith(b"RIFF") and header[8:12] == b"WEBP":
        return "image/webp"
    return ""


def _image_size(data, mime):
    """Intrinsic image size for reserving layout before the preview loads."""
    if mime == "image/png" and len(data) >= 24 and data[12:16] == b"IHDR":
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if mime == "image/gif" and len(data) >= 10:
        return int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little")
    if mime == "image/webp" and len(data) >= 30:
        kind = data[12:16]
        if kind == b"VP8X":
            return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        if kind == b"VP8L" and data[20] == 0x2f:
            bits = int.from_bytes(data[21:25], "little")
            return 1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)
        if kind == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
            return int.from_bytes(data[26:28], "little") & 0x3fff, int.from_bytes(data[28:30], "little") & 0x3fff
    if mime == "image/jpeg":
        pos = 2
        while pos + 9 <= len(data) and data[pos] == 0xff:
            marker = data[pos + 1]
            if marker == 0xff:
                pos += 1
                continue
            length = int.from_bytes(data[pos + 2:pos + 4], "big")
            if length < 2 or marker in (0xda, 0xd9):
                break
            if 0xc0 <= marker <= 0xcf and marker not in (0xc4, 0xc8, 0xcc):
                return int.from_bytes(data[pos + 7:pos + 9], "big"), int.from_bytes(data[pos + 5:pos + 7], "big")
            pos += 2 + length
    return 0, 0


def read_image(data, part):
    with _package(data) as z:
        if (("image", part) not in _relationships(z).values()
                or z.getinfo(part).file_size > 48 * MIB):
            raise ValueError("找不到可预览的内嵌图片。")
        raw = z.read(part)
        mime = _image_mime(raw[:16])
        if not mime:
            raise ValueError("该图片格式请在 Word 中查看。")
        return mime, raw


def _style_map(z, part, ns):
    if not part:
        return {}
    doc = _xml(z, part)
    styles = {}
    for s in doc.getElementsByTagNameNS(ns, "style"):
        style_id = _att(s, ns, "styleId")
        name = _value(s, ns, "name") or style_id
        level = _value(_child(s, ns, "pPr"), ns, "outlineLvl")
        if not level.isdigit():
            m = re.search(r"(?:heading|标题)\s*([1-9])", name, re.I)
            level = str(int(m.group(1)) - 1) if m else ""
        styles[style_id] = (name, int(level) + 1 if level.isdigit() and int(level) < 9 else 0,
                            _value(s, ns, "basedOn"))
    return styles


def _math_text(n):
    """Linearize common OMML equation structures for the read-only HTML preview."""
    k = n.localName
    if k == "t":
        return _characters(n)
    if k.endswith("Pr") or k in {"ctrlPr", "argPr"}:
        return ""
    def sub(name):
        component = _child(n, n.namespaceURI, name)
        return _math_text(component) if component else ""
    if k == "f":
        return "(" + sub("num") + ")/(" + sub("den") + ")"
    if k in {"sSup", "sSub", "sSubSup"}:
        base = sub("e")
        low, high = sub("sub"), sub("sup")
        return base + ("_(" + low + ")" if low else "") + ("^(" + high + ")" if high else "")
    if k == "rad":
        degree = sub("deg")
        return ("根[" + degree + "]" if degree else "√") + "(" + sub("e") + ")"
    return "".join(_math_text(c) for c in _elements(n))


def _word_text(node, ns):
    parts = []
    def visit(n):
        k = n.localName
        if n.namespaceURI == ns:
            # Formatting properties can contain lookalike tags, e.g. w:pPr/w:tabs/w:tab.
            if k in {"del", "moveFrom", "pPr", "rPr", "tblPr", "trPr", "tcPr", "sectPr", "sdtPr"}:
                return
            if k in {"pict", "drawing", "object"}:
                for box in n.getElementsByTagNameNS(ns, "txbxContent"):
                    lines = [_word_text(p, ns) for p in _elements(box)
                             if p.namespaceURI == ns and p.localName == "p"]
                    content = "\n".join(line for line in lines if line)
                    if content:
                        if parts and not parts[-1].endswith("\n"):
                            parts.append("\n")
                        parts.append(content)
                return
            if k == "t":
                parts.append(_characters(n))
                return
            if k in {"footnoteReference", "endnoteReference"}:
                label = "脚注" if k == "footnoteReference" else "尾注"
                parts.append("〔" + label + "〕")
                return
            if k in {"tab", "ptab", "br", "cr", "noBreakHyphen", "softHyphen"}:
                parts.append({"tab":"\t", "ptab":"\t", "br":"\n", "cr":"\n",
                              "noBreakHyphen":"‑", "softHyphen":"\u00ad"}[k])
                return
        if k == "AlternateContent":
            branch = next(_elements(n), None)
            if branch:
                visit(branch)
            return
        if n.namespaceURI in {"http://schemas.openxmlformats.org/officeDocument/2006/math",
                              "http://purl.oclc.org/ooxml/officeDocument/math"}:
            parts.append(_math_text(n))
            return
        for c in _elements(n):
            visit(c)
    visit(node)
    return "".join(parts)


def _comments(z, part, ns):
    if not part:
        return {}
    root = _xml(z, part)
    result = {}
    for c in root.getElementsByTagNameNS(ns, "comment"):
        value = _att(c, ns, "id")
        result[value] = {"id": value, "author": _att(c, ns, "author"),
                         "text": "\n".join(_word_text(p, ns) for p in c.getElementsByTagNameNS(ns, "p"))}
    return result


def _walk_structure(body, ns):
    """Collect story paragraphs, including ranges whose start and end occur in different paragraphs."""
    paragraphs = []
    reasons = defaultdict(set)
    comment_ids = defaultdict(set)
    tables = {}
    locations = {}
    ranges = set()
    fields = 0

    def visit(node, para=None, table=None):
        nonlocal fields
        k = node.localName
        if node.namespaceURI == ns:
            if k == "p":
                if para is not None:
                    return
                para = node
                paragraphs.append(para)
                if table:
                    locations[para] = table.copy()
                for typ, rid in ranges:
                    reasons[para].add(RANGES[typ])
                    if typ == "commentRange":
                        comment_ids[para].add(rid)
                if fields:
                    reasons[para].add("Word 域")
            elif k == "tbl":
                tables[node] = len(tables) + 1
                table = {"index": tables[node], "row": 0, "cell": 0}
            elif table and k == "tr":
                table["row"] += 1
                table["cell"] = 0
            elif table and k == "tc":
                table["cell"] += 1
                props = _child(node, ns, "tcPr")
                width = _value(props, ns, "gridSpan")
                table["colSpan"] = max(1, int(width)) if width.isdigit() else 1
                merge = _child(props, ns, "vMerge")
                table["vMerge"] = (_att(merge, ns, "val") or "continue") if merge else ""
            if k == "fldChar":
                kind = _att(node, ns, "fldCharType")
                if para is not None:
                    reasons[para].add("Word 域")
                fields = max(0, fields + (kind == "begin") - (kind == "end"))
            elif k == "commentReference" and para is not None:
                comment_ids[para].add(_att(node, ns, "id"))
                reasons[para].add("Word 批注")
            elif k.endswith(("Start", "End")):
                start = k.endswith("Start")
                typ = k[:-5] if start else k[:-3]
                if typ in RANGES:
                    rid = _att(node, ns, "id")
                    pair = (typ, rid)
                    if para is not None:
                        reasons[para].add(RANGES[typ])
                        if typ == "commentRange":
                            comment_ids[para].add(rid)
                    if start:
                        ranges.add(pair)
                    else:
                        ranges.discard(pair)
        if k in GRAPHICS or k in {"del", "moveFrom"}:
            return
        if k in ("sdtPr", "pPr", "rPr", "tblPr", "tcPr", "trPr"):
            return
        for c in _elements(node):
            visit(c, para, table)
    visit(body)
    return paragraphs, reasons, comment_ids, locations, len(tables)


def _inspect_runs(p, ns):
    """Only direct text runs have unambiguous round-trip text offsets."""
    reasons = set()
    runs = []
    for child in _elements(p):
        k = child.localName
        if child.namespaceURI == ns and k == "pPr":
            if any(c.localName in REVISION or c.localName == "sectPr" for c in child.getElementsByTagName("*")):
                reasons.add("分节设置或格式修订")
        elif child.namespaceURI == ns and k == "proofErr":
            continue
        elif child.namespaceURI == ns and k == "r":
            runs.append(child)
            for part in _elements(child):
                tag = part.localName
                if part.namespaceURI == ns and tag in {"rPr", "t"}:
                    if tag == "rPr" and part.getElementsByTagNameNS(ns, "rPrChange"):
                        reasons.add("格式修订")
                else:
                    reasons.add(_object_reason(tag))
        else:
            reasons.add(_object_reason(k))
    if p.parentNode.namespaceURI != ns or p.parentNode.localName not in {"body", "tc"}:
        reasons.add("内容控件或修订")
    anc = p.parentNode
    while anc and anc.nodeType == Node.ELEMENT_NODE:
        if anc.namespaceURI == ns and anc.localName in {"ins", "del", "moveFrom", "moveTo", "sdt", "customXml"}:
            reasons.add("内容控件或修订")
        if anc.namespaceURI == ns and anc.localName in {"tr", "tc", "tbl"}:
            props = _child(anc, ns, anc.localName + "Pr")
            if props and any(x.localName in REVISION for x in props.getElementsByTagName("*")):
                reasons.add("表格修订")
        anc = anc.parentNode
    return reasons, runs


def _object_reason(k):
    if k in GRAPHICS:
        return "图片或绘图"
    if k in REVISION:
        return "Word 修订"
    if k.startswith("comment"):
        return "Word 批注"
    if k.startswith("bookmark"):
        return "书签"
    if k in {"fldSimple", "fldChar", "instrText"}:
        return "Word 域"
    return {"footnoteReference":"脚注", "endnoteReference":"尾注", "oMath":"公式", "oMathPara":"公式",
            "hyperlink":"超链接", "sdt":"内容控件", "tab":"制表符", "br":"换行或分页符",
            "cr":"换行或分页符", "lastRenderedPageBreak":"Word 分页标记"}.get(k, "Word 特殊排版")


def _format_hash(p, ns):
    """Track paragraph/font formatting boundaries and the original geometry of objects."""
    prop = _child(p, ns, "pPr")
    pieces = [prop.toxml() if prop is not None else ""]
    spans = []
    for child in _elements(p):
        if child.namespaceURI == ns and child.localName == "r":
            props = _child(child, ns, "rPr")
            style = props.toxml() if props else ""
            length = 0
            for el in _elements(child):
                if el.localName == "t":
                    length += len(_characters(el))
                elif el.localName != "rPr":
                    pieces.append(el.toxml())
            if spans and style == spans[-1][0]:
                spans[-1][1] += length
            else:
                spans.append([style, length])
        elif child.localName not in {"pPr", "proofErr"}:
            pieces.append(child.toxml())
    pieces.extend(f"{length}/{style}" for style, length in spans)
    return hashlib.sha256("\x00".join(pieces).encode()).hexdigest()


def _image_refs(p, rels, z, fingerprints):
    images = []
    seen = set()
    alt = ""
    for node in p.getElementsByTagName("*"):
        if node.localName == "docPr":
            alt = node.getAttribute("descr") or node.getAttribute("title") or node.getAttribute("name")
        if node.localName not in {"blip", "imagedata"}:
            continue
        rid = next((v for ns in REL_NS for key in ("embed", "id")
                    if (v := _att(node, ns, key))), "")
        typ, part = rels.get(rid, ("", ""))
        if typ != "image" or part in seen:
            continue
        seen.add(part)
        if part not in fingerprints:
            if z.getinfo(part).file_size > 48 * MIB:
                fingerprints[part] = ""
            else:
                with z.open(part) as stream:
                    header = stream.read(65536)
                    mime = _image_mime(header)
                    if mime:
                        digest = hashlib.sha256(header)
                        for chunk in iter(lambda: stream.read(MIB), b""):
                            digest.update(chunk)
                        width, height = _image_size(header, mime)
                        fingerprints[part] = dict(sha256=digest.hexdigest(), width=width, height=height)
                    else:
                        fingerprints[part] = ""
        if fingerprints[part]:
            images.append({"part":part, "alt":alt or "Word 插图", **fingerprints[part]})
    return images


def _notes(z, by_type, ns):
    notes = {}
    for typ in ("footnote", "endnote"):
        part = by_type.get(typ + "s")
        if part:
            root = _xml(z, part)
            for n in root.getElementsByTagNameNS(ns, typ):
                if _att(n, ns, "type") not in {"", "normal"}:
                    continue
                nid = _att(n, ns, "id")
                paras = (p for p in n.getElementsByTagNameNS(ns, "p")
                         if p.parentNode.localName != "txbxContent")
                notes[(typ, nid)] = {"id":nid, "type":typ,
                                     "text":"\n".join(_word_text(p, ns) for p in paras).strip()}
    return notes


def _part_hashes(z, by_type, body, ns):
    """Digest layout information outside editable paragraphs for comparing two independent imports."""
    def digest(chunks):
        h = hashlib.sha256()
        for chunk in chunks:
            h.update(len(chunk).to_bytes(8, "big"))
            h.update(chunk)
        return h.hexdigest()
    def files(parts):
        return digest(z.read(part) for part in sorted(set(parts)) if part in z.NameToInfo)
    def related(*rels):
        return [by_type[k] for k in rels if k in by_type]
    def with_sidecars(parts):
        # Include images or other embedded content that belongs to a header, footer or note.
        members = set(parts)
        for part in parts:
            base = posixpath.dirname(part)
            side = posixpath.join(base, "_rels", posixpath.basename(part) + ".rels")
            if side not in z.NameToInfo:
                continue
            members.add(side)
            for rel in _elements(_xml(z, side).documentElement):
                if rel.getAttribute("TargetMode").lower() == "external":
                    continue
                target = unquote(rel.getAttribute("Target"))
                target = posixpath.normpath(target.lstrip("/") if target.startswith("/")
                                            else posixpath.join(base, target))
                if target in z.NameToInfo:
                    members.add(target)
        return members
    table_tags = {"tbl", "tblGrid", "tblPr", "tr", "trPr", "tc", "tcPr"}
    def table_parts(n):
        if n.namespaceURI == ns and n.localName in table_tags:
            if n.localName in {"tblGrid", "tblPr", "trPr", "tcPr"}:
                yield n.toxml().encode()
                return
            yield n.localName.encode()
        if n.localName in {"p", "sectPr"}:
            return
        for c in _elements(n):
            yield from table_parts(c)
    hdr = [p for t, p in _relationships(z).values() if t in {"header", "footer"}]
    comments = [p for k,p in by_type.items() if any(s in k.lower() for s in ("comment", "person"))]
    return {
        "页面和分节":digest(el.toxml().encode() for el in body.getElementsByTagNameNS(ns, "sectPr")),
        "样式":files(related("styles", "stylesWithEffects")),
        "页眉页脚":files(with_sidecars(hdr)),
        "脚注和尾注":files(with_sidecars(related("footnotes", "endnotes"))),
        "Word 批注":files(with_sidecars(comments)),
        "表格结构":digest(table_parts(body)),
        "编号":files(with_sidecars(related("numbering"))),
        "主题与字体":files(with_sidecars(related("theme", "fontTable"))),
        "文档设置":files(related("settings")),
    }


class _Document:
    def __init__(self, z, model):
        self.z = z
        self.doc = _xml(z, MAIN)
        ns = self.doc.documentElement.namespaceURI
        if ns not in WORD_NS or self.doc.documentElement.localName != "document":
            raise ValueError("文件缺少有效的 Word 正文。")
        self.ns = ns
        body = _child(self.doc.documentElement, ns, "body")
        if body is None:
            raise ValueError("文档缺少正文。")
        rels = _relationships(z)
        by_type = {typ: part for typ, part in rels.values()}
        types = _xml(z, "[Content_Types].xml")
        if not any(c.getAttribute("PartName") == "/" + MAIN and
                   c.getAttribute("ContentType") == "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
                   for c in _elements(types.documentElement)):
            raise ValueError("请在 Word 中另存为普通 .docx 文档后导入。")
        self.paragraphs, self.reasons, markers, locations, table_count = _walk_structure(body, ns)
        self.runs = {}
        self.mixed = {}
        self.texts = {}
        self.blocks = []
        self.global_reason = ""
        if any(n.startswith("_xmlsignatures/") for n in z.NameToInfo):
            self.global_reason = "数字签名"
        if "settings" in by_type:
            settings = _xml(z, by_type["settings"]).documentElement
            protection = _child(settings, ns, "documentProtection")
            tracking = _child(settings, ns, "trackRevisions")
            false = {"0", "false", "off", "no"}
            if protection and _att(protection, ns, "enforcement").lower() not in false | {""}:
                self.global_reason = "文档编辑保护"
            if tracking and _att(tracking, ns, "val").lower() not in false:
                self.global_reason = "文档已开启跟踪修订"
        styles = _style_map(z, by_type.get("styles"), ns) if model else {}
        comments = _comments(z, by_type.get("comments"), ns) if model else {}
        notes = _notes(z, by_type, ns) if model else {}
        self.part_hashes = _part_hashes(z, by_type, body, ns) if model else {}
        fingerprints = {}
        for idx, p in enumerate(self.paragraphs):
            local, self.runs[p] = _inspect_runs(p, ns)
            self.reasons[p].update(local)
            if self.global_reason:
                self.reasons[p].add(self.global_reason)
            text = self.texts[p] = _word_text(p, ns)
            spans = []
            if self.reasons[p] and self.reasons[p] <= {"公式", "脚注", "尾注"}:
                mixed = _mixed_parts(p, ns, text)
                if mixed:
                    self.mixed[p] = mixed
                    self.reasons[p].clear()
                    spans = mixed[2]
            if not model:
                continue
            ppr = _child(p, ns, "pPr")
            style = _value(ppr, ns, "pStyle")
            style_name, level, base = styles.get(style, (style, 0, ""))
            visited = {style}
            while not level and base in styles and base not in visited:
                visited.add(base)
                _, level, base = styles[base]
            explicit = _value(ppr, ns, "outlineLvl")
            if explicit.isdigit():
                level = int(explicit) + 1 if int(explicit) < 9 else 0
            table = locations.get(p)
            images = _image_refs(p, rels, z, fingerprints)
            kind = ("heading" if level else "table" if table else "image" if images else
                    "object" if "图片或绘图" in self.reasons[p] or not text and self.reasons[p] else "paragraph")
            label = (f"表{table['index']} · 第{table['row']}行第{table['cell']}格" if table
                     else f"第{idx + 1}段")
            attached = []
            for typ in ("footnote", "endnote"):
                for ref in p.getElementsByTagNameNS(ns, typ + "Reference"):
                    note = notes.get((typ, _att(ref, ns, "id")))
                    if note and note not in attached:
                        attached.append(note)
            self.blocks.append({"id":f"p{idx}", "text":text, "editable":not self.reasons[p],
                                "kind":kind, "reason":"、".join(sorted(self.reasons[p])),
                                "label":label, "styleName":style_name, "level":level, "table":table,
                                "images":images, "formatHash":_format_hash(p, ns), "footnotes":attached,
                                "guard":"可修改周围文字。请保留公式和注号的原文及顺序，本段内不支持换段。" if spans else "",
                                "protectedSpans":spans,
                                "comments":[comments[i] for i in sorted(markers[p]) if i in comments]})
        self.stats = {"paragraphs":len(self.paragraphs), "editable":sum(b["editable"] for b in self.blocks),
                      "tables":table_count, "images":sum(len(b["images"]) for b in self.blocks),
                      "comments":len(comments), "words":sum(len(t.strip()) for t in self.texts.values())}


def inspect_doc(data):
    with _package(data) as z:
        d = _Document(z, model=True)
        return {"blocks":d.blocks, "stats":d.stats, "partHashes":d.part_hashes}


def _allocate(old, new, nodes):
    """Assign edits to original text nodes while keeping matching characters in their original runs."""
    ends = []
    pos = 0
    for node in nodes:
        pos += len(_characters(node))
        ends.append(pos)
    chunks = [[] for _ in nodes]
    matcher = difflib.SequenceMatcher(None, old, new, autojunk=max(len(old), len(new)) > 4000)
    for op, a, b, c, d in matcher.get_opcodes():
        if op == "delete":
            continue
        if a == b:
            index = bisect.bisect_right(ends, max(0, a - 1))
            chunks[min(index, len(nodes) - 1)].append(new[c:d])
            continue
        start = a
        while start < b:
            index = bisect.bisect_right(ends, start)
            end = min(ends[index], b)
            nxt = c + (end - a) * (d - c) // (b - a)
            prev = c + (start - a) * (d - c) // (b - a)
            chunks[index].append(new[prev:nxt])
            start = end
    return ["".join(chunk) for chunk in chunks]


def _anchor_positions(text, tokens):
    """Return one unambiguous left-to-right alignment, or None if locks are missing or ambiguous."""
    earliest = []
    cursor = 0
    for token in tokens:
        start = text.find(token, cursor)
        if start < 0:
            return None
        earliest.append(start)
        cursor = start + len(token)
    cursor = len(text)
    for token, start in zip(reversed(tokens), reversed(earliest)):
        if text.rfind(token, 0, cursor) != start:
            return None
        cursor = start
    return earliest


def _mixed_parts(p, ns, full_text):
    slots, locks, spans = [[]], [], []
    visible = []
    position = 0
    actual_offsets = []
    def plain(node):
        nonlocal position
        slots[-1].append(node)
        text = _characters(node)
        visible.append(text)
        position += len(text)
    def lock(node, kind):
        nonlocal position
        token = _word_text(node, ns)
        if not token:
            return False
        actual_offsets.append(position)
        locks.append((node, token))
        slots.append([])
        visible.append(token)
        position += len(token)
        spans.append({"type":kind, "text":token})
        return True
    for child in _elements(p):
        if child.namespaceURI == ns and child.localName in {"pPr", "proofErr"}:
            continue
        if child.localName in {"oMath", "oMathPara"} and child.namespaceURI in {
                "http://schemas.openxmlformats.org/officeDocument/2006/math",
                "http://purl.oclc.org/ooxml/officeDocument/math"}:
            if not lock(child, "formula"):
                return None
            continue
        if child.namespaceURI != ns or child.localName != "r":
            return None
        for el in _elements(child):
            if el.namespaceURI != ns:
                return None
            if el.localName == "t":
                plain(el)
            elif el.localName in {"footnoteReference", "endnoteReference"}:
                if _att(el, ns, "customMarkFollows").lower() in {"1", "true", "on"}:
                    return None
                if not lock(el, el.localName[:-len("Reference")]):
                    return None
            elif el.localName != "rPr":
                return None
    if not locks or not any(_characters(t).strip() for slot in slots for t in slot):
        return None
    if "".join(visible) != full_text or _anchor_positions(full_text, [t for _,t in locks]) != actual_offsets:
        return None
    # Browser selection offsets are UTF-16 code units; Python slices use Unicode code points.
    previous = units = 0
    for offset, span in zip(actual_offsets, spans):
        units += len(full_text[previous:offset].encode("utf-16-le")) // 2
        span["start"] = units
        units += len(span["text"].encode("utf-16-le")) // 2
        span["end"] = units
        previous = offset + len(span["text"])
    return slots, locks, spans


def _write_mixed(d, p, new):
    slots, locks, spans = d.mixed[p]
    if "\n" in new:
        raise ValueError("含公式或注号的段落仅支持修改周围文字；需要拆分段落时请在 Word 中处理。")
    positions = _anchor_positions(new, [token for _, token in locks])
    if positions is None:
        raise ValueError("公式或注号发生变化、顺序不一致或位置有歧义。请保留原有公式和注号，或在 Word 中修改后导入。")
    starts = [0] + [pos + len(token) for pos, (_,token) in zip(positions, locks)]
    for i, (start, end, nodes) in enumerate(zip(starts, positions + [len(new)], slots)):
        value = new[start:end]
        if not nodes and value:
            # Insert alongside an intact equation or reference run, without splitting a reference run.
            after = i > 0
            anchor = locks[i-1 if after else 0][0]
            outer = anchor
            if anchor.parentNode != p:
                outer = anchor.parentNode
                children = [c for c in _elements(outer) if c.localName != "rPr"]
                if children[-1 if after else 0] is not anchor:
                    raise ValueError("该注号紧邻其他 Word 对象。此处新增文字请在 Word 中完成。")
            run = _new_tag(d.doc, p, d.ns, "r")
            p.insertBefore(run, outer.nextSibling if after else outer)
            neighbour = next((t for s in ([slots[i-1]] if i else []) + slots[i+1:i+2] for t in s), None)
            if neighbour:
                rpr = _child(neighbour.parentNode, d.ns, "rPr")
                if rpr:
                    run.appendChild(rpr.cloneNode(True))
            t = _new_tag(d.doc, p, d.ns, "t")
            run.appendChild(t)
            _set_text(t, value)
        elif nodes:
            old = "".join(_characters(n) for n in nodes)
            if old != value:
                for n, text in zip(nodes, _allocate(old, value, nodes)):
                    _set_text(n, text)
    if _word_text(p, d.ns) != new:
        raise ValueError("该处文字和 Word 对象的位置存在歧义，请在 Word 中修改。")
    return p.toxml()


def _strip_ids(p):
    for attr in list(p.attributes.values()):
        if attr.localName in {"paraId", "textId", "durableId"}:
            p.removeAttributeNode(attr)


def _new_tag(document, parent, ns, name):
    return document.createElementNS(ns, f"{parent.prefix}:{name}" if parent.prefix else name)


def _replacement(d, p, new):
    ns = d.ns
    runs = d.runs[p]
    if not runs:
        run = _new_tag(d.doc, p, ns, "r")
        p.appendChild(run)
        runs = [run]
    nodes = [t for r in runs for t in _elements(r) if t.localName == "t"]
    if not nodes:
        node = _new_tag(d.doc, p, ns, "t")
        runs[0].appendChild(node)
        nodes = [node]
    outputs = _allocate(d.texts[p], new, nodes)
    for node, text in zip(nodes, outputs):
        _set_text(node, text)
    if "\n" not in new:
        return p.toxml()
    props = _child(p, ns, "pPr")
    def make_paragraph(first=False):
        paragraph = p.cloneNode(False)
        if not first:
            _strip_ids(paragraph)
        if props:
            paragraph.appendChild(props.cloneNode(True))
        return paragraph
    paragraphs = [make_paragraph(first=True)]
    for run in runs:
        active_run = None
        rp = _child(run, ns, "rPr")
        for node in _elements(run):
            if node.localName != "t":
                continue
            for idx, line in enumerate(_characters(node).split("\n")):
                if idx:
                    paragraphs.append(make_paragraph())
                    active_run = None
                if line:
                    if active_run is None:
                        active_run = run.cloneNode(False)
                        if rp:
                            active_run.appendChild(rp.cloneNode(True))
                        paragraphs[-1].appendChild(active_run)
                    fragment = node.cloneNode(False)
                    _set_text(fragment, line)
                    active_run.appendChild(fragment)
    return "".join(el.toxml() for el in paragraphs)


def _replace_xml(raw, ns, patches):
    """Splice UTF-8 byte ranges identified by Expat, leaving all other XML verbatim."""
    encoding, decoded = _decode_xml(raw)
    source = decoded.encode("utf-8")
    parser = expat.ParserCreate(encoding="UTF-8", namespace_separator=" ")
    active = []
    completed = []
    count = 0
    ignored = 0
    in_body = False
    tag_p = ns + " p"
    open_tag = re.compile(rb"""<(?:[^>"']+|"[^"]*"|'[^']*')*>""")
    ignored_tags = GRAPHICS | {"del", "moveFrom", "sdtPr", "pPr", "rPr", "tcPr", "trPr", "tblPr"}

    def start(tag, attrs):
        nonlocal count, ignored, in_body
        if tag == ns + " body":
            in_body = True
        if not in_body:
            return
        k = tag.rsplit(" ", 1)[-1]
        if ignored or k in ignored_tags:
            ignored += 1
            return
        if tag == tag_p:
            if active:
                ignored = 1
                return
            position = parser.CurrentByteIndex
            empty = False
            if count in patches:
                end_of_tag = open_tag.match(source, position).end()
                empty = source[end_of_tag - 2:end_of_tag] == b"/>"
            active.append((count, position, empty))
            count += 1

    def end(tag):
        nonlocal ignored, in_body
        if tag == ns + " body":
            in_body = False
        if not in_body:
            return
        if ignored:
            ignored -= 1
            return
        if tag == tag_p and active:
            idx, begin, empty = active.pop()
            if idx in patches:
                stop = parser.CurrentByteIndex
                if not empty:
                    stop = source.index(b">", stop) + 1
                completed.append((begin, stop, patches[idx].encode("utf-8")))

    parser.StartElementHandler, parser.EndElementHandler = start, end
    parser.Parse(source, True)
    if len(completed) != len(patches):
        raise ValueError("段落定位与文档不一致，未写入修改。")
    chunks = []
    previous = 0
    for start_pos, end_pos, replacement in completed:
        chunks.extend((source[previous:start_pos], replacement))
        previous = end_pos
    chunks.append(source[previous:])
    return b"".join(chunks).decode("utf-8").encode(encoding)


def apply_edits(data, edits):
    """Apply [{id, old, text}, ...] against one immutable Word revision, all or nothing."""
    if not isinstance(edits, list):
        raise ValueError("修改列表无效。")
    if not edits:
        return data
    with _package(data) as z:
        d = _Document(z, model=False)
        patches = {}
        seen = set()
        for edit in edits:
            if not isinstance(edit, dict):
                raise ValueError("段落修改无效。")
            key, old, new = (edit.get(k) for k in ("id", "old", "text"))
            if not isinstance(key, str) or not re.fullmatch(r"p(?:0|[1-9][0-9]{0,8})", key):
                raise ValueError("段落编号无效。")
            idx = int(key[1:])
            if idx >= len(d.paragraphs) or key in seen:
                raise ValueError("同一稿次的每段只能提交一次完整修改。")
            seen.add(key)
            p = d.paragraphs[idx]
            if d.texts[p] != old:
                raise ValueError(f"第{idx+1}段已变化，请重新载入当前稿。")
            if not isinstance(new, str):
                raise ValueError("新文字无效。")
            new = new.replace("\r\n", "\n").replace("\r", "\n")
            if old == new:
                continue
            if d.reasons[p]:
                raise ValueError(f"第{idx+1}段含{'、'.join(sorted(d.reasons[p]))}，请在 Word 中修改后导入。")
            if len(new) > 500000 or new.count("\n") > 5000:
                raise ValueError("单段修改过长，请分批处理。")
            if re.search("[\x00-\x09\x0b-\x1f\ud800-\udfff\ufffe\uffff]", new):
                raise ValueError("新文字含有制表符或不支持的控制字符，请使用普通空格。")
            patches[idx] = _write_mixed(d, p, new) if p in d.mixed else _replacement(d, p, new)
        if not patches:
            return data
        patched = _replace_xml(z.read(MAIN), d.ns, patches)
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as dest:
            dest.comment = z.comment
            for info in z.infolist():
                dest.writestr(info, patched if info.filename == MAIN else z.read(info))
        return output.getvalue()
