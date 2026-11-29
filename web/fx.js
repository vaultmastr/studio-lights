// Studio Lights effects. Each effect turns (time, which light, settings) into a light state.
// The app drives them itself, so they work on every light (Neewer, SmallRig, hub or direct)
// without relying on each brand's built-in effects.
//
// Settings: speed 0..100, bri 0..100, hue 0..360, sat 0..100.
// A frame is { bri, mode: 'white'|'colour', cct, hue, sat }. Colour frames go to white-only lights
// as the nearest white (reds and ambers warm, blues cool).

const rate = (speed) => 0.25 * 2 ** (speed / 25); // 0.25x .. 4x
const rnd = (a, b) => a + Math.random() * (b - a);
const white = (bri, cct) => ({ bri, mode: 'white', cct });
const colour = (bri, hue, sat = 100) => ({ bri, mode: 'colour', hue: ((hue % 360) + 360) % 360, sat });

// A wandering value: moves toward a new random target every so often (candle, fire, TV).
function wander(st, key, now, every, lo, hi, ease) {
  const s = (st[key] ||= { v: rnd(lo, hi), to: rnd(lo, hi), next: 0 });
  if (now >= s.next) { s.to = rnd(lo, hi); s.next = now + every(); }
  s.v += (s.to - s.v) * ease;
  return s.v;
}

export const EFFECTS = [
  {
    id: 'strobe', name: 'Strobe', colour: true, hint: 'Flashes on and off, all together',
    frame(st, t, i, n, o) {
      const hz = 1 + (o.speed / 100) * 11; // 1..12 flashes a second
      const on = (t * hz) % 1 < 0.5;
      return o.useColour ? colour(on ? o.bri : 0, o.hue, o.sat) : white(on ? o.bri : 0, o.cct);
    },
  },
  {
    id: 'pulse', name: 'Pulse', colour: true, hint: 'Slow breathing up and down',
    frame(st, t, i, n, o) {
      const p = 4 / rate(o.speed), k = 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / p);
      const b = Math.round(o.bri * (0.06 + 0.94 * k));
      return o.useColour ? colour(b, o.hue, o.sat) : white(b, o.cct);
    },
  },
  {
    id: 'candle', name: 'Candle', hint: 'Warm, gentle flicker',
    frame(st, t, i, n, o) {
      const r = rate(o.speed), b = wander(st, 'b', t, () => rnd(0.06, 0.22) / r, 0.55, 1, 0.35);
      return white(Math.round(o.bri * b), 1900);
    },
  },
  {
    id: 'fire', name: 'Fire', hint: 'Orange flames; white lights flicker warm',
    frame(st, t, i, n, o) {
      const r = rate(o.speed);
      const b = wander(st, 'b', t, () => rnd(0.04, 0.14) / r, 0.35, 1, 0.5);
      const h = wander(st, 'h', t, () => rnd(0.08, 0.3) / r, 6, 32, 0.4);
      return { ...colour(Math.round(o.bri * b), h, 100), warm: true };
    },
  },
  {
    id: 'lightning', name: 'Lightning', hint: 'Dark, then sudden bursts of flashes',
    frame(st, t, i, n, o) {
      const r = rate(o.speed);
      // One storm for all lights, so they strike together (each a few ms apart).
      const storm = (o.shared.storm ||= { next: t + rnd(0.6, 2), flashes: [] });
      if (t >= storm.next) {
        storm.flashes = []; let at = t;
        for (let k = 0, m = 2 + Math.floor(Math.random() * 3); k < m; k++) { const len = rnd(0.04, 0.1); storm.flashes.push([at, at + len, rnd(0.5, 1)]); at += len + rnd(0.05, 0.16); }
        storm.next = at + rnd(1.5, 7) / r;
      }
      const tt = t - i * 0.015, hit = storm.flashes.find(([a, b]) => tt >= a && tt < b);
      return white(hit ? Math.round(o.bri * hit[2]) : 0, 6500);
    },
  },
  {
    id: 'tv', name: 'TV screen', hint: 'Shifting light of a screen in a dark room',
    frame(st, t, i, n, o) {
      const r = rate(o.speed);
      if (!st.cut || t >= st.cut) { st.cut = t + rnd(0.15, 0.9) / r; st.b = rnd(0.25, 1); st.k = rnd(5200, 7500); st.h = rnd(195, 235); st.s = rnd(10, 55); }
      return { ...colour(Math.round(o.bri * st.b), st.h, st.s), cct: st.k, cool: true };
    },
  },
  {
    id: 'police', name: 'Police', colour: false, hint: 'Red and blue, alternating',
    frame(st, t, i, n, o) {
      const p = 0.9 / rate(o.speed), ph = ((t / p) + (i % 2) * 0.5) % 1;
      // Two quick flashes red, two quick flashes blue.
      const q = (ph % 0.5) / 0.5, on = q < 0.18 || (q > 0.3 && q < 0.48);
      return { ...colour(on ? o.bri : 0, ph < 0.5 ? 0 : 230, 100), alt: ph < 0.5 };
    },
  },
  {
    id: 'cycle', name: 'Colour cycle', hint: 'Rainbow, spread across the lights',
    frame(st, t, i, n, o) {
      const h = t * 30 * rate(o.speed) + (i * 360) / Math.max(1, n);
      return { ...colour(o.bri, h, o.sat), wave: 0.5 - 0.5 * Math.cos((h * Math.PI) / 180) };
    },
  },
  {
    id: 'paparazzi', name: 'Paparazzi', hint: 'Random camera flashes',
    frame(st, t, i, n, o) {
      const r = rate(o.speed);
      if (!st.next) st.next = t + rnd(0.1, 1.5) / r;
      if (t >= st.next) { st.until = t + rnd(0.04, 0.08); st.next = t + rnd(0.15, 1.8) / r; }
      return white(t < (st.until || 0) ? o.bri : 0, 5600);
    },
  },
  {
    id: 'faulty', name: 'Faulty bulb', colour: true, hint: 'Mostly on, with random dropouts',
    frame(st, t, i, n, o) {
      const r = rate(o.speed);
      if (!st.next) st.next = t + rnd(0.5, 3) / r;
      if (t >= st.next) { st.end = t + rnd(0.08, 0.5); st.next = st.end + rnd(0.4, 4) / r; }
      const out = t < (st.end || 0) && Math.random() < 0.7;
      const b = out ? Math.round(o.bri * rnd(0, 0.2)) : o.bri;
      return o.useColour ? colour(b, o.hue, o.sat) : white(b, o.cct);
    },
  },
];

// Fit a frame to one light: colour on white-only lights becomes the nearest white, and
// colour temperatures stay inside what the light can do.
export function fitFrame(f, light) {
  const lo = light.cctMin || 2700, hi = light.cctMax || 6500;
  const clampK = (k) => Math.max(lo, Math.min(hi, Math.round(k / 100) * 100));
  if (f.mode === 'colour' && !light.rgb) {
    let k = 5600;
    if (f.warm) k = lo;
    else if (f.cool) k = f.cct || hi;
    else if (f.alt != null) k = f.alt ? lo : hi;
    else if (f.wave != null) k = lo + (hi - lo) * f.wave;
    else { const h = f.hue; k = h < 60 || h > 320 ? lo : h > 180 && h < 280 ? hi : 5600; }
    return { on: true, bri: f.bri, mode: 'white', cct: clampK(k) };
  }
  if (f.mode === 'colour') return { on: true, bri: f.bri, mode: 'colour', hue: Math.round(f.hue), sat: Math.round(f.sat) };
  return { on: true, bri: f.bri, mode: 'white', cct: clampK(f.cct) };
}

// Runs one effect on a set of lights. `apply(id, state)` sends a state to a light.
export class FxRunner {
  constructor(apply, onTick) { this.apply = apply; this.onTick = onTick; this.timer = null; this.fx = null; }
  get running() { return !!this.timer; }
  start(fx, lights, opts) {
    this.stop(false);
    this.fx = fx; this.lights = lights; this.opts = opts; this.st = lights.map(() => ({})); this.shared = {};
    this.t0 = performance.now(); this.last = new Map();
    this.timer = setInterval(() => this.tick(), 40);
    this.tick();
  }
  set(opts) { Object.assign(this.opts, opts); }
  tick() {
    const t = (performance.now() - this.t0) / 1000, n = this.lights.length;
    const o = { ...this.opts, shared: this.shared };
    this.lights.forEach((l, i) => {
      const s = fitFrame(this.fx.frame(this.st[i], t, i, n, o), l);
      s.bri = Math.max(0, Math.min(100, Math.round(s.bri)));
      const key = JSON.stringify(s);
      if (this.last.get(l.id) !== key) { this.last.set(l.id, key); this.apply(l.id, s); }
    });
    this.onTick?.();
  }
  stop() { clearInterval(this.timer); this.timer = null; }
}
