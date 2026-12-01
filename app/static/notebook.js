// Jupyter notebooks in the file viewer: edit and run cells the way the VS Code notebook editor does.
// - UnivDashNotebook.mount(host, options) → controller, or null when the file is not a notebook this editor can open
// The kernel is a process on the server (one per notebook file). This script edits the cells, sends code over a
// WebSocket, draws what comes back and writes the .ipynb in the same form Jupyter writes it (sorted keys, indent 1).
(function () {
  'use strict';
  const { escapeHtml, api, toast } = window.UnivDash;
  const ui = () => window.UnivDashUI;
  const coarse = window.matchMedia('(pointer: coarse)').matches;
  const MAX_HIGHLIGHT = 60000;

  // ── text helpers ──────────────────────────────────────────────────────────
  const joined = (value) => (Array.isArray(value) ? value.join('') : typeof value === 'string' ? value : '');
  const lines = (text) => (text ? text.match(/[^\n]*\n|[^\n]+/g) || [] : []);
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
  const isJsonMime = (mime) => mime === 'application/json' || mime.endsWith('+json');

  // Carriage returns the way a terminal shows them (the server has the same function: fold_returns).
  function foldReturns(text) {
    if (!text.includes('\r')) return text;
    const parts = text.split('\n');
    const last = parts.length - 1;
    for (let i = 0; i < parts.length; i++) {
      let line = parts[i];
      if (!line.includes('\r')) continue;
      const stripped = line.replace(/\r+$/, '');
      const pending = i === last && stripped.length !== line.length ? '\r' : '';
      line = stripped;
      parts[i] = line.slice(line.lastIndexOf('\r') + 1) + pending;
    }
    return parts.join('\n');
  }

  // JSON the way Jupyter writes it: keys sorted, one space of indent, non-ASCII kept as it is.
  function stableJson(value, indent = '') {
    if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
    const inner = `${indent} `;
    if (Array.isArray(value)) {
      if (!value.length) return '[]';
      return `[\n${value.map((item) => inner + stableJson(item, inner)).join(',\n')}\n${indent}]`;
    }
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    if (!keys.length) return '{}';
    return `{\n${keys.map((key) => `${inner}${JSON.stringify(key)}: ${stableJson(value[key], inner)}`).join(',\n')}\n${indent}}`;
  }

  // ANSI colours (tracebacks, tqdm, coloured logs) → spans
  const ANSI = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
  const xterm = (n) => {
    if (n < 16) return null;
    if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
    const c = n - 16;
    const level = (x) => (x ? 55 + x * 40 : 0);
    return `rgb(${level(Math.floor(c / 36))},${level(Math.floor(c / 6) % 6)},${level(c % 6)})`;
  };
  function ansiHtml(text) {
    if (!text.includes('\x1b')) return escapeHtml(text);
    let out = '';
    let at = 0;
    let state = { fg: null, bg: null, bold: false, italic: false, underline: false, fgStyle: '', bgStyle: '' };
    const span = () => {
      const classes = [];
      if (state.fg !== null) classes.push(`ansi-fg-${state.fg}`);
      if (state.bg !== null) classes.push(`ansi-bg-${state.bg}`);
      if (state.bold) classes.push('ansi-bold');
      if (state.italic) classes.push('ansi-italic');
      if (state.underline) classes.push('ansi-underline');
      const style = `${state.fgStyle}${state.bgStyle}`;
      if (!classes.length && !style) return '';
      return `<span${classes.length ? ` class="${classes.join(' ')}"` : ''}${style ? ` style="${style}"` : ''}>`;
    };
    const emit = (chunk) => {
      if (!chunk) return;
      const tag = span();
      out += tag ? `${tag}${escapeHtml(chunk)}</span>` : escapeHtml(chunk);
    };
    text.replace(ANSI, (match, codes, index) => {
      emit(text.slice(at, index));
      at = index + match.length;
      if (codes === undefined) return '';
      const list = (codes || '0').split(';').map((code) => Number(code) || 0);
      for (let i = 0; i < list.length; i++) {
        const code = list[i];
        if (code === 0) state = { fg: null, bg: null, bold: false, italic: false, underline: false, fgStyle: '', bgStyle: '' };
        else if (code === 1) state.bold = true;
        else if (code === 3) state.italic = true;
        else if (code === 4) state.underline = true;
        else if (code === 22) state.bold = false;
        else if (code === 23) state.italic = false;
        else if (code === 24) state.underline = false;
        else if (code >= 30 && code <= 37) { state.fg = code - 30; state.fgStyle = ''; }
        else if (code >= 90 && code <= 97) { state.fg = code - 90 + 8; state.fgStyle = ''; }
        else if (code === 39) { state.fg = null; state.fgStyle = ''; }
        else if (code >= 40 && code <= 47) { state.bg = code - 40; state.bgStyle = ''; }
        else if (code >= 100 && code <= 107) { state.bg = code - 100 + 8; state.bgStyle = ''; }
        else if (code === 49) { state.bg = null; state.bgStyle = ''; }
        else if (code === 38 || code === 48) {
          let color = null;
          let basic = null;
          if (list[i + 1] === 5) { const n = list[i + 2] || 0; if (n < 16) basic = n; else color = xterm(n); i += 2; }
          else if (list[i + 1] === 2) { color = `rgb(${list[i + 2] || 0},${list[i + 3] || 0},${list[i + 4] || 0})`; i += 4; }
          if (code === 38) { state.fg = basic; state.fgStyle = color ? `color:${color};` : ''; }
          else { state.bg = basic; state.bgStyle = color ? `background:${color};` : ''; }
        }
      }
      return '';
    });
    emit(text.slice(at));
    return out;
  }

  // Jupyter counts the cursor in characters (code points), the browser in UTF-16 units.
  const toCodePoints = (text, pos) => Array.from(text.slice(0, pos)).length;
  function fromCodePoints(text, count) {
    let pos = 0;
    for (const ch of text) { if (count-- <= 0) break; pos += ch.length; }
    return pos;
  }

  // Typing through the browser's own editing command keeps the textarea's undo history.
  function replaceRange(area, start, end, text, select = 'end') {
    area.focus();
    area.setSelectionRange(start, end);
    let done = false;
    try { done = text === '' ? document.execCommand('delete') : document.execCommand('insertText', false, text); } catch (e) { done = false; }
    if (!done) { area.setRangeText(text, start, end, 'end'); area.dispatchEvent(new Event('input', { bubbles: true })); }
    if (select === 'select') area.setSelectionRange(start, start + text.length);
  }

  function highlight(code, language) {
    const hljs = window.hljs;
    if (hljs && code.length <= MAX_HIGHLIGHT && hljs.getLanguage(language)) {
      try { return hljs.highlight(code, { language, ignoreIllegals: true }).value; } catch (e) { /* plain text below */ }
    }
    return escapeHtml(code);
  }

  // ── the editor ────────────────────────────────────────────────────────────
  function mount(host, options) {
    let notebook;
    try { notebook = JSON.parse(options.file.content); } catch (e) { return null; }
    if (!notebook || typeof notebook !== 'object' || !Array.isArray(notebook.cells) || Number(notebook.nbformat) !== 4) return null;

    const path = options.path;
    const renderMarkdown = options.renderMarkdown;
    let cells = [];
    let mtimeNs = options.file.mtime_ns;
    let savedText = options.file.content;
    let dirty = false;
    let saving = false;
    let saveTimer = null;
    let conflict = false;
    let destroyed = false;
    let selected = 0;
    let overview = null;        // kernels this notebook can use (from the server)
    let session = null;         // the running kernel, if any
    let socket = null;
    let socketRetry = 0;
    let socketTimer = null;
    let starting = null;        // promise while a kernel is being started
    let pendingInput = null;
    let clipboard = null;
    const deleted = [];         // cells removed in this view, for undo
    let complete = null;        // open completion list
    let completeSeq = 0;
    let lastKey = { key: '', at: 0 };
    let language = (notebook.metadata?.kernelspec?.language || notebook.metadata?.language_info?.name || 'python').toLowerCase();
    const paint = new Map();    // cell → set of output indexes to redraw on the next frame
    let paintFrame = 0;

    host.classList.add('nbx');
    host.innerHTML = `
      <div class="nbx-bar">
        <button type="button" data-nb="add-code" title="${t('코드 셀 추가')}"><i class="fas fa-plus"></i><span>${t('코드')}</span></button>
        <button type="button" data-nb="add-md" data-short="M" title="${t('마크다운 셀 추가')}"><i class="fas fa-plus"></i><span>${t('마크다운')}</span></button>
        <span class="nbx-sep"></span>
        <button type="button" data-nb="run-all" title="${t('모든 셀 실행')}"><i class="fas fa-forward"></i><span>${t('모두 실행')}</span></button>
        <button type="button" data-nb="interrupt" title="${t('실행 중단 (인터럽트)')}"><i class="fas fa-stop"></i><span>${t('중단')}</span></button>
        <button type="button" data-nb="restart" title="${t('커널 다시 시작')}"><i class="fas fa-rotate-right"></i><span>${t('다시 시작')}</span></button>
        <button type="button" data-nb="clear-all" title="${t('모든 출력 지우기')}"><i class="fas fa-eraser"></i><span>${t('출력 지우기')}</span></button>
        <span class="nbx-grow"></span>
        <button type="button" data-nb="save" class="nbx-save" title="${t('저장 (Ctrl/⌘+S)')}"><i class="fas fa-floppy-disk"></i><span></span></button>
        <button type="button" data-nb="kernel" class="nbx-kernel" title="${t('커널 선택')}"><i class="nbx-dot"></i><span>${t('커널 선택')}</span></button>
      </div>
      <div class="nbx-banner hidden"></div>
      <div class="nbx-cells"></div>
      <div class="nbx-pop hidden" role="listbox"></div>`;
    const $ = (selector) => host.querySelector(selector);
    const listEl = $('.nbx-cells');
    const popEl = $('.nbx-pop');
    const bannerEl = $('.nbx-banner');

    // ── reading and writing the file ──
    function load(text) {
      const data = JSON.parse(text);
      notebook = data;
      const seen = new Set();
      cells = (data.cells || []).map((raw) => {
        let id = typeof raw.id === 'string' && raw.id && !seen.has(raw.id) ? raw.id : newId();
        while (seen.has(id)) id = newId();
        seen.add(id);
        const type = raw.cell_type === 'markdown' || raw.cell_type === 'raw' ? raw.cell_type : 'code';
        return {
          id, type, raw,
          source: joined(raw.source),
          outputs: type === 'code' ? (raw.outputs || []).map(normalizeOutput) : [],
          count: type === 'code' ? raw.execution_count ?? null : null,
          status: '', run: 0, started: null, ended: null, editing: false, collapsed: !!raw.metadata?.collapsed, outEls: [],
        };
      });
      if (!cells.length) cells.push(blankCell('code'));
      language = (data.metadata?.kernelspec?.language || data.metadata?.language_info?.name || language || 'python').toLowerCase();
    }
    function normalizeOutput(output) {
      const copy = { ...output };
      if (copy.output_type === 'stream') copy.text = joined(copy.text);
      else if (copy.data && typeof copy.data === 'object') {
        copy.data = { ...copy.data };
        for (const [mime, value] of Object.entries(copy.data)) if (Array.isArray(value) && !isJsonMime(mime)) copy.data[mime] = value.join('');
      }
      return copy;
    }
    function blankCell(type) {
      return { id: newId(), type, raw: { metadata: {} }, source: '', outputs: [], count: null, status: '', run: 0, started: null, ended: null, editing: false, collapsed: false, outEls: [] };
    }
    function serialize() {
      const out = { ...notebook };
      out.cells = cells.map((cell) => {
        const raw = { ...cell.raw, id: cell.id, cell_type: cell.type, metadata: { ...(cell.raw.metadata || {}) }, source: lines(cell.source) };
        if (cell.collapsed) raw.metadata.collapsed = true; else delete raw.metadata.collapsed;
        if (cell.type === 'code') {
          raw.execution_count = cell.count ?? null;
          raw.outputs = cell.outputs.map((output) => {
            const copy = { ...output };
            if (copy.output_type === 'stream') copy.text = lines(foldReturns(joined(copy.text)).replace(/\r$/, ''));
            else if (copy.data && typeof copy.data === 'object') {
              copy.data = { ...copy.data };
              for (const [mime, value] of Object.entries(copy.data)) if (typeof value === 'string' && !isJsonMime(mime)) copy.data[mime] = lines(value);
              copy.metadata = copy.metadata || {};
            }
            return copy;
          });
        } else {
          delete raw.execution_count;
          delete raw.outputs;
        }
        return raw;
      });
      out.metadata = { ...(notebook.metadata || {}) };
      const kernel = session?.kernel || null;
      if (kernel && session.language?.name) {
        out.metadata.kernelspec = { ...(out.metadata.kernelspec || {}), display_name: kernel.label, language: session.language.name, name: out.metadata.kernelspec?.name || 'python3' };
        out.metadata.language_info = { ...(out.metadata.language_info || {}), name: session.language.name, ...(session.language.version ? { version: session.language.version } : {}) };
      }
      out.nbformat = 4;
      out.nbformat_minor = Math.max(Number(notebook.nbformat_minor) || 0, 5);   // cell ids need 4.5
      return `${stableJson(out)}\n`;
    }

    function setSaveLabel(text) {
      const button = $('.nbx-save');
      const label = text || (dirty ? t('저장') : t('저장됨'));
      button.querySelector('span').textContent = label;
      button.classList.toggle('dirty', dirty);
    }
    function touch({ soon = false } = {}) {
      dirty = true;
      setSaveLabel();
      options.onDirty?.(true);
      clearTimeout(saveTimer);
      if (options.autoSave?.() !== false && !conflict) saveTimer = setTimeout(() => save({ auto: true }), soon ? 250 : 1500);
    }
    async function save({ auto = false, force = false, keepalive = false } = {}) {
      clearTimeout(saveTimer);
      if (saving) { if (dirty) saveTimer = setTimeout(() => save({ auto, force }), 400); return false; }
      const text = serialize();
      if (text === savedText && !force) { dirty = false; setSaveLabel(); options.onDirty?.(false); return true; }
      saving = true;
      setSaveLabel(t('저장 중…'));
      try {
        const body = JSON.stringify({ path, content: text, mtime_ns: mtimeNs, force });
        const response = await fetch('/api/fs/write', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, keepalive: keepalive && body.length < 60000 });
        const data = await response.json().catch(() => ({}));
        if (response.status === 401) { location.href = '/login'; return false; }
        if (response.status === 409) { showConflict(); return false; }
        if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : t('저장하지 못했습니다.'));
        mtimeNs = data.mtime_ns;
        savedText = text;
        conflict = false;
        bannerEl.classList.add('hidden');
        dirty = serialize() !== text;          // typed during the save
        options.onSaved?.({ content: text, mtime_ns: data.mtime_ns, size: data.size, mtime: data.mtime });
        options.onDirty?.(dirty);
        if (dirty) touch();
        if (!auto) toast(t('{name} 저장했습니다.', { name: path.split('/').pop() }), 'success');
        return true;
      } catch (error) {
        if (!auto) toast(error.message, 'error');
        else saveTimer = setTimeout(() => save({ auto: true }), 4000);
        return false;
      } finally {
        saving = false;
        if (!destroyed) setSaveLabel();
      }
    }
    function showConflict() {
      conflict = true;
      bannerEl.classList.remove('hidden');
      bannerEl.innerHTML = `<i class="fas fa-triangle-exclamation"></i><span>${t('이 노트북이 다른 곳(에이전트 등)에서 바뀌었습니다. 저장을 멈췄습니다.')}</span>
        <button type="button" data-nb="conflict-overwrite">${t('내 것으로 덮어쓰기')}</button><button type="button" data-nb="conflict-reload">${t('파일 내용으로 다시 불러오기')}</button>`;
    }
    // The viewer noticed that the file changed on disk.
    function changedOnDisk(file) {
      if (file.mtime_ns === mtimeNs) return;
      if (saving) return;                 // our own save; the next check compares again
      if (dirty) { showConflict(); return; }
      reload(file);
    }
    function reload(file) {
      const keep = new Map(cells.map((cell) => [cell.id, cell]));
      try { load(file.content); } catch (e) { toast(t('노트북(ipynb)을 읽지 못했습니다.'), 'error'); return; }
      for (const cell of cells) {           // cells still running keep what the kernel sent so far
        const old = keep.get(cell.id);
        if (old && (old.status === 'queued' || old.status === 'running')) Object.assign(cell, { outputs: old.outputs, status: old.status, run: old.run, started: old.started, count: old.count });
      }
      mtimeNs = file.mtime_ns;
      savedText = file.content;
      dirty = false;
      conflict = false;
      bannerEl.classList.add('hidden');
      selected = Math.min(selected, cells.length - 1);
      renderAll();
      setSaveLabel();
    }

    // ── drawing cells ──
    const indexOf = (cell) => cells.indexOf(cell);
    const cellOf = (node) => { const el = node?.closest?.('.nbx-cell'); return el ? cells.find((cell) => cell.id === el.dataset.id) : null; };
    const elOf = (cell) => listEl.querySelector(`.nbx-cell[data-id="${cell.id}"]`);

    function renderAll() {
      listEl.innerHTML = '';
      cells.forEach((cell) => listEl.appendChild(buildCell(cell)));
      select(Math.max(0, Math.min(selected, cells.length - 1)), { focus: false, scroll: false });
    }
    const adderHtml = () => `<div class="nbx-adder"><button type="button" data-nb="insert-code"><i class="fas fa-plus"></i> ${t('코드')}</button><button type="button" data-nb="insert-md"><i class="fas fa-plus"></i> ${t('마크다운')}</button></div>`;
    function buildCell(cell) {
      const el = document.createElement('div');
      el.className = `nbx-cell ${cell.type}`;
      el.dataset.id = cell.id;
      el.tabIndex = -1;
      el.innerHTML = `
        <div class="nbx-side"><button type="button" class="nbx-run" data-nb="run" title="${t('셀 실행 (Ctrl+Enter)')}" aria-label="${t('셀 실행')}"><i class="fas fa-play"></i></button><span class="nbx-count"></span></div>
        <div class="nbx-main">
          <div class="nbx-tools">
            <button type="button" data-nb="run-above" title="${t('위 셀 모두 실행')}"><i class="fas fa-angles-up"></i></button>
            <button type="button" data-nb="run-below" title="${t('이 셀부터 아래 모두 실행')}"><i class="fas fa-angles-down"></i></button>
            <button type="button" data-nb="up" title="${t('위로 이동 (Alt+↑)')}"><i class="fas fa-arrow-up"></i></button>
            <button type="button" data-nb="down" title="${t('아래로 이동 (Alt+↓)')}"><i class="fas fa-arrow-down"></i></button>
            <button type="button" data-nb="type" title="${t('코드 / 마크다운 전환')}"><i class="fas ${cell.type === 'code' ? 'fa-font' : 'fa-code'}"></i></button>
            <button type="button" data-nb="clear" title="${t('이 셀의 출력 지우기')}"><i class="fas fa-eraser"></i></button>
            <button type="button" data-nb="more" title="${t('더 보기')}"><i class="fas fa-ellipsis"></i></button>
            <button type="button" data-nb="delete" title="${t('셀 삭제')}"><i class="fas fa-trash-can"></i></button>
          </div>
          <div class="nbx-ed"><pre class="nbx-hl" aria-hidden="true"><code class="hljs"></code></pre>
            <textarea spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" aria-label="${t('셀 내용')}"></textarea></div>
          <div class="nbx-md"></div>
          <div class="nbx-status"></div>
          <div class="nbx-input hidden"></div>
          <div class="nbx-outs"></div>
        </div>${adderHtml()}`;
      const area = el.querySelector('textarea');
      area.value = cell.source;
      paintSource(cell, el);
      paintMode(cell, el);
      paintStatus(cell, el);
      paintOutputs(cell, el);
      return el;
    }
    function paintSource(cell, el = elOf(cell)) {
      if (!el) return;
      const code = el.querySelector('.nbx-hl code');
      // a trailing line break alone draws no line: the space keeps the layer as tall as the textarea
      code.innerHTML = highlight(cell.source, cell.type === 'code' ? language : 'markdown') + (!cell.source || cell.source.endsWith('\n') ? ' ' : '');
    }
    function paintMode(cell, el = elOf(cell)) {
      if (!el) return;
      const rendered = cell.type === 'markdown' && !cell.editing;
      el.classList.toggle('rendered', rendered);
      el.classList.toggle('editing', !!cell.editing);
      if (rendered) {
        const html = cell.source.trim() ? renderMarkdown(cell.source) : null;
        el.querySelector('.nbx-md').innerHTML = html || `<p class="nbx-empty">${cell.source.trim() ? escapeHtml(cell.source) : t('빈 마크다운 셀입니다. 두 번 눌러 편집하십시오.')}</p>`;
      }
    }
    const seconds = (value) => (value < 10 ? `${value.toFixed(1)}s` : value < 60 ? `${Math.round(value)}s` : `${Math.floor(value / 60)}m ${Math.round(value % 60)}s`);
    function paintStatus(cell, el = elOf(cell)) {
      if (!el) return;
      el.classList.toggle('queued', cell.status === 'queued');
      el.classList.toggle('running', cell.status === 'running');
      el.querySelector('.nbx-count').textContent = cell.type === 'code' ? `[${cell.status === 'running' || cell.status === 'queued' ? '*' : cell.count ?? ' '}]` : '';
      const run = el.querySelector('.nbx-run');
      const busy = cell.status === 'running' || cell.status === 'queued';
      run.innerHTML = `<i class="fas ${busy ? 'fa-stop' : 'fa-play'}"></i>`;
      run.title = busy ? t('실행 중단') : t('셀 실행 (Ctrl+Enter)');
      const status = el.querySelector('.nbx-status');
      const took = cell.started && cell.ended ? seconds(cell.ended - cell.started) : '';
      if (cell.status === 'queued') status.innerHTML = `<i class="fas fa-clock"></i> ${t('실행 대기')}`;
      else if (cell.status === 'running') status.innerHTML = `<i class="fas fa-circle-notch fa-spin"></i> <span class="nbx-timer">${cell.started ? seconds(Date.now() / 1000 - cell.started) : ''}</span>`;
      else if (cell.status === 'ok') status.innerHTML = `<i class="fas fa-check ok"></i> ${took}`;
      else if (cell.status === 'error') status.innerHTML = `<i class="fas fa-xmark err"></i> ${took}`;
      else if (cell.status === 'aborted') status.innerHTML = `<i class="fas fa-ban"></i> ${t('실행되지 않음')}`;
      else status.innerHTML = '';
    }
    const timer = setInterval(() => {
      for (const cell of cells) {
        if (cell.status !== 'running' || !cell.started) continue;
        const node = elOf(cell)?.querySelector('.nbx-timer');
        if (node) node.textContent = seconds(Date.now() / 1000 - cell.started);
      }
    }, 500);

    // ── outputs ──
    const sanitize = (html, extra = {}) => window.DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'script', 'iframe', 'form', 'link', 'object', 'embed', 'meta', 'base'], ...extra });
    function outputHtml(output) {
      const type = output.output_type;
      if (type === 'stream') return `<pre class="nbx-o nbx-text ${output.name === 'stderr' ? 'err' : ''}">${ansiHtml(foldReturns(joined(output.text)).replace(/\r$/, ''))}</pre>`;
      if (type === 'error') {
        const trace = (output.traceback || []).join('\n') || `${output.ename}: ${output.evalue}`;
        return `<pre class="nbx-o nbx-text nbx-trace">${ansiHtml(trace)}</pre>`;
      }
      const data = output.data || {};
      const text = (mime) => joined(data[mime]);
      for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
        if (data[mime]) {
          const meta = output.metadata?.[mime] || {};
          const size = meta.width ? ` width="${Number(meta.width) || ''}"` : '';
          return `<div class="nbx-o"><img class="nbx-img${output.metadata?.needs_background === 'dark' ? ' dark' : ''}"${size} src="data:${mime};base64,${text(mime).replace(/\s/g, '')}" alt=""></div>`;
        }
      }
      if (data['image/svg+xml'] && window.DOMPurify) return `<div class="nbx-o nbx-svg">${window.DOMPurify.sanitize(text('image/svg+xml'), { USE_PROFILES: { svg: true, svgFilters: true } })}</div>`;
      if (data['text/html'] && window.DOMPurify) {
        const html = text('text/html');
        const clean = sanitize(html);
        const scripted = /<script[\s>]/i.test(html) || /<iframe[\s>]/i.test(html);
        if (!scripted || clean.replace(/<[^>]*>/g, '').trim()) {
          return `<div class="nbx-o nbx-html">${clean}</div>${scripted ? `<p class="nbx-note">${t('스크립트가 필요한 부분은 보안 정책 때문에 표시하지 않습니다.')}</p>` : ''}`;
        }
        if (!data['text/plain']) return `<p class="nbx-o nbx-note">${t('스크립트가 필요한 출력(대화형 위젯 등)은 여기서 표시할 수 없습니다.')}</p>`;
      }
      if (data['text/markdown']) return `<div class="nbx-o nbx-rich">${renderMarkdown(text('text/markdown')) || escapeHtml(text('text/markdown'))}</div>`;
      if (data['text/latex']) return `<div class="nbx-o nbx-rich">${renderMarkdown(text('text/latex')) || escapeHtml(text('text/latex'))}</div>`;
      if (data['application/json'] !== undefined) return `<pre class="nbx-o nbx-text">${escapeHtml(JSON.stringify(data['application/json'], null, 2))}</pre>`;
      if (data['text/plain'] !== undefined) return `<pre class="nbx-o nbx-text">${ansiHtml(text('text/plain'))}</pre>`;
      const other = Object.keys(data)[0];
      return other ? `<p class="nbx-o nbx-note">${t('표시할 수 없는 출력 형식입니다: {type}', { type: other })}</p>` : '';
    }
    function paintOutputs(cell, el = elOf(cell)) {
      if (!el) return;
      const box = el.querySelector('.nbx-outs');
      box.innerHTML = '';
      cell.outEls = [];
      box.classList.toggle('collapsed', !!cell.collapsed);
      if (cell.collapsed && cell.outputs.length) {
        box.innerHTML = `<button type="button" class="nbx-folded" data-nb="unfold">${t('출력 {count}개 접힘 — 눌러서 펼치기', { count: cell.outputs.length })}</button>`;
        return;
      }
      cell.outputs.forEach((output, index) => paintOutput(cell, index, box));
    }
    function paintOutput(cell, index, box = elOf(cell)?.querySelector('.nbx-outs')) {
      if (!box || cell.collapsed) return;
      const wrap = document.createElement('div');
      wrap.className = 'nbx-out';
      let html = '';
      try { html = outputHtml(cell.outputs[index]); } catch (e) { html = `<p class="nbx-note">${t('이 출력을 그리지 못했습니다.')}</p>`; }
      wrap.innerHTML = html;
      const old = cell.outEls[index];
      // a long log stays scrolled to its end while it grows
      const oldPre = old?.querySelector('pre.nbx-text');
      const stick = oldPre && oldPre.scrollHeight - oldPre.scrollTop - oldPre.clientHeight < 30;
      if (old && old.parentNode === box) box.replaceChild(wrap, old); else box.appendChild(wrap);
      cell.outEls[index] = wrap;
      const pre = wrap.querySelector('pre.nbx-text');
      if (pre && (stick || (!old && cell.status === 'running'))) pre.scrollTop = pre.scrollHeight;
    }
    function schedulePaint(cell, index) {
      if (!paint.has(cell)) paint.set(cell, new Set());
      paint.get(cell).add(index);
      if (paintFrame) return;
      paintFrame = requestAnimationFrame(() => {
        paintFrame = 0;
        for (const [target, indexes] of paint) {
          if (indexes.has(-1)) paintOutputs(target);
          else [...indexes].sort((a, b) => a - b).forEach((at) => { if (at < target.outputs.length) paintOutput(target, at); });
        }
        paint.clear();
      });
    }

    // ── selection and modes ──
    function select(index, { focus = true, scroll = true, edit = false } = {}) {
      if (!cells.length) return;
      selected = Math.max(0, Math.min(index, cells.length - 1));
      listEl.querySelectorAll('.nbx-cell.sel').forEach((node) => node.classList.remove('sel'));
      const cell = cells[selected];
      const el = elOf(cell);
      if (!el) return;
      el.classList.add('sel');
      if (edit) startEdit(cell);
      else if (focus) el.focus({ preventScroll: true });
      if (scroll) el.scrollIntoView({ block: 'nearest' });
    }
    function startEdit(cell, { caret = null } = {}) {
      const el = elOf(cell);
      if (!el) return;
      if (cell.type === 'markdown' && !cell.editing) { cell.editing = true; paintMode(cell, el); }
      const area = el.querySelector('textarea');
      area.focus({ preventScroll: true });
      if (caret === 'start') area.setSelectionRange(0, 0);
      else if (caret === 'end') area.setSelectionRange(area.value.length, area.value.length);
    }
    function stopEdit(cell) {
      if (cell.type === 'markdown' && cell.editing) { cell.editing = false; paintMode(cell); }
    }

    // ── changing the cell list ──
    function insertAt(index, type, { edit = true, from = null } = {}) {
      const cell = from || blankCell(type);
      cells.splice(index, 0, cell);
      if (cell.type === 'markdown' && !from) cell.editing = true;
      const el = buildCell(cell);
      listEl.insertBefore(el, listEl.children[index] || null);
      select(index, { edit });
      touch();
      return cell;
    }
    function remove(cell) {
      const index = indexOf(cell);
      if (index < 0) return;
      deleted.push({ index, cell });
      if (deleted.length > 30) deleted.shift();
      cells.splice(index, 1);
      elOf(cell)?.remove();
      if (!cells.length) { cells.push(blankCell('code')); listEl.appendChild(buildCell(cells[0])); }
      select(Math.min(index, cells.length - 1));
      touch();
    }
    function undoDelete() {
      const last = deleted.pop();
      if (!last) return;
      insertAt(Math.min(last.index, cells.length), last.cell.type, { edit: false, from: last.cell });
    }
    function move(cell, delta) {
      const index = indexOf(cell);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= cells.length) return;
      const el = elOf(cell);
      const focused = document.activeElement;
      cells.splice(index, 1);
      cells.splice(target, 0, cell);
      listEl.insertBefore(el, delta > 0 ? listEl.children[target + 1] || null : listEl.children[target]);
      selected = target;
      focused?.focus?.({ preventScroll: true });
      el.scrollIntoView({ block: 'nearest' });
      touch();
    }
    function setType(cell, type) {
      if (cell.type === type) return;
      const index = indexOf(cell);
      cell.type = type;
      cell.outputs = [];
      cell.count = null;
      cell.status = '';
      cell.editing = false;
      const el = buildCell(cell);
      elOf(cell).replaceWith(el);
      select(index);
      touch();
    }
    function copyCell(cell) {
      clipboard = { type: cell.type, source: cell.source, outputs: JSON.parse(JSON.stringify(cell.outputs)), count: cell.count, raw: JSON.parse(JSON.stringify(cell.raw)) };
    }
    function pasteBelow(cell) {
      if (!clipboard) return;
      const copy = { ...blankCell(clipboard.type), source: clipboard.source, outputs: JSON.parse(JSON.stringify(clipboard.outputs)), count: clipboard.count, raw: JSON.parse(JSON.stringify(clipboard.raw)) };
      insertAt(indexOf(cell) + 1, copy.type, { edit: false, from: copy });
    }
    function clearOutputs(targets) {
      const ids = [];
      for (const cell of targets) {
        if (cell.type !== 'code' || (!cell.outputs.length && cell.count === null && !cell.status)) continue;
        if (cell.status === 'running' || cell.status === 'queued') { cell.outputs = []; schedulePaint(cell, -1); continue; }
        cell.outputs = [];
        cell.count = null;
        cell.status = '';
        cell.started = cell.ended = null;
        ids.push(cell.id);
        paintStatus(cell);
        schedulePaint(cell, -1);
      }
      if (ids.length) send({ t: 'forget', ids });
      touch();
    }

    // ── the kernel ──
    function paintKernel() {
      const button = $('.nbx-kernel');
      const kernel = session?.kernel || overview?.selected;
      const state = starting ? 'starting' : session ? session.state : 'off';
      button.dataset.state = state;
      button.querySelector('span').textContent = kernel ? kernel.label : t('커널 선택');
      const names = { off: t('커널이 꺼져 있음'), starting: t('커널 시작 중'), idle: t('대기'), busy: t('실행 중'), dead: t('커널 종료됨') };
      button.title = `${t('커널 선택')} · ${names[state] || state}${kernel ? `\n${kernel.detail}` : ''}`;
      const running = state === 'busy' || cells.some((cell) => cell.status === 'running' || cell.status === 'queued');
      $('[data-nb="interrupt"]').disabled = !session || !running;
      $('[data-nb="restart"]').disabled = !session || !!starting;
    }
    async function loadOverview() {
      try {
        overview = await api(`/api/notebook/kernels?path=${encodeURIComponent(path)}`);
        if (destroyed) return;
        if (overview.session && !session) { session = overview.session; connect(); }
        paintKernel();
      } catch (error) {
        if (!destroyed) toast(error.message, 'error');
      }
    }
    // Starts the kernel (or switches to another one). Asks before installing ipykernel into an environment.
    function ensureSession(kernelId = null) {
      if (session && session.state !== 'dead' && !kernelId) return Promise.resolve(session);
      if (starting) return starting;
      starting = (async () => {
        paintKernel();
        try {
          let result = await api('/api/notebook/sessions', { method: 'POST', body: { path, kernel: kernelId } });
          if (result.need_ipykernel) {
            const ok = await ui().confirmSheet({
              title: t('ipykernel 설치'),
              message: t('{kernel} 환경에 노트북 실행에 필요한 ipykernel 패키지가 없습니다. 이 환경에 설치하시겠습니까?', { kernel: result.kernel.label }),
              confirmLabel: t('설치하고 시작'),
            });
            if (!ok) return null;
            toast(t('ipykernel 을 설치하는 중입니다…'), 'info');
            result = await api('/api/notebook/sessions', { method: 'POST', body: { path, kernel: result.kernel.id, install: true } });
          }
          if (destroyed) return null;
          session = result.session;
          if (overview) overview.selected = session.kernel;
          await connect();
          return session;
        } catch (error) {
          toast(error.message, 'error');
          return null;
        } finally {
          starting = null;
          if (!destroyed) paintKernel();
        }
      })();
      return starting;
    }
    function connect() {
      clearTimeout(socketTimer);
      if (socket) { socket.onclose = null; socket.close(); socket = null; }
      if (!session || destroyed) return Promise.resolve();
      return new Promise((resolve) => {
        const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
        const ws = new WebSocket(`${scheme}://${location.host}/ws/notebook/${session.id}`);
        socket = ws;
        let greeted = false;
        ws.onmessage = (event) => {
          let message;
          try { message = JSON.parse(event.data); } catch (e) { return; }
          if (message.t === 'hello') { greeted = true; socketRetry = 0; }
          onMessage(message);
          if (message.t === 'hello' || message.t === 'closed') resolve();
        };
        ws.onclose = () => {
          if (socket !== ws) return;
          socket = null;
          resolve();
          if (destroyed || !session || !host.isConnected) return;
          socketRetry = greeted ? 1 : socketRetry + 1;
          socketTimer = setTimeout(() => connect(), Math.min(15000, 600 * 2 ** Math.min(socketRetry, 5)));
        };
      });
    }
    function send(message) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    }
    const byId = (id) => cells.find((cell) => cell.id === id);
    function applyRun(cell, record) {
      cell.run = record.run;
      cell.status = record.status === 'error-pending' ? 'running' : record.status;
      if (record.count !== null && record.count !== undefined) cell.count = record.count;
      else if (record.status === 'queued') cell.count = null;
      cell.started = record.started;
      cell.ended = record.ended;
    }
    function onMessage(message) {
      const cell = message.id ? byId(message.id) : null;
      switch (message.t) {
        case 'hello': {
          session = message.session;
          let changed = false;
          for (const record of message.cells || []) {
            const target = byId(record.id);
            if (!target || target.type !== 'code') continue;
            const live = record.status === 'queued' || record.status === 'running' || record.status === 'error-pending';
            if (record.run === target.run && !live && target.status === record.status) continue;
            const before = JSON.stringify(target.outputs);
            applyRun(target, record);
            target.outputs = (record.outputs || []).map(normalizeOutput);
            if (JSON.stringify(target.outputs) !== before) changed = true;
            paintStatus(target);
            schedulePaint(target, -1);
          }
          for (const target of cells) {          // the kernel no longer knows these as running
            if ((target.status === 'queued' || target.status === 'running') && !(message.cells || []).some((record) => record.id === target.id)) { target.status = ''; paintStatus(target); }
          }
          showInput(message.input);
          if (changed) touch();
          paintKernel();
          break;
        }
        case 'session': case 'restarted':
          session = message.session;
          if (session.language?.name) language = session.language.name.toLowerCase();
          if (message.t === 'restarted') toast(t('커널을 다시 시작했습니다.'), 'success');
          paintKernel();
          break;
        case 'state':
          if (session) session.state = message.state;
          paintKernel();
          break;
        case 'cell':
          if (!cell) break;
          applyRun(cell, message);
          if (message.outputs) { cell.outputs = []; schedulePaint(cell, -1); }
          paintStatus(cell);
          paintKernel();
          if (message.status === 'ok' || message.status === 'error' || message.status === 'aborted') touch();
          break;
        case 'out':
          if (!cell || message.run !== cell.run) break;
          cell.outputs[message.at] = normalizeOutput(message.output);
          schedulePaint(cell, message.at);
          break;
        case 'stream':
          if (!cell || message.run !== cell.run || !cell.outputs[message.at]) break;
          cell.outputs[message.at].text = foldReturns(joined(cell.outputs[message.at].text) + message.text);
          schedulePaint(cell, message.at);
          break;
        case 'clear':
          if (!cell || message.run !== cell.run) break;
          cell.outputs = [];
          schedulePaint(cell, -1);
          break;
        case 'input': showInput(message); break;
        case 'input_done': showInput(null); break;
        case 'complete': showCompletions(message); break;
        case 'closed':
          session = null;
          for (const target of cells) if (target.status === 'queued' || target.status === 'running') { target.status = ''; paintStatus(target); }
          paintKernel();
          break;
        case 'error': toast(message.message, 'error'); break;
        default: break;
      }
    }
    // input() in a cell: a field under that cell
    function showInput(request) {
      listEl.querySelectorAll('.nbx-input').forEach((node) => { node.classList.add('hidden'); node.innerHTML = ''; });
      pendingInput = request || null;
      if (!request) return;
      const cell = byId(request.id) || cells.find((item) => item.status === 'running');
      const box = cell && elOf(cell)?.querySelector('.nbx-input');
      if (!box) return;
      box.classList.remove('hidden');
      box.innerHTML = `<label>${escapeHtml(request.prompt || t('입력'))}</label><input type="${request.password ? 'password' : 'text'}" autocomplete="off" autocapitalize="off" spellcheck="false"><button type="button" data-nb="input-send">${t('보내기')}</button>`;
      const field = box.querySelector('input');
      field.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); sendInput(field.value); }
        else if (event.key === 'Escape') { event.stopPropagation(); interrupt(); }
      });
      if (!coarse) field.focus({ preventScroll: true });
      box.scrollIntoView({ block: 'nearest' });
    }
    function sendInput(value) {
      if (!pendingInput) return;
      send({ t: 'input', value });
      showInput(null);
    }

    async function run(targets, { advance = false } = {}) {
      const code = targets.filter((cell) => cell.type === 'code' && cell.source.trim());
      for (const cell of targets) if (cell.type === 'markdown') stopEdit(cell);
      if (advance && targets.length === 1) {
        const index = indexOf(targets[0]);
        if (index === cells.length - 1) insertAt(cells.length, 'code', { edit: true });
        else select(index + 1, { edit: cells[index + 1].type === 'code' && document.activeElement?.tagName === 'TEXTAREA' });
      }
      if (!code.length) return;
      // nothing chosen yet (no project environment, nothing remembered): ask, as VS Code does
      const alive = session && session.state !== 'dead';
      const ready = alive || overview?.selected ? await ensureSession() : await pickKernel({ wait: true });
      if (!ready || destroyed) return;
      if (dirty) await save({ auto: true });     // the cell ids must be in the file before outputs are tied to them
      if (!socket || socket.readyState !== WebSocket.OPEN) await connect();
      const cellsToRun = code.filter((cell) => cells.includes(cell));
      for (const cell of cellsToRun) {
        cell.status = 'queued';
        cell.outputs = [];
        cell.started = cell.ended = null;
        cell.collapsed = false;
        paintStatus(cell);
        schedulePaint(cell, -1);
      }
      if (!send({ t: 'run', cells: cellsToRun.map((cell) => ({ id: cell.id, code: cell.source })) })) {
        for (const cell of cellsToRun) { cell.status = ''; paintStatus(cell); }
        toast(t('커널에 연결하지 못했습니다. 다시 시도해 주십시오.'), 'error');
      }
      paintKernel();
    }
    async function interrupt() {
      if (!session) return;
      try { await api(`/api/notebook/sessions/${session.id}/interrupt`, { method: 'POST' }); } catch (error) { toast(error.message, 'error'); }
    }
    async function restart({ thenRunAll = false } = {}) {
      if (!session) { if (thenRunAll) run(cells); return; }
      const ok = await ui().confirmSheet({ title: t('커널 다시 시작'), message: t('변수와 불러온 모듈이 모두 사라집니다. 출력은 그대로 남습니다.'), confirmLabel: t('다시 시작'), danger: true });
      if (!ok) return;
      try {
        starting = api(`/api/notebook/sessions/${session.id}/restart`, { method: 'POST' });
        paintKernel();
        const result = await starting;
        session = result.session;
      } catch (error) { toast(error.message, 'error'); } finally { starting = null; paintKernel(); }
      if (thenRunAll) run(cells);
    }
    async function shutdown() {
      if (!session) return;
      const id = session.id;
      try { await api(`/api/notebook/sessions/${id}`, { method: 'DELETE' }); } catch (error) { toast(error.message, 'error'); return; }
      session = null;
      if (socket) { socket.onclose = null; socket.close(); socket = null; }
      for (const cell of cells) if (cell.status === 'queued' || cell.status === 'running') { cell.status = ''; paintStatus(cell); }
      paintKernel();
      toast(t('커널을 종료했습니다.'), 'success');
    }
    async function pickKernel({ wait = false } = {}) {
      let chosen = () => {};
      const result = new Promise((resolve) => { chosen = resolve; });
      try { overview = await api(`/api/notebook/kernels?path=${encodeURIComponent(path)}`); } catch (error) { toast(error.message, 'error'); return; }
      const icons = { venv: 'fa-cube', conda: 'fa-flask', pyenv: 'fa-layer-group', system: 'fa-server', builtin: 'fa-box', spec: 'fa-plug' };
      const currentId = session?.kernel?.id || overview.selected?.id;
      const actions = overview.kernels.map((kernel) => ({
        icon: icons[kernel.kind] || 'fa-circle',
        label: kernel.label,
        desc: kernel.kind === 'builtin' ? `${kernel.detail} · ${t('UnivDash 자체 환경')}` : kernel.detail,
        current: kernel.id === currentId,
        sub: session && kernel.id === session.kernel.id ? t('실행 중') : '',
        onClick: async () => {
          if (session && session.kernel.id === kernel.id && session.state !== 'dead') { chosen(session); return; }
          if (session) {
            const ok = await ui().confirmSheet({ title: t('커널 바꾸기'), message: t('지금 커널을 끝내고 {kernel} 로 다시 시작합니다. 변수는 사라집니다.', { kernel: kernel.label }), confirmLabel: t('바꾸기') });
            if (!ok) { chosen(null); return; }
          }
          const started = await ensureSession(kernel.id);
          if (started) toast(t('커널: {kernel}', { kernel: kernel.label }), 'success');
          chosen(started);
        },
      }));
      if (session) actions.push('sep', { icon: 'fa-power-off', label: t('커널 종료'), desc: t('이 노트북의 커널을 끕니다. 변수는 사라집니다.'), danger: true, onClick: shutdown });
      const others = (overview.running || []).filter((item) => !session || item.id !== session.id);
      ui().actionSheet({
        title: t('커널 선택'),
        subtitle: others.length
          ? t('이 노트북을 실행할 Python 환경을 고르십시오. 다른 노트북의 커널 {count}개가 실행 중입니다.', { count: others.length })
          : t('이 노트북을 실행할 Python 환경을 고르십시오. 프로젝트 가상환경이 맨 위에 나옵니다.'),
        actions,
      });
      return wait ? result : null;
    }

    // ── completion ──
    function caretPoint(area) {
      const mirror = document.createElement('pre');
      mirror.className = 'nbx-hl nbx-mirror';
      mirror.textContent = area.value.slice(0, area.selectionStart);
      const mark = document.createElement('span');
      mark.textContent = '​';
      mirror.appendChild(mark);
      area.parentNode.appendChild(mirror);
      const rect = mark.getBoundingClientRect();
      mirror.remove();
      return rect;
    }
    function closeCompletions() {
      complete = null;
      popEl.classList.add('hidden');
      popEl.innerHTML = '';
    }
    function requestCompletions(area, cell) {
      if (!session || session.state === 'dead') return false;
      const req = String(++completeSeq);
      complete = { req, area, cell, value: area.value, pos: area.selectionStart, matches: null, index: 0 };
      return send({ t: 'complete', req, code: area.value, pos: toCodePoints(area.value, area.selectionStart) });
    }
    function showCompletions(message) {
      if (!complete || complete.req !== message.req) return;
      const { area } = complete;
      if (document.activeElement !== area || area.value !== complete.value) { closeCompletions(); return; }
      const matches = message.matches || [];
      if (!matches.length) { closeCompletions(); return; }
      complete.start = fromCodePoints(area.value, message.start ?? 0);
      complete.end = fromCodePoints(area.value, message.end ?? 0);
      if (matches.length === 1) { complete.matches = matches; acceptCompletion(); return; }
      complete.matches = matches;
      complete.index = 0;
      popEl.innerHTML = matches.slice(0, 80).map((match, index) => `<button type="button" role="option" data-index="${index}" class="${index === 0 ? 'on' : ''}">${escapeHtml(match)}</button>`).join('');
      popEl.classList.remove('hidden');
      const point = caretPoint(area);
      const frame = host.getBoundingClientRect();
      const width = Math.min(340, frame.width - 16);
      popEl.style.width = `${width}px`;
      popEl.style.left = `${Math.max(8, Math.min(point.left - frame.left, frame.width - width - 8))}px`;
      const below = point.bottom - frame.top + host.scrollTop + 4;
      popEl.style.top = `${below}px`;
    }
    function moveCompletion(delta) {
      const items = popEl.querySelectorAll('button');
      if (!items.length) return;
      complete.index = (complete.index + delta + items.length) % items.length;
      items.forEach((item, index) => item.classList.toggle('on', index === complete.index));
      items[complete.index].scrollIntoView({ block: 'nearest' });
    }
    function acceptCompletion(index = complete?.index || 0) {
      if (!complete?.matches) return;
      const { area, start, end, matches } = complete;
      const text = matches[index];
      closeCompletions();
      if (text === undefined) return;
      replaceRange(area, start, Math.max(end, area.selectionStart), text);
    }

    // ── keys inside a cell's editor ──
    function lineBounds(area) {
      const { value, selectionStart: start, selectionEnd: end } = area;
      const from = value.lastIndexOf('\n', start - 1) + 1;
      let to = value.indexOf('\n', end > start && value[end - 1] === '\n' ? end - 1 : end);
      if (to < 0) to = value.length;
      return { from, to };
    }
    function onEditorKey(event, area, cell) {
      if (event.isComposing) return;
      const mod = event.ctrlKey || event.metaKey;
      const { value, selectionStart: start, selectionEnd: end } = area;
      if (complete?.matches && complete.area === area) {
        if (event.key === 'ArrowDown') { event.preventDefault(); moveCompletion(1); return; }
        if (event.key === 'ArrowUp') { event.preventDefault(); moveCompletion(-1); return; }
        if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); acceptCompletion(); return; }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeCompletions(); return; }
      }
      if (event.key === 'Enter' && (event.shiftKey || mod || event.altKey)) {
        event.preventDefault();
        closeCompletions();
        if (event.altKey) { run([cell]).then(() => {}); insertAt(indexOf(cell) + 1, 'code'); }
        else run([cell], { advance: event.shiftKey });
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        stopEdit(cell);
        elOf(cell)?.focus({ preventScroll: true });
        return;
      }
      if (mod && event.key.toLowerCase() === 's') { event.preventDefault(); save(); return; }
      if (mod && event.key === ' ') { event.preventDefault(); if (cell.type === 'code') requestCompletions(area, cell); return; }
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.shiftKey) { event.preventDefault(); move(cell, event.key === 'ArrowUp' ? -1 : 1); return; }
      if (mod && event.key === '/') {
        event.preventDefault();
        if (cell.type !== 'code') return;
        const { from, to } = lineBounds(area);
        const block = value.slice(from, to).split('\n');
        const all = block.filter((line) => line.trim()).every((line) => /^\s*#/.test(line));
        const next = block.map((line) => (!line.trim() ? line : all ? line.replace(/^(\s*)# ?/, '$1') : line.replace(/^(\s*)/, '$1# '))).join('\n');
        replaceRange(area, from, to, next, 'select');
        return;
      }
      if (event.key === 'Tab' && !mod && !event.altKey) {
        event.preventDefault();
        const { from, to } = lineBounds(area);
        if (start !== end || event.shiftKey) {
          const block = value.slice(from, to);
          const next = event.shiftKey ? block.replace(/^(\t| {1,4})/gm, '') : block.replace(/^(?=.)/gm, '    ');
          replaceRange(area, from, to, next, start === end ? 'end' : 'select');
          return;
        }
        const before = value.slice(from, start);
        if (cell.type === 'code' && /[\w.)\]'"]$/.test(before) && requestCompletions(area, cell)) return;
        replaceRange(area, start, end, ' '.repeat(4 - (before.length % 4)));
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !mod && !event.altKey) {
        const from = value.lastIndexOf('\n', start - 1) + 1;
        const line = value.slice(from, start);
        let indent = line.match(/^[ \t]*/)[0];
        if (cell.type === 'code' && /[:([{]\s*$/.test(line.replace(/#.*$/, ''))) indent += '    ';
        if (!indent) return;
        event.preventDefault();
        replaceRange(area, start, end, `\n${indent}`);
        return;
      }
      if (event.key === 'Backspace' && start === end && !mod && !event.altKey) {
        const from = value.lastIndexOf('\n', start - 1) + 1;
        const before = value.slice(from, start);
        if (before && /^ +$/.test(before) && before.length % 4 === 0) { event.preventDefault(); replaceRange(area, start - 4, start, ''); }
        return;
      }
      // leaving the cell with the arrow keys from its first or last line
      if (event.key === 'ArrowUp' && !event.shiftKey && !mod && start === end && !value.slice(0, start).includes('\n')) {
        const index = indexOf(cell);
        if (index > 0) { event.preventDefault(); stopEdit(cell); select(index - 1); if (cells[index - 1].type === 'code') startEdit(cells[index - 1], { caret: 'end' }); }
      } else if (event.key === 'ArrowDown' && !event.shiftKey && !mod && start === end && !value.slice(end).includes('\n')) {
        const index = indexOf(cell);
        if (index < cells.length - 1) { event.preventDefault(); stopEdit(cell); select(index + 1); if (cells[index + 1].type === 'code') startEdit(cells[index + 1], { caret: 'start' }); }
      }
    }

    // ── keys with a cell selected (command mode) ──
    function onCommandKey(event, cell) {
      const mod = event.ctrlKey || event.metaKey;
      const index = indexOf(cell);
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      const again = lastKey.key === key && Date.now() - lastKey.at < 600;
      lastKey = { key, at: Date.now() };
      if (key === 'Enter' && (event.shiftKey || mod || event.altKey)) {
        event.preventDefault();
        if (event.altKey) { run([cell]); insertAt(index + 1, 'code'); } else run([cell], { advance: event.shiftKey });
        return;
      }
      if (mod && key === 's') { event.preventDefault(); save(); return; }
      if (event.altKey && (key === 'ArrowUp' || key === 'ArrowDown')) { event.preventDefault(); move(cell, key === 'ArrowUp' ? -1 : 1); return; }
      if (mod || event.altKey) return;
      const handled = () => { event.preventDefault(); event.stopPropagation(); };
      if (key === 'Enter') { handled(); startEdit(cell); }
      else if (key === 'ArrowUp' || key === 'k') { handled(); select(index - 1); }
      else if (key === 'ArrowDown' || key === 'j') { handled(); select(index + 1); }
      else if (key === 'a') { handled(); insertAt(index, 'code'); }
      else if (key === 'b') { handled(); insertAt(index + 1, 'code'); }
      else if (key === 'm') { handled(); setType(cell, 'markdown'); }
      else if (key === 'y') { handled(); setType(cell, 'code'); }
      else if (key === 'd') { if (again) { handled(); lastKey.key = ''; remove(cell); } }
      else if (key === 'z') { handled(); undoDelete(); }
      else if (key === 'c') { handled(); copyCell(cell); toast(t('셀을 복사했습니다.'), 'info'); }
      else if (key === 'x') { handled(); copyCell(cell); remove(cell); }
      else if (key === 'v') { handled(); pasteBelow(cell); }
      else if (key === 'o') { handled(); cell.collapsed = !cell.collapsed; paintOutputs(cell); touch(); }
      else if (key === 'Delete') { handled(); remove(cell); }
    }

    // ── events ──
    listEl.addEventListener('input', (event) => {
      const area = event.target;
      if (area.tagName !== 'TEXTAREA') return;
      const cell = cellOf(area);
      if (!cell) return;
      cell.source = area.value;
      paintSource(cell);
      touch();
      if (complete && complete.area === area) {
        const before = area.value.slice(0, area.selectionStart);
        if (/[\w.]$/.test(before)) requestCompletions(area, cell); else closeCompletions();
      }
    });
    listEl.addEventListener('keydown', (event) => {
      const target = event.target;
      const cell = cellOf(target);
      if (!cell) return;
      if (target.tagName === 'TEXTAREA') onEditorKey(event, target, cell);
      else if (target.classList.contains('nbx-cell')) onCommandKey(event, cell);
    });
    listEl.addEventListener('focusin', (event) => {
      const cell = cellOf(event.target);
      if (!cell) return;
      const index = indexOf(cell);
      if (index !== selected) select(index, { focus: false, scroll: false });
      if (event.target.tagName === 'TEXTAREA') elOf(cell)?.classList.add('editing');
    });
    listEl.addEventListener('focusout', (event) => {
      if (event.target.tagName !== 'TEXTAREA') return;
      const cell = cellOf(event.target);
      if (cell && cell.type === 'code') elOf(cell)?.classList.remove('editing');
      setTimeout(() => { if (complete && document.activeElement !== complete.area) closeCompletions(); }, 150);
    });
    listEl.addEventListener('dblclick', (event) => {
      const cell = cellOf(event.target);
      if (cell && cell.type === 'markdown' && !cell.editing && event.target.closest('.nbx-md')) startEdit(cell, { caret: 'end' });
    });
    listEl.addEventListener('mousedown', (event) => {
      // a click on the cell's frame (not on text or a button) selects it without entering the editor
      const cell = cellOf(event.target);
      if (!cell || event.target.closest('textarea, button, input, a, .nbx-outs, .nbx-md')) return;
      event.preventDefault();
      select(indexOf(cell));
    });
    function onAction(action, cell, origin) {
      const index = cell ? indexOf(cell) : selected;
      switch (action) {
        case 'add-code': insertAt(Math.min(selected + 1, cells.length), 'code'); break;
        case 'add-md': insertAt(Math.min(selected + 1, cells.length), 'markdown'); break;
        case 'insert-code': insertAt(index + 1, 'code'); break;
        case 'insert-md': insertAt(index + 1, 'markdown'); break;
        case 'run-all': run(cells); break;
        case 'interrupt': interrupt(); break;
        case 'restart': restart(); break;
        case 'clear-all': clearOutputs(cells); break;
        case 'save': save(); break;
        case 'kernel': pickKernel(); break;
        case 'conflict-overwrite': conflict = false; save({ force: true }); break;
        case 'conflict-reload': api(`/api/fs/read?path=${encodeURIComponent(path)}`).then((file) => { reload({ ...file, content: file.content || '' }); options.onSaved?.({ content: file.content || '', mtime_ns: file.mtime_ns, size: file.size, mtime: file.mtime }); }).catch((error) => toast(error.message, 'error')); break;
        case 'run':
          select(index, { focus: false, scroll: false });
          if (cell.status === 'running' || cell.status === 'queued') interrupt(); else run([cell]);
          break;
        case 'run-above': run(cells.slice(0, index)); break;
        case 'run-below': run(cells.slice(index)); break;
        case 'up': move(cell, -1); break;
        case 'down': move(cell, 1); break;
        case 'type': setType(cell, cell.type === 'code' ? 'markdown' : 'code'); break;
        case 'clear': clearOutputs([cell]); break;
        case 'delete': remove(cell); break;
        case 'unfold': cell.collapsed = false; paintOutputs(cell); touch(); break;
        case 'input-send': sendInput(origin.parentNode.querySelector('input').value); break;
        case 'more':
          ui().actionSheet({
            title: t('셀'),
            actions: [
              { icon: 'fa-plus', label: t('위에 코드 셀 추가'), sub: 'A', onClick: () => insertAt(indexOf(cell), 'code') },
              { icon: 'fa-plus', label: t('아래에 코드 셀 추가'), sub: 'B', onClick: () => insertAt(indexOf(cell) + 1, 'code') },
              { icon: 'fa-plus', label: t('아래에 마크다운 셀 추가'), onClick: () => insertAt(indexOf(cell) + 1, 'markdown') },
              'sep',
              { icon: 'fa-copy', label: t('셀 복사'), sub: 'C', onClick: () => copyCell(cell) },
              { icon: 'fa-scissors', label: t('셀 잘라내기'), sub: 'X', onClick: () => { copyCell(cell); remove(cell); } },
              ...(clipboard ? [{ icon: 'fa-paste', label: t('아래에 붙여넣기'), sub: 'V', onClick: () => pasteBelow(cell) }] : []),
              ...(deleted.length ? [{ icon: 'fa-rotate-left', label: t('삭제한 셀 되살리기'), sub: 'Z', onClick: undoDelete }] : []),
              'sep',
              ...(cell.type === 'code' ? [{ icon: cell.collapsed ? 'fa-chevron-down' : 'fa-chevron-up', label: cell.collapsed ? t('출력 펼치기') : t('출력 접기'), sub: 'O', onClick: () => { cell.collapsed = !cell.collapsed; paintOutputs(cell); touch(); } }] : []),
              { icon: 'fa-forward', label: t('커널 다시 시작하고 모두 실행'), onClick: () => restart({ thenRunAll: true }) },
            ],
          });
          break;
        default: break;
      }
    }
    host.addEventListener('click', (event) => {
      const option = event.target.closest('.nbx-pop button');
      if (option) { acceptCompletion(Number(option.dataset.index)); return; }
      const button = event.target.closest('[data-nb]');
      if (!button || button.disabled) return;
      event.preventDefault();
      onAction(button.dataset.nb, cellOf(button), button);
    });
    popEl.addEventListener('mousedown', (event) => event.preventDefault());   // keep the editor focused

    // ── start ──
    try { load(options.file.content); } catch (e) { host.classList.remove('nbx'); host.innerHTML = ''; clearInterval(timer); return null; }
    renderAll();
    setSaveLabel();
    paintKernel();
    loadOverview();

    return {
      save: () => save(),
      isDirty: () => dirty,
      changedOnDisk,
      async destroy() {
        if (destroyed) return;
        clearTimeout(saveTimer);
        clearInterval(timer);
        clearTimeout(socketTimer);
        if (paintFrame) cancelAnimationFrame(paintFrame);
        if (dirty && !conflict) await save({ auto: true, keepalive: true });
        destroyed = true;
        if (socket) { socket.onclose = null; socket.close(); socket = null; }
      },
    };
  }

  window.UnivDashNotebook = { mount };
})();
