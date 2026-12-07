/* Keep the selected line and its marginal note together without measuring the manuscript on scroll. */
(() => {
  'use strict';
  let session = null;
  let readingSide = 'right';
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function stop() {
    if (!session) return;
    const {events, observer, frame, track, entries} = session;
    events.abort();
    observer.disconnect();
    cancelAnimationFrame(frame);
    for (const {card, origin} of entries) {
      if (origin.parentNode) origin.replaceWith(card);
      card.style.removeProperty('top');
    }
    track.remove();
    session = null;
  }

  function follow(pane, list) {
    const cards = [...list.querySelectorAll('.note-card[data-block][data-version]')];
    if (!cards.length || !pane.clientWidth) return;
    const blocks = new Map(), marks = new Map(), rows = new Map();
    const panes = [pane];
    const other = document.querySelector(readingSide === 'right' ? '.left .scroller' : '.right .scroller');
    if (other?.clientWidth && document.querySelector('#sync')?.checked) panes.push(other);
    for (const container of panes) {
      for (const words of container.querySelectorAll('.words[data-version][data-block]')) {
        const key = words.dataset.version + '/' + words.dataset.block;
        if (!blocks.has(key)) blocks.set(key, words);
      }
      for (const mark of container.querySelectorAll('.marked[data-note]')) {
        if (!marks.has(mark.dataset.note)) marks.set(mark.dataset.note, mark);
      }
    }
    for (const row of pane.querySelectorAll('.block[data-row]')) rows.set(row.dataset.row, row);
    const entries = [];
    const track = document.createElement('div');
    track.className = 'follow-track case-follow-track';
    for (const card of cards) {
      const block = blocks.get(card.dataset.version + '/' + card.dataset.block);
      if (!block || !block.getClientRects().length) continue;
      const sourceRow = block.closest('.block');
      const mappedRow = pane.contains(block) ? null : rows.get(sourceRow.dataset.row);
      if (!mappedRow && !pane.contains(block)) continue;
      const origin = document.createComment('批注位置');
      card.replaceWith(origin);
      track.append(card);
      entries.push({card, origin, sourceRow, mappedRow, target: marks.get(card.dataset.noteId) || block});
    }
    if (!entries.length) return;
    list.prepend(track);
    const events = new AbortController();
    const options = {passive:true, signal:events.signal};
    const observer = new ResizeObserver(invalidate);
    const state = {events, observer, entries, track, frame:0};
    session = state;
    let dirty = true, scale = 1, viewHeight = 0, maxScroll = 0, knots = [];
    let written = list.scrollTop, manualAt = 0, manualOffset = 0;

    function measure() {
      const paneTop = pane.getBoundingClientRect().top - pane.scrollTop;
      viewHeight = pane.clientHeight;
      scale = list.clientHeight / Math.max(1, viewHeight);
      for (const item of entries) {
        const rect = item.target.getClientRects()[0] || item.target.getBoundingClientRect();
        let top = rect.top;
        if (item.mappedRow) {
          const source = item.sourceRow.getBoundingClientRect(), peer = item.mappedRow.getBoundingClientRect();
          top = peer.top + (top - source.top) * peer.height / Math.max(1, source.height);
        }
        item.sourceTop = Math.max(0, top - paneTop);
        item.height = item.card.getBoundingClientRect().height;
      }
      entries.sort((a,b) => a.sourceTop - b.sourceTop);
      knots = [{source:0, top:0}];
      let lastBottom = 0, extra = 0;
      for (const item of entries) {
        const y = item.sourceTop;
        const top = Math.max(y * scale + extra, lastBottom);
        item.card.style.top = top + 'px';
        const previous = knots[knots.length-1];
        if (y > previous.source + 1) knots.push({source:y, top});
        lastBottom = top + item.height + 8;
        extra = Math.max(extra, top - y * scale);
      }
      const height = Math.max(pane.scrollHeight * scale + extra, lastBottom + list.clientHeight);
      track.style.height = Math.ceil(height) + 'px';
      maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
      dirty = false;
    }

    function atReadingLine() {
      const y = pane.scrollTop + viewHeight / 3;
      let lo = 0, hi = knots.length;
      while (lo + 1 < hi) {
        const middle = (lo + hi) >> 1;
        if (knots[middle].source <= y) lo = middle;
        else hi = middle;
      }
      const a = knots[lo], b = knots[lo+1];
      return a.top + (y - a.source) * (b ? (b.top - a.top)/(b.source - a.source) : scale);
    }

    function update() {
      state.frame = 0;
      if (!pane.isConnected || !track.isConnected || session !== state) return;
      if (dirty) measure();
      const hold = Math.max(0, 1 - Math.abs(pane.scrollTop - manualAt) / Math.max(1, viewHeight * .6));
      if (!hold) manualOffset = 0;
      const next = clamp(atReadingLine() + manualOffset * hold, 0, maxScroll);
      if (Math.abs(list.scrollTop - next) > .5) list.scrollTop = next;
      written = list.scrollTop;
    }
    function schedule() {
      if (!state.frame && session === state) state.frame = requestAnimationFrame(update);
    }
    function invalidate() { dirty = true; schedule(); }
    pane.addEventListener('scroll', schedule, options);
    pane.addEventListener('load', invalidate, {...options, capture:true});
    list.addEventListener('scroll', () => {
      if (dirty || !knots.length || Math.abs(list.scrollTop - written) <= 1) return;
      manualAt = pane.scrollTop;
      manualOffset = list.scrollTop - atReadingLine();
      written = list.scrollTop;
    }, options);
    observer.observe(pane);
    observer.observe(list);
    for (const paper of pane.querySelectorAll('.paper')) observer.observe(paper);
    for (const item of entries) observer.observe(item.card);
    schedule();
  }

  function refresh() {
    stop();
    const toggle = document.querySelector('#followText');
    if (!toggle?.checked || toggle.disabled || !toggle.getClientRects().length) return;
    let pane = document.querySelector('.' + readingSide + ' .scroller');
    if (!pane?.clientWidth) {
      readingSide = document.querySelector('.right .scroller')?.clientWidth ? 'right' : 'left';
      pane = document.querySelector('.' + readingSide + ' .scroller');
    }
    const list = document.querySelector('#notes .p-body');
    if (pane && list && list.clientHeight) follow(pane, list);
  }
  function selectPane(event) {
    if (!document.querySelector('#followText')?.checked) return;
    const pane = event.target.closest?.('.scroller');
    if (!pane) return;
    const side = pane.closest('.left') ? 'left' : 'right';
    if (side !== readingSide) { readingSide = side; refresh(); }
  }
  for (const name of ['wheel', 'pointerdown', 'focusin']) {
    document.addEventListener(name, selectPane, {passive:true});
  }
  document.addEventListener('change', event => { if (event.target.id === 'sync') refresh(); });
  window.CaseNotesFollow = {refresh};
})();
