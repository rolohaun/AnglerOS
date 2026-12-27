// Delta geometry for the guided calibration, matching Marlin's delta.cpp.
// A geometry is { rod, radius, height, endstop: [a,b,c], tower: [a,b,c] }, as in
// M665 L/R/H/X/Y/Z and M666 X/Y/Z. No page access here, so Node can test it.

(function (root) {
  const TOWER_DEG = [210, 330, 90];  // front left, front right, back
  const rad = (d) => d * Math.PI / 180;

  function towers(g) {
    return TOWER_DEG.map((d, i) => [Math.cos(rad(d + g.tower[i])) * g.radius, Math.sin(rad(d + g.tower[i])) * g.radius]);
  }

  function carriages(g, [x, y, z]) {
    return towers(g).map(([tx, ty]) => z + Math.sqrt(g.rod * g.rod - (tx - x) ** 2 - (ty - y) ** 2));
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
    const x = d / 2, y = (i * i + j * j) / 2 / j - i * x / j;
    const z = Math.sqrt(g.rod * g.rod - x * x - y * y);
    return t[0].map((v, k) => v + ex[k] * x + ey[k] * y - ez[k] * z);
  }

  // Homing leaves each carriage at its switch plus its endstop offset, and calls
  // that (0, 0, height). So this is the carriage height measured from the switch,
  // which stays the same whatever the settings say.
  const atHome = (g) => g.height + Math.sqrt(g.rod * g.rod - g.radius * g.radius);
  const toSwitch = (g, c) => c.map((v, i) => v - atHome(g) + g.endstop[i]);
  const fromSwitch = (g, q) => q.map((v, i) => v - g.endstop[i] + atHome(g));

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

  // The bed is flat, so with the right settings every touch point has the same
  // Z. `touches` are the [x, y, z] commanded when the paper dragged; `level` is
  // the Z they should all have had.
  function fitFlat(set, touches, level, rod) {
    const measured = touches.map((p) => toSwitch(set, carriages(set, p)));
    const base = { rod, radius: set.radius, height: set.height, endstop: [...set.endstop], tower: [...set.tower] };
    const make = (v) => ({
      ...base,
      height: base.height + v[2],
      endstop: [base.endstop[0] + v[0], base.endstop[1] + v[1], base.endstop[2]],
      radius: base.radius + v[3],
      tower: [base.tower[0] + v[4], base.tower[1] + v[5], base.tower[2]],
    });
    const errors = (g) => measured.map((q) => nozzle(g, fromSwitch(g, q))[2] - level);
    let v = [0, 0, 0, 0, 0, 0];
    for (let pass = 0; pass < 30; pass++) {
      const e = errors(make(v));
      const jac = v.map((_, k) => {
        const h = 1e-4, w = [...v];
        w[k] += h;
        return errors(make(w)).map((x, i) => (x - e[i]) / h);
      });
      const ata = jac.map((r, i) => jac.map((s, k) => r.reduce((t, x, n) => t + x * s[n], 0) + (i === k ? 1e-9 : 0)));
      const step = solveLinear(ata, jac.map((r) => -r.reduce((t, x, n) => t + x * e[n], 0)));
      if (!step || step.some((x) => !Number.isFinite(x))) return null;
      v = v.map((x, i) => x + step[i]);
      if (Math.max(...step.map(Math.abs)) < 1e-7) break;
    }
    const g = make(v), e = errors(g);
    return e.every(Number.isFinite) ? { geometry: normalize(g), errors: e } : null;
  }

  // Marlin only accepts endstop offsets <= 0, and ignores ones shorter than a
  // few motor steps, so move all three away from zero together if needed.
  function normalize(g) {
    const top = Math.max(...g.endstop);
    let shift = -top;
    if (g.endstop.some((e) => e + shift < -0.004 && e + shift > -0.05)) shift -= 0.05;
    return { ...g, endstop: g.endstop.map((e) => e + shift), height: g.height + shift };
  }

  // How wide a part centered on the bed really is, if the printer is `real`.
  function widthOf(real, set, size) {
    const h = size / 2;
    const at = (x, y) => actual(real, set, [x, y, 5]);
    return ((at(h, 0)[0] - at(-h, 0)[0]) + (at(0, h)[1] - at(0, -h)[1])) / 2;
  }

  // part: optional { size, measured } for a part printed with the settings `set`.
  // The paper test can't tell arm length from radius, but a printed width can.
  function calibrate(set, touches, level, part) {
    if (!part) return fitFlat(set, touches, level, set.rod);
    const miss = (rod) => {
      const fit = fitFlat(set, touches, level, rod);
      return fit ? widthOf(fit.geometry, set, part.size) - part.measured : NaN;
    };
    let a = set.rod, b = set.rod * (part.measured / part.size || 1);
    if (Math.abs(b - a) < 0.01) b = a + 0.1;
    let fa = miss(a), fb = miss(b);
    for (let i = 0; i < 25 && Math.abs(fb) > 1e-6; i++) {
      if (!Number.isFinite(fa) || !Number.isFinite(fb) || Math.abs(fb - fa) < 1e-12) return null;
      const c = b - fb * (b - a) / (fb - fa);
      [a, fa, b, fb] = [b, fb, c, miss(c)];
    }
    if (!(Math.abs(fb) < 1e-4) || Math.abs(b / set.rod - 1) > 0.1) return null;
    return fitFlat(set, touches, level, b);
  }

  // Center, then around the bed: in front of each tower and opposite each one.
  function points(radius) {
    const ring = [210, 270, 330, 30, 90, 150].map((d) => [radius * Math.cos(rad(d)), radius * Math.sin(rad(d))]);
    return [[0, 0], ...ring].map((p) => p.map((v) => Math.round(v * 100) / 100 + 0));
  }

  root.DeltaMath = { calibrate, points, actual, carriages, nozzle, widthOf };
})(typeof window === 'undefined' ? globalThis : window);
