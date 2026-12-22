const { ipcRenderer: ipc } = require('electron');

// The two paths use identical cubic segments so Chromium interpolates the
// entire clipping mask, including reversals partway through a transition.
function contour(x, w, h, expanded) {
  const lip = Math.min(5, w / 4, h / 4);
  const r = Math.min(expanded ? 24 : 13, (w - 2 * lip) / 2, h - lip);
  const left = x + lip, right = x + w - lip;
  const k = 0.55228475, corner = r * (1 - k);
  return [
    `M${x} 0 H${x+w}`,
    `C${x+w-k*lip} 0 ${right} ${lip*(1-k)} ${right} ${lip}`,
    `V${h-r} C${right} ${h-corner} ${right-corner} ${h} ${right-r} ${h}`,
    `H${left+r} C${left+corner} ${h} ${left} ${h-corner} ${left} ${h-r}`,
    `V${lip} C${left} ${lip*(1-k)} ${x+k*lip} 0 ${x} 0 Z`,
  ].join(' ');
}

const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function entryView(entry, query) {
  const row = document.createElement('article');
  row.dataset.id = String(entry.id);
  const speaker = entry.source === 'system';
  const dictation = entry.source === 'dictation';
  const icon = dictation ? 'M1 3H15V13H1ZM3 6H4M6 6H7M9 6H10M12 6H13M3 8H4M6 8H7M9 8H10M12 8H13M5 10.5H11'
    : speaker ? 'M1 6H4L8 2V14L4 10H1ZM10 5Q13 8 10 11M12 3Q17 8 12 13'
    : 'M5.5 4a2.5 2.5 0 0 1 5 0V8a2.5 2.5 0 0 1-5 0ZM3 8a5 5 0 0 0 10 0M8 13V15M5 15H11';
  // Keep transcripts and window titles out of HTML markup.
  row.innerHTML = `<header><svg width="11" height="11" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.4" fill="none">
    <title>${dictation ? 'Dictation' : speaker ? 'Speaker' : 'Microphone'} audio</title><path d="${icon}"/></svg><span></span><time></time></header><p></p>`;
  const label = row.querySelector('span');
  label.textContent = entry.app && entry.title && entry.title !== entry.app ? entry.app + ' · ' + entry.title : entry.app;
  if (label.textContent) label.title = 'Active window when captured: ' + label.textContent;
  row.querySelector('time').textContent = (entry.id < 0 ? 'Live · ' : '') + date.format(entry.startedAt);
  const p = row.querySelector('p');
  let start = 0;
  if (query) {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const match of entry.text.matchAll(new RegExp(escaped, 'giu'))) {
      const mark = document.createElement('mark');
      mark.textContent = match[0];
      p.append(entry.text.slice(start, match.index), mark);
      start = match.index + match[0].length;
    }
  }
  p.append(entry.text.slice(start));
  return row;
}

window.addEventListener('DOMContentLoaded', () => {
  const find = selector => document.querySelector(selector);
  const main = find('main'), content = find('section'), search = find('input');
  const scroll = find('#scroll'), rows = find('#rows'), older = find('#older');
  const latest = find('#latest'), grip = find('#grip'), empty = find('#empty');
  const live = find('#live');
  let previews = [];
  function showLive() {
    // Keep finalized nodes (and their selections) intact. Browser scroll
    // anchoring stays on the saved rows while the preview changes height.
    const current = visible && search.hidden ? previews : [];
    live.replaceChildren(...current.map(entry => entryView(entry, '')));
    empty.hidden = !!(entries.length || current.length) || !find('#error').hidden;
  }
  ipc.on('feed:live', (_, batch) => {
    if (!visible) return;
    previews = batch.filter(entry => entry.id < 0);
    showLive();
  });
  let visible = false, compact, generation = 0, pending = false;
  let pointer = false, drag, scrolling = false, scrollTimer, debounce;
  let entries = [], query = '', loading = false;

  function mask(expanded) {
    const d = expanded ? contour(0, window.innerWidth, window.innerHeight, true)
      : contour(compact.x, compact.width, compact.height, false);
    main.style.clipPath = 'path("' + d + '")';
  }
  window.addEventListener('resize', () => {
    main.style.transition = 'none';
    if (compact) mask(visible);
  });

  function selected() {
    return !window.getSelection().isCollapsed;
  }
  function following() {
    return !pointer && !scrolling && !selected() && scroll.scrollTop <= 40;
  }
  function interaction() {
    ipc.send('feed:interacting', pointer || scrolling);
    if (pending && following()) refresh();
  }
  // Finalized captures are immutable. Only a new query changes their markup.
  // Remove obsolete IDs before walking the ordered list, so a deletion or
  // insertion doesn't move every subsequent node (or its text selection).
  function render(batch, append, hasMore, next) {
    if (next !== query) {
      query = next;
      rows.replaceChildren();
      entries = [];
    }
    if (append) {
      const seen = new Set(entries.map(e => e.id));
      for (const entry of batch) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        entries.push(entry);
        rows.append(entryView(entry, query));
      }
    } else {
      const incoming = new Map(batch.map(entry => [entry.id, entry]));
      const retained = new Map();
      for (const node of Array.from(rows.children)) {
        const id = Number(node.dataset.id);
        if (incoming.has(id)) retained.set(id, node);
        else node.remove();
      }
      let cursor = rows.firstElementChild;
      for (const entry of incoming.values()) {
        const node = retained.get(entry.id) ?? entryView(entry, query);
        if (node !== cursor) rows.insertBefore(node, cursor);
        cursor = node.nextElementSibling;
      }
      entries = Array.from(incoming.values());
      scroll.scrollTop = 0;
      latest.hidden = true;
      pending = false;
    }
    older.hidden = !hasMore;
    showLive();
    empty.textContent = query ? 'No matching captures' : 'No captures yet';
    find('aside').hidden = !query;
    find('aside').textContent = entries.length + (hasMore ? '+' : '') + ' results';
  }

  async function refresh(append = false, force = false) {
    if (!visible || (append && (loading || older.hidden || query !== search.value.trim()))) return;
    const version = ++generation;
    loading = true;
    const next = search.value.trim();
    try {
      const batch = await ipc.invoke('feed:search', next, append ? entries.length : 0);
      if (version !== generation) return;
      find('#error').hidden = true;
      if (!append && !force && !following()) {
        pending = true;
        const count = entries.length ? batch.findIndex(e => e.id === entries[0].id) : batch.length;
        latest.textContent = count > 0 ? count + ' new captures ↑' : 'Refresh captures ↑';
        latest.hidden = false;
        return;
      }
      render(batch, append, batch.length === 100, next);
    } catch {
      if (version === generation) {
        find('#error').hidden = false;
        empty.hidden = true;
      }
    } finally {
      if (version === generation) loading = false;
    }
  }
  latest.onclick = () => refresh(false, true);
  older.onclick = () => refresh(true);
  scroll.onscroll = () => {
    scrolling = true;
    interaction();
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => { scrolling = false; interaction(); }, 160);
    if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 80) refresh(true);
  };
  ipc.on('feed:changed', () => { if (visible) refresh(); });

  function searching(active) {
    search.hidden = !active;
    showLive();
    ipc.send('feed:searching', active);
    if (active) {
      search.focus();
      search.select();
    } else {
      search.value = '';
      clearTimeout(debounce);
      if (visible) refresh(false, true);
    }
  }
  search.oninput = () => {
    clearTimeout(debounce);
    generation++;
    debounce = setTimeout(() => refresh(false, true), 140);
  };
  window.addEventListener('keydown', event => {
    if (event.metaKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      searching(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (!search.hidden) searching(false);
      else ipc.send('feed:close');
    }
  });

  window.addEventListener('pointerdown', event => {
    ipc.send('feed:focus');
    pointer = true;
    interaction();
    if (event.target === grip) {
      grip.setPointerCapture(event.pointerId);
      drag = { y: event.screenY, height: window.innerHeight - compact.height };
    }
  });
  function resize(event, finished) {
    if (drag) ipc.send('feed:resize', Math.round(drag.height + event.screenY - drag.y), finished);
  }
  window.addEventListener('pointermove', event => resize(event, false));
  for (const name of ['pointerup', 'pointercancel']) window.addEventListener(name, event => {
    resize(event, true);
    drag = undefined;
    pointer = false;
    interaction();
  });
  grip.ondblclick = () => ipc.send('feed:resize', 190, true);

  ipc.on('feed:reveal', (_, state) => {
    compact = state.compact;
    content.style.paddingTop = compact.height + 'px';
    if (!main.style.clipPath) {
      mask(false);
      main.getBoundingClientRect();
    }
    visible = state.visible;
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : visible ? 320 : 220;
    const easing = visible ? 'cubic-bezier(.22,1,.36,1)' : 'ease-in-out';
    main.style.transition = `clip-path ${duration}ms ${easing}`;
    content.style.transition = `opacity ${duration * (visible ? .75 : .45)}ms ease-in-out`;
    content.style.opacity = visible ? '1' : '0';
    mask(visible);
    if (visible) {
      // Never flash a previous query or a since-deleted recording on reopen.
      rows.replaceChildren();
      entries = [];
      older.hidden = latest.hidden = find('aside').hidden = find('#error').hidden = true;
      empty.hidden = false;
      empty.textContent = 'Loading captures…';
      refresh(false, true);
    }
    else {
      generation++;
      clearTimeout(scrollTimer);
      previews = [];
      pointer = scrolling = pending = false;
      drag = undefined;
      interaction();
      searching(false);
      window.getSelection().removeAllRanges();
    }
  });
});
