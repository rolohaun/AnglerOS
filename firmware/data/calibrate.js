// Guided delta calibration: paper test at seven points, the center once more to
// catch anything that moved or stuck to the nozzle, then the math in
// delta_math.js. Marlin's own G33 needs a probe or a screen on the mainboard.
//
// Every move is checked against the position Marlin reports before and after,
// so motors that timed out or a lost connection stop it instead of moving the
// nozzle from a wrong position.

(function () {
  const $ = (id) => document.getElementById('cal-' + id);
  const el = {};
  ['intro', 'measure', 'result', 'start', 'known', 'cancel', 'status', 'map', 'step', 'hint', 'z', 'next', 'back',
    'table', 'readings', 'flat', 'shape', 'keep', 'height', 'ring', 'nozzle', 'bed', 'save', 'again', 'undo', 'discard', 'warn'].forEach((k) => { el[k] = $(k); });
  const jogs = document.querySelectorAll('[data-cal]');
  const widths = document.querySelectorAll('[data-ring]');  // outside and inside, toward A, B, C
  const LABELS = ['the center', 'tower A (front left)', 'the front, between A and B', 'tower B (front right)',
    'the right, opposite A', 'tower C (back)', 'the left, opposite B', 'the center again, as a check'];
  const SHORT = ['center', 'A', 'front', 'B', 'right', 'C', 'left'];
  const FAST = 1800, DOWN = 1200, JOG = 300;  // mm/min

  let connected = false, printing = false, unsavedZ = false;
  let busy = false, run = 0;
  let old = null;       // settings the printer had
  let previous = null;  // settings before the last save, for undo
  let bedRadius = 0, limits = null, softEndstops = 1;
  let pts = [], touched = [], at = null, index = 0, fit = null;

  // ---- Talking to the printer ----
  const waiters = new Set();
  window.addEventListener('angleros:printer-line', (e) => {
    [...waiters].forEach((w) => w.line(e.detail.line));
  });
  window.addEventListener('angleros:printer-socket', (e) => {
    connected = e.detail.connected;
    if (!connected) [...waiters].forEach((w) => w.fail('The connection to the dongle was lost.'));
    // Between moves nothing is lost: the next one checks the position first.
    if (!busy && !el.measure.hidden) say(connected ? '' : 'Connection lost. Reconnecting...', !connected);
    refresh();
  });

  function send(line, silent) {
    window.dispatchEvent(new CustomEvent('angleros:send-gcode', { detail: { line, silent } }));
  }

  // Marlin also reports things nobody asked for: G28 ends with a position, M501
  // lists every setting. The printer echoes a marker first, and only what comes
  // after it counts as the answer.
  let asked = 0;
  function ask(lines, pattern, seconds, what) {
    return new Promise((resolve, reject) => {
      const marker = 'calibration-' + (++asked);
      let heard = false;
      const done = () => { waiters.delete(w); clearTimeout(timer); };
      const w = {
        line: (text) => {
          if (text.trim() === marker) { heard = true; return; }
          const m = heard && text.match(pattern);
          if (m) { done(); resolve(m); }
          else if (/Unknown command: "M66[56]"/.test(text)) w.fail('This only works on delta printers.');
          else if (/Printer halted|kill\(\)|Homing Failed/i.test(text)) w.fail('The printer stopped: ' + text);
        },
        fail: (why) => { done(); reject(new Error(why)); },
      };
      const timer = setTimeout(() => w.fail('No answer from the printer (' + what + ').'), seconds * 1000);
      waiters.add(w);
      send('M118 ' + marker, true);
      lines.forEach((l) => send(l));
    });
  }

  const N = '(-?[\\d.]+)';
  async function position(seconds) {
    const m = await ask(['M400', 'M114'], new RegExp('^X:' + N + ' Y:' + N + ' Z:' + N), seconds || 30, 'position');
    return [+m[1], +m[2], +m[3]];
  }

  const near = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

  async function moveTo(p, feed) {
    if (!near(await position(), at, 0.03)) {
      throw new Error('The printer lost its position, probably because the motors switched off. Start again.');
    }
    const g1 = `G1 X${p[0].toFixed(2)} Y${p[1].toFixed(2)} Z${p[2].toFixed(2)} F${feed}`;
    // The bed can be a little below Z 0 until this is done, and Marlin would stop there.
    const lines = p[2] < 0 ? ['M211 S0', 'G90', g1, 'M211 S' + softEndstops] : ['G90', g1];
    lines.forEach((l) => send(l));
    const now = await position();
    if (!near(now, p, 0.03)) throw new Error('The printer did not reach the requested position. Start again.');
    at = p;
  }

  async function home() {
    const l = limits;
    send('M203 X20 Y20 Z20');  // home gently
    try {
      send('G28');
      const now = await position(120);
      if (Math.abs(now[0]) > 0.03 || Math.abs(now[1]) > 0.03 || now[2] < 5) throw new Error('Homing did not finish.');
      at = now;
    } finally {
      send(`M203 X${l[0]} Y${l[1]} Z${l[2]}`);
    }
  }

  async function readSettings() {
    const a = await ask(['M665'], new RegExp('M665 L' + N + ' R' + N + ' H' + N + '.* X' + N + ' Y' + N + ' Z' + N + '(?: A' + N + ' B' + N + ' C' + N + ')?'), 8, 'M665');
    const b = await ask(['M666'], new RegExp('M666 X' + N + ' Y' + N + ' Z' + N), 8, 'M666');
    return { rod: +a[1], arm: [a[7], a[8], a[9]].map((v) => +(v || 0)), radius: +a[2], height: +a[3], tower: [+a[4], +a[5], +a[6]], endstop: [+b[1], +b[2], +b[3]] };
  }

  // ---- Steps ----
  function show(step) {
    ['intro', 'measure', 'result'].forEach((s) => { el[s].hidden = s !== step; });
    el.cancel.hidden = step !== 'measure';
  }

  function say(text, bad) {
    el.status.textContent = text;
    el.status.classList.toggle('cal-bad', !!bad);
  }

  // Runs one step at a time; anything unexpected ends the calibration.
  async function during(text, work) {
    if (busy) return;
    const mine = run;
    busy = true;
    say(text);
    refresh();
    try {
      await work();
      if (mine === run) say('');
    } catch (e) {
      if (mine === run) {
        at = null;
        show(fit ? 'result' : 'intro');
        say(e.message, true);
      }
    }
    busy = false;
    refresh();
  }

  const reference = () => (touched.length ? Math.max(...touched.map((t) => t[2])) : 0);
  const known = () => el.known.checked;

  async function goToPoint(i) {
    index = i;
    drawMap();
    const [x, y] = pts[i];
    const start = touched.length ? reference() + (known() ? 1 : 3) : (known() ? 3 : 10);
    if (i > 0 || touched.length) await moveTo([at[0], at[1], Math.max(at[2], reference() + 5)], DOWN);
    await moveTo([x, y, Math.max(at[2], start)], FAST);
    await moveTo([x, y, Math.round(start * 100) / 100], DOWN);
  }

  // ---- Test ring ----
  // Lowers this printer's speed limits for the ring and puts them back after.
  async function ownLimits() {
    const found = {};
    const keep = (e) => {
      const m = e.detail.line.match(/^(?:echo:)?\s*(M203 X\S+ Y\S+ Z\S+|M204 P\S+ R\S+ T\S+|M900 K\S+)/);
      if (m) found[m[1].slice(0, 4)] = m[1];
    };
    window.addEventListener('angleros:printer-line', keep);
    try { await ask(['M503', 'M114'], /^X:-?[\d.]+ Y:/, 15, 'M503'); } finally { window.removeEventListener('angleros:printer-line', keep); }
    if (!found.M203) throw new Error('The printer did not report its speed limits.');
    const calm = { M204: 'M204 P1000 R1000 T1000', M900: 'M900 K0' };
    return { before: Object.keys(found).filter((k) => calm[k]).map((k) => calm[k]), after: Object.values(found) };
  }

  function makeRing() {
    const nozzle = Math.round(+el.nozzle.value), bed = Math.round(+el.bed.value || 0);
    if (!(nozzle >= 170 && nozzle <= 300) || !(bed >= 0 && bed <= 120)) {
      say('Check the temperatures: nozzle 170 to 300, bed 0 to 120.', true);
      return;
    }
    during('Making the test ring...', async () => {
      const max = await ask(['M211'], new RegExp('Max:\\s+X' + N), 8, 'M211');
      const own = await ownLimits();
      const across = DeltaMath.ringSize(+max[1]);
      const text = DeltaMath.ringGcode({ bedRadius: +max[1], nozzle, bed, ...own });
      const name = `calibration_ring_${across}mm.gcode`;
      const r = await fetch('/api/gcode/upload?name=' + name, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: text });
      if (!r.ok) throw new Error('The ring could not be saved to the dongle.');
      window.dispatchEvent(new CustomEvent('angleros:files-changed', { detail: { name } }));
      run++;
      say(`Saved as ${name}. Print it from the Dashboard.`);
    });
  }

  function start() {
    during('Reading the printer settings...', async () => {
      fit = null;
      touched = [];
      old = await readSettings();
      const soft = await ask(['M211'], /M211 S([01])/, 8, 'M211');
      softEndstops = +soft[1];
      const max = await ask(['M211'], new RegExp('Max:\\s+X' + N), 8, 'M211');
      bedRadius = +max[1];
      const l = await ask(['M203'], new RegExp('M203 X' + N + ' Y' + N + ' Z' + N), 8, 'M203');
      limits = [+l[1], +l[2], +l[3]];
      if (!(bedRadius > 5) || bedRadius >= old.radius * 1.5) throw new Error('The printer reported a bed size that makes no sense.');
      pts = [...DeltaMath.points(bedRadius * 0.85), [0, 0]];
      say('Homing...');
      await home();
      show('measure');
      say('Moving to the center...');
      await goToPoint(0);
    });
  }

  function jog(by) {
    const z = Math.round((at[2] + by) * 100) / 100;
    during('Moving...', () => moveTo([at[0], at[1], z], Math.abs(by) >= 1 ? DOWN : JOG));
  }

  function next() {
    touched[index] = [...at];
    if (index + 1 < pts.length) {
      during('Moving to the next point...', () => goToPoint(index + 1));
      return;
    }
    during('Homing...', async () => {
      await home();
      // A center far from Z 0 means the height itself still needs setting.
      el.height.checked = Math.abs(touched[0][2]) > 0.5;
      compute();
      show('result');
    });
  }

  function back() {
    const i = index - 1;
    touched.length = i;
    during('Going back...', () => goToPoint(i));
  }

  function cancel() {
    run++;
    [...waiters].forEach((w) => w.fail('Cancelled.'));
    const wasAt = at;
    at = null;
    touched = [];
    show('intro');
    say('Cancelled. Nothing was changed.');
    if (wasAt && connected) {
      send('M203 X20 Y20 Z20');
      send('G28');
      send(`M203 X${limits[0]} Y${limits[1]} Z${limits[2]}`);
    }
    refresh();
  }

  // ---- Result ----
  const two = (v) => (Math.abs(v) < 0.005 ? 0 : v).toFixed(2);

  function compute() {
    const across = DeltaMath.ringSize(bedRadius), given = [...widths].map((i) => parseFloat(i.value));
    const middle = [0, 2, 4].map((i) => (given[i] + given[i + 1]) / 2);
    let ring = null, warn = '';
    if (given.every((v) => v > 0)) {
      if ([0, 2, 4].some((i) => given[i] - given[i + 1] < 2 || given[i] - given[i + 1] > 6) || middle.some((v) => Math.abs(v / across - 1) > 0.25)) {
        warn = `The ring measurements can't be right, so they were not used. Expect about ${across + 2} mm outside and ${across - 2} mm inside.`;
      } else ring = { across, widths: middle };
    } else if (given.some((v) => v > 0)) warn = 'Fill in all six ring measurements to use them.';
    const level = el.height.checked ? 0 : touched[0][2];
    el.keep.disabled = !!ring;
    const bed = touched.slice(0, SHORT.length), again = touched[SHORT.length][2] - touched[0][2];
    fit = DeltaMath.fit(old, bed, level, ring || (el.keep.checked ? 'keep' : 'flat'));
    el.shape.textContent = '';
    el.readings.textContent = 'Paper dragged at Z: ' + SHORT.map((n, i) => `${n} ${two(bed[i][2])}`).join(', ') + `, center again ${two(touched[SHORT.length][2])}.`;
    if (!fit) {
      el.table.textContent = '';
      el.flat.textContent = '';
      el.warn.textContent = 'These readings do not fit together. Nothing was changed; please measure again.';
      refresh();
      return;
    }
    const g = fit.geometry;
    const rows = [
      ...'ABC'.split('').map((n, i) => ['Arm length ' + n, old.rod + old.arm[i], g.rod + g.arm[i], 'mm']), ['Delta radius', old.radius, g.radius, 'mm'], ['Height', old.height, g.height, 'mm'],
      ...'ABC'.split('').map((n, i) => ['Endstop ' + n, old.endstop[i], g.endstop[i], 'mm']),
      ...'ABC'.split('').map((n, i) => ['Tower ' + n + ' angle', old.tower[i], g.tower[i], '\u00b0']),
    ];
    el.table.innerHTML = '<thead><tr><th>Setting</th><th>Now</th><th>New</th></tr></thead>';
    const body = el.table.appendChild(document.createElement('tbody'));
    rows.forEach(([name, a, b, unit]) => {
      const tr = body.insertRow();
      [name, two(a) + ' ' + unit, two(b) + ' ' + unit].forEach((t) => { tr.insertCell().textContent = t; });
      tr.classList.toggle('cal-changed', two(a) !== two(b));
    });
    const zs = bed.map((t) => t[2]);
    const worst = fit.bumps.reduce((m, e, i) => (Math.abs(e) > Math.abs(fit.bumps[m]) ? i : m), 0);
    el.flat.textContent = `Height difference across the bed: ${two(Math.max(...zs) - Math.min(...zs))} mm now, about ${two(Math.max(...fit.errors) - Math.min(...fit.errors))} mm with the new settings.`;
    if (Math.abs(again) > 0.1) warn = `The center dragged ${two(Math.abs(again))} mm ${again > 0 ? 'higher' : 'lower'} the second time, so something changed along the way. Check for plastic on the nozzle or a loose bed or hotend, then measure again before saving.`;
    else if (warn) { /* already set: the ring numbers need attention first */ }
    else if (Math.abs(fit.bumps[worst]) > 0.08) warn = `The reading at ${LABELS[worst]} does not fit the others. Consider measuring again.`;
    else if (fit.widthErrors.some((e) => Math.abs(e) > 0.15)) warn = 'The ring measurements do not fit the bed heights well. Check them.';
    else if (Math.abs(g.rod - old.rod) > 0.8) warn = `This only works out if the arms are about ${g.rod.toFixed(1)} mm, not ${old.rod.toFixed(1)} mm. Measure one from joint center to joint center before saving.`;
    else if (Math.abs(g.radius - old.radius) > 5 || g.tower.some((t) => Math.abs(t) > 3)) warn = warn || 'These are large changes. Measure again if they surprise you.';
    if (ring || el.keep.checked) {
      const d = fit.dish;
      el.shape.textContent = Math.abs(d) < 0.06 ? 'The bed looks flat.'
        : `The bed looks ${two(Math.abs(d))} mm ${d > 0 ? 'higher' : 'lower'} near the edge than in the center.` +
          (ring ? (Math.abs(d) > 0.12 ? ' A flat plate on top would fix that; calibration cannot.' : '')
            : ' Either it is not flat, or the radius is wrong. The test ring shows which.');
    }
    el.warn.textContent = warn;
    refresh();
  }

  async function store(g) {
    // Reload first, so limits left behind by a print aren't stored too.
    await ask(['M501', `M665 L${two(g.rod)} R${two(g.radius)} H${two(g.height)} X${two(g.tower[0])} Y${two(g.tower[1])} Z${two(g.tower[2])} A${two(g.arm[0])} B${two(g.arm[1])} C${two(g.arm[2])}`,
      `M666 X${two(g.endstop[0])} Y${two(g.endstop[1])} Z${two(g.endstop[2])}`, 'M500'], /Settings Stored/, 12, 'saving');
    const now = await readSettings();
    const flat = (s) => [s.rod, ...s.arm, s.radius, s.height, ...s.tower, ...s.endstop];
    if (!near(flat(now), flat(g), 0.011)) throw new Error('The printer did not keep the new settings. Read them again before printing.');
    say('Saved. Homing...');
    await home();
    old = now;
  }

  function save() {
    const g = fit.geometry, before = old;
    during('Saving to the printer...', async () => {
      await store(g);
      previous = before;
      widths.forEach((i) => { i.value = ''; });  // that ring was printed with the old settings
      fit = null;
      touched = [];
      show('intro');
      el.known.checked = true;
      run++;
      say('Saved. Run it once more to check: every point should drag at about the same height.');
    });
  }

  function undo() {
    during('Putting the old settings back...', async () => {
      await store(previous);
      previous = null;
      run++;
      say('The settings from before the calibration are back.');
    });
  }

  function discard() {
    fit = null;
    touched = [];
    show('intro');
    say('Nothing was changed.');
    refresh();
  }

  // ---- Page ----
  function drawMap() {
    const s = 38 / (bedRadius || 1);
    const dot = (p, i) => {
      const cls = i === index ? 'now' : touched[i] ? 'done' : '';
      const z = touched[i] ? `<text x="${p[0] * s}" y="${-p[1] * s + (i < SHORT.length ? 9 : -5)}">${touched[i][2].toFixed(2)}</text>` : '';
      return `<circle class="${cls}" cx="${p[0] * s}" cy="${-p[1] * s}" r="3"/>${z}`;
    };
    const tower = (n, d) => `<text class="tower" x="${47 * Math.cos(d * Math.PI / 180)}" y="${-47 * Math.sin(d * Math.PI / 180) + 2}">${n}</text>`;
    el.map.innerHTML = '<circle class="bed" r="42"/>' + tower('A', 210) + tower('B', 330) + tower('C', 90) + pts.map(dot).join('');
  }

  function refresh() {
    const blocked = !connected ? 'Waiting for the dongle.' : printing ? 'Wait for the print to finish.'
      : unsavedZ ? 'Save the Z offset on the Dashboard first.' : '';
    el.start.disabled = busy || !!blocked;
    el.ring.disabled = busy || !!blocked;
    el.undo.hidden = !previous;
    el.undo.disabled = busy || !!blocked;
    if (blocked && !busy && !el.intro.hidden) say(blocked);
    else if (['Waiting for the dongle.', 'Wait for the print to finish.', 'Save the Z offset on the Dashboard first.'].includes(el.status.textContent)) say('');

    const measuring = connected && !el.measure.hidden && !!at && !busy;
    if (at) {
      el.z.textContent = 'Z ' + at[2].toFixed(2);
      el.step.textContent = `Point ${index + 1} of ${pts.length}: ${LABELS[index]}`;
    }
    const floor = reference() - (known() ? 2 : 5);
    jogs.forEach((b) => {
      const by = +b.dataset.cal;
      // Big steps down only while there is clearly room for them.
      const unsafe = by < 0 && at && (at[2] + by < floor || (by <= -1 && at[2] + by < reference() + 0.3));
      b.disabled = !measuring || !!unsafe;
    });
    el.next.disabled = !measuring;
    el.next.textContent = index + 1 < pts.length ? 'Paper drags: next point' : 'Paper drags: finish';
    el.back.disabled = !measuring || index === 0;
    el.save.disabled = busy || !fit || !!blocked;
    el.again.disabled = busy || !!blocked;
    drawMap();
  }

  window.addEventListener('angleros:status', (e) => {
    const s = e.detail || {};
    printing = !!s.print && (s.print.state === 'printing' || s.print.state === 'paused');
    unsavedZ = !!s.z_offset && !!s.z_offset.adjust;
    refresh();
  });
  el.start.addEventListener('click', start);
  el.ring.addEventListener('click', makeRing);
  el.again.addEventListener('click', start);
  el.next.addEventListener('click', next);
  el.back.addEventListener('click', back);
  el.cancel.addEventListener('click', cancel);
  el.save.addEventListener('click', save);
  el.undo.addEventListener('click', undo);
  el.discard.addEventListener('click', discard);
  jogs.forEach((b) => b.addEventListener('click', () => jog(+b.dataset.cal)));
  [el.height, el.keep, ...widths].forEach((i) => i.addEventListener('input', () => { if (pts.length && touched.length === pts.length) compute(); }));
  show('intro');
  refresh();
})();
