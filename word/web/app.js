'use strict';
const $ = selector => document.querySelector(selector);
const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
function node(tag, cls = '', value = '') {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (value !== '') el.textContent = value;
  return el;
}
function button(text, handler, cls = '') {
  const el = node('button', cls, text);
  el.type = 'button';
  el.onclick = handle(handler);
  return el;
}
function handle(fn) {
  return async event => {
    try { await fn(event); }
    catch (error) { report(error); }
  };
}
let toastTimer;
function toast(text) {
  $('#toast').textContent = text;
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4500);
}
function report(error) {
  const message = error.message || String(error);
  if ($('#writer').open) $('#writerError').textContent = message;
  else if ($('#actionDialog').open) {
    let slot = $('#actionBody .error');
    if (!slot) { slot = node('p', 'error'); $('#actionBody').append(slot); }
    slot.textContent = message;
  } else toast(message);
}
const storagePrefix = 'draftpair.word.' + document.documentElement.dataset.workspace + '.';
function remember(key, value) {
  try {
    if (value === null) localStorage.removeItem(storagePrefix + key);
    else localStorage.setItem(storagePrefix + key, JSON.stringify(value));
  } catch { toast('浏览器未能保存临时输入，请及时保存批注或生成 Word。'); }
}
function recall(key) {
  try { return JSON.parse(localStorage.getItem(storagePrefix + key)); }
  catch { return null; }
}
async function request(url, init) {
  const response = await fetch(url, {cache:'no-store', ...init});
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const details = body.error || body.message || '请重新打开工作台后重试。';
    if (response.status === 409) {
      const recovery = writer ? '当前输入仍在此窗口，可先复制，再收起并刷新核对稿次。' : '请刷新页面并核对稿次后重试。';
      throw new Error(String(details)+' '+recovery);
    }
    throw new Error(String(details));
  }
  return body;
}
let state = {revision:0, versions:[], annotations:[], batches:[]};
let viewId = '', leftId = '', compare = false, changes = [], changeIndex = -1, renderToken = 0;
let activeDoc = null, selectionAnchor = null, writer = null, action = null, busy = false;
const prefs=recall('reading') || {};
let flow=prefs.flow==='all'?'all':'chapter', sectionTitle=prefs.section||'', sections=[];
let noteScope='chapter',noteOrder=prefs.order==='article'?'article':'recent',narrowSide=prefs.side==='left'?'left':'right',editorAnchor=null;
function saveReading(){
  if(!viewId)return;
  remember('reading',{flow,section:sectionTitle,order:noteOrder,viewId,leftId,active:state.active,compare,side:narrowSide,
    sync:$('#sync').checked,hl:$('#highlight').checked,toc:!$('#outline').hidden,follow:$('#followText').checked});
}
const docCache = new Map(), knownDocs = new Map();
function sourceBlock(n){return knownDocs.get(CaseSelection.source(n))?.blocks.find(b=>b.id===n.block);}
const version = id => state.versions.find(v => v.id === id);
const annotations = () => state.annotations || [];
const versionLabel = v => v ? v.id + ' · ' + (v.name || v.filename) : '';
const getName = id => versionLabel(version(id)) || id || '';
const recent = () => [...state.versions].reverse().sort((a,b) => String(b.time || '').localeCompare(String(a.time || '')));
function staged(id) { return state.stagedEdits?.[id] || []; }
async function putStaged(id, items, revision=state.revision) {
  await mutate('stage',{version:id,edits:items,revision});
}
const live = () => !!viewId && viewId === state.active;
function blockById(id) { return activeDoc?.blocks.find(block => block.id === id); }
async function getDoc(id) {
  if (!docCache.has(id)) {
    const pending = request('/api/document?id=' + encodeURIComponent(id)).then(doc=>{knownDocs.set(id,doc);return doc;}).catch(error => { docCache.delete(id); throw error; });
    docCache.set(id, pending);
  }
  return docCache.get(id);
}
async function mutate(path, payload) {
  if (busy) throw new Error('正在写入，请稍候。');
  busy = true;
  try {
    const out = await request('/api/' + path, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({revision:state.revision,...payload})});
    state = out.state;
    return out;
  } finally { busy = false; }
}
function leftDefault(id) {
  const v = version(id);
  const base = v?.base || state.base;
  if (v?.sentVersion && version(v.sentVersion)) return v.sentVersion;
  if (base !== id && version(base)) return base;
  if (version(v?.parent)) return v.parent;
  return recent().find(v => v.id !== id)?.id || '';
}
function fillSelect(select, items, selected) {
  select.replaceChildren(...items.map(v => new Option(versionLabel(v), v.id)));
  select.value = selected;
}
function syncControls() {
  const versions = recent();
  fillSelect($('#versionPick'), versions, viewId);
  fillSelect($('#leftPick'), versions.filter(v => v.id !== viewId), leftId);
  $('#readBtn').setAttribute('aria-pressed', String(!compare));
  $('#compareBtn').setAttribute('aria-pressed', String(compare));
  $('#compareBtn').disabled = versions.length < 2;
  $('#readbar').hidden=compare;$('#compareBar').hidden=!compare;
  if(compare){
    $('#versionCaption').textContent='右侧';$('#compareBar .right-versions').append($('#versionControl'));
    $('#compareActions').append($('#wordActions'));
    if($('#importBtn').parentElement!==$('#more .menu'))$('#more .menu').prepend($('#importBtn'));
  }else{
    $('#versionCaption').textContent='阅读版本';$('#readbar').append($('#versionControl'),$('#wordActions'));
    $('#wordActions').insertBefore($('#importBtn'),$('#more'));
  }
  $('#panes').classList.toggle('compare', compare);
  $('#panes').classList.toggle('highlight', $('#highlight').checked);
  $('#workName').textContent = state.active;
  $('#baseName').textContent = state.base;
  $('#bookPick').value=live()?'work':viewId===state.base?'base':'history';
  $('#rightLabel').textContent=getName(viewId);
  for(const el of all('[data-flow]'))el.setAttribute('aria-pressed',String(el.dataset.flow===flow));
  adjustPaneWidth();
  $('#workLink').classList.toggle('current', viewId === state.active);
  $('#baseLink').classList.toggle('current', viewId === state.base && viewId !== state.active);
  $('#adoptBtn').disabled = !live() || viewId === state.base;
  for (const id of ['downloadBtn','revealBtn','workLink','baseLink']) $('#' + id).disabled = !viewId;
  updateStagedButton();
}
function updateStagedButton() {
  const count = staged(viewId).length;
  $('#commitBtn').hidden = !count;
  $('#commitBtn').textContent = live() ? '生成新版 Word · ' + count : '查看暂存 · ' + count;
}
function pairBlocks(left,right) { return CaseCompare.pairBlocks(left,right); }
function diffRanges(left,right) { return CaseCompare.diffRanges(left,right); }
function markedWords(words,text,ranges) {
  const chars=Array.from(text);
  if (!ranges.length) { words.textContent=text; return; }
  const stops=[...new Set([0,chars.length,...ranges.flatMap(r=>[r.start,r.end])])].filter(n=>Number.isInteger(n) && n>=0 && n<=chars.length).sort((a,b)=>a-b);
  for(let i=1;i<stops.length;i++) {
    const start=stops[i-1],end=stops[i],segment=chars.slice(start,end).join('');
    const covered=ranges.filter(r=>r.start<=start && r.end>=end);
    if (!covered.length) { words.append(document.createTextNode(segment)); continue; }
    const span=node('span',covered.map(r=>r.cls).join(' '),segment);
    const note=covered.find(r=>r.note);
    if (note) span.dataset.note=note.note;
    words.append(span);
  }
}
const noteLabels={draft:'草稿',ready:'待提交',submitted:'已提交',resolved:'已处理'};
function makeBlock(b,id,row,ranges=[],formatChanged=false,canInteract=false) {
  const el=node('section','block');
  el.dataset.row=String(row);
  if (!b) {el.classList.add('gap');return el;}
  el.dataset.block=b.id; el.dataset.kind=b.kind; el.dataset.level=String(b.level||0);
  if(/图题|表题|caption/i.test(b.styleName||''))el.classList.add('caption');
  const queued=canInteract ? stagedMap.get(b.id):null;
  if (queued) el.classList.add('staged');
  const notes=(notesByVersion.get(id)?.get(b.id)) || [];
  const guarded=(b.protectedSpans||[]).map(span=>({
    start:Array.from(b.text.slice(0,span.start)).length,end:Array.from(b.text.slice(0,span.end)).length,cls:'locked-inline'
  }));
  const decorations=[...guarded,...ranges,...notes.filter(n=>n.end>n.start && n.status!=='resolved').map(n=>({start:n.start,end:n.end,cls:'anno marked '+n.status,note:n.id}))];
  const words=node('div','words'); words.dataset.block=b.id; words.dataset.version=id;
  markedWords(words,b.text || '',decorations); el.append(words);
  for (const pic of b.images||[]) {
    const img=node('img','fig');
    img.src='/api/media?id='+encodeURIComponent(id)+'&part='+encodeURIComponent(pic.part);
    if(pic.width && pic.height){img.width=pic.width;img.height=pic.height;}
    img.alt=pic.alt || '稿件插图';img.loading='lazy';img.tabIndex=0;
    const zoom=()=>{ $('#largePicture').src=img.src;$('#largePicture').alt=img.alt;$('#pictureTitle').textContent=img.alt;$('#pictureDialog').showModal(); };
    img.onclick=zoom;img.onkeydown=e=>{if(e.key==='Enter')zoom();};
    el.append(img);
  }
  if (!b.text && !(b.images||[]).length && b.reason?.includes('图片或绘图')) {
    el.append(node('p','inline-meta','Word 图形'));
  }
  if (b.reason && !b.editable) el.title='可对本段写批注。Word 排版保护 · '+b.reason;
  if (formatChanged) {
    const message='段落格式或对象有变化';
    if (b.table) {
      el.classList.add('cell-format');
      el.title=[el.title,message].filter(Boolean).join(' · ');
      el.setAttribute('aria-description',message);
    } else el.append(node('p','changed-format',message));
  }
  for (const note of b.footnotes||[]) {
    const detail=node('details','original-footnote'),label=node('summary','', (note.type==='endnote'?'查看尾注':'查看脚注'));
    detail.append(label,node('p','',note.text));el.append(detail);
  }
  for (const comment of b.comments||[]) el.append(node('p','inline-meta original-comment',(comment.author || 'Word 批注')+' · '+comment.text));
  if (queued) el.append(node('p','inline-meta','已暂存修改，生成新版 Word 后生效'));
  if (canInteract) {
    el.tabIndex=0;
    const actions=node('div','block-tools');
    actions.append(button('批注',()=>openNote(fullAnchor(id,b))));
    if (b.editable) actions.append(button(queued?'查看暂存':'改文字',()=>openEdit(b)));
    el.append(actions);
  }
  if (notes.some(n=>n.quote==='')) el.append(button('查看本段批注',()=>viewMarkedBlock(id,b.id),'text-btn'));
  return el;
}
let stagedMap = new Map(), notesByVersion = new Map();
function prepareLookups() {
  stagedMap=new Map(staged(viewId).map(e=>[e.id,e]));
  notesByVersion=CaseSelection.indexNotes(annotations(), viewId);
}
function makePane(side,id) {
  const pane=node('div','pane '+side), scroll=node('div','scroller'), paper=node('article','paper doc');
  if(compare) pane.append(node('div','panetitle',(side==='left'?'对照底稿':'所看稿次')+' · '+getName(id)));
  scroll.append(paper);pane.append(scroll);$('#panes').append(pane);
  return {pane,scroll,paper};
}
// Word paragraphs keep their own anchors even when several share one cell.
function arrangeTables(fragment,blocks) {
  const elements=Array.from(fragment.children), output=document.createDocumentFragment();
  let tableId=null,body=null,tr=null,cell=null,rowNo=0,cellNo=0,column=0,vertical=new Map();
  let index=0;
  for (const el of elements) {
    if (!el.dataset.block) {
      // A comparison gap is outside the Word document. Never split a real table with it.
      if (tableId===null || blocks[index]?.table?.index!==tableId) output.append(el);
      continue;
    }
    const block=blocks[index++],info=block.table;
    if (!info) {output.append(el);tableId=null;continue;}
    if (info.index!==tableId) {
      tableId=info.index;rowNo=cellNo=0;vertical=new Map();
      const wrap=node('div','table-scroll'),table=node('table','case-table');
      table.setAttribute('aria-label','表 '+tableId);
      body=node('tbody');table.append(body);wrap.append(table);output.append(wrap);
    }
    if (info.row!==rowNo) {
      rowNo=info.row;cellNo=0;column=0;tr=node('tr');body.append(tr);
    }
    if (info.cell!==cellNo) {
      cellNo=info.cell;
      const span=Number(info.colSpan)||1,start=column;column+=span;
      if(info.vMerge==='continue' && vertical.has(start)) {
        cell=vertical.get(start);cell.rowSpan+=1;
      } else {
        cell=node('td');cell.colSpan=span;tr.append(cell);
        if(info.vMerge==='restart')vertical.set(start,cell);else vertical.delete(start);
      }
    }
    if(info.vMerge==='continue' && !block.text && !block.images?.length && !block.comments?.length && !block.footnotes?.length)el.hidden=true;
    cell.append(el);
  }
  return output;
}
let scrollPair = null;
function resetPaneSync() {
  scrollPair?.dispose();
  scrollPair = null;
}
function refreshPaneSync(preferredSide) { scrollPair?.refresh(preferredSide); }
function syncPanes(left,right) {
  resetPaneSync();
  const sync = $('#sync');
  scrollPair = CaseCompare.attach(left,right,() => sync.checked,hideSelection);
}
function readingKey(title){return title.normalize('NFKC').trim();}
function sectionsFor(blocks){
  const groups=[];
  for(const b of blocks){
    const heading=b.kind==='heading' && b.level===1;
    if(!groups.length || heading){
      const title=heading && b.text.trim() ? b.text.trim() : '正文';
      groups.push({id:b.id,title,key:readingKey(title),blocks:[],headings:[]});
    }
    const group=groups[groups.length-1];
    group.blocks.push(b);
    if(b.kind==='heading' && b.id!==group.id && b.text.trim())group.headings.push(b);
  }
  return groups;
}
function currentSection(){return sections.find(g=>g.key===readingKey(sectionTitle))||sections[0];}
function sectionForBlock(id){return sections.find(g=>g.blocks.some(b=>b.id===id));}
function visibleReader(){
  const right=$('.right .scroller');
  return right?.clientWidth ? right : $('.left .scroller');
}
function firstVisibleRight(){
  const scroller=visibleReader();if(!scroller?.clientHeight)return null;
  const pin=scroller.navigationAnchor;
  if(pin && Math.abs(scroller.scrollTop-pin.top)<2)return pin.anchor;
  const top=scroller.getBoundingClientRect().top;
  // Headings are deliberately scrolled into view below the upper edge.
  const line=top+Math.min(38,scroller.clientHeight/5);
  // All cells of a row occupy the same vertical interval, even with different text heights.
  const blocks=scroller.readingBlocks ||= all('.block[data-block]:not(td .block), tr',scroller);
  let lo=0,hi=blocks.length-1;
  while(lo<hi){const mid=(lo+hi)>>1;if(blocks[mid].getBoundingClientRect().bottom<=line)lo=mid+1;else hi=mid;}
  const unit=blocks[lo],el=unit?.matches('tr')?unit.querySelector('.block[data-block]:not([hidden])'):unit;
  if(!el)return null;
  const ref=scroller.closest('.right') ? el : $('.right .block[data-row="'+el.dataset.row+'"]');
  if(!ref?.dataset.block)return null;
  return {block:ref.dataset.block,dy:el.getBoundingClientRect().top-top};
}
function restoreReadingAnchor(anchor){
  if(!anchor)return;
  const scroll=visibleReader(), ref=$('.right .block[data-block="'+CSS.escape(anchor.block)+'"]');
  if(!scroll || !ref)return;
  const el=scroll.contains(ref)?ref:scroll.querySelector('.block[data-row="'+ref.dataset.row+'"]');
  if(!el)return;
  scroll.scrollTop+=el.getBoundingClientRect().top-scroll.getBoundingClientRect().top-anchor.dy;
  scroll.navigationAnchor={top:scroll.scrollTop,anchor};
}
function correspondingAnchor(anchor, oldDoc, newDoc){
  if(!anchor || !oldDoc || oldDoc===newDoc)return anchor;
  const rows=pairBlocks(oldDoc.blocks,newDoc.blocks);
  const index=rows.findIndex(([from])=>from?.id===anchor.block);
  if(index<0)return null;
  for(let gap=0;gap<rows.length;gap++){
    const to=rows[index+gap]?.[1] || rows[index-gap]?.[1];
    if(to)return {block:to.id,dy:gap?0:anchor.dy};
  }
  return null;
}
function savePosition(){
  if(!viewId || !activeDoc || activeDoc!==knownDocs.get(viewId))return;
  const anchor=firstVisibleRight();
  if(anchor)remember('position',{id:viewId,flow,section:sectionTitle,anchor});
}
function renderNav(){
  const wrap=$('#sectionLinks');wrap.replaceChildren();
  for(const group of sections){
    const active=group===currentSection();
    const link=button('',async()=>{await toSection(group);if(innerWidth<=760)toggleOutline(false);},'toc-ch'+(active?' on':''));
    link.title=group.title;
    link.append(node('i','dot'+(active?' revising':'')),node('span','t',group.title));wrap.append(link);
    if(active){
      for(const heading of group.headings){
        const sub=button(heading.text,async()=>{await locate(heading.id);if(innerWidth<=760)toggleOutline(false);},'toc-sec');
        sub.title=heading.text;sub.style.paddingLeft=(23+Math.min(3,Math.max(0,heading.level-2))*10)+'px';wrap.append(sub);
      }
    }
  }
}
async function toSection(group){
  if(!group)return;
  if(writer)await foldWriter();
  const changed=currentSection()!==group;
  sectionTitle=group.title;saveReading();
  if(changed && flow==='chapter')await render();
  else {renderNav();renderNotes();}
  if(flow==='all')jump(group.id,'start');
}
function jump(id,position='center'){
  const target=all('.right .block').find(el=>el.dataset.block===id);
  if(!target)return;
  selectSide('right');target.scrollIntoView({block:position});target.classList.add('focus');setTimeout(()=>target.classList.remove('focus'),1050);
  const pane=target.closest('.scroller');
  pane.navigationAnchor={top:pane.scrollTop,anchor:{block:id,dy:target.getBoundingClientRect().top-pane.getBoundingClientRect().top}};
  savePosition();
}
async function locate(id){
  const group=sectionForBlock(id);if(group && group!==currentSection())await toSection(group);jump(id);
}
function selectSide(side){narrowSide=side;for(const el of all('.pane'))el.classList.toggle('show',el.classList.contains(side));
  for(const el of all('[data-side]'))el.setAttribute('aria-pressed',String(el.dataset.side===side));
  $('#compareBar').dataset.side=side;
  if($('#panes').classList.contains('narrow'))window.refreshPaneSync?.(side);
}
function adjustPaneWidth(){
  const narrow=$('#panes').clientWidth<900;
  $('#panes').classList.toggle('narrow',narrow);$('#compareBar').classList.toggle('narrow',narrow);selectSide(narrowSide);
}
function chapterMeta(pane,id,group){
  if(!group)return;
  const header=node('header','chap-head'),meta=node('div','chap-meta');
  meta.append(node('span','pill '+(id===state.base?'annotating':'revising'),id===state.base?'本轮底本':getName(id)));
  const v=version(id), time=new Date(v?.time);
  if(!Number.isNaN(time.getTime()))meta.append(node('span','',time.toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})));
  if(id===viewId && live())meta.append(button('整章意见',()=>openNote({...fullAnchor(viewId,group.blocks.find(b=>b.id===group.id)||group.blocks[0]),chapter:group.title}),'linkbtn'));
  header.append(meta);pane.paper.prepend(header);
}
async function render(keep=false) {
  const token=++renderToken;
  const priorScroll=keep?all('.scroller').map(p=>p.scrollTop):[];
  const before=activeDoc, previousAnchor=keep?firstVisibleRight():null;
  hideSelection();syncControls();prepareLookups();
  if(!viewId){
    activeDoc=null;$('#panes').replaceChildren(node('div','empty','导入 Word 后，即可开始阅读和批注。'));renderNav([]);return;
  }
  const [rightDoc,leftDoc]=await Promise.all([getDoc(viewId),compare?getDoc(leftId):Promise.resolve(null)]);
  if(token!==renderToken)return;
  const anchor=correspondingAnchor(previousAnchor,before,rightDoc);
  activeDoc=rightDoc;
  sections=sectionsFor(rightDoc.blocks||[]);
  if(anchor && before!==rightDoc)sectionTitle=sectionForBlock(anchor.block)?.title||sectionTitle;
  const group=currentSection();
  if(group)sectionTitle=group.title;
  const shortTitle=group?.title.replace(/^(\d+)\.\s*/,'第$1章 ');
  $('#crumb').textContent=flow==='chapter' && shortTitle?'对稿 · '+shortTitle:'对稿 · Word';
  $('#crumb').title=$('#crumb').textContent;
  const leftSections=leftDoc?sectionsFor(leftDoc.blocks||[]):[];
  const leftGroup=leftSections.find(g=>g.key===group?.key);
  const blocks=flow==='chapter'?(group?.blocks||[]):rightDoc.blocks||[];
  const leftBlocks=flow==='chapter'?(leftGroup?.blocks||[]):leftDoc?.blocks||[];
  if(typeof resetPaneSync==='function')resetPaneSync();
  $('#panes').replaceChildren();changes=[];changeIndex=-1;
  const left=compare?makePane('left',leftId):null;
  const right=makePane('right',viewId);
  const rows=compare?pairBlocks(leftBlocks,blocks):blocks.map(b=>[null,b]);
  const leftFragment=document.createDocumentFragment(), rightFragment=document.createDocumentFragment();
  rows.forEach(([a,b],i)=>{
    const textChanged=compare && (!a||!b||a.text!==b.text);
    const formatChanged=compare && a && b && (a.formatHash!==b.formatHash || (a.images||[]).map(im=>im.sha256).join()!==(b.images||[]).map(im=>im.sha256).join());
    let lr=[],rr=[];
    if(textChanged) [lr,rr]=diffRanges(a?.text||'',b?.text||'');
    if(textChanged || formatChanged) changes.push(i);
    // Keep ordinary paragraph gaps. A table unique to one version belongs only in that pane.
    if(left && (a || !b?.table)) leftFragment.append(makeBlock(a,leftId,i,lr,formatChanged && !textChanged));
    if(b || !a?.table) rightFragment.append(makeBlock(b,viewId,i,rr,formatChanged && !textChanged,live()));
  });
  if(left)left.paper.append(arrangeTables(leftFragment,leftBlocks));
  right.paper.append(arrangeTables(rightFragment,blocks));
  if(flow==='chapter'){chapterMeta(right,viewId,group);if(left)chapterMeta(left,leftId,leftGroup);}
  adjustPaneWidth();renderNotes();
  const summary=$('#partSummary');
  const leftParts=leftDoc?.partHashes || {},rightParts=rightDoc.partHashes || {};
  const changedParts=compare ? [...new Set([...Object.keys(leftParts),...Object.keys(rightParts)])].filter(k=>leftParts[k]!==rightParts[k]) : [];
  summary.hidden=!changedParts.length;
  summary.textContent=changedParts.length?'Word 文档变化 · '+changedParts.join('、')+'。可打开对应稿件的 Word 核对版式。':'';

  let savePosTimer;
  function onReadingScroll(){
    hideSelection();clearTimeout(savePosTimer);
    savePosTimer=setTimeout(()=>{
      if(!right.scroll.isConnected)return;
      const anchor=firstVisibleRight();if(!anchor)return;
      if(flow==='all'){
        const g=sectionForBlock(anchor.block);
        if(g && currentSection()!==g){sectionTitle=g.title;renderNav();renderNotes();saveReading();}
      }
      remember('position',{id:viewId,flow,section:sectionTitle,anchor});
    },220);
  }
  right.scroll.addEventListener('scroll',onReadingScroll,{passive:true});
  if(left)left.scroll.addEventListener('scroll',onReadingScroll,{passive:true});
  renderNav();updateChangeLabel();updatePanelStats();
  const v=version(viewId), count=rightDoc.stats?.words;
  $('#fileStatus').textContent=live()?'当前工作稿':'历史稿';
  $('#fileStatus').title=v?.filename||'';
  $('#wordCount').textContent=count?(count>=10000?(count/1000).toFixed(1)+'k':count.toLocaleString())+' 字':'';
  all('.scroller').forEach((p,i)=>p.scrollTop=priorScroll[i]||0);
  if(anchor)restoreReadingAnchor(anchor);
  if(left)syncPanes(left.scroll,right.scroll);
  saveReading();
  window.CaseNotesFollow?.refresh();

}
function updateChangeLabel(){
  $('#changeInfo').textContent=changes.length?(changeIndex>=0?(changeIndex+1)+' / ':'')+changes.length+' 处改动':'无段落变化';
  $('#prevChange').disabled=$('#nextChange').disabled=!changes.length;
}
function gotoChange(step) {
  if(!changes.length)return;
  changeIndex=changeIndex<0?(step>0?0:changes.length-1):(changeIndex+step+changes.length)%changes.length;
  const targets=all('.block[data-row="'+changes[changeIndex]+'"]').filter(el=>!el.hidden && !el.classList.contains('gap'));
  if($('#panes').classList.contains('narrow') && targets.length && targets.every(el=>!el.closest('.pane').clientWidth)){
    selectSide(targets[0].closest('.left')?'left':'right');
  }
  for(const el of targets){
    if(!el.closest('.pane').clientWidth)continue;
    el.scrollIntoView({block:'center',inline:'nearest'});el.classList.add('focus');setTimeout(()=>el.classList.remove('focus'),1100);
  }
  updateChangeLabel();
}
function viewMarkedBlock(id, block) {
  showNotes(true);noteScope=id===viewId?'view':'all';renderNotes();
  const match=all('.note-card').find(e=>e.dataset.version===id && e.dataset.block===block);
  match?.scrollIntoView({block:'nearest'});
}
function replaceable(b,start,end) {
  if(!b?.editable || end<=start)return false;
  const chars=Array.from(b.text),lo=chars.slice(0,start).join('').length,hi=chars.slice(0,end).join('').length;
  return !(b.protectedSpans||[]).some(span=>span.start<hi && span.end>lo);
}
function fullAnchor(id,b) {
  return {version:id,block:b.id,start:0,end:Array.from(b.text||'').length,quote:b.text||''};
}
function hideSelection() { $('#selectionTools').hidden=true; selectionAnchor=null; }
function updateSelection(){
  if($('#writer').open || $('#actionDialog').open || !live())return hideSelection();
  const picked=CaseSelection.selectedAnchor(getSelection(),viewId);
  if(!picked || (picked.anchor.sourceVersion!==viewId && (!compare || picked.anchor.sourceVersion!==leftId)))return hideSelection();
  const {anchor,rect}=picked,tools=$('#selectionTools');
  selectionAnchor=anchor;editorAnchor=rect;tools.hidden=false;
  $('#selectedReplace').hidden=!CaseSelection.needsReview(anchor) && !replaceable(sourceBlock(anchor),anchor.start,anchor.end);
  tools.style.left=Math.max(6,Math.min(innerWidth-tools.offsetWidth-6,rect.left))+'px';
  tools.style.top=Math.max(5,Math.min(innerHeight-tools.offsetHeight-4,rect.top>45?rect.top-tools.offsetHeight-5:rect.bottom+3))+'px';
}
let selectionFrame;
document.addEventListener('selectionchange',()=>{cancelAnimationFrame(selectionFrame);selectionFrame=requestAnimationFrame(updateSelection);});
$('#selectionTools').onmousedown=e=>e.preventDefault();
$('#selectedNote').onclick=()=>{if(selectionAnchor)openNote(selectionAnchor);};
$('#selectedReplace').onclick=()=>{if(selectionAnchor)openNote(selectionAnchor,'replace');};
document.addEventListener('keydown',handle(async e=>{
  if(!e.altKey || e.metaKey || e.ctrlKey || e.code!=='KeyA' || e.isComposing || writer || action || e.target.closest('textarea,input,[contenteditable=true]'))return;
  updateSelection();
  if(selectionAnchor){e.preventDefault();await openNote(selectionAnchor);}
}));
function writerKey(w) {
  const key='input.'+w.mode+'.'+w.version+'.'+w.block+'.'+(w.id||w.start||0)+'.'+(w.end||0);
  if(w.chapter)return key+'.chapter';
  if(!CaseSelection.needsReview(w))return key;
  return key+'.'+CaseSelection.source(w)+'.'+CaseSelection.segments(w).map(s=>s.block+'_'+s.start+'_'+s.end).join('.');
}
function stashWriter(){
  if (!writer) return;
  const value=$('#writerText').value;
  if(writer.mode==='edit'){remember(writerKey(writer),{value,type:writer.type});return;}
  try{
    if(!writer.id && writer.type==='comment' && !value.trim() && !Object.hasOwn(writer.modeText||{},'replace')){
      CaseDrafts.remove(writer.recoveryToken,writer.recoveryStamp);delete writer.recoveryToken;delete writer.recoveryStamp;
    }else{CaseDrafts.capture(writer,value);}
  }catch{toast('浏览器未能保存当前输入，请先点「草稿」保存到本机工作台。');}

}
function showWriter(w,value){
  writer={...w,revision:state.revision};hideSelection();getSelection()?.removeAllRanges();
  const saved=w.mode==='note'?(w.recovery || CaseDrafts.list().find(d=>restorableDraft(d) && CaseDrafts.matches(d.anchor,w))):null;
  const previous=saved||recall(writerKey(w));
  if(previous && typeof previous.value==='string'){
    value=previous.value;
    if(w.mode==='note' && !w.chapter)writer.type=previous.type||w.type;
  }
  if(w.mode==='note'){
    writer.baseline=saved?.baseline || (w.id?{note:w.note,type:w.type}:null);
    writer.sourceSha256=saved?.sourceSha256 || state.versions.find(v=>v.id===CaseSelection.source(w))?.sha256;
    if(saved){writer.recoveryToken=saved.token;writer.recoveryStamp=saved.stamp;writer.modeText={...saved.alternatives};}
  }
  const b=sourceBlock(w),parts=CaseSelection.segments(w),src=CaseSelection.source(w);
  const context=src===w.version?getName(w.version):'引自 '+src+' · 修改 '+w.version;
  $('#writerWhere').textContent=context+' · '+(w.chapter?'整章意见 · '+w.chapter:(b?.label || '正文段落')+(parts.length>1?'起，共 '+parts.length+' 段':''));
  $('#writerQuote').textContent=w.quote || b?.label || 'Word 对象';
  $('#writerText').value=value;
  $('#writerError').textContent='';
  $('#writer').show();setWriterMode();
  const rect=editorAnchor || document.querySelector('.words[data-version="'+CSS.escape(src)+'"][data-block="'+CSS.escape(w.block)+'"]')?.getBoundingClientRect();
  editorAnchor=null;positionWriter(rect);
  $('#writerText').focus({preventScroll:true});
}
function viewportBounds(){
  const v=window.visualViewport;
  const x=v?.offsetLeft || 0, y=v?.offsetTop || 0;
  const width=v?.width || innerWidth, height=v?.height || innerHeight;
  return {x,y,width,height,right:x+width,bottom:y+height};
}
function placeWriter(left,top,view=viewportBounds()){
  const box=$('#writer'),pad=8;
  box.style.setProperty('--writer-width',Math.max(1,view.width-2*pad)+'px');
  box.style.setProperty('--writer-height',Math.max(1,view.height-2*pad)+'px');
  box.classList.toggle('compact-editor',view.height<430);
  box.style.left=Math.max(view.x+pad,Math.min(left,view.right-box.offsetWidth-pad))+'px';
  box.style.top=Math.max(view.y+pad,Math.min(top,view.bottom-box.offsetHeight-pad))+'px';
}
function positionWriter(rect){
  const box=$('#writer'),view=viewportBounds(),height=box.offsetHeight;
  const top=rect && rect.bottom+height+8<view.bottom?rect.bottom+8:rect?rect.top-height-8:view.y+(view.height-height)/2;
  placeWriter(rect?rect.left:view.x+(view.width-box.offsetWidth)/2,top,view);
}
function placeWordMenu(view){
  const details=$('#more');
  if(!details.open)return;
  const menu=details.querySelector('.menu'),anchor=details.querySelector('summary').getBoundingClientRect();
  const gap=5,below=view.bottom-anchor.bottom-2*gap,above=anchor.top-view.y-2*gap;
  const useAbove=menu.scrollHeight>below && above>below;
  menu.style.maxHeight=Math.max(1,useAbove?above:below)+'px';
  menu.style.maxWidth=Math.max(1,view.width-2*gap)+'px';
  menu.style.left=Math.max(view.x+gap,Math.min(anchor.right-menu.offsetWidth,view.right-menu.offsetWidth-gap))+'px';
  menu.style.top=(useAbove?Math.max(view.y+gap,anchor.top-menu.offsetHeight-gap):anchor.bottom+gap)+'px';
}
let floatingFrame=0;
function fitFloatingPanels(){
  if(floatingFrame || (!$('#writer').open && !$('#more').open))return;
  floatingFrame=requestAnimationFrame(()=>{
    floatingFrame=0;
    const view=viewportBounds(),box=$('#writer');
    if(box.open){const rect=box.getBoundingClientRect();placeWriter(rect.left,rect.top,view);}
    placeWordMenu(view);
  });
}
window.addEventListener('resize',fitFloatingPanels);
window.visualViewport?.addEventListener('resize',fitFloatingPanels);
window.visualViewport?.addEventListener('scroll',fitFloatingPanels);
new ResizeObserver(fitFloatingPanels).observe($('#writer'));
$('#more').addEventListener('toggle',fitFloatingPanels);
document.addEventListener('keydown',e=>{
  if(e.key==='Escape' && $('#more').open && !$('#writer').open && !$('#actionDialog').open){
    $('#more').open=false;$('#more summary').focus({preventScroll:true});e.preventDefault();
  }
});
const editorHead=$('#writer .ed-head');
let drag=null;
editorHead.addEventListener('pointerdown',e=>{
  if(!writer || !e.isPrimary || e.button!==0 || e.target.closest('button,.seg'))return;
  const rect=$('#writer').getBoundingClientRect();e.preventDefault();editorHead.setPointerCapture(e.pointerId);
  drag={id:e.pointerId,x:e.clientX-rect.left,y:e.clientY-rect.top};editorHead.classList.add('dragging');
});
editorHead.addEventListener('pointermove',e=>{if(drag?.id===e.pointerId)placeWriter(e.clientX-drag.x,e.clientY-drag.y);});
for(const name of ['pointerup','pointercancel','lostpointercapture'])editorHead.addEventListener(name,()=>{
  drag=null;editorHead.classList.remove('dragging');
});
function setWriterMode(){
  const edit=writer.mode==='edit', replacement=writer.type==='replace';
  $('#writerTitle').textContent=edit?'改段落文字':'写批注';
  $('#noteMode').hidden=edit;
  const b=sourceBlock(writer), reviewOnly=CaseSelection.needsReview(writer);
  for(const el of all('#noteMode button')){
    el.setAttribute('aria-pressed',String(el.dataset.type===writer.type));
    el.disabled=el.dataset.type==='replace' && (Boolean(writer.chapter) || (!reviewOnly && !replaceable(b,writer.start,writer.end)));
  }
  $('#writerLabel').textContent=edit?'修改后的段落':replacement?'替换为':'修改意见';
  $('#writerText').classList.toggle('repl',replacement||edit);
  $('#writerText').placeholder=edit?'输入修改后的段落':replacement?'填写替换文字，留空表示删除选区':'希望这段文字或版式怎么改？';
  $('#writerHint').textContent=edit ? (b?.guard || '换行可新增段落。')+' 暂存会写入工具文件夹，可继续改其他段落，再一起生成 Word。':replacement && reviewOnly?'此替换随批注交给写作助手，在当前工作稿上处理。':'Enter 保存批注 · Shift + Enter 换行 · Esc 收起草稿';
  $('#draftBtn').hidden=edit;
  $('#saveWriter').textContent=edit?'暂存段落':'保存批注';
}
async function openEdit(b){
  if(writer)await foldWriter();
  if(!live()||!b.editable)return;
  const prior=staged(viewId).find(e=>e.id===b.id);
  showWriter({...fullAnchor(viewId,b),mode:'edit'},prior?.text ?? b.text);
}
async function openNote(anchor,type='comment',existing=null) {
  if(writer)await foldWriter();
  if(anchor.version!==state.active || !live())return;
  showWriter({...anchor,id:existing?.id,mode:'note',type,priorStatus:existing?.status},existing?.note??(type==='replace'?anchor.quote:''));
}
function closeWriter(clear=true){
  if(!writer)return;
  if(clear){
    if(writer.mode==='note')CaseDrafts.remove(writer.recoveryToken,writer.recoveryStamp);
    remember(writerKey(writer),null);
  }
  writer=null;$('#writer').close();renderNotes();
}
let folding=null, draggingText=false, pendingTextPaint=false;
function paintWhenReading() {
  if(!pendingTextPaint || draggingText || writer || action || !getSelection()?.isCollapsed)return;
  pendingTextPaint=false;render(true).catch(report);
}
async function saveNote(status, preserveSelection=false) {
  if(!writer || writer.mode!=='note')return;
  const value=$('#writerText').value;
  if(status==='ready' && writer.type==='comment' && !value.trim())throw new Error('请写下修改意见。');
  const sent=writer,knownIds=new Set(annotations().map(n=>n.id));
  const {version,block,quote,start,end,id,type}=writer;
  await mutate('note',{version,block,quote,start,end,sourceVersion:CaseSelection.source(writer),segments:CaseSelection.segments(writer),...(writer.chapter?{chapter:writer.chapter}:{}),note:value,type,status,...(id?{id}:{})});
  if(writer!==sent)return;
  if($('#writerText').value!==value || writer.type!==type){
    const saved=annotations().find(n=>id?n.id===id:!knownIds.has(n.id) && CaseDrafts.matches(sent,{...n,id:undefined}) && n.note===value);
    if(saved){writer.id=saved.id;writer.baseline={type:saved.type,note:saved.note};writer.revision=state.revision;}
    stashWriter();renderNotes();toast('前一次输入已保存，刚输入的文字还在编辑窗口中。');return;
  }
  closeWriter();
  if(preserveSelection){pendingTextPaint=true;prepareLookups();renderNotes();requestAnimationFrame(paintWhenReading);}
  else{pendingTextPaint=false;await render(true);}
  toast(status==='draft'?'批注草稿已保存。':'批注已保存，可从批注栏提交。');
}
function foldWriter(preserveSelection=false){
  if(folding)return folding;
  folding=foldOpenWriter(preserveSelection).finally(()=>{folding=null;});
  return folding;
}
async function foldOpenWriter(preserveSelection){
  if(!writer)return;
  if(writer.mode==='edit'){stashWriter();closeWriter(false);toast('已收起输入，点击这段的「改文字」可继续。');return;}
  if(writer.id) {
    const current=annotations().find(n=>n.id===writer.id);
    if(current && current.type===writer.type && current.note===$('#writerText').value){closeWriter();return;}
  }
  if(!$('#writerText').value.trim() && !writer.id && writer.type==='comment'){closeWriter();return;}
  await saveNote('draft',preserveSelection);
}
$('#panes').addEventListener('pointerdown',e=>{
  if(e.button!==0 || e.target.closest('button,select,input,summary,img'))return;
  draggingText=true;
  if(writer)foldWriter(true).catch(report);
});
for(const name of ['pointerup','pointercancel'])document.addEventListener(name,()=>{
  draggingText=false;requestAnimationFrame(paintWhenReading);
});
document.addEventListener('selectionchange',()=>{if(pendingTextPaint)requestAnimationFrame(paintWhenReading);});
async function saveWriter(){
  if(writer.mode==='note'){await saveNote('ready');return;}
  const {version,block,quote}=writer,text=$('#writerText').value;
  const next=staged(version).filter(e=>e.id!==block);
  if(text!==quote)next.push({id:block,old:quote,text});
  await putStaged(version,next,writer.revision);
  closeWriter();await render(true);
  toast(next.length?'已暂存。点击「生成新版 Word」写入文件。':'段落已恢复到所看稿的文字。');
}
$('#writerForm').onsubmit=handle(e=>{e.preventDefault();return saveWriter();});
$('#writerText').oninput=stashWriter;
$('#writerText').onkeydown=handle(e=>{
  if(e.isComposing || e.keyCode===229)return;
  if(e.key==='Escape'){e.preventDefault();return foldWriter();}
  if(e.key==='Enter' && !e.shiftKey && (writer.mode==='note' || e.metaKey || e.ctrlKey)){e.preventDefault();return saveWriter();}
});
$('#writer').oncancel=handle(e=>{e.preventDefault();return foldWriter();});
$('#foldWriter').onclick=handle(foldWriter);
$('#draftBtn').onclick=handle(()=>saveNote('draft'));
$('#discardWriter').onclick=()=>closeWriter();
for(const el of all('#noteMode button'))el.onclick=()=>{
  if(writer.type===el.dataset.type)return;
  writer.modeText ||= {};
  writer.modeText[writer.type]=$('#writerText').value;writer.type=el.dataset.type;
  $('#writerText').value=writer.modeText[writer.type] ?? (writer.type==='replace'?writer.quote:'');
  setWriterMode();stashWriter();$('#writerText').focus({preventScroll:true});
};
function toggleOutline(open) {
  const anchor = compare && $('#sync').checked ? null : firstVisibleRight();
  $('#outline').hidden=!open;$('#workspace').classList.toggle('toc-off',!open);
  $('#tocBtn').setAttribute('aria-expanded',String(open));adjustPaneWidth();
  restoreReadingAnchor(anchor);
}
function showNotes(open) {
  const anchor = compare && $('#sync').checked ? null : firstVisibleRight();
  $('#notes').hidden=!open;$('#workspace').classList.toggle('panel-on',open);
  $('#notesBtn').setAttribute('aria-expanded',String(open));$('#notesBtn').setAttribute('aria-pressed',String(open));
  if(open)renderNotes();adjustPaneWidth();restoreReadingAnchor(anchor);window.CaseNotesFollow?.refresh();
}
function showAction(title,body,okLabel,fn,cancelLabel='取消') {
  const dialog=$('#actionDialog');
  $('#actionTitle').textContent=title;$('#actionBody').replaceChildren(...body);
  $('#actionOk').textContent=okLabel;$('#actionOk').disabled=false;
  $('#actionCancel').textContent=cancelLabel;$('#actionCancel').hidden=!cancelLabel;
  action=fn;if(!dialog.open)dialog.showModal();
}
function closeAction() {action=null;$('#actionDialog').close();}
$('#actionCancel').onclick=closeAction;$('#closeAction').onclick=closeAction;
$('#actionDialog').oncancel=()=>{action=null;};
$('#actionOk').onclick=handle(async()=>{
  const fn=action;if(!fn)return closeAction();
  $('#actionOk').disabled=true;
  try{await fn();if(action===fn)closeAction();}
  finally{$('#actionOk').disabled=false;}
});
function confirmDelete(n){
  showAction('删除这条批注？',[node('blockquote','',n.quote||'段落批注'),node('p','',n.note||'删除选中文字')],'删除批注',async()=>{
    await mutate('delete-note',{id:n.id});await render(true);
  });
}
async function locatePart(n,part) {
  const src=CaseSelection.source(n);
  if(n.version!==viewId)await pickVersion(n.version);
  if(src===viewId){await locate(part.block);return;}
  const sourceDoc=await getDoc(src);
  const sg=sectionsFor(sourceDoc.blocks).find(g=>g.blocks.some(b=>b.id===part.block));
  const rg=sections.find(g=>g.key===sg?.key);
  if(flow==='chapter' && !rg)flow='all';
  if(rg)sectionTitle=rg.title;
  compare=true;leftId=src;narrowSide='left';saveReading();await render();
  const el=$('.left .words[data-block="'+CSS.escape(part.block)+'"]');
  if(el){el.scrollIntoView({block:'center'});el.closest('.block').classList.add('focus');setTimeout(()=>el.closest('.block')?.classList.remove('focus'),1050);}
}
function noteCard(n) {
  const box=node('article','item note-card'),meta=node('div','item-meta');
  const src=CaseSelection.source(n),parts=CaseSelection.segments(n);
  box.dataset.version=src;box.dataset.block=n.block;box.dataset.noteId=n.id;
  meta.append(node('span',n.type==='replace'?'tag repl':'tag',n.type==='replace'?'逐字替换':'意见'),node('span','tag',noteLabels[n.status]||n.status),node('span','',src===n.version?getName(n.version):'引自 '+src+' · 修改 '+n.version));
  if(n.chapter)meta.append(node('span','tag','整章意见'));
  box.append(meta,node('blockquote','',n.quote||'整段 / Word 对象'),node('div','txt',n.note||(n.type==='replace'?'删除选中文字':'空草稿')));
  const actions=node('div','item-act');
  let index=0;
  if(parts.length>1){
    const select=node('select','note-part');select.setAttribute('aria-label','定位批注段落');
    parts.forEach((p,i)=>select.add(new Option('第 '+(i+1)+' 段，共 '+parts.length+' 段',String(i))));
    select.onchange=()=>{index=Number(select.value);};actions.append(select);
  }
  const go=()=>locatePart(n,parts[index]);
  actions.append(button('定位',go));
  if(n.version===state.active && ['draft','ready'].includes(n.status)){
    actions.append(button('编辑',async()=>{await go();await openNote(n,n.type,n);}),button('删除',()=>confirmDelete(n),'danger'));
  }
  if(n.status==='ready' && n.type==='replace' && n.version===state.active && !CaseSelection.needsReview(n))actions.append(button('应用到 Word',()=>confirmReplacements([n])));
  box.append(actions);return box;
}
let migratingDrafts=false, triedLegacy=false;
async function migrateLocalInputs(){
  if(triedLegacy || migratingDrafts || !state.active)return;
  migratingDrafts=true;let changed=false;
  try{
    for(const {key,value} of CaseDrafts.legacy()){
      const match=/input\.note\.([^.]+)\.([^.]+)\.([^.]+)\.(\d+)(?:\.(.*))?$/.exec(key);
      if(!match)continue;
      const [,target,block,where,end,tail]=match,n=annotations().find(item=>item.id===where);
      let src=n?CaseSelection.source(n):target,parts=n?CaseSelection.segments(n):[{block,start:Number(where),end:Number(end)}];
      if(tail && tail!=='chapter'){
        const [from,...tokens]=tail.split('.');src=from;
        parts=tokens.map(t=>{const [block,start,end]=t.split('_');return {block,start:Number(start),end:Number(end)};});
      }
      const doc=version(src)?await getDoc(src):null;
      let valid=true;
      const segments=parts.map(part=>{
        const b=doc?.blocks.find(b=>b.id===part.block),chars=Array.from(b?.text||'');
        if(!b || !Number.isInteger(part.start) || part.end>chars.length)valid=false;
        return {...part,quote:chars.slice(part.start,part.end).join('')};
      });
      const first=segments[0];if(!first)continue;
      const anchor={...first,version:target,sourceVersion:src,segments,quote:segments.map(v=>v.quote).join('\n\n'),
        ...(n?{id:n.id}:{}),...(tail==='chapter'?{chapter:doc?.blocks.find(b=>b.id===block)?.text}:{}),
        type:value.type||'comment',retired:!valid || (!n && !/^\d+$/.test(where)),baseline:n?{type:n.type,note:n.note}:null};
      if(!CaseDrafts.list().some(d=>CaseDrafts.matches(d.anchor,anchor) && d.value===value.value))CaseDrafts.capture(anchor,value.value);
      localStorage.removeItem(key);changed=true;
    }
    triedLegacy=true;
  }catch(error){report(error);}
  finally{migratingDrafts=false;if(changed)renderNotes();}
}
function unsavedNotes(){
  if(!triedLegacy && !migratingDrafts && state.active)queueMicrotask(migrateLocalInputs);
  return CaseDrafts.list().filter(d=>{
    if(CaseDrafts.sameSaved(d,annotations())){if(writer?.recoveryToken!==d.token)CaseDrafts.remove(d.token,d.stamp);return false;}
    return true;
  });
}
function restorableDraft(d){
  const a=d.anchor,source=version(CaseSelection.source(a));
  if(d.retired || !source || a.version!==state.active || (d.sourceSha256 && d.sourceSha256!==source.sha256))return false;
  if(!a.id)return true;
  const saved=annotations().find(n=>n.id===a.id);
  return saved && ['ready','draft'].includes(saved.status) &&
    (!d.baseline || (d.baseline.type===saved.type && d.baseline.note===saved.note));
}
function recoveryCard(d){
  const a=d.anchor,box=node('article','item local-recovery'),meta=node('div','item-meta');
  const source=CaseSelection.source(a);meta.append(node('span','tag','本机输入草稿'),node('span','',source===a.version?a.version:source+' → '+a.version));
  box.append(meta,node('blockquote','',a.quote||'整段 / Word 对象'),node('div','txt',d.value||(d.type==='replace'?'删除选中文字':'空草稿')));
  const saved=a.id?annotations().find(n=>n.id===a.id):null;
  const canRestore=restorableDraft(d);
  const tools=node('div','item-act');
  tools.append(button(canRestore?'恢复编辑':'查看原输入',async()=>{
    if(!canRestore){
      const field=node('textarea');field.value=d.value;field.readOnly=true;field.rows=5;
      showAction('本机输入草稿',[node('p','','原稿或已保存批注已变化，可复制本次输入。'),field],'复制内容',async()=>{
        try{await navigator.clipboard.writeText(field.value);}catch{field.select();throw new Error('请按 ⌘C 复制当前输入。');}
      },'关闭');return;
    }
    const doc=await getDoc(source),parts=CaseSelection.segments(a);
    if(!parts.every(s=>{const b=doc.blocks.find(b=>b.id===s.block);return b && Array.from(b.text).slice(s.start,s.end).join('')===s.quote;})){
      throw new Error('已保留本机草稿。来源段落与记录不同，可在批注卡片中复制原输入。');
    }
    await locatePart(a,parts[0]);await openNote({...a,recovery:d},d.type,saved);
  }),button('丢弃本机草稿',()=>showAction('丢弃这次本机输入？',[node('blockquote','',d.value||'空草稿')],'丢弃本机输入',()=>{
    CaseDrafts.remove(d.token,d.stamp);closeAction();renderNotes();
  }),'danger'));box.append(tools);return box;
}
window.addEventListener('storage',e=>{if(e.key?.startsWith(storagePrefix+'note-recovery.') && !writer)renderNotes();});
function getReady(){return annotations().filter(n=>n.version===viewId && n.status==='ready');}
function renderNotes(){
  const allNotes=annotations(),recovery=unsavedNotes(),inChapter=new Map((currentSection()?.blocks||[]).map((b,i)=>[b.id,i]));
  const count=allNotes.filter(n=>n.version===viewId && n.status!=='resolved').length;
  const newCount=count+recovery.filter(d=>!allNotes.some(n=>n.id===d.anchor.id && n.version===viewId && n.status!=='resolved')).length;
  $('#notesBtn').firstChild.textContent=recovery.length?'批注 · 恢复草稿':'批注';
  $('#noteCount').textContent=String(newCount);$('#noteCount').hidden=!newCount;
  const key=currentSection()?.key,sourceChapters=new Map();
  function inScope(n) {
    if(noteScope==='all')return true;
    if(n.version!==viewId)return false;
    if(noteScope==='view')return true;
    const src=CaseSelection.source(n),parts=CaseSelection.segments(n);
    if(src===viewId)return parts.some(p=>inChapter.has(p.block));
    if(!sourceChapters.has(src)){
      const doc=knownDocs.get(src);
      if(!doc){getDoc(src).then(renderNotes).catch(report);sourceChapters.set(src,new Set());}
      else sourceChapters.set(src,new Set((sectionsFor(doc.blocks).find(g=>g.key===key)?.blocks||[]).map(b=>b.id)));
    }
    return parts.some(p=>sourceChapters.get(src).has(p.block));
  }
  const visible=allNotes.filter(n=>inScope(n) && !recovery.some(d=>d.anchor.id===n.id && restorableDraft(d)));
  if(noteOrder==='article')visible.sort((a,b)=>a.version.localeCompare(b.version)||a.block.localeCompare(b.block,'zh-CN',{numeric:true})||a.start-b.start);
  else visible.reverse();
  const activeScope=noteScope==='chapter' || (noteScope==='view' && flow==='all');
  $('#followText').disabled=noteOrder!=='article'||!activeScope;$('#followOption').hidden=$('#followText').disabled;
  for(const el of all('[data-nscope]'))el.setAttribute('aria-pressed',String(el.dataset.nscope===noteScope));
  for(const el of all('[data-order]'))el.setAttribute('aria-pressed',String(el.dataset.order===noteOrder));
  $('#panelCount').textContent=(visible.length+recovery.length)+' 条';$('#panelCount').hidden=!$('#followOption').hidden;
  const list=$('#noteList');list.replaceChildren(...recovery.map(recoveryCard),...visible.map(noteCard));
  if(!visible.length && !recovery.length)list.append(node('div','p-empty','暂无批注。选中正文即可写下修改意见。'));
  for(const batch of [...state.batches||[]].reverse()){
    if(noteScope!=='all' && batch.version!==viewId)continue;
    const card=node('div','batch-copy');
    card.append(button(batch.id+' · 查看批注交接说明',()=>showHandoff(batch.handoff||batch.path),'linkbtn'));list.append(card);
  }
  const replacements=getReady().filter(n=>n.type==='replace' && !CaseSelection.needsReview(n));
  if(live() && replacements.length>1 && noteScope!=='all')list.prepend(button('应用本稿 '+replacements.length+' 条逐字替换',()=>confirmReplacements(replacements),'bulk-replace'));
  updatePanelStats();
  window.CaseNotesFollow?.refresh();
}
function updatePanelStats(){
  const pending=getReady(),enabled=live()&&pending.length>0;
  $('#submitBtn').disabled=!enabled;
  $('#submitCount').textContent=String(pending.length);$('#submitCount').hidden=!enabled;
}
function showHandoff(handoff) {
  const message=node('p','','将下面这段话发到此项目的写作助手对话框，助手即可读取已提交的批注。');
  const field=node('textarea');field.value=handoff||'';field.readOnly=true;field.rows=4;field.setAttribute('aria-label','批注交接说明');
  showAction('交给写作助手 改稿',[message,field],'复制交接说明',async()=>{
    try{await navigator.clipboard.writeText(field.value);toast('交接说明已复制。');}
    catch{field.select();throw new Error('已选中交接说明，请按 ⌘C 复制。');}
  },'关闭');
}
async function confirmSubmit(){
  if(writer)await foldWriter();
  const pending=getReady();if(!pending.length)return;
  const list=node('ul','action-rows');
  const inputs=pending.map(n=>{
    const item=node('li'),label=node('label'),check=node('input');check.type='checkbox';check.checked=true;
    label.append(check,document.createTextNode(' '+(n.type==='replace'?'逐字替换':'修改意见')+' · '+(n.quote||'整段').slice(0,65)));
    item.append(label,node('p','inline-meta',n.note||(n.type==='replace'?'删除选中文字':'')));list.append(item);return [n,check];
  });
  showAction('提交批注',[node('p','','选择要交给写作助手 的批注。提交后会生成本轮的交接说明。'),list],'生成交接说明',async()=>{
    const ids=inputs.filter(([,check])=>check.checked).map(([n])=>n.id);
    if(!ids.length)throw new Error('请至少选一条批注。');
    const out=await mutate('submit',{version:viewId,ids});await render(true);showHandoff(out.handoff);
  });
}
function overview(edits){
  const ul=node('ul','action-rows');
  for(const e of edits) {
    const li=node('li');
    li.append(node('p','snippet',e.old.slice(0,100)||'空段落'),node('p','',e.text.slice(0,120)||'清空段落文字'));ul.append(li);
  }
  return ul;
}
async function generateVersion(edits,resolvedIds=[]){
  const before=viewId;
  const result=await mutate('edit',{version:before,edits,resolvedIds});
  viewId=state.active;leftId=leftDefault(viewId);compare=!!leftId;
  await render();toast('新版 Word 已生成。可下载或打开文件所在位置。');
  if(result.handoff)showHandoff(result.handoff);
}
async function finishWriterForVersionChange(){
  if(!writer)return;
  if(writer.mode==='edit')await saveWriter();
  else await foldWriter();
}
async function confirmReplacements(notes){
  await finishWriterForVersionChange();
  if(!live())throw new Error('请切回当前工作稿后再应用替换。');
  notes=notes.map(n=>annotations().find(current=>current.id===n.id));
  if(notes.some(n=>!n || n.status!=='ready' || n.type!=='replace' || n.version!==viewId))throw new Error('这条替换批注已变化，请先核对并保存再应用。');
  const existing=staged(viewId);
  const overlaps=new Set(existing.map(e=>e.id));
  const grouped=new Map();
  for(const n of notes){
    if(CaseSelection.needsReview(n))throw new Error('请将跨段或旧稿的替换交给写作助手，在当前工作稿上处理。');
    if(overlaps.has(n.block))throw new Error('这一段已有暂存文字。请先处理暂存段落。');
    if(!grouped.has(n.block))grouped.set(n.block,[]);
    grouped.get(n.block).push(n);
  }
  const edits=[...existing];
  for(const [id,notes] of grouped) {
    const b=blockById(id);
    if(!b?.editable)throw new Error('这个段落含有受保护的 Word 对象，可将意见提交给写作助手。');
    const chars=Array.from(b.text);let endLimit=chars.length;
    for(const n of [...notes].sort((a,b)=>b.start-a.start)) {
      if(n.end>endLimit || chars.slice(n.start,n.end).join('')!==n.quote)throw new Error('替换选区发生重叠或原句已变化，请重新选中原文。');
      chars.splice(n.start,n.end-n.start,...Array.from(n.note));endLimit=n.start;
    }
    edits.push({id,old:b.text,text:chars.join('')});
  }
  showAction('应用替换并生成 Word',[node('p','','共写入 '+edits.length+' 个段落，包括本稿已暂存的文字。'),overview(edits)],'生成新版 Word',()=>generateVersion(edits,notes.map(n=>n.id)));
}
async function confirmStaged(){
  await finishWriterForVersionChange();
  const id=viewId,items=staged(id);
  if(!items.length)return;
  const list=overview(items);
  Array.from(list.children).forEach((li,i)=>li.append(button('撤销这段暂存',async()=>{
    await putStaged(id,staged(id).filter(e=>e.id!==items[i].id));await render(true);
    if(staged(id).length)await confirmStaged();else closeAction();
  },'text-btn')));
  if(!live())return showAction('历史稿的暂存文字',[node('p','','可复制这些文字到当前工作稿。'),list],'关闭',null,'');
  showAction('生成新版 Word',[node('p','','将在当前工作稿上写入 '+items.length+' 个段落的修改，旧稿保存在稿次列表中。'),list],'生成新版 Word',()=>generateVersion(items));
}
async function pickVersion(id) {
  if(!version(id))return;
  if(writer)await foldWriter();
  viewId=id;leftId=leftDefault(id);
  compare=compare && !!leftId;
  await render(true);
}
async function showImport(file){
  if(!file)return;
  if(!/\.docx$/i.test(file.name))throw new Error('请选择 .docx 格式的 Word 文件。');
  await finishWriterForVersionChange();
  const intro=node('p','',file.name), choices=[];
  function option(value,title,description,checked) {
    const label=node('label','choice'), input=node('input');input.type='radio';input.name='importMode';input.value=value;input.checked=checked;
    label.append(input,document.createTextNode(' '+title),node('small','',description));choices.push(input);return label;
  }
  const content=[intro,option('base','导师发回的 Word，设为新底本','后续改字会沿用导师调整过的文字、插图和排版。',true)];
  if(state.active)content.push(option('working','我在 Word 中排好图的工作稿，继续本轮','保留本轮底本，接着审阅自己在 Word 里调整过的稿件。',false));
  const sent=node('select'), sentLabel=node('label','choice','当时发出的 Word');
  fillSelect(sent,recent(),viewId || state.active);sentLabel.append(sent);content.push(sentLabel);
  for(const choice of choices)choice.onchange=()=>{sentLabel.hidden=choices.find(c=>c.checked).value!=='base';};

  if(staged(state.active).length || annotations().some(n=>n.version===state.active && ['ready','draft'].includes(n.status)))content.push(node('p','hint','当前稿有暂存文字或待办批注，导入后可从原稿次回看。'));
  const parent=state.active, revision=state.revision;
  showAction('导入这份 Word',content,'导入并打开',async()=>{
    if(busy)throw new Error('正在写入，请稍候。');
    const query=new URLSearchParams({name:file.name,revision:String(revision)});
    if(choices.find(c=>c.checked).value==='base')query.set('sent',sent.value);
    if(choices.find(c=>c.checked).value==='working'){query.set('mode','working');query.set('parent',parent);}
    busy=true;
    let out;
    try{out=await request('/api/import?'+query,{method:'POST',headers:{'Content-Type':'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},body:file});}finally{busy=false;}
    state=out.state;viewId=state.active;leftId=leftDefault(viewId);compare=!!leftId && parent!==viewId;await render();toast('已打开导入的 Word。');
  });
}
async function refresh(initial=false){
  const next=await request('/api/state');
  if(!initial && next.revision===state.revision)return;
  const old=state.active,follow=!viewId || old===viewId;
  state=next;
  if(initial){
    viewId=prefs.viewId && prefs.viewId!==prefs.active && version(prefs.viewId)?prefs.viewId:state.active;
    leftId=prefs.viewId===viewId && prefs.leftId!==viewId && version(prefs.leftId)?prefs.leftId:leftDefault(viewId);
    compare=!!leftId && (typeof prefs.compare==='boolean'?prefs.compare:viewId!==state.base);
  }else if(!version(viewId) || (follow && old!==state.active)){
    viewId=state.active;leftId=leftDefault(viewId);compare=compare && !!leftId;
  }
  await render(!initial);
  if(initial){const last=recall('position');if(last?.id===viewId && last.flow===flow && (flow==='all' || readingKey(last.section)===currentSection()?.key))restoreReadingAnchor(last.anchor);}
}
$('#importBtn').textContent='导入 Word';
$('#importBtn').onclick=()=>$('#importFile').click();
$('#importFile').onchange=handle(e=>{const file=e.target.files[0];e.target.value='';return showImport(file);});
$('#downloadBtn').onclick=()=>{ $('#more').open=false; const a=node('a');a.href='/api/download?id='+encodeURIComponent(viewId);a.download=version(viewId)?.filename||'工作稿.docx';a.click(); };
$('#revealBtn').onclick=handle(async()=>{await request('/api/reveal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({version:viewId})});});
$('#adoptBtn').onclick=handle(async()=>{ $('#more').open=false;await finishWriterForVersionChange();const id=viewId;showAction('以这份稿件开始新一轮',[node('p','','「'+getName(id)+'」将成为新一轮的对照底本。之前的批注和版本可以从历史稿次回看。')],'设为本轮底本',async()=>{
  await mutate('adopt',{version:id});viewId=state.active;leftId=leftDefault(viewId);compare=false;await render();toast('已开始新一轮。');
});});
$('#tocBtn').onclick=()=>{toggleOutline($('#outline').hidden);saveReading();};
for(const el of all('[data-flow]'))el.onclick=handle(async()=>{
  if(flow===el.dataset.flow)return;
  if(writer)await foldWriter();
  const visible=firstVisibleRight(),group=visible?sectionForBlock(visible.block):null;
  if(group)sectionTitle=group.title;
  flow=el.dataset.flow;saveReading();await render();restoreReadingAnchor(visible);
});
for(const el of all('[data-side]'))el.onclick=()=>{selectSide(el.dataset.side);saveReading();savePosition();};
for(const el of all('[data-nscope]'))el.onclick=()=>{noteScope=el.dataset.nscope;renderNotes();};
for(const el of all('[data-order]'))el.onclick=()=>{noteOrder=el.dataset.order;saveReading();renderNotes();};
$('#followText').onchange=()=>{saveReading();window.CaseNotesFollow?.refresh();};
$('#bookPick').onchange=handle(e=>pickVersion(e.target.value==='base'?state.base:state.active));
$('#sync').onchange=()=>{saveReading();window.refreshPaneSync?.();};

$('#workLink').onclick=handle(()=>pickVersion(state.active));
$('#baseLink').onclick=handle(()=>pickVersion(state.base));
$('#versionPick').onchange=handle(e=>pickVersion(e.target.value));
$('#leftPick').onchange=handle(async e=>{if(writer)await foldWriter();leftId=e.target.value;await render(true);});
$('#readBtn').onclick=handle(async()=>{if(writer)await foldWriter();compare=false;await render(true);});
$('#compareBtn').onclick=handle(async()=>{if(writer)await foldWriter();if(!leftId)leftId=leftDefault(viewId);compare=!!leftId;await render(true);});
$('#highlight').onchange=()=>{saveReading();$('#panes').classList.toggle('highlight',$('#highlight').checked);};
$('#prevChange').onclick=()=>gotoChange(-1);$('#nextChange').onclick=()=>gotoChange(1);
$('#notesBtn').onclick=()=>showNotes($('#notes').hidden);
$('#closeNotes').onclick=()=>showNotes(false);
$('#submitBtn').onclick=handle(confirmSubmit);$('#commitBtn').onclick=handle(confirmStaged);
$('#closePicture').onclick=()=>$('#pictureDialog').close();
$('#panes').addEventListener('click',handle(async e=>{
  const marked=e.target.closest('[data-note]');
  if(!marked || getSelection()?.toString())return;
  const n=annotations().find(n=>n.id===marked.dataset.note);if(!n)return;
  if(n.version===viewId && live() && ['draft','ready'].includes(n.status))openNote(n,n.type,n);
  else{showNotes(true);noteScope='all';renderNotes();toast(n.note||'删除选中文字');}
}));
document.addEventListener('click',e=>{if(!e.target.closest('#more'))$('#more').open=false;});
let refreshing=false;
async function backgroundRefresh(){
  if(document.hidden || refreshing || busy || writer || action || $('#pictureDialog').open || getSelection()?.toString())return;
  refreshing=true;
  try{await refresh();}catch(error){$('#fileStatus').textContent='连接中断，请重新打开启动程序或刷新页面。';}
  finally{refreshing=false;}
}
window.addEventListener('focus',backgroundRefresh);
window.addEventListener('pagehide',savePosition);
document.addEventListener('visibilitychange',backgroundRefresh);
setInterval(backgroundRefresh,15000);
$('#sync').checked=prefs.sync!==false;$('#highlight').checked=prefs.hl!==false;$('#followText').checked=prefs.follow===true;
toggleOutline(innerWidth>760 && prefs.toc!==false);
new ResizeObserver(adjustPaneWidth).observe($('#panes'));
refresh(true).catch(error=>{$('#panes').replaceChildren(node('div','empty','读取失败。'+error.message));});
