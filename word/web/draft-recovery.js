/* Each interrupted editor has its own local record. Immutable Word anchors travel with the input. */
(() => {
  'use strict';
  const prefix='draftpair.word.' + document.documentElement.dataset.workspace + '.', records=prefix+'note-recovery.';
  const fresh=()=>crypto.randomUUID();
  function entry(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
  }
  function list() {
    try {
      return Object.keys(localStorage).filter(k=>k.startsWith(records)).map(entry)
        .filter(d=>d?.token && typeof d.value==='string' && d.anchor?.version)
        .sort((a,b)=>b.time-a.time);
    } catch { return []; }
  }
  function remove(token, stamp) {
    if(!token)return;
    const key=records+token, existing=entry(key);
    if(existing && (!stamp || stamp===existing.stamp))localStorage.removeItem(key);
  }
  function capture(editor, value) {
    const {version,block,start,end,quote,id,chapter}=editor;
    const anchor={version,block,start,end,quote,sourceVersion:CaseSelection.source(editor),
      segments:CaseSelection.segments(editor),...(id?{id}:{}),...(chapter?{chapter}:{})};
    let token=editor.recoveryToken || fresh();
    // Another tab may have edited or discarded the record since we opened it.
    if(editor.recoveryStamp && entry(records+token)?.stamp!==editor.recoveryStamp)token=fresh();
    const draft={token,stamp:fresh(),time:Date.now(),anchor,value,type:editor.type,
      alternatives:{...editor.modeText},baseline:editor.baseline,sourceSha256:editor.sourceSha256,retired:Boolean(editor.retired)};
    localStorage.setItem(records+token,JSON.stringify(draft));
    editor.recoveryToken=token;editor.recoveryStamp=draft.stamp;
    return draft;
  }
  function matches(a,b) {
    return a.version===b.version && CaseSelection.source(a)===CaseSelection.source(b) &&
      a.block===b.block && a.start===b.start && a.end===b.end && a.quote===b.quote &&
      (a.id||'')===(b.id||'') && (a.chapter||'')===(b.chapter||'') &&
      JSON.stringify(CaseSelection.segments(a).map(s=>[s.block,s.start,s.end]))===
      JSON.stringify(CaseSelection.segments(b).map(s=>[s.block,s.start,s.end]));
  }
  function sameSaved(d,notes) {
    return notes.some(n=>d.value===n.note && d.type===n.type &&
      matches(d.anchor, d.anchor.id?n:{...n,id:undefined}));
  }
  function legacy() {
    try {return Object.keys(localStorage).filter(k=>k.startsWith(prefix+'input.note.'))
      .flatMap(key=>{const value=entry(key);return typeof value?.value==='string'?[{key,value}]:[];});}
    catch{return [];}
  }
  window.CaseDrafts={list,remove,capture,matches,sameSaved,legacy};
})();
