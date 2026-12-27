// Pictures of G-code files: the slicer's own thumbnail when the file has one,
// otherwise the printed lines drawn from the moves. All of it runs in the
// browser; the dongle only sends the file, and never while a print is running.

(function (root) {
  const HEAD_BYTES = 128 * 1024;        // slicers put thumbnails at the top
  const AUTO_BYTES = 3 * 1024 * 1024;   // bigger files are only drawn when opened
  const OPEN_BYTES = 80 * 1024 * 1024;
  const MAX_SEGMENTS = 3e6;
  const THUMB = 96;

  // ---- Reading G-code ----

  // The largest PNG or JPEG the slicer embedded, as a data URL.
  function embeddedImage(text) {
    const re = /; *thumbnail(_JPG)? begin (\d+)[x ](\d+)[^\n]*\n([\s\S]*?); *thumbnail(?:_JPG)? end/g;
    let best = null, size = 0, m;
    while ((m = re.exec(text))) {
      const data = m[4].replace(/[;\s]/g, '');
      if (m[2] * m[3] > size && /^[A-Za-z0-9+/]+=*$/.test(data)) {
        size = m[2] * m[3];
        best = `data:image/${m[1] ? 'jpeg' : 'png'};base64,${data}`;
      }
    }
    return best;
  }

  // Feed it text in pieces of any size; done() returns the printed lines as
  // [x1, y1, x2, y2] with the first index and height of every layer.
  function parser() {
    let seg = new Float32Array(1 << 16), n = 0;
    const layers = [];
    let x = 0, y = 0, z = 0, e = 0, absolute = true, absoluteE = true, scale = 1, skip = false, rest = '', full = false;

    function add(x2, y2) {
      if (n / 4 >= MAX_SEGMENTS) { full = true; return; }
      if (n + 4 > seg.length) { const bigger = new Float32Array(seg.length * 2); bigger.set(seg); seg = bigger; }
      const top = layers[layers.length - 1];
      if (!top || Math.abs(top.z - z) > 0.001) layers.push({ z, start: n / 4 });
      seg[n] = x; seg[n + 1] = y; seg[n + 2] = x2; seg[n + 3] = y2;
      n += 4;
    }

    function arc(x2, y2, i, j, clockwise) {
      const cx = x + i, cy = y + j, r = Math.hypot(i, j);
      const from = Math.atan2(-j, -i);
      let sweep = Math.atan2(y2 - cy, x2 - cx) - from;
      if (clockwise && sweep >= -1e-6) sweep -= 2 * Math.PI;
      if (!clockwise && sweep <= 1e-6) sweep += 2 * Math.PI;
      const steps = Math.min(90, Math.max(2, Math.ceil(Math.abs(sweep) * 8)));
      for (let k = 1; k <= steps; k++) {
        const a = from + sweep * k / steps;
        const px = k === steps ? x2 : cx + r * Math.cos(a), py = k === steps ? y2 : cy + r * Math.sin(a);
        add(px, py);
        x = px; y = py;
      }
    }

    function line(text) {
      if (text.charCodeAt(0) === 59) {  // ;
        // Priming lines and skirts are not part of the model.
        const type = /^; ?(?:TYPE|FEATURE): ?(.*)/i.exec(text);
        if (type) skip = /^(custom|skirt|prime|wipe tower)/i.test(type[1]);
        return;
      }
      const cut = text.indexOf(';');
      const code = (cut < 0 ? text : text.slice(0, cut)).trim().toUpperCase();
      const cmd = /^([GM])0*(\d+)(?![\d.])/.exec(code);
      if (!cmd) return;
      const id = cmd[1] + cmd[2];
      if (id === 'G90') { absolute = true; absoluteE = true; return; }
      if (id === 'G91') { absolute = false; absoluteE = false; return; }
      if (id === 'M82') { absoluteE = true; return; }
      if (id === 'M83') { absoluteE = false; return; }
      if (id === 'G20') { scale = 25.4; return; }
      if (id === 'G21') { scale = 1; return; }
      if (id === 'G28') { x = 0; y = 0; return; }
      if (id !== 'G0' && id !== 'G1' && id !== 'G2' && id !== 'G3' && id !== 'G92') return;
      const v = {};
      code.slice(cmd[0].length).replace(/([XYZEIJ])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g, (_, k, num) => { v[k] = num * scale; return ''; });
      if (id === 'G92') {
        if ('X' in v) x = v.X;
        if ('Y' in v) y = v.Y;
        if ('Z' in v) z = v.Z;
        if ('E' in v) e = v.E;
        return;
      }
      const go = (now, k) => (k in v ? (absolute ? v[k] : now + v[k]) : now);
      const x2 = go(x, 'X'), y2 = go(y, 'Y');
      z = go(z, 'Z');
      const pushed = 'E' in v ? (absoluteE ? v.E - e : v.E) : 0;
      if ('E' in v) e = absoluteE ? v.E : e + v.E;
      if (pushed > 0 && !skip) {
        if ((id === 'G2' || id === 'G3') && ('I' in v || 'J' in v)) arc(x2, y2, v.I || 0, v.J || 0, id === 'G2');
        else if (x2 !== x || y2 !== y) add(x2, y2);
      }
      x = x2; y = y2;
    }

    return {
      push(text) {
        const lines = (rest + text).split('\n');
        rest = lines.pop();
        lines.forEach(line);
        return !full;
      },
      done() {
        if (rest) line(rest);
        const count = n / 4;
        if (!count) return null;
        const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z1: 0 };
        for (let i = 0; i < n; i += 2) {
          box.x0 = Math.min(box.x0, seg[i]); box.x1 = Math.max(box.x1, seg[i]);
          box.y0 = Math.min(box.y0, seg[i + 1]); box.y1 = Math.max(box.y1, seg[i + 1]);
        }
        layers.forEach((l) => { box.z1 = Math.max(box.z1, l.z); });
        // The size leaves out the first layer, where unlabelled skirts are, and
        // allows for the width of the line.
        const size = [Infinity, -Infinity, Infinity, -Infinity];
        for (let i = (layers.length > 2 ? layers[1].start * 4 : 0); i < n; i += 2) {
          size[0] = Math.min(size[0], seg[i]); size[1] = Math.max(size[1], seg[i]);
          size[2] = Math.min(size[2], seg[i + 1]); size[3] = Math.max(size[3], seg[i + 1]);
        }
        const about = [size[1] - size[0] + 0.45, size[3] - size[2] + 0.45, box.z1].map(Math.round);
        return { seg, count, layers, box, about, full };
      },
    };
  }

  // ---- Drawing ----

  const SHADES = 8;
  function shades(color) {
    const c = /^#([0-9a-f]{6})$/i.test(color) ? parseInt(color.slice(1), 16) : 0x3fd06a;
    return Array.from({ length: SHADES }, (_, i) => {
      const k = 0.4 + 0.6 * i / (SHADES - 1);
      return `rgb(${[c >> 16, (c >> 8) & 255, c & 255].map((v) => Math.round(v * k)).join(',')})`;
    });
  }

  // Seen from above, so drawing the layers bottom to top hides what should be
  // hidden. `limit` caps the lines drawn, to keep turning the model smooth.
  function draw(canvas, model, view, color, limit) {
    const g = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
    const { seg, layers, box, count } = model;
    const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2, cz = box.z1 / 2;
    const reach = Math.hypot(box.x1 - box.x0, box.y1 - box.y0) / 2 + 0.5;
    const ca = Math.cos(view.turn), sa = Math.sin(view.turn), ce = Math.cos(view.tilt), se = Math.sin(view.tilt);
    const scale = 0.94 * Math.min(w / 2 / reach, h / 2 / (reach * se + cz * ce + 0.5));
    const palette = shades(color);
    g.clearRect(0, 0, w, h);
    g.lineCap = 'round';

    const every = limit && count > limit ? Math.min(Math.ceil(count / limit), Math.max(1, Math.floor(layers.length / 25))) : 1;
    g.lineWidth = Math.max(1, 0.45 * scale, every * 0.25 * ce * scale);
    for (let l = 0; l < layers.length; l++) {
      if (l % every && l !== layers.length - 1) continue;
      const from = layers[l].start, to = l + 1 < layers.length ? layers[l + 1].start : count;
      const up = (layers[l].z - cz) * ce;
      const paths = [];
      for (let i = from * 4; i < to * 4; i += 4) {
        const x1 = seg[i] - cx, y1 = seg[i + 1] - cy, x2 = seg[i + 2] - cx, y2 = seg[i + 3] - cy;
        const ax = x1 * ca - y1 * sa, ay = x1 * sa + y1 * ca, bx = x2 * ca - y2 * sa, by = x2 * sa + y2 * ca;
        // Lit from the left: walls facing sideways and forwards get different shades.
        const len = Math.hypot(bx - ax, by - ay) || 1;
        const lit = Math.abs((bx - ax) * 0.45 + (by - ay) * 0.89) / len;
        const s = Math.min(SHADES - 1, Math.floor((0.25 + 0.75 * lit) * SHADES));
        const p = paths[s] || (paths[s] = new Path2D());
        p.moveTo(w / 2 + ax * scale, h / 2 - (ay * se + up) * scale);
        p.lineTo(w / 2 + bx * scale, h / 2 - (by * se + up) * scale);
      }
      paths.forEach((p, s) => { g.strokeStyle = palette[s]; g.stroke(p); });
    }
  }

  root.GcodePreview = { embeddedImage, parser, draw };
  if (typeof document === 'undefined') return;

  // ---- Getting files from the dongle ----
  let printing = null;     // null until the first status arrives
  let loading = null;      // AbortController of the transfer in progress
  const accent = () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();

  async function fetchText(name, bytes, onText, signal) {
    const r = await fetch('/api/gcode/file?name=' + encodeURIComponent(name) + (bytes ? '&bytes=' + bytes : ''), { cache: 'no-store', signal });
    if (r.status === 409) throw new Error('Previews load when no print is running.');
    if (!r.ok) throw new Error('Could not read this file.');
    const reader = r.body.getReader(), decode = new TextDecoder();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      got += value.length;
      if (onText(decode.decode(value, { stream: true }), got) === false) { reader.cancel(); return; }
    }
  }

  async function loadModel(file, progress, signal) {
    const p = parser();
    await fetchText(file.name, 0, (text, got) => { progress(got / file.size); return p.push(text); }, signal);
    return p.done();
  }

  // ---- Small pictures, remembered by this browser ----
  const PREFIX = 'angleros.preview.';
  const keyOf = (f) => PREFIX + f.name + '|' + f.size;
  const saved = (f) => { try { return localStorage.getItem(keyOf(f)); } catch (e) { return null; } };
  function remember(f, url) {
    try { localStorage.setItem(keyOf(f), url); } catch (e) { /* storage full or blocked: draw it again next time */ }
  }

  function drawn(model) {
    const c = document.createElement('canvas');
    c.width = c.height = THUMB;
    draw(c, model, { turn: 0.6, tilt: 0.6 }, accent());
    return c.toDataURL('image/png');
  }

  async function shrink(url) {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas'), k = THUMB / Math.max(img.width, img.height);
    c.width = c.height = THUMB;
    c.getContext('2d').drawImage(img, (THUMB - img.width * k) / 2, (THUMB - img.height * k) / 2, img.width * k, img.height * k);
    return c.toDataURL('image/png');
  }

  async function makeThumb(f, signal) {
    let head = '';
    await fetchText(f.name, HEAD_BYTES, (text) => { head += text; }, signal);
    const own = embeddedImage(head);
    if (own) {
      try { return await shrink(own); } catch (e) { /* damaged picture: draw the model instead */ }
    }
    if (f.size > AUTO_BYTES) return '';
    const model = await loadModel(f, () => {}, signal);
    return model ? drawn(model) : '';
  }

  // One file at a time, only while nothing prints and no preview is open.
  let queue = [], running = false;
  async function work() {
    if (running) return;
    running = true;
    while (queue.length && printing === false && !dialog.open) {
      const job = queue[0];
      loading = new AbortController();
      let url = null;
      try { url = await makeThumb(job.file, loading.signal); } catch (e) { if (loading.signal.aborted) break; }
      if (queue[0] === job) queue.shift();
      if (url !== null) remember(job.file, url);
      if (url) show(job.button, url);
    }
    loading = null;
    running = false;
  }

  function show(button, url) {
    const img = new Image();
    img.alt = '';
    img.src = url;
    button.replaceChildren(img);
  }

  // Called by the file list with [{ file, button }] each time it is redrawn.
  function attach(rows) {
    const keep = new Set(rows.map((r) => keyOf(r.file)));
    try {
      Object.keys(localStorage).forEach((k) => { if (k.startsWith(PREFIX) && !keep.has(k)) localStorage.removeItem(k); });
    } catch (e) { /* storage blocked */ }
    queue = [];
    rows.forEach((r) => {
      const url = saved(r.file);
      if (url) show(r.button, url);
      else if (url === null) queue.push(r);
      r.button.addEventListener('click', () => open(r.file, r.button));
    });
    work();
  }

  // A file was replaced, so its picture may be wrong even at the same size.
  function forget(name) {
    try {
      Object.keys(localStorage).forEach((k) => { if (k.startsWith(PREFIX + name + '|')) localStorage.removeItem(k); });
    } catch (e) { /* storage blocked */ }
  }

  // ---- Large view ----
  const dialog = document.getElementById('preview');
  const canvas = document.getElementById('preview-canvas');
  const note = document.getElementById('preview-note');
  const view = { turn: 0.6, tilt: 0.6 };
  let model = null, frame = 0, opened = null;

  function paint(limit) {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!model) return;
      const size = canvas.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(size.width * dpr);
      canvas.height = Math.round(size.height * dpr);
      draw(canvas, model, view, accent(), limit);
    });
  }

  async function open(file, button) {
    document.getElementById('preview-name').textContent = file.name;
    model = null;
    canvas.width = canvas.width;  // clear
    dialog.showModal();
    if (loading) loading.abort();
    if (printing) { note.textContent = 'Previews load when no print is running.'; return; }
    if (file.size > OPEN_BYTES) { note.textContent = 'This file is too large to preview.'; return; }
    const mine = opened = loading = new AbortController();
    note.textContent = 'Loading...';
    try {
      const m = await loadModel(file, (part) => { if (mine === opened) note.textContent = `Loading ${Math.min(100, Math.round(part * 100))}%`; }, mine.signal);
      if (mine !== opened) return;
      if (!m) { note.textContent = 'No printed lines found in this file.'; return; }
      model = m;
      note.textContent = `About ${m.about.join(' \u00d7 ')} mm, ${m.layers.length} layers` +
        (m.full ? '. Only the first part is shown.' : '. Drag to turn.');
      paint();
      const url = drawn(m);
      if (!saved(file)) { remember(file, url); show(button, url); }
    } catch (e) {
      if (mine === opened) note.textContent = mine.signal.aborted || printing ? 'Previews load when no print is running.'
        : e instanceof TypeError ? 'Loading stopped before the end. Close this and try again.' : e.message;
    }
  }

  dialog.addEventListener('close', () => {
    if (opened) { const o = opened; opened = null; o.abort(); }
    model = null;
    work();
  });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  document.getElementById('preview-close').addEventListener('click', () => dialog.close());
  canvas.addEventListener('pointerdown', (e) => canvas.setPointerCapture(e.pointerId));
  canvas.addEventListener('pointermove', (e) => {
    if (!canvas.hasPointerCapture(e.pointerId)) return;
    view.turn += e.movementX * 0.01;
    view.tilt = Math.min(1.5, Math.max(0.15, view.tilt + e.movementY * 0.01));
    paint(60000);
  });
  canvas.addEventListener('lostpointercapture', () => paint());
  window.addEventListener('resize', () => { if (dialog.open) paint(); });

  window.addEventListener('angleros:status', (e) => {
    const p = (e.detail || {}).print;
    printing = !!p && (p.state === 'printing' || p.state === 'paused');
    if (printing) { if (loading) loading.abort(); }
    else work();
  });

  root.GcodePreview.attach = attach;
  root.GcodePreview.forget = forget;
})(typeof window === 'undefined' ? globalThis : window);
