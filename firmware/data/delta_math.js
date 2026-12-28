// Delta geometry for the guided calibration, matching Marlin's delta.cpp.
// A geometry is { rod, arm: [a,b,c], radius, height, endstop: [a,b,c],
// tower: [a,b,c] }, as in M665 L/A/B/C/R/H/X/Y/Z and M666 X/Y/Z; `arm` is what
// each tower's arms add to `rod`. No page access here, so Node can test it.

(function (root) {
  const TOWER_DEG = [210, 330, 90];  // front left, front right, back
  const rad = (d) => d * Math.PI / 180;

  function towers(g) {
    return TOWER_DEG.map((d, i) => [Math.cos(rad(d + g.tower[i])) * g.radius, Math.sin(rad(d + g.tower[i])) * g.radius]);
  }

  const arms = (g) => g.arm.map((a) => g.rod + a);

  function carriages(g, [x, y, z]) {
    const l = arms(g);
    return towers(g).map(([tx, ty], i) => z + Math.sqrt(l[i] ** 2 - (tx - x) ** 2 - (ty - y) ** 2));
  }

  // Nozzle position for three carriage heights: where three spheres meet.
  function nozzle(g, c) {
    const t = towers(g).map(([x, y], i) => [x, y, c[i]]);
    const sub = (a, b) => a.map((v, i) => v - b[i]);
    const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
    const mul = (a, k) => a.map((v) => v * k);
    const p12 = sub(t[1], t[0]), d = Math.sqrt(dot(p12, p12)), ex = mul(p12, 1 / d);
    const p13 = sub(t[2], t[0]), i = dot(ex, p13), rest = sub(p13, mul(ex, i));
    const j = Math.sqrt(dot(rest, rest)), ey = mul(rest, 1 / j);
    const ez = [ex[1] * ey[2] - ex[2] * ey[1], ex[2] * ey[0] - ex[0] * ey[2], ex[0] * ey[1] - ex[1] * ey[0]];
    const l = arms(g).map((v) => v * v);
    const x = (l[0] - l[1] + d * d) / 2 / d, y = (l[0] - l[2] + i * i + j * j) / 2 / j - i * x / j;
    const z = Math.sqrt(l[0] - x * x - y * y);
    return t[0].map((v, k) => v + ex[k] * x + ey[k] * y - ez[k] * z);
  }

  // Homing leaves each carriage at its switch plus its endstop offset, and calls
  // that (0, 0, height). So this is the carriage height measured from the switch,
  // which stays the same whatever the settings say.
  const atHome = (g) => arms(g).map((l) => g.height + Math.sqrt(l * l - g.radius * g.radius));
  const toSwitch = (g, c) => { const h = atHome(g); return c.map((v, i) => v - h[i] + g.endstop[i]); };
  const fromSwitch = (g, q) => { const h = atHome(g); return q.map((v, i) => v - g.endstop[i] + h[i]); };

  // Where the nozzle really is when a printer that is really `real` is told to
  // go to `p` using the settings `set`.
  function actual(real, set, p) { return nozzle(real, fromSwitch(real, toSwitch(set, carriages(set, p)))); }

  function solveLinear(a, b) {
    const n = b.length, m = a.map((r, i) => [...r, b[i]]);
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
      if (Math.abs(m[p][c]) < 1e-12) return null;
      [m[c], m[p]] = [m[p], m[c]];
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = m[r][c] / m[c][c];
        for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k];
      }
    }
    return m.map((r, i) => r[n] / r[i]);
  }

  // The test ring is a hexagon with one side facing each tower. Its width toward
  // tower i is the distance between that side and the opposite one, taken at the
  // middle of the wall. `across` is what that distance should be.
  const RING_DEG = TOWER_DEG;
  function ringWidths(real, set, across) {
    const corner = (deg) => actual(real, set, [across / Math.sqrt(3) * Math.cos(rad(deg)), across / Math.sqrt(3) * Math.sin(rad(deg)), 3]);
    return RING_DEG.map((d) => {
      const [a, b, c, e] = [d - 30, d + 30, d + 150, d + 210].map(corner);
      const along = [b[0] - a[0] + c[0] - e[0], b[1] - a[1] + c[1] - e[1]], len = Math.hypot(...along);
      return Math.abs(((a[0] + b[0] - c[0] - e[0]) * along[1] - (a[1] + b[1] - c[1] - e[1]) * along[0]) / 2 / len);
    });
  }

  // Finds the settings that explain the measurements. `touches` are the
  // [x, y, z] commanded when the paper dragged; `level` is where the bed's
  // center really is. A dished bed and a wrong radius look the same to the paper
  // test, so what can be found depends on what else is known:
  //   ring   { across, widths } of a ring printed with the settings `set`. Its
  //          size gives the radius and angles, and the heights the bed's shape.
  //          The arm length in `set` must be about right.
  //   'keep' trust radius, arms and angles; find only the tilt and bed shape.
  //   'flat' trust the bed to be flat; find radius and angles from the heights.
  const HEIGHT_ERR = 0.03, WIDTH_ERR = 0.06;    // mm, how well people measure
  const ANGLE_USUAL = 1.5, ROD_ERR = 0.4, ARM_USUAL = 0.3, DISH_USUAL = 0.5;
  function fit(set, touches, level, how) {
    const ring = typeof how === 'object' ? how : null;
    const measured = touches.map((p) => toSwitch(set, carriages(set, p)));
    const edge = Math.max(...touches.map((p) => Math.hypot(p[0], p[1])));
    const far = touches.map((p) => (Math.hypot(p[0], p[1]) / edge) ** 2);
    // v: endstop A and B, height; then dish, radius, angles A and B, arms.
    const slot = ring ? { dish: 3, radius: 4, angle: 5, rod: 7 } : how === 'keep' ? { dish: 3 } : { radius: 3, angle: 4 };
    const at = (v, name, k) => (name in slot ? v[slot[name] + (k || 0)] : 0);
    const make = (v) => ({
      rod: set.rod + at(v, 'rod'),
      arm: ring ? [set.arm[0] + v[8], set.arm[1] + v[9], set.arm[2] - v[8] - v[9]] : [...set.arm],
      radius: set.radius + at(v, 'radius'),
      height: set.height + v[2],
      endstop: [set.endstop[0] + v[0], set.endstop[1] + v[1], set.endstop[2]],
      tower: [set.tower[0] + at(v, 'angle'), set.tower[1] + at(v, 'angle', 1), set.tower[2]],
    });
    const heights = (g) => measured.map((q) => nozzle(g, fromSwitch(g, q))[2] - level);
    const bumps = (v) => heights(make(v)).map((x, i) => x - at(v, 'dish') * far[i]);
    const errors = (v) => {
      const g = make(v), e = bumps(v).map((x) => x / HEIGHT_ERR);
      if (!ring) return e;
      ringWidths(g, set, ring.across).forEach((w, i) => e.push((w - ring.widths[i]) / WIDTH_ERR));
      // Several mixes of errors explain the same measurements almost equally
      // well; prefer the one with the smallest build errors.
      e.push(v[3] / DISH_USUAL, v[7] / ROD_ERR, v[8] / ARM_USUAL, v[9] / ARM_USUAL, (v[8] + v[9]) / ARM_USUAL,
        (g.tower[0] - g.tower[2]) / ANGLE_USUAL, (g.tower[1] - g.tower[2]) / ANGLE_USUAL);
      return e;
    };
    const cost = (e) => e.reduce((t, x) => t + x * x, 0);
    let v = new Array(ring ? 10 : how === 'keep' ? 4 : 6).fill(0), e = errors(v);
    for (let pass = 0; pass < 60; pass++) {
      const jac = v.map((_, k) => {
        const w = [...v];
        w[k] += 1e-4;
        return errors(w).map((x, i) => (x - e[i]) / 1e-4);
      });
      const ata = jac.map((r, i) => jac.map((s, k) => r.reduce((t, x, n) => t + x * s[n], 0) + (i === k ? 1e-7 : 0)));
      const step = solveLinear(ata, jac.map((r) => -r.reduce((t, x, n) => t + x * e[n], 0)));
      if (!step || !step.every(Number.isFinite)) return null;
      // Shorten the step until it helps; big corrections overshoot otherwise.
      let k = 1, w, f;
      for (; k > 1e-4; k /= 2) {
        w = v.map((x, i) => x + step[i] * k);
        f = errors(w);
        if (f.every(Number.isFinite) && cost(f) <= cost(e) + 1e-12) break;
      }
      if (k <= 1e-4) break;
      v = w;
      e = f;
      if (Math.max(...step.map((x) => Math.abs(x * k))) < 1e-7) break;
    }
    const g = make(v);
    if (!e.every(Number.isFinite)) return null;
    return {
      geometry: normalize(g),
      errors: heights(g),       // of the nozzle path against the real bed
      dish: at(v, 'dish'),      // how much higher the bed is at the outer points
      bumps: bumps(v),          // what neither tilt nor dish explains
      widthErrors: ring ? ringWidths(g, set, ring.across).map((w, i) => w - ring.widths[i]) : [],
    };
  }

  // Marlin only accepts endstop offsets <= 0, and ignores ones shorter than a
  // few motor steps, so move all three away from zero together if needed.
  function normalize(g) {
    const top = Math.max(...g.endstop);
    let shift = -top;
    if (g.endstop.some((e) => e + shift < -0.004 && e + shift > -0.05)) shift -= 0.05;
    return { ...g, endstop: g.endstop.map((e) => e + shift), height: g.height + shift };
  }

  // Center, then around the bed: in front of each tower and opposite each one.
  function points(radius) {
    const ring = [210, 270, 330, 30, 90, 150].map((d) => [radius * Math.cos(rad(d)), radius * Math.sin(rad(d))]);
    return [[0, 0], ...ring].map((p) => p.map((v) => Math.round(v * 100) / 100 + 0));
  }

  // ---- Test ring ----
  const PEEL = 0.15;  // gap between raft and ring, mm
  const SLOW_HOME = 'M203 X20 Y20 Z20';
  const LINE = 0.45, LOOPS = 4, FIRST = 0.2, LAYER = 0.25, RING_HEIGHT = 5;

  // Width between the middles of opposite walls, in 5 mm steps, to suit the bed.
  function ringSize(bedRadius) {
    return Math.min(120, Math.max(20, Math.floor((bedRadius * 0.83 - 1.6) * Math.sqrt(3) / 5) * 5));
  }

  // o: { bedRadius, nozzle, bed, before: [lines], after: [lines] }. `after` puts
  // back this printer's own limits, including M203.
  function ringGcode(o) {
    const across = ringSize(o.bedRadius), out = [];
    let x = 0, y = 0;
    const flow = (h) => (h * (LINE - h) + Math.PI * h * h / 4) / (Math.PI * 1.75 * 1.75 / 4);
    const go = (px, py) => { out.push(`G1 X${px.toFixed(3)} Y${py.toFixed(3)} F3600`); x = px; y = py; };
    const hexagon = (width, h, feed) => {
      const at = (k) => [width / Math.sqrt(3) * Math.cos(rad(60 * k)), width / Math.sqrt(3) * Math.sin(rad(60 * k))];
      go(...at(0));
      for (let k = 1; k <= 6; k++) {
        const [px, py] = at(k), d = Math.hypot(px - x, py - y);
        out.push(`G1 X${px.toFixed(3)} Y${py.toFixed(3)} E${(d * flow(h)).toFixed(5)} F${feed}`);
        x = px; y = py;
      }
    };
    out.push(`; AnglerOS calibration ring, ${across} mm between wall middles`, 'G21', 'G90', 'M83', ...o.before, 'M107');
    if (o.bed > 0) out.push(`M140 S${o.bed}`);
    // Home slowly, then allow the usual travel speed.
    out.push(SLOW_HOME, 'G28', 'G1 Z30 F1200', 'M203 X150 Y150 Z150');
    if (o.bed > 0) out.push(`M190 S${o.bed}`);
    out.push(`M109 S${o.nozzle}`, 'G1 E-0.8 F1500', ';TYPE:Skirt');
    go(across / 4, 0);
    out.push('G1 Z5 F1200', `G1 Z${FIRST} F300`, 'G1 E6 F60');
    for (let k = 0; k < 3; k++) hexagon(across / 2 - 2 * LINE * k, 0.24, 900);
    out.push('G1 E-0.8 F1500', 'G1 Z1 F600');
    // Raft: thick lines that fill in an uneven bed, a closed layer, then lines
    // running across the walls, so the ring peels off.
    const lay = (px, py, area, feed) => {
      const e = Math.hypot(px - x, py - y) * area / (Math.PI * 1.75 * 1.75 / 4);
      out.push(`G1 X${px.toFixed(3)} Y${py.toFixed(3)} E${e.toFixed(5)} F${feed}`);
      x = px; y = py;
    };
    const loops = (count, gap, area, feed) => {
      for (let i = 0; i < count; i++) {
        const r = (across + 2 * gap * (i - (count - 1) / 2)) / Math.sqrt(3);  // a negative gap starts outside
        go(r, 0);
        for (let k = 1; k <= 6; k++) lay(r * Math.cos(rad(60 * k)), r * Math.sin(rad(60 * k)), area, feed);
      }
    };
    go((across + 4.8) / Math.sqrt(3), 0);
    out.push('G1 Z0.25 F300', 'G1 E0.8 F1500', ';TYPE:Raft');
    loops(7, -0.8, 0.21, 720);
    out.push('G1 Z0.45 F600');
    loops(11, 0.5, 0.1, 1500);
    out.push('G1 Z0.65 F600');
    const inner = across / 2 - 2.7, outer = across / 2 + 2.7, half = outer / Math.sqrt(3), steps = Math.round(2 * half / 0.5);
    let outward = true, started = false;
    for (let k = 0; k < 6; k++) {
      const c = Math.cos(rad(60 * k + 30)), s = Math.sin(rad(60 * k + 30));
      for (let i = 1; i < steps; i++) {
        const t = -half + 2 * half * i / steps, near = Math.max(inner, Math.abs(t) * Math.sqrt(3));
        (outward ? [near, outer] : [outer, near]).forEach((d) => {
          const px = d * c - t * s, py = d * s + t * c;
          if (started) lay(px, py, 0.1, 1500); else go(px, py);
          started = true;
        });
        outward = !outward;
      }
    }
    const layers = Math.round(RING_HEIGHT / LAYER), base = 0.65 + PEEL;
    for (let l = 0; l < layers; l++) {
      const first = l === 0;
      const width = (k) => across + 2 * LINE * (k - (LOOPS - 1) / 2);
      out.push(`G1 Z${(base + LAYER * (l + 1)).toFixed(3)} F600`);
      out.push(';TYPE:Outer wall');
      if (l === 1) out.push('M106 S128');
      if (l === 2) out.push('M106 S255');
      for (let k = 0; k < LOOPS; k++) hexagon(width(k), LAYER, first ? 900 : k === LOOPS - 1 ? 1200 : 1500);
    }
    out.push('G1 E-1.5 F1500', 'M104 S0');
    if (o.bed > 0) out.push('M140 S0');
    out.push('G1 Z30 F1200', 'M107', SLOW_HOME, 'G28', ...o.after);
    return out.join('\n') + '\n';
  }

  root.DeltaMath = { ringSize, ringGcode, fit, points, actual, carriages, nozzle, ringWidths };
})(typeof window === 'undefined' ? globalThis : window);
