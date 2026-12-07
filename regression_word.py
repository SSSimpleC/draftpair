"""Round trips using generated manuscripts only, including stale parents and unchanged OOXML parts."""
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile
from urllib.request import Request, ProxyHandler, build_opener

from review import Application, default_data, digest
from renderer import pandoc_command
from store import StoreError
from word import workspace as w, word_engine


def fixture():
    out = io.BytesIO()
    with ZipFile(out, 'w') as z:
        z.writestr('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t>Morning</w:t></w:r></w:p><w:sectPr/></w:body></w:document>')
        z.writestr('word/media/image1.png', b'preserved media part')
    return out.getvalue()


class WordWorkflow(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve()
        self.chapter = self.root / 'notes.md'
        self.chapter.write_bytes(b'# Morning\r\n')
        (self.root/'draftpair.json').write_text('{"version":1,"documents":["notes.md"]}')
        self.desk = self.root/'review'
        self.file = self.root/'initial.docx'
        self.file.write_bytes(fixture())

    def cli(self, root, *args):
        proc = subprocess.run([sys.executable, str(Path(__file__).with_name('review.py')), '--root', str(root),
                               'word', *map(str, args)], capture_output=True)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode(errors='replace'))
        return json.loads(proc.stdout)

    def test_history_and_text_candidate(self):
        source = self.chapter.read_bytes()
        self.cli(self.root, 'export', '--chapter', 'notes.md', '--workspace', self.desk, '--rendered', self.file)
        w.configure(self.desk)
        with w.locked() as s:
            w.edit(s, dict(version='V001', edits=[dict(id='p0', old='Morning', text='Dawn')]))
            returned = word_engine.apply_edits(fixture(), [dict(id='p0', old='Morning', text='Daybreak')])
            v = w.import_word(s, returned, 'tutor.docx', sent_version='V001')
            self.assertEqual((v['sentVersion'],v['base'],v['parent']), ('V001','V003','V002'))
            self.assertEqual(w.archive_bytes(v), returned)
            with self.assertRaises(w.Conflict):
                w.edit(s, dict(version='V001', edits=[]))
            updated = w.edit(s, dict(version='V003', edits=[dict(id='p0', old='Daybreak', text='Sunrise')]))
            with ZipFile(io.BytesIO(w.archive_bytes(updated))) as z:
                self.assertEqual(z.read('word/media/image1.png'), b'preserved media part')
                self.assertIn(b'<w:jc w:val="left"/>', z.read('word/document.xml'))
            self.assertEqual(w.archive_bytes(w.get_version(s, 'V001')), self.file.read_bytes())
        candidate = self.root / 'accepted.md'
        candidate.write_bytes(b'# Sunrise\r\n')
        version = self.cli(self.root, 'candidate', '--workspace', self.desk, '--parent', 'live:'+digest(source),
                           '--returned', 'V004', '--input', candidate)
        app = Application(self.root, default_data(self.root))
        self.assertEqual(app.store.read_version('notes.md', version['id']), candidate.read_bytes())
        self.assertEqual(self.chapter.read_bytes(), source)
        with self.assertRaises(StoreError):
            app.store.publish('notes.md', candidate, 'live:'+digest(source), start_from_live=True)
        self.assertEqual(len(app.store.round_info('notes.md')['versions']), 2)

    def test_word_only_preserves_original_and_rejects_reinitialization(self):
        self.cli(self.desk, 'init', self.file)
        w.configure(self.desk)
        self.assertEqual(w.CURRENT.read_bytes(), self.file.read_bytes())
        with self.assertRaises(w.Conflict):
            w.initialize(self.desk, fixture(), 'other.docx')
        self.assertFalse((self.desk/'.draftpair').exists())

    def test_word_listener_reuse_return_download_and_shutdown(self):
        self.cli(self.desk, 'init', self.file)
        launch = [sys.executable, str(Path(__file__).with_name('launch.py')), '--word', str(self.desk)]
        url = subprocess.check_output([*launch, '--no-open'], text=True, timeout=60).strip()
        try:
            self.assertEqual(subprocess.check_output([*launch, '--no-open'], text=True).strip(), url)
            opener = build_opener(ProxyHandler({}))
            with opener.open(url + 'api/state', timeout=8) as response:
                s = json.load(response)
            self.assertEqual(s['active'], 'V001')
            returned = word_engine.apply_edits(fixture(), [dict(id='p0', old='Morning', text='Dawn')])
            request = Request(url + 'api/import?name=return.docx&sent=V001&revision=' + str(s['revision']),
                              data=returned, headers={'Content-Type':'application/octet-stream'})
            with opener.open(request, timeout=8) as response:
                latest = json.load(response)['state']['versions'][-1]
            self.assertEqual(latest['sentVersion'], 'V001')
            with opener.open(url + 'api/download?id=V002', timeout=8) as response:
                self.assertEqual(response.read(), returned)
        finally:
            subprocess.run([*launch, '--stop'], check=True, capture_output=True, timeout=30)

    @unittest.skipUnless(pandoc_command(), 'automatic text conversion uses Pandoc')
    def test_convert_sources(self):
        for name, text in [('notes.md', '# Paper'), ('chapter.qmd', '# Story'), ('book.tex', r'\section{Summer}')]:
            with self.subTest(name=name):
                (self.root/name).write_text(text, encoding='utf-8')
                (self.root/'draftpair.json').write_text(json.dumps({'version':1, 'documents':[name]}))
                desk = self.root/(name + '-review')
                self.cli(self.root, 'export', '--chapter', name, '--workspace', desk)
                info = self.cli(desk, 'document')
                self.assertTrue(any(b['text'] in ['Paper','Story','Summer'] for b in info['blocks']))


if __name__ == '__main__':
    unittest.main()
