// AnglerOS Dashboard: WebSocket bridge, G-code console, jog controls,
// draggable widgets, and stored macros.

(function () {
  // ---- Draggable dashboard panels ----
  const gridEl = document.getElementById('dashboard-grid');
  const resetLayoutBtn = document.getElementById('layout-reset');
  const DEFAULT_LAYOUT = ['terminal', 'temps', 'print', 'files', 'toolhead', 'machine', 'light', 'macros', 'extruder'];
  // Renamed when the default order changes, so everyone gets the new one once.
  const LAYOUT_KEY = 'angleros.dashboard.layout.2';
  let draggedWidget = null;
  let masonryFrame = 0;

  function widgetKey(el) { return el && el.dataset ? el.dataset.widget : null; }

  // Measure every panel first, then write every span. Widgets are align-self:
  // start, so their height doesn't depend on the span and one reflow is enough.
  function layoutMasonry() {
    const style = getComputedStyle(gridEl);
    const rowHeight = parseFloat(style.gridAutoRows) || 8;
    const rowGap = parseFloat(style.rowGap) || 0;
    const widgets = Array.from(gridEl.querySelectorAll('[data-widget]'));
    const heights = widgets.map((w) => w.getBoundingClientRect().height);
    widgets.forEach((w, i) => {
      const rows = Math.ceil((heights[i] + rowGap) / (rowHeight + rowGap));
      const span = 'span ' + Math.max(1, rows);
      if (w.style.gridRowEnd !== span) w.style.gridRowEnd = span;
    });
  }

  function resizeMasonry() {
    cancelAnimationFrame(masonryFrame);
    masonryFrame = requestAnimationFrame(layoutMasonry);
  }

  function wireMasonry() {
    resizeMasonry();
    if ('ResizeObserver' in window) {
      const observer = new ResizeObserver(resizeMasonry);
      gridEl.querySelectorAll('[data-widget]').forEach((widget) => observer.observe(widget));
    }
    window.addEventListener('resize', resizeMasonry);
    window.addEventListener('angleros:view', (e) => {
      if (e.detail && e.detail.view === 'dashboard') resizeMasonry();
    });
  }

  function saveLayout() {
    try {
      const order = Array.from(gridEl.querySelectorAll('[data-widget]')).map(widgetKey);
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(order));
    } catch (e) {}
  }

  function applyLayout(order) {
    if (!Array.isArray(order)) return;
    const byKey = new Map(Array.from(gridEl.querySelectorAll('[data-widget]')).map((el) => [widgetKey(el), el]));
    const placed = new Set();
    order.forEach((key) => {
      const el = byKey.get(key);
      if (el) {
        gridEl.appendChild(el);
        placed.add(key);
      }
    });
    DEFAULT_LAYOUT.forEach((key) => {
      const el = byKey.get(key);
      if (el && !placed.has(key)) gridEl.appendChild(el);
    });
    resizeMasonry();
  }

  function loadLayout() {
    try { applyLayout(JSON.parse(localStorage.getItem(LAYOUT_KEY))); } catch (e) {}
  }

  function clearDropMarks() {
    gridEl.querySelectorAll('.drop-before, .drop-after').forEach((el) => {
      el.classList.remove('drop-before', 'drop-after');
    });
  }

  function dragTarget(e) {
    const target = e.target.closest('[data-widget]');
    return target && target !== draggedWidget ? target : null;
  }

  function wireDashboardDrag() {
    loadLayout();
    gridEl.querySelectorAll('[data-widget]').forEach((widget) => {
      // Only the header drags the panel, so text inside it can be selected.
      widget.addEventListener('mousedown', (e) => { widget.draggable = !!e.target.closest('.card-title'); });
      widget.addEventListener('dragstart', (e) => {
        if (e.target.closest('button, input, select, textarea')) {
          e.preventDefault();
          return;
        }
        draggedWidget = widget;
        widget.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', widgetKey(widget));
      });
      widget.addEventListener('dragend', () => {
        widget.classList.remove('dragging');
        clearDropMarks();
        draggedWidget = null;
        saveLayout();
        resizeMasonry();
      });
    });

    gridEl.addEventListener('dragover', (e) => {
      if (!draggedWidget) return;
      e.preventDefault();
      const target = dragTarget(e);
      clearDropMarks();
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const after = e.clientX > rect.left + rect.width / 2;
      target.classList.add(after ? 'drop-after' : 'drop-before');
    });

    gridEl.addEventListener('drop', (e) => {
      if (!draggedWidget) return;
      e.preventDefault();
      const target = dragTarget(e);
      if (target) {
        const rect = target.getBoundingClientRect();
        const after = e.clientX > rect.left + rect.width / 2;
        gridEl.insertBefore(draggedWidget, after ? target.nextSibling : target);
      }
      clearDropMarks();
      saveLayout();
      resizeMasonry();
    });

    resetLayoutBtn.addEventListener('click', () => {
      applyLayout(DEFAULT_LAYOUT);
      saveLayout();
    });

    wireMasonry();
  }

  // fetch() sets the form content type itself for a URLSearchParams body.
  function postForm(url, params) {
    return fetch(url, { method: 'POST', body: new URLSearchParams(params) });
  }

  // ---- WebSocket link to the printer ----
  const logEl = document.getElementById('term-log');
  const linkEl = document.getElementById('link-state');
  let ws = null;

  function setLink(state) {
    linkEl.textContent = state;
    linkEl.className = 'link-pill ' + (state === 'connected' ? 'link-on' : 'link-off');
    window.dispatchEvent(new CustomEvent('angleros:printer-socket', {
      detail: { connected: state === 'connected' },
    }));
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    ws = new WebSocket(proto + location.host + '/ws');
    ws.onopen = () => setLink('connected');
    ws.onclose = () => { setLink('disconnected'); setTimeout(connect, 2000); };
    ws.onerror = () => ws.close();
    ws.onmessage = (e) => handleLine(e.data);
  }

  function send(line, silent) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (!silent) appendLog(line, 'sent');
      if (!silent && /^M105\b/i.test(line)) tempAsked = Date.now();
      ws.send(line);
    } else if (!silent) {
      appendLog('! not connected: ' + line, 'err');
    }
  }

  window.addEventListener('angleros:send-gcode', (e) => {
    const detail = e.detail || {};
    const line = String(detail.line || '').trim();
    if (line) send(line, !!detail.silent);
  });

  // ---- Console log ----
  // Lines are queued and written once per frame, so a burst of printer output
  // (M503, G29 reports) costs one reflow instead of one per line.
  const MAX_LOG_LINES = 500;
  let logQueue = [];
  let logFrame = 0;

  function appendLog(text, cls) {
    logQueue.push([text, cls]);
    // Background tabs don't get animation frames; keep the queue bounded.
    if (logQueue.length > MAX_LOG_LINES) logQueue.shift();
    if (!logFrame) logFrame = requestAnimationFrame(flushLog);
  }

  function flushLog() {
    logFrame = 0;
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    const batch = document.createDocumentFragment();
    logQueue.forEach(([text, cls]) => {
      const div = document.createElement('div');
      div.className = 'log-line' + (cls ? ' ' + cls : '');
      div.textContent = text;
      batch.appendChild(div);
    });
    logQueue = [];
    logEl.appendChild(batch);
    while (logEl.childElementCount > MAX_LOG_LINES) logEl.removeChild(logEl.firstChild);
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
  }

  function handleLine(line) {
    parseTemps(line);
    window.dispatchEvent(new CustomEvent('angleros:printer-line', { detail: { line } }));
    if (isTempNoise(line)) return;
    appendLog(line);
  }

  // Temperature reports are already in the Temperatures panel, and a bare "ok"
  // follows every command of a print. A typed M105 still shows its answer.
  let tempAsked = 0;
  function isTempNoise(line) {
    if (/^\s*(ok|calibration-\d+)\s*$/.test(line)) return true;
    if (!/^\s*(ok\s+)?T\d?:\s*-?[\d.]+/.test(line)) return false;
    if (Date.now() - tempAsked > 3000) return true;
    tempAsked = 0;
    return false;
  }

  // The clipboard API needs https, which the dongle doesn't have.
  const copyBtn = document.getElementById('term-copy');
  copyBtn.addEventListener('click', () => {
    const box = document.createElement('textarea');
    box.value = [...logEl.children].map((l) => l.textContent).join('\n');
    box.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(box);
    box.select();
    const copied = document.execCommand('copy');
    box.remove();
    copyBtn.textContent = copied ? 'Copied' : 'Failed';
    setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
  });
  document.getElementById('term-clear').addEventListener('click', () => {
    logQueue = [];
    logEl.textContent = '';
  });

  // ---- Temperatures ----
  const tHot = document.getElementById('t-hotend');
  const tHotSet = document.getElementById('t-hotend-set');
  const tBed = document.getElementById('t-bed');
  const tBedSet = document.getElementById('t-bed-set');

  function parseTemps(line) {
    const h = line.match(/T:\s*(-?[\d.]+)\s*\/\s*(-?[\d.]+)/);
    const b = line.match(/B:\s*(-?[\d.]+)\s*\/\s*(-?[\d.]+)/);
    if (h) {
      tHot.textContent = Math.round(h[1]);
      tHotSet.textContent = Math.round(h[2]);
      hotNow = +h[1];
      hotTarget = +h[2];
      updateExtruder();
    }
    if (b) { tBed.textContent = Math.round(b[1]); tBedSet.textContent = Math.round(b[2]); }
  }

  // ---- Hotend target ----
  const heatInput = document.getElementById('heat-target');
  document.getElementById('heat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = Math.round(parseFloat(heatInput.value));
    if (!(t >= 0 && t <= 300)) { appendLog('! hotend target must be 0 to 300', 'err'); return; }
    send('M104 S' + t);
    heatInput.blur();
  });
  document.getElementById('heat-off').addEventListener('click', () => send('M104 S0'));

  // ---- Extruder ----
  const COLD = 170;  // Marlin refuses to move filament below this
  const exSpeed = document.getElementById('ex-speed');
  const exStatus = document.getElementById('ex-status');
  const exStop = document.getElementById('ex-stop');
  const exButtons = [document.getElementById('ex-extrude'), document.getElementById('ex-retract')];
  const exLengths = document.querySelectorAll('[data-emm]');
  let hotNow = null, hotTarget = 0, exLength = 10, exTimer = 0;

  try { exSpeed.value = +localStorage.getItem('angleros.extrude.speed') || exSpeed.value; } catch (e) { /* storage blocked */ }

  function updateExtruder() {
    const why = !ws || ws.readyState !== WebSocket.OPEN ? 'Not connected.'
      : jobActive ? 'Not available during a print.'
      : hotNow === null ? 'Waiting for the printer.'
      : hotNow < COLD ? (hotTarget >= COLD ? `Heating: ${Math.round(hotNow)} of ${Math.round(hotTarget)} \u00b0C` : `Set the hotend to at least ${COLD} \u00b0C first.`)
      : '';
    exButtons.forEach((b) => { b.disabled = !!why || !!exTimer; b.hidden = !!exTimer; });
    exStop.hidden = !exTimer;
    if (!exTimer) exStatus.textContent = why;
  }

  function endExtrude() {
    clearTimeout(exTimer);
    exTimer = 0;
    updateExtruder();
  }

  function extrude(sign) {
    const speed = parseFloat(exSpeed.value);
    if (!(speed >= 0.2 && speed <= 20)) { exStatus.textContent = 'Speed must be 0.2 to 20 mm/s.'; return; }
    try { localStorage.setItem('angleros.extrude.speed', speed); } catch (e) { /* storage blocked */ }
    // Relative just for this move, then back to Marlin's default.
    ['M83', `G1 E${sign * exLength} F${Math.round(speed * 60)}`, 'M82'].forEach((l) => send(l));
    const seconds = exLength / speed;
    exStatus.textContent = `${sign > 0 ? 'Extruding' : 'Retracting'} ${exLength} mm, about ${Math.max(1, Math.round(seconds))} s`;
    exTimer = setTimeout(endExtrude, seconds * 1000 + 500);
    updateExtruder();
  }

  exLengths.forEach((b) => b.addEventListener('click', () => {
    exLength = +b.dataset.emm;
    exLengths.forEach((o) => o.setAttribute('aria-pressed', o === b));
  }));
  exButtons[0].addEventListener('click', () => extrude(1));
  exButtons[1].addEventListener('click', () => extrude(-1));
  exStop.addEventListener('click', () => { send('M410'); endExtrude(); });

  // ---- Machine ----
  const mc = {};
  ['speed', 'accel', 'fan', 'factor', 'note'].forEach((k) => { mc[k] = document.getElementById('mc-' + k); });
  const speedButtons = document.querySelectorAll('[data-speed]');
  const SLOWEST = 30, FASTEST = 200;
  let factor = null, factorSetMs = 0;

  function updateMachine(m) {
    m = m || {};
    ['speed', 'accel', 'fan'].forEach((k) => { mc[k].textContent = m[k] === undefined ? '--' : m[k]; });
    // A status read just before a press still has the old setting.
    if (Date.now() - factorSetMs > 2000) factor = m.factor === undefined ? null : m.factor;
    showFactor();
  }

  function showFactor() {
    mc.factor.textContent = factor === null ? '--' : factor;
    const offline = !ws || ws.readyState !== WebSocket.OPEN;
    speedButtons.forEach((b) => {
      const by = +b.dataset.speed, now = factor === null ? 100 : factor;
      b.disabled = offline || (by < 0 && now <= SLOWEST) || (by > 0 && now >= FASTEST);
    });
    mc.note.textContent = factor !== null && factor !== 100
      ? 'Applies to every move, and stays until you change it or the printer restarts.' : '';
  }

  speedButtons.forEach((b) => b.addEventListener('click', () => {
    const by = +b.dataset.speed;
    factor = by ? Math.min(FASTEST, Math.max(SLOWEST, (factor === null ? 100 : factor) + by)) : 100;
    factorSetMs = Date.now();
    send('M220 S' + factor);
    showFactor();
  }));

  // No M105 polling here: the firmware polls the printer itself (and switches to
  // M155 auto-reports during a print) and broadcasts the replies to every client.

  // ---- Console input ----
  document.getElementById('term-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('term-cmd');
    const cmd = input.value.trim();
    if (cmd) send(cmd);
    input.value = '';
  });

  // ---- Jog ----
  function jogStep() { return document.getElementById('jog-step').value; }
  function jog(axis, dir) {
    const d = (dir < 0 ? '-' : '') + jogStep();
    const feed = axis === 'Z' ? 600 : 3000;
    send('G91'); send('G1 ' + axis + d + ' F' + feed); send('G90');
  }

  document.querySelectorAll('[data-jog]').forEach((b) => b.addEventListener('click', () => {
    const a = b.dataset.jog;
    if (a === 'home') return send('G28');
    jog(a[0], a[1] === '+' ? 1 : -1);
  }));
  document.getElementById('motors-off').addEventListener('click', () => send('M84'));

  // ---- Z offset fine-tuning ----
  // The firmware moves the nozzle, keeps the running total, and stores it.
  const zoValue = document.getElementById('zo-value');
  const zoStatus = document.getElementById('zo-status');
  const zoSave = document.getElementById('zo-save');
  const zoButtons = document.querySelectorAll('[data-zo]');
  let zoBusy = 0;       // requests in flight
  let zoError = '';
  let zoWasSaving = false;
  let zoSavedMs = 0;
  let zoPrinting = false;

  function updateZOffset(z) {
    if (!z) return;
    if (zoWasSaving && !z.saving && !z.save_failed) zoSavedMs = Date.now();
    zoWasSaving = z.saving;
    const mm = z.adjust || 0;
    zoValue.textContent = z.ready ? (mm > 0 ? '+' : '') + mm.toFixed(2) + ' mm' : '--';
    zoButtons.forEach((b) => { b.disabled = !z.ready || z.saving; });
    zoSave.disabled = !z.ready || z.saving || zoPrinting || !mm;

    let note = 'Change it while the first layer prints.';
    if (zoError) note = zoError;
    else if (!z.ready) note = 'Waiting for the printer.';
    else if (z.saving) note = 'Saving...';
    else if (z.save_failed) note = 'The printer did not confirm the save. Try again.';
    else if (mm && zoPrinting) note = 'Not saved yet. Save after the print.';
    else if (mm && !z.live) note = 'Not saved yet. Takes effect the next time it homes.';
    else if (mm) note = 'Not saved yet.';
    else if (Date.now() - zoSavedMs < 15000) note = 'Saved. Home before moving.';
    else if (!z.live) note = 'Changes take effect the next time it homes.';
    zoStatus.textContent = note;
  }

  async function postZOffset(params) {
    zoBusy++;
    zoError = '';
    let latest = null;
    try {
      const r = await postForm('/api/zoffset', params);
      const data = await r.json();
      if (r.ok) latest = data.z_offset;
      else zoError = 'Not changed: ' + (data.err || r.status) + '.';
    } catch (e) {
      zoError = 'Could not reach the dongle.';
    }
    zoBusy--;
    if (latest) updateZOffset(latest);
    else zoStatus.textContent = zoError;
  }

  zoButtons.forEach((b) => b.addEventListener('click', () => postZOffset({ adjust: b.dataset.zo })));
  zoSave.addEventListener('click', () => postZOffset({ save: 'true' }));

  // ---- Onboard printer light ----
  const flashSlider = document.getElementById('flash-brightness');
  const flashLabel = document.getElementById('flash-brightness-label');
  const flashToggle = document.getElementById('flash-toggle');
  const flashOff = document.getElementById('flash-off');
  const flashStatus = document.getElementById('flash-status');
  let lastFlashBrightness = 60;
  let flashTimer = null;

  function clampPercent(value) {
    return Math.max(0, Math.min(100, parseInt(value, 10) || 0));
  }

  function applyFlashUi(value, status) {
    const brightness = clampPercent(value);
    if (flashSlider) flashSlider.value = brightness;
    if (flashLabel) flashLabel.textContent = brightness + ' %';
    if (flashToggle) flashToggle.textContent = brightness > 0 ? 'On' : 'Turn on';
    if (flashStatus) flashStatus.textContent = status || (brightness > 0 ? 'Printer light on' : 'Printer light off');
    if (brightness > 0) lastFlashBrightness = brightness;
  }

  async function saveFlashBrightness(value, quiet) {
    clearTimeout(flashTimer);  // this save supersedes any queued slider save
    const brightness = clampPercent(value);
    applyFlashUi(brightness, quiet ? undefined : 'Setting brightness...');
    try {
      const r = await postForm('/api/flash', { brightness });
      if (!r.ok) throw new Error(r.status);
      applyFlashUi(brightness);
    } catch (e) {
      applyFlashUi(brightness, 'Local preview only');
    }
  }

  function queueFlashSave(value) {
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => saveFlashBrightness(value, true), 120);
  }

  async function loadFlashBrightness() {
    try {
      const r = await fetch('/api/flash', { cache: 'no-store' });
      if (!r.ok) throw new Error(r.status);
      const data = await r.json();
      applyFlashUi(data.brightness || 0);
    } catch (e) {
      applyFlashUi(0, 'Printer light unavailable');
    }
  }

  if (flashSlider) {
    flashSlider.addEventListener('input', () => {
      applyFlashUi(flashSlider.value);
      queueFlashSave(flashSlider.value);
    });
    flashSlider.addEventListener('change', () => saveFlashBrightness(flashSlider.value, false));
  }
  if (flashToggle) {
    flashToggle.addEventListener('click', () => {
      const next = clampPercent(flashSlider.value) > 0 ? 0 : lastFlashBrightness;
      saveFlashBrightness(next, false);
    });
  }
  if (flashOff) flashOff.addEventListener('click', () => saveFlashBrightness(0, false));

  // ---- Macros ----
  const listEl = document.getElementById('macro-list');
  const editor = document.getElementById('macro-editor');
  const form = document.getElementById('macro-form');
  const nameEl = document.getElementById('macro-name');
  const gcodeEl = document.getElementById('macro-gcode');
  let macros = [];
  let editIndex = -1;

  const DEFAULT_MACROS = [
    { name: 'Home All', gcode: 'G28' },
    { name: 'Firmware Info', gcode: 'M115' },
    { name: 'Report Position', gcode: 'M114' },
    { name: 'Disable Steppers', gcode: 'M84' },
    { name: 'Delta Auto-Calibration', gcode: 'G28\nG33' },
    { name: 'Stepper Movement Test', gcode: 'G91\nG1 X10 F1500\nG1 X-10\nG1 Y10\nG1 Y-10\nG1 Z10\nG1 Z-10\nG90' },
  ];

  async function loadMacros() {
    try {
      const r = await fetch('/api/macros', { cache: 'no-store' });
      const data = await r.json();
      macros = Array.isArray(data) && data.length ? data : DEFAULT_MACROS.slice();
      if (!Array.isArray(data) || !data.length) saveMacros();
    } catch (e) {
      macros = DEFAULT_MACROS.slice();
    }
    renderMacros();
    resizeMasonry();
  }

  async function saveMacros() {
    try {
      await fetch('/api/macros', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(macros),
      });
    } catch (e) { /* stays in memory */ }
  }

  function runMacro(m) {
    m.gcode.split('\n').map((l) => l.trim()).filter(Boolean).forEach((l) => send(l));
  }

  function renderMacros() {
    listEl.innerHTML = '';
    macros.forEach((m, i) => {
      const row = document.createElement('div');
      row.className = 'macro-row';
      row.innerHTML =
        `<button class="macro-run" title="Run">${escapeHtml(m.name)}</button>` +
        '<button class="macro-edit btn-icon" title="Edit">E</button>' +
        '<button class="macro-del btn-icon" title="Delete">X</button>';
      row.querySelector('.macro-run').addEventListener('click', () => runMacro(m));
      row.querySelector('.macro-edit').addEventListener('click', () => openEditor(i));
      row.querySelector('.macro-del').addEventListener('click', () => {
        macros.splice(i, 1); saveMacros(); renderMacros(); resizeMasonry();
      });
      listEl.appendChild(row);
    });
  }

  function openEditor(index) {
    editIndex = index;
    const m = index >= 0 ? macros[index] : { name: '', gcode: '' };
    nameEl.value = m.name;
    gcodeEl.value = m.gcode;
    editor.hidden = false;
    nameEl.focus();
  }

  document.getElementById('macro-add').addEventListener('click', () => openEditor(-1));
  document.getElementById('macro-cancel').addEventListener('click', () => { editor.hidden = true; });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const m = { name: nameEl.value.trim(), gcode: gcodeEl.value.trim() };
    if (!m.name) return;
    if (editIndex >= 0) macros[editIndex] = m; else macros.push(m);
    saveMacros(); renderMacros();
    editor.hidden = true;
    resizeMasonry();
  });

  function escapeHtml(s) {
    return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // ---- Print job ----
  const jobFileEl = document.getElementById('job-file');
  const jobBarEl = document.getElementById('job-bar');
  const jobStateEl = document.getElementById('job-state');
  const jobPctEl = document.getElementById('job-pct');
  const jobElapsedEl = document.getElementById('job-elapsed');
  const jobSentEl = document.getElementById('job-sent');
  const jobPauseBtn = document.getElementById('job-pause');
  const jobResumeBtn = document.getElementById('job-resume');
  const jobCancelBtn = document.getElementById('job-cancel');
  let jobActive = false;

  function fmtBytes(n) {
    if (!n && n !== 0) return '--';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }

  function fmtElapsed(sec) {
    if (!sec && sec !== 0) return '--';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + 'h ' : '') + m + 'm ' + s + 's';
  }

  async function printControl(action) {
    try {
      const r = await fetch('/api/print/' + action, { method: 'POST' });
      const data = await r.json();
      if (!data.ok && data.err) appendLog('! ' + data.err, 'err');
    } catch (e) {
      appendLog('! print ' + action + ' failed', 'err');
    }
  }

  function updateJob(p) {
    if (!p) return;
    jobActive = p.state === 'printing' || p.state === 'paused';
    jobFileEl.textContent = p.file && p.file.length ? p.file : 'No active job';
    jobStateEl.textContent = p.state;
    jobPctEl.textContent = jobActive || p.state === 'done' ? p.progress + '%' : '--';
    jobBarEl.style.width = (jobActive || p.state === 'done' ? p.progress : 0) + '%';
    jobElapsedEl.textContent = jobActive || p.state === 'done' ? fmtElapsed(p.elapsed) : '--';
    jobSentEl.textContent = p.bytes_total
      ? fmtBytes(p.bytes_sent) + ' / ' + fmtBytes(p.bytes_total) : '--';
    jobPauseBtn.disabled = p.state !== 'printing';
    jobResumeBtn.disabled = p.state !== 'paused';
    jobCancelBtn.disabled = !jobActive;
  }

  jobPauseBtn.addEventListener('click', () => printControl('pause'));
  jobResumeBtn.addEventListener('click', () => printControl('resume'));
  jobCancelBtn.addEventListener('click', () => {
    if (confirm('Cancel the current print?')) printControl('cancel');
  });

  // Emergency stop: halt Marlin immediately and stop streaming.
  const estopBtn = document.querySelector('.estop');
  if (estopBtn) {
    estopBtn.addEventListener('click', () => {
      send('M112');
      printControl('cancel');
    });
  }

  // ---- G-code files ----
  const gcodeListEl = document.getElementById('gcode-list');
  const filesStatusEl = document.getElementById('files-status');
  const uploadInput = document.getElementById('gcode-upload');

  async function loadFiles() {
    try {
      const r = await fetch('/api/gcode/list', { cache: 'no-store' });
      const data = await r.json();
      renderFiles(data);
    } catch (e) {
      filesStatusEl.textContent = 'Could not load file list';
    }
  }

  function renderFiles(data) {
    gcodeListEl.innerHTML = '';
    const files = (data && data.files) || [];
    if (!files.length) {
      gcodeListEl.innerHTML = '<div class="muted gcode-empty">No files yet - upload a .gcode file.</div>';
    }
    const previews = [];
    files.forEach((f) => {
      const row = document.createElement('div');
      row.className = 'gcode-row';
      row.innerHTML =
        `<button class="gcode-thumb" title="Preview ${escapeHtml(f.name)}">&#9635;</button>` +
        `<button class="macro-run gcode-file" title="Print ${escapeHtml(f.name)}">` +
        `<span class="gcode-name">${escapeHtml(f.name)}</span>` +
        `<span class="gcode-size">${fmtBytes(f.size)}</span></button>` +
        '<button class="btn-icon gcode-print" title="Print">&#9654;</button>' +
        '<button class="btn-icon gcode-del" title="Delete">X</button>';
      const startPrint = () => {
        if (jobActive) { appendLog('! a job is already running', 'err'); return; }
        if (!confirm('Start printing ' + f.name + '?')) return;
        postForm('/api/print/start', { name: f.name }).then((r) => r.json()).then((d) => {
          if (!d.ok) appendLog('! ' + (d.err || 'could not start print'), 'err');
          else appendLog('Printing ' + f.name, 'sent');
        }).catch(() => appendLog('! could not start print', 'err'));
      };
      row.querySelector('.gcode-file').addEventListener('click', startPrint);
      row.querySelector('.gcode-print').addEventListener('click', startPrint);
      row.querySelector('.gcode-del').addEventListener('click', () => {
        if (!confirm('Delete ' + f.name + '?')) return;
        postForm('/api/gcode/delete', { name: f.name }).then(() => loadFiles());
      });
      gcodeListEl.appendChild(row);
      previews.push({ file: f, button: row.querySelector('.gcode-thumb') });
    });
    if (data) GcodePreview.attach(previews);
    if (data) {
      filesStatusEl.textContent =
        (data.storage === 'sd' ? 'SD card' : 'Internal storage') +
        ' - ' + fmtBytes(data.free) + ' free';
    }
    resizeMasonry();
  }

  if (uploadInput) {
    uploadInput.addEventListener('change', () => {
      const file = uploadInput.files[0];
      if (!file) return;
      const xhr = new XMLHttpRequest();
      const startedAt = performance.now();
      xhr.open('POST', '/api/gcode/upload?name=' + encodeURIComponent(file.name));
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const elapsed = Math.max(0.25, (performance.now() - startedAt) / 1000);
          const speed = e.loaded / elapsed;
          filesStatusEl.textContent =
            'Uploading ' + Math.round((e.loaded / e.total) * 100) + '% - ' +
            fmtBytes(speed) + '/s';
        }
      };
      xhr.onload = () => {
        uploadInput.value = '';
        if (xhr.status === 200) {
          const elapsed = Math.max(0.25, (performance.now() - startedAt) / 1000);
          filesStatusEl.textContent =
            'Uploaded ' + file.name + ' - avg ' + fmtBytes(file.size / elapsed) + '/s';
          GcodePreview.forget(file.name);
          loadFiles();
        }
        else if (xhr.status === 409) filesStatusEl.textContent = 'Busy: another upload is running, or this file is printing';
        else if (xhr.status === 507) filesStatusEl.textContent = 'Not enough storage for ' + file.name;
        else filesStatusEl.textContent = 'Upload failed (' + xhr.status + ')';
      };
      xhr.onerror = () => { filesStatusEl.textContent = 'Upload failed'; uploadInput.value = ''; };
      xhr.send(file);
    });
  }

  window.addEventListener('angleros:files-changed', (e) => {
    GcodePreview.forget(e.detail.name);
    loadFiles();
  });

  window.addEventListener('angleros:status', (e) => {
    const s = e.detail || {};
    updateJob(s.print);
    updateExtruder();
    updateMachine(s.machine);
    zoPrinting = !!s.print && (s.print.state === 'printing' || s.print.state === 'paused');
    if (!zoBusy) updateZOffset(s.z_offset);
  });

  // ---- Init ----
  wireDashboardDrag();
  setLink('disconnected');
  connect();
  loadFlashBrightness();
  loadMacros();
  loadFiles();
})();
