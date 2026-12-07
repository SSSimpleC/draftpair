/* Read selections from Word paragraph text only. Offsets count Unicode code points. */
(() => {
  'use strict';
  const source = note => note.sourceVersion || note.version;
  const segments = note => note.segments?.length ? note.segments :
    [{block:note.block,start:note.start,end:note.end,quote:note.quote}];
  const needsReview = note => source(note)!==note.version || segments(note).length>1;

  function paneOf(node) {
    return (node.nodeType===Node.ELEMENT_NODE ? node : node.parentElement)?.closest('#panes .pane');
  }
  function selectedAnchor(selection, targetVersion) {
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range=selection.getRangeAt(0), pane=paneOf(range.startContainer);
    if (!pane || pane!==paneOf(range.endContainer)) return null;
    const pieces=[];
    let sourceVersion='';
    for (const words of pane.querySelectorAll('.words[data-block][data-version]')) {
      if (!range.intersectsNode(words) || words.closest('[hidden]')) continue;
      const part=document.createRange();
      part.selectNodeContents(words);
      if (words.contains(range.startContainer)) part.setStart(range.startContainer,range.startOffset);
      if (words.contains(range.endContainer)) part.setEnd(range.endContainer,range.endOffset);
      const quote=part.toString();
      if (!quote.trim()) continue;
      const prefix=document.createRange();
      prefix.selectNodeContents(words);
      prefix.setEnd(part.startContainer,part.startOffset);
      const start=Array.from(prefix.toString()).length, end=start+Array.from(quote).length;
      if (sourceVersion && sourceVersion!==words.dataset.version) return null;
      sourceVersion=words.dataset.version;
      pieces.push({block:words.dataset.block,start,end,quote});
    }
    if (!pieces.length) return null;
    const visible=Array.from(range.getClientRects()).filter(r=>r.width && r.bottom>0 && r.top<innerHeight);
    return {anchor:{...pieces[0],version:targetVersion,sourceVersion,segments:pieces,
        quote:pieces.map(s=>s.quote).join('\n\n')},
      rect:visible.at(-1) || range.getBoundingClientRect()};
  }
  function indexNotes(notes, target) {
    const versions=new Map();
    for (const note of notes) {
      const id=source(note);
      if (id!==note.version && note.version!==target) continue;
      if (!versions.has(id)) versions.set(id,new Map());
      const blocks=versions.get(id);
      for (const part of segments(note)) {
        if (!blocks.has(part.block)) blocks.set(part.block,[]);
        blocks.get(part.block).push({id:note.id,status:note.status,...part});
      }
    }
    return versions;
  }
  window.CaseSelection={source,segments,needsReview,selectedAnchor,indexNotes};
})();
