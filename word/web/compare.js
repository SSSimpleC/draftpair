// 在本地对齐段落。相同的首尾段和唯一段落先作锚点，重复的短区域再逐段匹配。
window.CaseCompare = (() => {
  function keyOf(block) {
    // Keep the heading paired when a Word style changes its numbering space or full-width glyphs.
    // The renderer still compares the unmodified text and highlights these differences.
    if (block.kind === 'heading') return JSON.stringify([block.kind, block.level, block.text.normalize('NFKC').replace(/\s+/gu, '')]);
    return JSON.stringify([block.kind, block.text || (block.images || []).map(im => im.sha256 || im.part)]);
  }
  function shortPairs(a, b) {
    if (!a.length || !b.length) return [];
    const pairs = [];
    if (a.length * b.length > 1600000) {
      // Large repeated passages: preserve order without allocating a document-sized matrix.
      const occurrences = new Map(), cursors = new Map();
      b.forEach((value, j) => {
        if (!occurrences.has(value)) occurrences.set(value, []);
        occurrences.get(value).push(j);
      });
      let next = 0;
      a.forEach((value, i) => {
        const positions = occurrences.get(value);
        if (!positions) return;
        let k = cursors.get(value) || 0;
        while (k < positions.length && positions[k] < next) k++;
        if (k < positions.length) { pairs.push([i, positions[k]]); next = positions[k] + 1; }
        cursors.set(value, k + 1);
      });
      return pairs;
    }
    const width = b.length + 1;
    const dp = new Uint32Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; --i) {
      const line = i * width, below = line + width;
      for (let j = b.length - 1; j >= 0; --j)
        dp[line + j] = a[i] === b[j] ? dp[below + j + 1] + 1 : Math.max(dp[below + j], dp[line + j + 1]);
    }
    for (let i = 0, j = 0; i < a.length && j < b.length;) {
      if (a[i] === b[j]) pairs.push([i++, j++]);
      else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) i++;
      else j++;
    }
    return pairs;
  }
  function uniquePositions(seq) {
    const pos = new Map();
    seq.forEach((value, i) => pos.set(value, pos.has(value) ? -1 : i));
    return pos;
  }
  function paragraphAnchors(a, b) {
    const left = uniquePositions(a), right = uniquePositions(b);
    // Longest ordered sequence of anchors shared by both versions.
    const chain = [], tails = [], predecessor = [];
    a.forEach((value, i) => {
      const j = right.get(value);
      if (left.get(value) !== i || j == null || j < 0) return;
      let low = 0, high = tails.length;
      while (low < high) {
        const m = (low + high) >>> 1;
        if (chain[tails[m]][1] < j) low = m + 1; else high = m;
      }
      predecessor.push(low ? tails[low - 1] : -1);
      tails[low] = chain.length;
      chain.push([i, j]);
    });
    const result = [];
    for (let p = tails[tails.length - 1]; p != null && p >= 0; p = predecessor[p]) result.push(chain[p]);
    return result.reverse();
  }
  function pairBlocks(left, right) {
    const a = left.map(keyOf), b = right.map(keyOf);
    const pairs = [];
    let ai = 0, bi = 0;
    const addBefore = (x, y) => {
      while (ai < x || bi < y) pairs.push([ai < x ? left[ai++] : null, bi < y ? right[bi++] : null]);
    };
    for (const [x, y] of [...paragraphAnchors(a, b), [a.length, b.length]]) {
      const x0 = ai, y0 = bi;
      for (const [i, j] of shortPairs(a.slice(ai, x), b.slice(bi, y))) {
        addBefore(x0 + i, y0 + j);
        pairs.push([left[ai++], right[bi++]]);
      }
      addBefore(x, y);
      if (x < a.length) pairs.push([left[ai++], right[bi++]]);
    }
    return pairs;
  }
  function diffRanges(left, right) {
    const a = Array.from(left), b = Array.from(right);
    let p = 0, e = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    while (e < a.length - p && e < b.length - p && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
    const aa = a.slice(p, a.length - e), bb = b.slice(p, b.length - e), l = [], r = [];
    let x = 0, y = 0;
    for (const [i, j] of [...shortPairs(aa, bb), [aa.length, bb.length]]) {
      if (i > x) l.push({start:p + x, end:p + i, cls:'removed'});
      if (j > y) r.push({start:p + y, end:p + j, cls:'added'});
      x = i + 1; y = j + 1;
    }
    return [l, r];
  }

  // Each pane remains a native scroll container. Only the other pane is repositioned.
  function attach(left, right, enabled, onScroll) {
    const panes = [left, right], abort = new AbortController();
    const passive = {passive:true, signal:abort.signal};
    const pairRows = panes.map(p => new Map(Array.from(p.querySelectorAll('.block[data-row]'), el => [el.dataset.row, el])));
    const anchors = [[], []], previousTableRows = [null, null];
    for (const [id, a] of pairRows[0]) {
      const b = pairRows[1].get(id);
      if (!b || a.hidden || b.hidden || a.classList.contains('gap') || b.classList.contains('gap')) continue;
      const tableRows = [a.closest('tr'), b.closest('tr')];
      if (tableRows.some((tr, side) => tr && tr === previousTableRows[side])) continue;
      for (const side of [0, 1]) {
        anchors[side].push(tableRows[side] || (side ? b : a));
        previousTableRows[side] = tableRows[side];
      }
    }
    let layout = [], active = 1, visible = null, position = null, frame = 0, disposed = false;
    let savedTop = 0, savedSide = null, beforeReflow = null;
    let intended = null, intentAt = 0;
    const expected = [null, null];
    const last = anchors[0].length;
    function newLayout() {
      layout = panes.map((pane, side) => {
        const tops = new Float64Array(last);
        tops.fill(NaN);
        return {tops, viewport:pane.getBoundingClientRect().top, shown:pane.clientHeight > 0 && pane.clientWidth > 0,
                limit:Math.max(0, pane.scrollHeight - pane.clientHeight)};
      });
    }
    function yAt(side, index) {
      const g = layout[side];
      if (index < 0) return 0;
      if (index >= last) return g.limit;
      if (Number.isNaN(g.tops[index])) {
        const y = panes[side].scrollTop + anchors[side][index].getBoundingClientRect().top - g.viewport - 12;
        g.tops[index] = Math.max(0, Math.min(g.limit, y));
      }
      return g.tops[index];
    }
    function locate(side) {
      const y = panes[side].scrollTop, max = layout[side].limit;
      if (y < 1 || max < 1) return {index:-1, fraction:0};
      if (y >= max - 1) return {index:last, fraction:0};
      let low = 0, high = last;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (yAt(side, mid) <= y) low = mid + 1; else high = mid;
      }
      const start = yAt(side, low - 1);
      return {index:low - 1, fraction:(y - start) / Math.max(1, yAt(side, low) - start)};
    }
    function place(side, pos) {
      const from = yAt(side, pos.index), to = yAt(side, pos.index + 1);
      const y = from + (to - from) * pos.fraction;
      if (Math.abs(y - panes[side].scrollTop) < .6) return;
      expected[side] = y;
      panes[side].scrollTop = y;
    }
    function update() {
      frame = 0;
      if (disposed || !left.isConnected || !right.isConnected) return;
      if (!layout.length) newLayout();
      const shown = [layout[0].shown, layout[1].shown];
      if (!shown[0] && !shown[1]) return;
      const single = shown[0] === shown[1] ? null : (shown[0] ? 0 : 1);
      if (single !== null) {
        if (visible !== null && visible !== single && position && enabled()) place(single, position);
        active = single;
      }
      visible = single;
      if (!enabled()) { position = beforeReflow = null; return; }
      if (beforeReflow) { place(active, beforeReflow); beforeReflow = null; }
      position = locate(active);
      savedTop = panes[active].scrollTop;
      savedSide = active;
      if (single === null) place(1 - active, position);
    }
    function schedule() { if (!disposed && !frame) frame = requestAnimationFrame(update); }
    function invalidate() {
      // Keep the paragraph under the reader when an image, footnote, or viewport changes height.
      if (position && savedSide !== null && (Math.abs(panes[savedSide].scrollTop - savedTop) < 1 ||
          panes[savedSide].clientWidth === 0)) beforeReflow = position;
      layout = []; schedule();
    }
    for (const [side, pane] of panes.entries()) {
      function intent() {
        intended = active = side; intentAt = performance.now();expected[side] = null;
      }
      for (const event of ['wheel','pointerdown','touchstart','keydown']) pane.addEventListener(event, intent, passive);
      pane.addEventListener('scroll', () => {
        onScroll();
        const generated = expected[side] !== null && Math.abs(pane.scrollTop - expected[side]) <= 1;
        expected[side] = null;
        if (generated || !enabled()) return;
        if (intended !== null && intended !== side && performance.now() - intentAt < 140) return;
        beforeReflow = null;
        active = side;
        schedule();
      }, passive);
      for (const event of ['load','toggle']) pane.addEventListener(event, invalidate, {...passive,capture:true});
    }
    const resize = new ResizeObserver(invalidate);
    for (const pane of panes) {
      resize.observe(pane);
      for (const child of pane.children) resize.observe(child);
    }
    if (document.fonts) document.fonts.addEventListener('loadingdone', invalidate, passive);
    invalidate();
    return {
      refresh(side) {
        if (side === 'left' || side === 'right') active = side === 'left' ? 0 : 1;
        invalidate();
      },
      dispose() {
        disposed = true;cancelAnimationFrame(frame);resize.disconnect();abort.abort();
      }
    };
  }
  return {pairBlocks, diffRanges, attach};
})();
