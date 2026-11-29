// Studio Lights web app. One page that drives lights two ways:
//   1. Direct: Web Bluetooth from Chrome/Edge (desktop, Android). No extra hardware.
//   2. Hub: WebSocket to an ESP32 hub (holds the BLE links) or an RC60B Wi-Fi node.
import { NEEWER, neewer, guessNeewer, MODEL_PRESETS, PROFILES, toHex, fromHex } from './protocols.js';
import { SMALLRIG, MeshNet, SmallRigLink, lq, within, asError } from './smallrig.js';

const $ = (sel, el = document) => el.querySelector(sel);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEFAULT_STATE = { on: true, mode: 'cct', bri: 50, cct: 5600, gm: 0, hue: 0, sat: 100 };

// ---------- colour helpers for the swatch ----------
function kelvinToRgb(k) {
  const t = k / 100; let r, g, b;
  if (t <= 66) { r = 255; g = 99.47 * Math.log(t) - 161.12; b = t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04; }
  else { r = 329.7 * Math.pow(t - 60, -0.1332); g = 288.12 * Math.pow(t - 60, -0.0755); b = 255; }
  const c = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return [c(r), c(g), c(b)];
}
function swatchColor(s) {
  if (!s.on) return '#111';
  const a = 0.55 + 0.45 * (s.bri / 100);
  if (s.mode === 'hsi') return `hsla(${s.hue} ${s.sat}% ${100 - s.sat / 2}% / ${a})`;
  const [r, g, b] = kelvinToRgb(s.cct); return `rgba(${r},${g},${b},${a})`;
}

// ---------- base light ----------
const lights = new Map(); // id -> Light
class Light {
  constructor(id, name) {
    this.id = id; this.name = name; this.state = { ...DEFAULT_STATE };
    this.caps = { rgb: true, gm: false, cctMin: 3200, cctMax: 5600 };
    this.status = 'wait'; this.error = ''; this.el = null; this.editable = true;
  }
  get subtitle() { return ''; }
  set(patch) {
    if ('on' in patch && patch.on === this.state.on) { patch = { ...patch }; delete patch.on; } // only send power when it changes
    Object.assign(this.state, patch); this.push(patch); render(this);
  }
  push() {}
  forget() {}
  setStatus(status, error = '') {
    if (status !== this.status || error !== this.error) blog(`${this.name}: ${status}${error ? ' · ' + error : ''}`);
    this.status = status; this.error = error; render(this);
  }
}

// ---------- direct Web Bluetooth (Neewer) ----------
const bleSaved = Object.fromEntries(Object.entries(store.get('sl.ble', {})).map(([k, v]) => [k.replace(/^ble:/, ''), v])); // deviceId -> { name, cfg, state }
function saveBle() {
  const out = {};
  for (const l of lights.values()) if (l instanceof BleNeewerLight) out[l.device.id] = { name: l.name, bleName: l.device.name || '', cfg: l.cfg, state: l.state };
  store.set('sl.ble', out);
}

class BleNeewerLight extends Light {
  constructor(device, saved) {
    const guess = guessNeewer(device.name);
    // "NW-20220014&00000000" style names mean nothing to a person, so start from the model name.
    super('ble:' + device.id, saved?.name || (/^NW-\d/.test(device.name || '') ? guess.model : (device.name || '').replace(/^NEEWER-/i, '')) || 'Neewer light');
    this.device = device;
    this.cfg = saved?.cfg || guess;
    this.state = { ...DEFAULT_STATE, ...(saved?.state || {}) };
    this.applyCaps();
    this.ctl = null; this.pending = null; this.writing = false; this.wanted = true;
    device.addEventListener('gattserverdisconnected', () => this.onDisconnect());
  }
  applyCaps() { this.caps = { rgb: this.cfg.rgb, gm: this.cfg.gm, cctMin: this.cfg.cctMin, cctMax: this.cfg.cctMax }; }
  get subtitle() { return `${this.cfg.model || 'Neewer'} · Bluetooth · ${this.device.name || ''}`; }
  async connect() {
    this.wanted = true; this.setStatus('wait');
    try {
      const server = await within(15000, this.device.gatt.connect(), 'Connecting');
      const svc = await within(8000, server.getPrimaryService(NEEWER.service), 'Reading the light');
      this.ctl = await within(8000, svc.getCharacteristic(NEEWER.control), 'Reading the light');
      this.setStatus('ok');
      this.push({ on: this.state.on, mode: this.state.mode }); // resend full state
    } catch (e) {
      this.ctl = null; try { this.device.gatt.disconnect(); } catch {}
      if (this.device.gatt.connected === false && /NotFound|no services|not found|No Characteristics/i.test(`${e.name} ${e.message}`) && !/took too long/.test(e.message)) {
        this.fatal = true;
        return this.setStatus('off', `"${this.device.name || 'This device'}" connected but has no Neewer control service, so it isn't a Neewer light. Remove it in its settings and pick another.`);
      }
      this.setStatus('off', 'Could not connect: ' + e.message);
    }
  }
  isUp() { return !!this.ctl; }
  onDisconnect() {
    this.ctl = null;
    if (!this.wanted) return this.setStatus('off');
    this.reconnectSoon();
  }
  // Coalesce: always send the latest state, never queue stale slider positions.
  push(patch = {}) {
    saveBle();
    if (!this.ctl) this.wake();
    this.pending = { power: this.pending?.power || 'on' in patch, frame: true };
    this.flush();
  }
  async flush() {
    if (this.writing || !this.ctl) return;
    this.writing = true;
    try {
      while (this.pending && this.ctl) {
        const job = this.pending; this.pending = null;
        const s = this.state; const pkts = [];
        // Always lead with power-on: a light put in standby from its own button ignores colour packets.
        if (job.power || s.on) pkts.push(...neewer.power(this.cfg, s.on));
        if (s.on) pkts.push(...(s.mode === 'hsi' && this.cfg.rgb
          ? neewer.hsi(this.cfg, s.bri, s.hue, s.sat)
          : neewer.cct(this.cfg, s.bri, s.cct, s.gm)));
        for (const p of pkts) {
          if (this.ctl.writeValueWithoutResponse) await this.ctl.writeValueWithoutResponse(p);
          else await this.ctl.writeValue(p);
          await sleep(20); // Neewer lights drop packets sent back to back
        }
        if (this.error) this.setStatus('ok');
      }
    } catch (e) {
      if (!this.device.gatt.connected) { this.ctl = null; this.pending = { power: true }; this.reconnectSoon(); }
      else this.setStatus('ok', asError(e).message);
    } finally { this.writing = false; }
  }
  forget() { this.wanted = false; clearTimeout(this.retryT); try { this.device.gatt.disconnect(); } catch {} lights.delete(this.id); saveBle(); }
}

// ---------- direct Web Bluetooth (SmallRig, Bluetooth Mesh) ----------
let meshNet = null;
const mesh = () => (meshNet ||= new MeshNet(store));
const srSaved = store.get('sl.sr', {}); // deviceId -> { name, state }
function saveSr() {
  const out = {};
  for (const l of lights.values()) if (l instanceof SmallRigLight) out[l.device.id] = { name: l.name, bleName: l.device.name || '', state: l.state };
  store.set('sl.sr', out);
}
class SmallRigLight extends Light {
  constructor(device, saved) {
    super('sr:' + device.id, saved?.name || (device.name || '').replace(/^SmallRig[-_ ]*/i, '') || 'SmallRig light');
    this.device = device;
    this.state = { ...DEFAULT_STATE, ...(saved?.state || {}) };
    this.caps = { rgb: true, gm: true, cctMin: 2700, cctMax: 6500 };
    this.link = null; this.pending = null; this.writing = false; this.wanted = true;
    device.addEventListener('gattserverdisconnected', () => this.onDisconnect());
  }
  get subtitle() { return `SmallRig · Bluetooth${this.device.name ? ' · ' + this.device.name : ''}`; }
  async connect() {
    this.wanted = true; this.link = null; this.needsRepick = false; this.setStatus('wait', 'Connecting…');
    const link = new SmallRigLink(this.device, mesh(), (msg, frac) => { this.progress = /Pairing/.test(msg) ? frac : null; this.setStatus('wait', msg); });
    try {
      await link.connect();
      this.link = link; this.progress = null; this.pairFails = 0; this.setStatus('ok');
      this.push({ on: this.state.on });
    } catch (e) {
      const pairing = this.progress != null;
      this.link = null; this.progress = null;
      try { this.device.gatt.disconnect(); } catch {}
      // The light came back under a new Bluetooth identity: one more pick finishes the pairing.
      if (e.repick) { this.needsRepick = true; this.fatal = true; return this.setStatus('off', e.message); }
      if (pairing) this.pairFails = (this.pairFails || 0) + 1;
      // Pairing problems need the person, not an endless loop of "Pairing…".
      this.fatal = /SmallGoGo|not a SmallRig|refused|control model|check failed/i.test(e.message) || this.pairFails >= 2;
      this.setStatus('off', this.pairFails >= 2 && !/SmallGoGo|refused/.test(e.message)
        ? `Pairing didn't finish twice (${e.message.replace(/\.$/, '')}). Hold the light's reset, or delete it in SmallGoGo, then tap Pair again.` : e.message);
    }
  }
  isUp() { return !!this.link; }
  onDisconnect() {
    if (!this.link) return; // pairing reconnects on purpose
    this.link = null;
    if (!this.wanted) return this.setStatus('off');
    this.reconnectSoon();
  }
  push(patch = {}) {
    saveSr();
    if (!this.link) this.wake();
    this.pending = { power: this.pending?.power || 'on' in patch };
    this.flush();
  }
  async flush() {
    if (this.writing || !this.link) return;
    this.writing = true;
    try {
      while (this.pending && this.link) {
        const job = this.pending; this.pending = null; const s = this.state;
        if (!s.on) await this.link.sendLq(lq.power(false));
        else {
          await this.link.sendLq(lq.power(true)); // also wakes a light put in standby by hand
          await this.link.sendLq(s.mode === 'hsi' ? lq.hsi(s.hue, s.sat, s.bri) : lq.cct(s.cct, s.bri, Math.round(s.gm / 5)));
        }
        await sleep(30);
      }
      if (this.error) this.setStatus('ok');
    } catch (e) {
      if (!this.device.gatt.connected) { this.link = null; this.pending = { power: true }; this.reconnectSoon(); }
      else this.setStatus('ok', asError(e).message);
    } finally { this.writing = false; }
  }
  forget() { this.wanted = false; clearTimeout(this.retryT); try { this.device.gatt.disconnect(); } catch {} lights.delete(this.id); saveSr(); }
}

// Keep Bluetooth lights connected without anyone pressing Reconnect: retry for as long as
// the light is on the page (backing off to every 20 s), reconnect the moment it advertises,
// when the app comes back to the front, and when a control is touched.
function keepConnected(Cls) {
  const p = Cls.prototype, connectOnce = p.connect;
  p.connect = async function () {
    if (this.connecting) return;
    this.connecting = true; this.wanted = true; clearTimeout(this.retryT);
    try { await connectOnce.call(this); } finally { this.connecting = false; }
    render(this);
    if (this.isUp()) { this.tries = 0; this.retrying = false; this.why = ''; }
    else if (this.wanted && !this.fatal) this.retryLater();
  };
  p.retryLater = function () {
    this.tries = (this.tries || 0) + 1;
    const wait = Math.min(20000, 1000 * 2 ** Math.min(this.tries, 5));
    this.retrying = true; this.why = this.error && !/trying again/i.test(this.error) ? this.error.replace(/^Could not connect: /, '') : this.why;
    this.setStatus('off', 'Light is off or out of range. Trying again by itself.');
    clearTimeout(this.retryT);
    this.retryT = setTimeout(() => this.wanted && !this.isUp() && this.connect(), wait);
    this.watchAds();
  };
  p.reconnectSoon = function () {
    this.tries = 0; this.setStatus('wait', 'Reconnecting…');
    clearTimeout(this.retryT);
    this.retryT = setTimeout(() => this.wanted && !this.isUp() && this.connect(), 300);
  };
  p.wake = function () {
    if (this.wanted && !this.isUp() && !this.connecting) { this.tries = 0; this.fatal = false; this.connect(); }
  };
  // Where the browser supports it, connect as soon as the light is heard again.
  p.watchAds = function () {
    if (this.watching || !this.device.watchAdvertisements) return;
    this.watching = true;
    this.device.addEventListener('advertisementreceived', () => { if (this.wanted && !this.isUp() && !this.connecting) this.connect(); });
    this.device.watchAdvertisements().catch(() => { this.watching = false; });
  };
}
keepConnected(BleNeewerLight);
keepConnected(SmallRigLight);
// A light takes one Bluetooth connection at a time. When this app sits in the background,
// let go of the lights after 15 s so another phone or laptop can pick them up, and take
// them back as soon as the app is in front again.
let parkTimer;
function parkAll() {
  for (const l of lights.values()) if (l.wake && l.wanted) {
    l.parked = true; l.wanted = false; clearTimeout(l.retryT);
    try { l.device.gatt.disconnect(); } catch {}
    l.setStatus('off', 'Paused while the app is in the background.');
  }
}
const wakeAll = () => {
  clearTimeout(parkTimer);
  for (const l of lights.values()) {
    if (l.parked) { l.parked = false; l.wanted = true; }
    l.wake?.();
  }
};
window.addEventListener('focus', wakeAll);
// A laptop window sitting behind other windows still holds every light, and a held light is invisible
// to the phone. Let go 15 s after the window loses focus (not while a picker or dialog is up).
if (!IOS) window.addEventListener('blur', () => { clearTimeout(parkTimer); parkTimer = setTimeout(() => { if (!document.hasFocus() && !document.querySelector('dialog[open]')) parkAll(); }, 15000); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return wakeAll();
  clearTimeout(parkTimer); parkTimer = setTimeout(parkAll, 15000);
});

const NEEWER_NAMES = ['NEEWER', 'Neewer', 'NW', 'NWR', 'SL', 'NH-'];
const NAMED = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'];
const looksNeewer = (n) => /nwr|neewer|nee|^nw-|^nh-|sl/i.test(n || '');
async function addBleLight(showAll = false, kind = 'neewer') {
  notice(showAll ? 'Opening the Bluetooth picker (all devices)…' : 'Opening the Bluetooth picker…');
  if (!navigator.bluetooth) return notice(noBleReason(), true);
  const sr = kind === 'smallrig';
  const optionalServices = [NEEWER.service, SMALLRIG.prov, SMALLRIG.proxy];
  // Neewer lights are recognised by their advertised name (NEEWER-…, NW-…, NWR…, SL…, NH-…), the same way
  // Neewer's own apps find them. Name-only filters: Bluefy shows nothing when a filter mixes in services
  // a light doesn't advertise. SmallRig mesh lights advertise the mesh service, not a useful name.
  const filters = sr
    ? (IOS ? [{ services: [SMALLRIG.prov] }, { services: [SMALLRIG.proxy] }]
      : [{ services: [SMALLRIG.prov] }, { services: [SMALLRIG.proxy] }, ...['SmallRig', 'SMALLRIG', 'Smallrig', 'SR', 'RC', 'RM', 'LQ', 'Leqi'].map((namePrefix) => ({ namePrefix }))])
    : NEEWER_NAMES.map((namePrefix) => ({ namePrefix }));
  let device;
  try {
    // "Show all" on iPhone means every device that has a name: Bluefy lists nameless devices as long codes
    // nobody can tell apart. One filter per possible first character matches any name at all.
    device = await pickDevice(showAll
      ? (IOS ? { filters: [...NAMED.map((namePrefix) => ({ namePrefix })), ...optionalServices.map((u) => ({ services: [u] }))], optionalServices } : { acceptAllDevices: true, optionalServices })
      : { filters, optionalServices });
  } catch (e) {
    // Ask after the fact: awaiting before requestDevice can use up the click that Chrome requires.
    let off = false; try { off = navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability()); } catch {}
    if (off) return notice(BT_OFF, true);
    const msg = sr && /cancel/i.test(e.message)
      ? 'SmallRig not in the list? A SmallRig light hides while a phone is connected to it. Close SmallGoGo and turn Bluetooth off on your phone, then try again. Or show every device and pick it there.'
      : bleErrorText(e);
    return notice(msg, true, /cancel/i.test(e.message) && !showAll
      ? { label: IOS ? 'Light not in the list? Show every device with a name' : 'Light not in the list? Show every Bluetooth device', run: () => addBleLight(true, kind) }
      : { label: 'Open Bluetooth check', run: () => { fillDiag(); $('#dlgDiag').showModal(); } });
  }
  try {
    const isSr = sr || /smallrig|^RC[ -]?\d/i.test(device.name || '');
    const id = (isSr ? 'sr:' : 'ble:') + device.id;
    let saved = isSr ? srSaved[device.id] : bleSaved[device.id];
    // Finishing a pairing whose light came back under a new Bluetooth identity: this replaces that card.
    const half = isSr && !lights.has(id) && [...lights.values()].find((x) => x.needsRepick);
    if (half) { saved = { name: half.name, state: half.state }; if (selected === half) selected = null; half.forget(); half.el?.remove(); }
    const l = lights.get(id) || (isSr ? new SmallRigLight(device, saved) : new BleNeewerLight(device, saved));
    lights.set(id, l); render(l); isSr ? saveSr() : saveBle(); refreshEmpty(); hideNotice(); l.tries = 0; l.fatal = false; l.connect();
    if (!selected) select(l, false);
  } catch (e) { notice('Could not add that light: ' + e.message, true); }
}

// Some Web Bluetooth browsers (Bluefy on iPhone among them) reject filter shapes Chrome accepts.
// If the picker refuses our filters, open it with every device instead of failing.
async function pickDevice(opts) {
  try { return await requestLogged(opts); }
  catch (e) {
    if (opts.acceptAllDevices || !(e.name === 'TypeError' || /filter|invalid|not supported|unsupported/i.test(e.message || ''))) throw e;
    console.warn('Picker refused filters, showing all devices', e);
    return requestLogged({ acceptAllDevices: true, optionalServices: opts.optionalServices });
  }
}
// Every Bluetooth step goes in a log the Bluetooth check screen shows, so one screenshot explains a problem.
const btLog = [];
function blog(msg) { btLog.push(`${new Date().toLocaleTimeString()} ${msg}`); if (btLog.length > 60) btLog.shift(); if ($('#dlgDiag')?.open) fillDiag(); }
const short = (o) => JSON.stringify(o, (k, v) => (typeof v === 'string' && v.length > 20 && /^0000/.test(v) ? v.slice(4, 8) : v));
async function requestLogged(opts) {
  const t = performance.now();
  blog('picker ' + short(opts));
  try {
    const d = await navigator.bluetooth.requestDevice(opts);
    blog(`picked "${d.name || '(no name)'}" id ${String(d.id).slice(0, 10)} after ${Math.round(performance.now() - t)} ms`);
    return d;
  } catch (e0) {
    const e = asError(e0);
    blog(`picker error ${e.name}: ${e.message} after ${Math.round(performance.now() - t)} ms`);
    throw e;
  }
}

const BT_OFF = 'Bluetooth is off or Chrome is not allowed to use it. Turn Bluetooth on, and on a Mac allow Google Chrome in System Settings > Privacy & Security > Bluetooth, then quit and reopen Chrome.';
function bleErrorText(e) {
  const m = e && e.message || String(e);
  if (/cancel/i.test(m)) return 'No light picked. If the list was empty, the light is connected to something else and has gone quiet: close Studio Lights on your Mac (or other phone) and the Neewer/SmallGoGo apps, switch the light off and on, then try again.';
  if (/adapter|not available|unavailable|powered/i.test(m)) return BT_OFF;
  if (/globally disabled|not allowed|permission|denied|blocked/i.test(m) || e.name === 'NotAllowedError' || e.name === 'SecurityError')
    return 'Chrome blocked Bluetooth for this page. Click the icon left of the address bar > Site settings > Bluetooth > Allow, and check chrome://settings/content/bluetoothDevices. On a Mac also allow Chrome in System Settings > Privacy & Security > Bluetooth.';
  return `Bluetooth error (${e?.name || 'Error'}): ${m}`;
}

// Brave and some Chrome builds forget Bluetooth permission when the page reloads unless this flag is on.
// Chrome and Brave keep that permission only with these switched on (still off by default in 2026).
const isBrave = !!navigator.brave;
const FLAG = (f) => `${isBrave ? 'brave' : 'chrome'}://flags/#${f}`;
let flagsNeeded = [];
async function restoreBle() {
  // A saved light the browser can't hand back silently gets a card with a one-tap Reconnect
  // (it reopens the picker). Chrome and Brave hand them back when getDevices() is available.
  const placeholder = (devId, saved, kind) => {
    const ph = new Light((kind === 'sr' ? 'sr:' : 'ble:') + devId, saved.name || 'Bluetooth light');
    ph.state = { ...DEFAULT_STATE, ...saved.state }; ph.status = 'off'; ph.needsPick = kind; ph.editable = false;
    ph.devId = devId; ph.saved = saved; ph.error = 'Tap “Reconnect lights” at the top.';
    ph.forget = () => { const m = kind === 'sr' ? srSaved : bleSaved; delete m[devId]; store.set(kind === 'sr' ? 'sl.sr' : 'sl.ble', m); lights.delete(ph.id); };
    lights.set(ph.id, ph); render(ph);
  };
  let devices = [];
  try { devices = navigator.bluetooth?.getDevices ? await navigator.bluetooth.getDevices() : []; } catch {}
  const savedN = Object.keys(bleSaved).length + Object.keys(srSaved).length;
  if (navigator.bluetooth && savedN && !/iPhone|iPad|iPod/.test(navigator.userAgent)) {
    if (!navigator.bluetooth.getDevices) flagsNeeded.push(FLAG('enable-experimental-web-platform-features'));
    if (!devices.length || !navigator.bluetooth.getDevices) flagsNeeded.push(FLAG('enable-web-bluetooth-new-permissions-backend'));
  }
  const seen = new Set();
  for (const d of devices) {
    if (srSaved[d.id]) { seen.add(d.id); const l = new SmallRigLight(d, srSaved[d.id]); lights.set(l.id, l); render(l); l.connect(); continue; }
    if (!bleSaved[d.id]) {
      // Bluefy can keep a light it was given connected in the background. A connected light stops
      // advertising and never shows in a picker again, so take it straight from the browser instead.
      if (!looksNeewer(d.name) || lights.has('ble:' + d.id)) continue;
      blog(`adopting "${d.name}" from the browser's remembered devices`);
    }
    seen.add(d.id);
    const l = new BleNeewerLight(d, bleSaved[d.id]);
    lights.set(l.id, l); render(l); l.connect();
  }
  for (const [id, saved] of Object.entries(bleSaved)) if (!seen.has(id)) placeholder(id, saved, 'ble');
  for (const [id, saved] of Object.entries(srSaved)) if (!seen.has(id)) placeholder(id, saved, 'sr');
  updateRepick();
}

// ---------- re-pick lights the browser forgot ----------
// Browsers allow one light per picker and one picker per tap, so this is one tap per light,
// with the picker narrowed to the forgotten lights so each tap is pick-and-done.
const forgotten = () => [...lights.values()].filter((l) => l.needsPick);
function updateRepick() {
  const left = forgotten(), bar = $('#repick');
  bar.hidden = !left.length;
  if (!left.length) return;
  $('#repickT').textContent = left.length === 1 ? `Your browser forgot ${left[0].name}` : `Your browser forgot ${left.length} lights`;
  $('#repickBtn').textContent = left.length === 1 ? `Reconnect ${left[0].name}` : `Reconnect lights (${left.length})`;
  const fl = $('#repickFlags'); fl.innerHTML = '';
  for (const f of flagsNeeded) { const b = document.createElement('b'); b.textContent = f; fl.append(b); }
  $('#repickFix').hidden = !flagsNeeded.length;
}
async function repickNext() {
  const left = forgotten(); if (!left.length) return updateRepick();
  const names = [...new Set(left.map((l) => l.saved.bleName).filter(Boolean))];
  const anyUnknown = left.some((l) => !l.saved.bleName);
  const filters = [...names.map((name) => ({ name }))];
  if (anyUnknown || !names.length) {
    filters.push({ namePrefix: 'NEEWER' }, { namePrefix: 'NW' }, { namePrefix: 'SL' }, { services: [NEEWER.service] });
    if (left.some((l) => l.needsPick === 'sr')) filters.push({ services: [SMALLRIG.prov] }, { services: [SMALLRIG.proxy] });
  }
  let device;
  try {
    const optionalServices = [NEEWER.service, SMALLRIG.prov, SMALLRIG.proxy];
    // Bluefy can miss lights with name filters, so the iPhone gets the full list.
    const iosFilters = [...NEEWER_NAMES.map((namePrefix) => ({ namePrefix })), ...(left.some((l) => l.needsPick === 'sr') ? [{ services: [SMALLRIG.prov] }, { services: [SMALLRIG.proxy] }] : [])];
    device = await pickDevice({ filters: IOS ? iosFilters : filters, optionalServices });
  } catch (e) { if (!/cancel/i.test(e.message)) notice(bleErrorText(e), true); return; }
  const ph = left.find((l) => l.devId === device.id) || left.find((l) => l.saved.bleName && l.saved.bleName === device.name)
    || left.find((l) => l.needsPick === (/smallrig|^RC[ -]?\d/i.test(device.name || '') ? 'sr' : 'ble')) || left[0];
  const isSr = ph.needsPick === 'sr', saved = ph.saved;
  const bag = isSr ? srSaved : bleSaved;
  delete bag[ph.devId]; bag[device.id] = saved;
  lights.delete(ph.id); ph.el?.remove();
  const l = isSr ? new SmallRigLight(device, saved) : new BleNeewerLight(device, saved);
  lights.set(l.id, l); render(l); isSr ? saveSr() : saveBle(); l.connect();
  updateRepick();
}

function noBleReason() {
  if (!window.isSecureContext) return 'Bluetooth needs a secure page. You opened this from the hub, so lights go through the hub. For direct Bluetooth, open the app from https or http://localhost in Chrome.';
  return 'This browser has no Web Bluetooth. Use Chrome or Edge on a computer or Android, or use the Wi-Fi hub (works on iPhone too).';
}

// ---------- Wi-Fi hub (ESP32 hub or RC60B node) ----------
const hubs = new Map(); // addr -> Hub
class Hub {
  constructor(addr) {
    this.addr = addr; this.ws = null; this.ok = false; this.name = addr; this.known = new Set(); this.timer = {};
    this.open();
  }
  url() {
    const a = this.addr.replace(/^https?:\/\//, '').replace(/\/$/, '');
    return `ws://${a}/ws`;
  }
  open() {
    try { this.ws = new WebSocket(this.url()); } catch (e) { return notice(`Can't open ${this.addr}: ${e.message}`); }
    this.ws.onopen = () => { this.ok = true; renderHubs(); };
    this.ws.onclose = () => {
      this.ok = false; renderHubs();
      for (const id of this.known) lights.get(id)?.setStatus('off', 'Hub offline');
      if (hubs.get(this.addr) === this) setTimeout(() => this.open(), 3000);
    };
    this.ws.onmessage = (ev) => { try { this.onMsg(JSON.parse(ev.data)); } catch {} };
  }
  send(obj) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  onMsg(m) {
    if (m.t === 'hello') { this.name = m.name || this.addr; renderHubs(); }
    if (m.t === 'lights') {
      const seen = new Set();
      for (const r of m.lights) { seen.add(this.upsert(r).id); }
      for (const id of this.known) if (!seen.has(id)) { lights.get(id)?.el?.remove(); lights.delete(id); }
      this.known = seen; refreshEmpty();
    }
    if (m.t === 'state') { const l = lights.get(`hub:${this.addr}:${m.id}`); if (l && !l.dragging) { Object.assign(l.state, m.state); render(l); } }
    if (m.t === 'error') notice(`${this.name}: ${m.msg}`);
  }
  upsert(r) {
    const id = `hub:${this.addr}:${r.id}`;
    let l = lights.get(id);
    if (!l) { l = new HubLight(id, this, r.id); lights.set(id, l); }
    l.name = r.name; l.kind = r.kind; l.caps = r.caps; l.cfg = r.cfg || null; l.mac = r.mac || '';
    if (!l.dragging) Object.assign(l.state, r.state || {});
    l.status = r.connected ? 'ok' : 'wait'; l.error = r.connected ? '' : (r.error || 'Hub is connecting…');
    render(l); return l;
  }
  sendSet(remoteId, state) {
    // 40 ms throttle per light, latest wins.
    if (this.timer[remoteId]) { this.timer[remoteId].state = state; return; }
    this.send({ t: 'set', id: remoteId, ...state });
    this.timer[remoteId] = { state: null };
    setTimeout(() => {
      const t = this.timer[remoteId]; delete this.timer[remoteId];
      if (t.state) this.sendSet(remoteId, t.state);
    }, 40);
  }
  close() { hubs.delete(this.addr); try { this.ws.close(); } catch {} for (const id of this.known) { lights.get(id)?.el?.remove(); lights.delete(id); } saveHubs(); refreshEmpty(); renderHubs(); }
}
class HubLight extends Light {
  constructor(id, hub, remoteId) { super(id, remoteId); this.hub = hub; this.remoteId = remoteId; }
  get subtitle() { return `${this.kind === 'rc60b' ? 'RC60B' : (this.cfg?.model || 'Neewer')} · via ${this.hub.name}`; }
  push() { this.hub.sendSet(this.remoteId, { ...this.state }); }
  forget() { this.hub.send({ t: 'forget', id: this.remoteId }); }
}
function saveHubs() { store.set('sl.hubs', [...hubs.keys()]); }
function addHub(addr) {
  addr = addr.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!addr || hubs.has(addr)) return;
  if (location.protocol === 'https:') notice('Browsers block Wi-Fi hubs from https pages. Open the app from the hub itself (http://' + addr + '/) or from http://localhost.');
  hubs.set(addr, new Hub(addr)); saveHubs(); renderHubs();
}

// ---------- rendering ----------
// Phone: a list of compact cards; tap one for its full controls. Laptop: list and controls side by side.
const CCT_PRESETS = [2700, 3200, 4300, 5600, 6500];
const COLOUR_PRESETS = [[0, 100, 'Red'], [30, 100, 'Orange'], [50, 100, 'Yellow'], [130, 100, 'Green'], [190, 100, 'Cyan'], [225, 100, 'Blue']];
const HUE_NAMES = [[15, 'Red'], [40, 'Orange'], [65, 'Yellow'], [160, 'Green'], [200, 'Cyan'], [255, 'Blue'], [290, 'Purple'], [335, 'Magenta'], [361, 'Red']];
const colourName = (h, sat) => (sat < 25 ? 'White' : HUE_NAMES.find(([lim]) => h < lim)[1]);
const isDirect = (l) => l instanceof BleNeewerLight || l instanceof SmallRigLight;
let selected = null;
const wide = matchMedia('(min-width: 980px)');

function rgbOf(s) {
  if (s.mode === 'hsi') {
    const h = s.hue / 60, c = s.sat / 100, x = c * (1 - Math.abs((h % 2) - 1));
    const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
    return [r, g, b].map((v) => Math.round(255 * (v + 1 - c)));
  }
  return kelvinToRgb(s.cct);
}
const lum = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

// What a light's card says about itself: one line under the name, and a box when something needs saying.
function stateOf(l) {
  const s = l.state;
  if (l.needsPick) return { dot: 'x', line: 'Browser forgot it', box: null };
  if (l.needsRepick) return { dot: 'w', line: 'Almost paired', box: { kind: 'w', text: l.error, act: 'Pick it again', run: () => addBleLight(false, 'smallrig') } };
  if (l.status === 'ok') {
    const line = !s.on ? 'Off' : `${s.mode === 'hsi' && l.caps.rgb ? colourName(s.hue, s.sat) : clampK(l, s.cct) + 'K'} · ${s.bri}%`;
    return { dot: 'ok', line, box: l.error ? { kind: 'w', text: l.error } : null };
  }
  if (l.status === 'wait') {
    if (l.progress != null) return { dot: 'w', line: l.error || 'Pairing…', box: null, prog: l.progress };
    return { dot: 'w', line: l.error || 'Connecting…', box: { kind: 'w', spin: true, text: /Reconnect/.test(l.error) ? 'Light dropped out. Coming back by itself.' : (l.error || 'Connecting…') } };
  }
  if (l.retrying) return { dot: 'x', line: 'Not reachable', box: { kind: 'e', text: l.error + (l.why ? ` (${l.why})` : ''), act: 'Try now', run: () => retryNow(l) } };
  if (l.fatal && l instanceof SmallRigLight) return { dot: 'e', line: 'Not paired', box: { kind: 'e', text: l.error, act: 'Pair again', run: () => retryNow(l) } };
  return { dot: 'x', line: l.parked ? 'Paused' : 'Not connected', box: l.error ? { kind: 'e', text: l.error, act: isDirect(l) && !l.parked ? 'Try now' : null, run: () => retryNow(l) } : null };
}
function retryNow(l) { l.tries = 0; l.fatal = false; l.pairFails = 0; l.connect(); }
const clampK = (l, k) => Math.max(l.caps.cctMin, Math.min(l.caps.cctMax, k));

function render(l) {
  if (!l.el) {
    l.el = $('#tplLight').content.firstElementChild.cloneNode(true);
    bindCard(l);
    $('#lights').append(l.el);
  }
  const el = l.el, s = l.state, st = stateOf(l), rgb = rgbOf(s);
  $('.nm', el).textContent = l.name;
  $('.st', el).textContent = st.line;
  $('.dot', el).className = 'dot ' + st.dot;
  const sw = $('.sw', el);
  sw.style.background = s.on ? `rgb(${rgb})` : '#2a2b2e';
  sw.style.boxShadow = s.on && l.status === 'ok' ? `0 0 ${10 + s.bri * 0.25}px rgb(${rgb} / .55), inset 0 0 0 2px #ffffff22` : 'inset 0 0 0 2px #ffffff22';
  $('.power', el).checked = !!s.on;
  el.classList.toggle('off', !s.on || l.status !== 'ok');
  el.classList.toggle('sel', l === selected);
  const bar = $('.briBar', el);
  if (!l.dragging) bar.value = s.bri;
  bar.style.setProperty('--p', s.bri + '%');
  $('.barV', el).textContent = s.bri + '%';
  bar.disabled = $('.power', el).disabled = !l.editable;
  paintBox($('.state', el), st.box);
  const pg = $('.prog', el); pg.hidden = st.prog == null; if (st.prog != null) pg.firstElementChild.style.width = Math.round(st.prog * 100) + '%';
  if (l === selected) renderDetail();
  refreshEmpty();
}
function paintBox(box, b) {
  box.hidden = !b; if (!b) return;
  box.className = 'state ' + b.kind;
  box.querySelector('.spin').hidden = !b.spin;
  box.querySelector('.stT').textContent = b.text || '';
  const a = box.querySelector('.a'); a.hidden = !b.act; a.textContent = b.act || ''; a.onclick = (e) => { e.stopPropagation(); b.run(); };
}
function bindCard(l) {
  const el = l.el;
  $('.power', el).onchange = (e) => l.set({ on: e.target.checked });
  const bar = $('.briBar', el);
  bar.addEventListener('pointerdown', () => (l.dragging = true));
  bar.addEventListener('input', () => l.set({ bri: +bar.value, ...(l.state.on ? {} : { on: true }) }));
  bar.addEventListener('change', () => { l.dragging = false; render(l); });
  el.addEventListener('click', (e) => { if (!e.target.closest('input,label,button')) select(l, true); });
}

// ---------- one light, full controls ----------
const D = (id) => document.getElementById(id);
function select(l, open) {
  const prev = selected; selected = l;
  prev?.el?.classList.remove('sel'); l?.el?.classList.add('sel');
  renderDetail();
  if (open && !wide.matches) {
    if (!document.body.classList.contains('detailOpen')) history.pushState({ detail: 1 }, '');
    document.body.classList.add('detailOpen'); scrollTo(0, 0);
  }
}
function closeDetail() { document.body.classList.remove('detailOpen'); }
addEventListener('popstate', closeDetail);
D('dBack').onclick = () => (history.state?.detail ? history.back() : closeDetail());
wide.addEventListener('change', () => { if (wide.matches) closeDetail(); renderDetail(); });

function renderDetail() {
  if (selected && !lights.has(selected.id)) selected = null;
  if (!selected && wide.matches) selected = lights.values().next().value || null;
  const l = selected, pane = D('detail');
  pane.classList.toggle('none', !l);
  if (!l) { if (document.body.classList.contains('detailOpen')) closeDetail(); return; }
  const s = l.state, c = l.caps, st = stateOf(l), rgb = rgbOf(s);
  const mode = c.rgb ? s.mode : 'cct';
  const g = D('dGlow');
  g.style.background = s.on ? `radial-gradient(120% 140% at 30% 0%, #ffffff66, #ffffff00 70%), rgb(${rgb})` : '#202124';
  g.classList.toggle('dark', !s.on || lum(rgb) < 150);
  D('dName').textContent = l.name;
  D('dBig').textContent = s.on ? s.bri + '%' : 'Off';
  D('dSm').innerHTML = mode === 'hsi' ? `Hue ${s.hue}°<br>Sat ${s.sat}%` : `${clampK(l, s.cct)}K${c.gm ? `<br>G/M ${s.gm > 0 ? '+' : ''}${s.gm}` : ''}`;
  D('dPower').checked = !!s.on; D('dPower').disabled = !l.editable;
  paintBox(D('dState'), st.box || (st.prog != null ? { kind: 'w', spin: true, text: l.error } : null));
  D('dSeg').hidden = !c.rgb;
  for (const b of D('dSeg').children) b.classList.toggle('on', b.dataset.mode === mode);
  for (const x of document.querySelectorAll('#detail .m-cct')) x.hidden = mode !== 'cct';
  for (const x of document.querySelectorAll('#detail .m-hsi')) x.hidden = mode !== 'hsi';
  D('dGmBox').hidden = mode !== 'cct' || !c.gm;
  const cct = D('dCct'); cct.min = c.cctMin; cct.max = c.cctMax;
  const key = `${c.cctMin}-${c.cctMax}`;
  if (D('dChips').dataset.k !== key) {
    D('dChips').dataset.k = key;
    D('dChips').innerHTML = CCT_PRESETS.filter((k) => k >= c.cctMin && k <= c.cctMax).map((k) => `<button class="chip" data-cct="${k}">${k}</button>`).join('');
  }
  for (const b of D('dChips').children) b.classList.toggle('on', +b.dataset.cct === s.cct);
  for (const b of D('dDots').children) b.classList.toggle('on', +b.dataset.hue === s.hue && +b.dataset.sat === s.sat);
  if (!l.dragging) { D('dBri').value = s.bri; cct.value = s.cct; D('dGm').value = s.gm; D('dHue').value = s.hue; D('dSat').value = s.sat; }
  D('dBri').style.setProperty('--to', s.on ? `rgb(${rgb})` : '#fff5e6');
  D('dSat').style.setProperty('--hc', `hsl(${s.hue} 100% 50%)`);
  D('dBriV').textContent = s.bri + '%';
  D('dCctV').textContent = clampK(l, s.cct) + 'K';
  D('dGmV').textContent = (s.gm > 0 ? '+' : '') + s.gm;
  D('dHueV').textContent = s.hue + '°';
  D('dSatV').textContent = s.sat + '%';
  for (const x of document.querySelectorAll('#detail input[type=range], #detail .steps button, #detail .chips button, #detail .dots button, #dSeg button')) x.disabled = !l.editable;
}
D('dPower').onchange = (e) => selected?.set({ on: e.target.checked });
for (const b of D('dSeg').children) b.onclick = () => selected?.set({ mode: b.dataset.mode });
for (const key of ['Bri', 'Cct', 'Gm', 'Hue', 'Sat']) {
  const input = D('d' + key), k = key.toLowerCase();
  input.addEventListener('pointerdown', () => selected && (selected.dragging = true));
  input.addEventListener('input', () => {
    const l = selected; if (!l) return;
    const patch = { [k]: +input.value };
    if (!l.state.on) patch.on = true;
    if (k === 'cct' || k === 'gm') patch.mode = 'cct';
    if (k === 'hue' || k === 'sat') patch.mode = 'hsi';
    l.set(patch);
  });
  input.addEventListener('change', () => { if (selected) { selected.dragging = false; render(selected); } });
}
for (const b of document.querySelectorAll('#detail [data-step]')) b.onclick = () => {
  const l = selected; if (!l) return;
  l.set({ bri: Math.max(0, Math.min(100, l.state.bri + +b.dataset.step)), on: true });
};
D('dDots').innerHTML = COLOUR_PRESETS.map(([h, sat, n]) => `<button data-hue="${h}" data-sat="${sat}" aria-label="${n}" style="background:hsl(${h} ${sat}% 50%)"></button>`).join('');
D('detail').addEventListener('click', (e) => {
  const b = e.target.closest('button'); const l = selected; if (!b || !l) return;
  if (b.dataset.cct) l.set({ cct: +b.dataset.cct, mode: 'cct', on: true });
  if (b.dataset.hue) l.set({ hue: +b.dataset.hue, sat: +b.dataset.sat, mode: 'hsi', on: true });
});
D('dGear').onclick = () => selected && openSettings(selected);

function refreshEmpty() {
  const n = lights.size;
  $('#empty').hidden = n > 0; $('#master').hidden = n < 2;
  document.body.classList.toggle('noLights', !n);
  const all = [...lights.values()], on = all.filter((l) => l.state.on && l.status === 'ok').length, up = all.filter((l) => l.status === 'ok').length;
  $('#mSub').textContent = `${on} on · ${up} of ${n} connected`;
  updateRepick();
}
function renderHubs() {
  const bar = $('#hubBar');
  bar.innerHTML = '';
  for (const h of hubs.values()) {
    const b = document.createElement('button');
    b.className = 'pill';
    b.innerHTML = `<span class="dot ${h.ok ? 'ok' : 'x'}"></span>`; b.append(h.name);
    b.onclick = () => openHubs();
    bar.append(b);
  }
}
let noticeTimer;
function notice(msg, sticky = false, action = null) {
  const n = $('#notice'); n.hidden = false;
  $('#noticeT').textContent = msg;
  const b = $('#noticeBtn'); b.hidden = !action;
  if (action) { b.textContent = action.label; b.onclick = () => { hideNotice(); action.run(); }; }
  if (sticky) n.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  clearTimeout(noticeTimer); noticeTimer = setTimeout(() => (n.hidden = true), sticky ? 60000 : 12000);
}
function hideNotice() { clearTimeout(noticeTimer); $('#notice').hidden = true; }
$('#noticeX').onclick = hideNotice;

// ---------- settings dialog ----------
function openSettings(l) {
  const dlg = $('#dlgLight'), f = $('#formLight');
  const neewerLike = l instanceof BleNeewerLight || (l instanceof HubLight && l.cfg);
  f.name.value = l.name;
  $('#neewerFields').hidden = !neewerLike;
  const cfg = l.cfg || {};
  const conn = l.status === 'ok' ? 'connected' : 'not connected';
  $('#dlgInfo').textContent = isDirect(l) ? `Bluetooth name ${l.device.name || '(none)'} · ${conn}` : l instanceof HubLight ? `On hub ${l.hub.name}${l.mac ? ' · MAC ' + l.mac : ''} · ${conn}` : '';
  if (neewerLike) {
    f.profile.value = cfg.profile || 'classic'; f.mac.value = cfg.mac || l.mac || '';
    f.cctMin.value = cfg.cctMin; f.cctMax.value = cfg.cctMax; f.rgb.checked = !!cfg.rgb; f.gm.checked = !!cfg.gm;
    f.mac.closest('.field').hidden = l instanceof HubLight; // hub reads the MAC itself
    f.model.innerHTML = [...MODEL_PRESETS.map((m) => m.model), 'Other'].map((m) => `<option>${m}</option>`).join('');
    f.model.value = MODEL_PRESETS.some((m) => m.model === cfg.model) ? cfg.model : 'Other';
    f.model.onchange = () => {
      const m = MODEL_PRESETS.find((x) => x.model === f.model.value); if (!m) return;
      f.profile.value = m.profile; f.cctMin.value = m.cctMin; f.cctMax.value = m.cctMax; f.rgb.checked = m.rgb; f.gm.checked = m.gm;
    };
    $('#btnFind').onclick = () => findProtocol(l, f);
  }
  dlg.onclose = () => {
    if (dlg.returnValue === 'forget') {
      l.forget(); l.el?.remove(); lights.delete(l.id);
      if (selected === l) { selected = null; if (history.state?.detail) history.back(); else closeDetail(); }
      renderDetail(); refreshEmpty(); return;
    }
    if (dlg.returnValue !== 'save') return;
    l.name = f.name.value.trim() || l.name;
    const next = neewerLike ? {
      ...cfg, model: f.model.value === 'Other' ? (cfg.model || 'Neewer light') : f.model.value, profile: f.profile.value, mac: f.mac.value.trim().toUpperCase(),
      cctMin: +f.cctMin.value || 3200, cctMax: +f.cctMax.value || 5600, rgb: f.rgb.checked, gm: f.gm.checked,
    } : null;
    if (l instanceof BleNeewerLight) { l.cfg = next; l.applyCaps(); saveBle(); l.push({ on: l.state.on }); }
    if (l instanceof HubLight) l.hub.send({ t: 'config', id: l.remoteId, name: l.name, ...(next ? { cfg: next } : {}) });
    render(l);
  };
  $('#findBox').hidden = true;
  dlg.returnValue = ''; dlg.showModal();
}
// Try each protocol in turn: blink the light, ask (in the dialog) whether it blinked.
async function findProtocol(l, f) {
  const base = l.cfg || {};
  const mac = f.mac.value.trim() || l.mac || base.mac || '';
  const order = [f.profile.value, ...PROFILES.filter((p) => p !== f.profile.value)]
    .filter((p) => !(p === 'infinity' && l instanceof BleNeewerLight && !mac));
  const box = $('#findBox'), msg = $('#findMsg');
  const tryProfile = (profile) => {
    const cfg = { ...base, profile, mac: mac.toUpperCase() };
    if (l instanceof BleNeewerLight) l.cfg = cfg; else if (l.hub) l.hub.send({ t: 'config', id: l.remoteId, cfg });
  };
  const ask = () => new Promise((res) => { $('#findYes').onclick = () => res(true); $('#findNo').onclick = () => res(false); });
  box.hidden = false;
  for (let i = 0; i < order.length; i++) {
    const profile = order[i];
    msg.textContent = `Trying ${i + 1} of ${order.length}… watch the light.`;
    tryProfile(profile);
    for (const bri of [100, 5, 100, 5, 60]) { l.set({ on: true, mode: 'cct', bri }); await sleep(450); }
    msg.textContent = `Did it just blink? (${profile})`;
    if (await ask()) { f.profile.value = profile; msg.textContent = `Found it: ${profile}. Press Save.`; setTimeout(() => (box.hidden = true), 2500); return; }
  }
  tryProfile(base.profile || 'classic-short');
  msg.textContent = l instanceof BleNeewerLight && !mac
    ? 'None worked. If it is a newer light, type its Bluetooth MAC above (the nRF Connect phone app shows it) and try again, or add it through the hub.'
    : 'None worked. Tell me the model and I will look into it.';
}

function openHubs() {
  const list = $('#hubList'); list.innerHTML = '';
  for (const h of hubs.values()) {
    const row = document.createElement('div'); row.className = 'row'; row.style.margin = '8px 0';
    row.style.cssText = 'display:flex;align-items:center;gap:10px;margin:8px 0;flex-wrap:wrap';
    row.innerHTML = `<span class="dot ${h.ok ? 'ok' : ''}"></span><div style="flex:1"><b></b> <span class="hint"></span></div>`;
    row.querySelector('b').textContent = h.name; row.querySelector('.hint').textContent = h.addr;
    const rm = document.createElement('button'); rm.textContent = 'Remove'; rm.onclick = () => { h.close(); openHubs(); };
    const open = document.createElement('a'); open.textContent = 'Wi-Fi setup'; open.href = `http://${h.addr}/setup`; open.target = '_blank'; open.style.color = 'var(--accent)';
    row.append(open, rm); list.append(row);
  }
  $('#hubScan').onclick = () => { for (const h of hubs.values()) h.send({ t: 'scan' }); notice('Hubs are scanning for Bluetooth lights for 8 seconds. New lights appear automatically.'); };
  $('#dlgHubs').showModal();
}

// ---------- master controls ----------
function forAll(patch) { for (const l of lights.values()) if (l.editable) l.set(typeof patch === 'function' ? patch(l) : patch); }
$('#allOn').onclick = () => forAll({ on: true });
$('#allOff').onclick = () => forAll({ on: false });
function masterBri(v) { const m = $('#mBri'); m.value = v; m.style.setProperty('--p', v + '%'); $('#mBriV').textContent = v + '%'; forAll({ bri: v, on: true }); }
$('#mBri').oninput = (e) => masterBri(+e.target.value);
$('#mBri').style.setProperty('--p', '50%');
$('#mChips').innerHTML = CCT_PRESETS.map((k) => `<button class="chip" data-k="${k}">${k}</button>`).join('');
$('#mChips').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return; const k = +b.dataset.k;
  for (const x of $('#mChips').children) x.classList.toggle('on', x === b);
  forAll((l) => ({ cct: clampK(l, k), mode: 'cct' }));
};

// ---------- raw BLE explorer ----------
// Full 128-bit strings only: Bluefy rejects the short numeric form Chrome accepts.
const U16 = (n) => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
const COMMON_SERVICES = [
  NEEWER.service, ...[0xffe0, 0xfff0, 0xffd0, 0xffc0, 0xffb0, 0xff00, 0xfee7, 0xae00, 0x1910, 0xfe59, 0x1827, 0x1828].map(U16),
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e', '0000cdd0-0000-1000-8000-00805f9b0131', '0003cdd0-0000-1000-8000-00805f9b0131',
];
let rawDev = null; const rawLines = [];
function rawLog(s) { rawLines.push(`${new Date().toLocaleTimeString()}  ${s}`); const pre = $('#rawLog'); pre.textContent = rawLines.slice(-300).join('\n'); pre.scrollTop = pre.scrollHeight; }
$('#openRaw').onclick = () => $('#dlgRaw').showModal();
$('#rawCopy').onclick = () => navigator.clipboard?.writeText(rawLines.join('\n'));
$('#rawDisconnect').onclick = () => { try { rawDev?.gatt.disconnect(); } catch {} };
$('#rawConnect').onclick = async () => {
  if (!navigator.bluetooth) return rawLog(noBleReason());
  const extra = $('#rawSvc').value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    .map((s) => (/^[0-9a-f]{4}$/.test(s) ? U16(parseInt(s, 16)) : s));
  try {
    rawDev = await requestLogged({ acceptAllDevices: true, optionalServices: [...COMMON_SERVICES, ...extra] });
    rawLog(`Device: ${rawDev.name || '(no name)'}  id=${rawDev.id}`);
    rawDev.addEventListener('gattserverdisconnected', () => rawLog('Disconnected'));
    const server = await rawDev.gatt.connect();
    const services = await server.getPrimaryServices();
    const box = $('#rawChars'); box.innerHTML = '';
    if (!services.length) rawLog('No readable services. Add the service UUID from nRF Connect above and try again.');
    for (const svc of services) {
      rawLog(`Service ${svc.uuid}`);
      for (const ch of await svc.getCharacteristics()) {
        const p = ch.properties;
        const props = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'].filter((k) => p[k]);
        rawLog(`  Char ${ch.uuid} [${props.join(', ')}]`);
        const row = document.createElement('div'); row.className = 'c';
        row.innerHTML = `<div>${ch.uuid} <span class="pill">${props.join(' · ')}</span></div><div class="row"></div>`;
        const ctr = row.lastElementChild;
        if (p.notify || p.indicate) {
          const b = document.createElement('button'); b.textContent = 'Subscribe';
          b.onclick = async () => {
            ch.addEventListener('characteristicvaluechanged', (e) => rawLog(`<- ${ch.uuid.slice(4, 8)}  ${toHex(new Uint8Array(e.target.value.buffer))}`));
            await ch.startNotifications(); b.disabled = true; rawLog(`Subscribed to ${ch.uuid}`);
          };
          ctr.append(b);
        }
        if (p.read) {
          const b = document.createElement('button'); b.textContent = 'Read';
          b.onclick = async () => rawLog(`R  ${ch.uuid.slice(4, 8)}  ${toHex(new Uint8Array((await ch.readValue()).buffer))}`);
          ctr.append(b);
        }
        if (p.write || p.writeWithoutResponse) {
          const inp = document.createElement('input'); inp.placeholder = 'hex, e.g. 78 81 01 01 fb';
          const sum = document.createElement('button'); sum.textContent = '+sum'; sum.title = 'Append a Neewer-style checksum byte';
          const b = document.createElement('button'); b.textContent = 'Send';
          sum.onclick = () => { try { const u = fromHex(inp.value); const s = u.reduce((a, x) => a + x, 0) & 0xff; inp.value = toHex(u) + ' ' + s.toString(16).padStart(2, '0'); } catch (e) { rawLog(e.message); } };
          b.onclick = async () => {
            try {
              const data = fromHex(inp.value);
              if (p.writeWithoutResponse) await ch.writeValueWithoutResponse(data); else await ch.writeValue(data);
              rawLog(`-> ${ch.uuid.slice(4, 8)}  ${toHex(data)}`);
            } catch (e) { rawLog('Write failed: ' + e.message); }
          };
          ctr.append(inp, sum, b);
        }
        box.append(row);
      }
    }
  } catch (e) { rawLog(e.message); }
};

// ---------- demo lights (for trying the app with nothing connected) ----------
class DemoLight extends Light {
  constructor(id, name, sub, caps, state) { super(id, name); this.sub = sub; this.caps = caps; Object.assign(this.state, state); this.status = 'ok'; }
  get subtitle() { return this.sub; }
  forget() { lights.delete(this.id); }
}
function startDemo() {
  const tl = { rgb: true, gm: false, cctMin: 2500, cctMax: 8500 };
  [
    new DemoLight('demo1', 'Key · TL97C', 'Demo', tl, { bri: 70, cct: 3200 }),
    new DemoLight('demo2', 'Fill · TL90C', 'Demo', { rgb: true, gm: true, cctMin: 2500, cctMax: 10000 }, { bri: 35, cct: 5600 }),
    new DemoLight('demo3', 'Back · TL90C', 'Demo', { rgb: true, gm: true, cctMin: 2500, cctMax: 10000 }, { mode: 'hsi', bri: 50, hue: 225, sat: 80 }),
    new DemoLight('demo4', 'Practical · TL21C', 'Demo', tl, { bri: 25, cct: 2700 }),
    new DemoLight('demo5', 'RC 60C', 'Demo', { rgb: true, gm: true, cctMin: 2700, cctMax: 6500 }, { bri: 80, cct: 5600 }),
  ].forEach((l) => { lights.set(l.id, l); render(l); });
  select([...lights.values()][0], false);
  notice('Demo mode: these lights are pretend. Add your real ones with +.');
}

// ---------- Bluetooth check (diagnostics) ----------
async function fillDiag() {
  const bt = navigator.bluetooth, has = (o, k) => (o && k in o ? 'yes' : 'no');
  const P = (n) => globalThis[n]?.prototype;
  let avail = 'n/a', devs = 'n/a';
  try { if (bt?.getAvailability) avail = String(await within(3000, bt.getAvailability(), 'getAvailability')); } catch (e) { avail = 'error ' + e.message; }
  try { if (bt?.getDevices) { const d = await within(3000, bt.getDevices(), 'getDevices'); devs = `${d.length} ${d.map((x) => x.name || '?').join(', ')}`; } } catch (e) { devs = 'error ' + e.message; }
  const rows = [
    ['Build', $('#build').textContent],
    ['Browser', navigator.userAgent],
    ['Page', `${location.protocol}//${location.host} · secure ${window.isSecureContext}`],
    ['Bluetooth API', bt ? 'yes' : 'NO'],
    ['requestDevice', has(bt, 'requestDevice')], ['getAvailability', has(bt, 'getAvailability') + ' → ' + avail],
    ['getDevices', has(bt, 'getDevices') + ' → ' + devs],
    ['watchAdvertisements', has(P('BluetoothDevice'), 'watchAdvertisements')],
    ['writeWithoutResponse', has(P('BluetoothRemoteGATTCharacteristic'), 'writeValueWithoutResponse')],
    ['Saved', `${Object.keys(bleSaved).length} Neewer, ${Object.keys(srSaved).length} SmallRig, ${Object.keys(store.get('sl.mesh', {})?.nodes || {}).length} mesh`],
    ['Lights', [...lights.values()].map((l) => `${l.name}: ${l.status}${l.error ? ' (' + l.error + ')' : ''}`).join(' | ') || 'none'],
  ];
  $('#diagTable').innerHTML = '';
  for (const [k, v] of rows) { const r = document.createElement('div'); r.innerHTML = '<b></b> <span></span>'; r.firstChild.textContent = k; r.lastChild.textContent = v; $('#diagTable').append(r); }
  $('#diagLog').textContent = btLog.slice().reverse().join('\n') || '(nothing yet)';
}
function openDiag() { dlgAdd.close(); fillDiag(); $('#dlgDiag').showModal(); }
$('#diagAll').onclick = async () => {
  const optionalServices = [NEEWER.service, SMALLRIG.prov, SMALLRIG.proxy];
  try { const d = await pickDevice(IOS ? { filters: [...NAMED.map((namePrefix) => ({ namePrefix })), ...optionalServices.map((u) => ({ services: [u] }))], optionalServices } : { acceptAllDevices: true, optionalServices });
    blog('connecting to test device…');
    const srv = await within(15000, d.gatt.connect(), 'Connecting');
    const found = [];
    for (const [n, u] of [['Neewer', NEEWER.service], ['SmallRig unpaired', SMALLRIG.prov], ['SmallRig paired', SMALLRIG.proxy]]) {
      if (await within(8000, srv.getPrimaryService(u), 'service').then(() => true, () => false)) found.push(n);
    }
    blog(`test device "${d.name || '?'}" connected, services: ${found.join(', ') || 'none of ours'}`);
    if (!lights.has('ble:' + d.id) && !lights.has('sr:' + d.id)) d.gatt.disconnect();
  } catch (e) { blog(`test failed ${e.name}: ${e.message}`); }
  fillDiag();
};
// Where the browser can scan (requestLEScan), list every advertisement with what it carries:
// shows directly whether the Neewer is on air and under which name and services.
$('#diagScan').hidden = !navigator.bluetooth?.requestLEScan;
$('#diagScan').onclick = async () => {
  const seen = new Map();
  try {
    const scan = await navigator.bluetooth.requestLEScan({ acceptAllAdvertisements: true, keepRepeatedDevices: true });
    blog('scanning for 10 s…');
    const on = (ev) => {
      const k = ev.device?.id || ev.name; const prev = seen.get(k);
      seen.set(k, { name: ev.name || ev.device?.name || prev?.name || '', rssi: ev.rssi, uuids: (ev.uuids || []).map((u) => String(u).slice(4, 8)).join(' '), mfr: [...(ev.manufacturerData?.keys?.() || [])].map((x) => x.toString(16)).join(' ') });
    };
    navigator.bluetooth.addEventListener('advertisementreceived', on);
    await sleep(10000); scan.stop(); navigator.bluetooth.removeEventListener('advertisementreceived', on);
    const rows = [...seen.values()].sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
    blog(`scan found ${rows.length}:\n` + rows.map((r) => `  ${r.name || '(no name)'} rssi ${r.rssi ?? '?'}${r.uuids ? ' svc ' + r.uuids : ''}${r.mfr ? ' mfr ' + r.mfr : ''}`).join('\n'));
  } catch (e0) { const e = asError(e0); blog(`scan failed ${e.name}: ${e.message}`); }
  fillDiag();
};
$('#diagCopy').onclick = async () => {
  const txt = [...document.querySelectorAll('#diagTable div')].map((r) => r.innerText).join('\n') + '\n\n' + $('#diagLog').textContent;
  try { await navigator.clipboard.writeText(txt); $('#diagCopy').textContent = 'Copied'; } catch { prompt('Copy this:', txt); }
};
$('#openDiag').onclick = openDiag;

// ---------- boot ----------
if (/mesh=/.test(location.hash)) {
  try {
    mesh().importFrom(location.hash);
    setTimeout(() => notice('Your SmallRig network is now on this device. Tap + Add light > SmallRig light and pick the light.', true), 0);
  } catch (e) { setTimeout(() => notice('That SmallRig link did not work: ' + e.message, true), 0); }
  history.replaceState(null, '', location.pathname + location.search);
}
async function shareMesh() {
  const link = mesh().exportLink(location.origin + location.pathname);
  dlgAdd.close();
  try { if (navigator.share) { await navigator.share({ title: 'Studio Lights: SmallRig network', url: link }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(link); notice('Link copied. Send it to your other phone or laptop (AirDrop, Messages) and open it there. It contains the keys to your SmallRig lights, so only send it to yourself.', true); }
  catch { prompt('Copy this link and open it on your other device:', link); }
}
window.addEventListener('unhandledrejection', (ev) => {
  const e = ev.reason; console.error(e);
  notice(`Something went wrong (${e?.name || 'Error'}): ${e?.message || e}. Send Claude a screenshot of this.`, true);
});
window.addEventListener('error', (ev) => notice(`Something went wrong: ${ev.message}. Send Claude a screenshot of this.`, true));
const dlgAdd = $('#dlgAdd');
function openHubDialog() {
  const dlg = $('#dlgHub');
  dlg.onclose = () => { if (dlg.returnValue === 'ok') addHub($('#hubAddr').value); };
  dlg.returnValue = ''; $('#hubAddr').value = ''; dlg.showModal();
}
$('#openAdd').onclick = () => dlgAdd.showModal();
$('#addBle').onclick = () => { dlgAdd.close(); addBleLight(); };
$('#addBleAll').onclick = () => { dlgAdd.close(); addBleLight(true); };
$('#repickBtn').onclick = () => repickNext();
$('#shareMesh').onclick = () => shareMesh();
$('#openAdd').addEventListener('click', () => { $('#shareMesh').hidden = !Object.keys(store.get('sl.mesh', {})?.nodes || {}).length; });
$('#addSr').onclick = () => { dlgAdd.close(); addBleLight(false, 'smallrig'); };
$('#addHub').onclick = () => { dlgAdd.close(); openHubDialog(); };
$('#openRaw').onclick = () => { dlgAdd.close(); $('#dlgRaw').showModal(); };
for (const b of document.querySelectorAll('[data-add]')) b.onclick = () => (b.dataset.add === 'sheet' ? $('#openAdd').click() : b.dataset.add === 'ble' ? addBleLight() : b.dataset.add === 'sr' ? addBleLight(false, 'smallrig') : openHubDialog());
$('#demoBtn').onclick = () => { for (const l of [...lights.values()]) if (l instanceof DemoLight) { l.el.remove(); lights.delete(l.id); } startDemo(); };
if (!navigator.bluetooth) {
  // Buttons stay clickable so a click always explains itself.
  $('#bleWhy').hidden = false; $('#bleWhy').textContent = noBleReason();
}

// Opened from a hub or node? Then that device is our first hub.
const servedByHub = location.protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(location.hostname);
for (const a of store.get('sl.hubs', [])) addHub(a);
if (servedByHub) addHub(location.host);
blog(`start · Bluetooth API ${navigator.bluetooth ? 'yes' : 'NO'} · ${navigator.userAgent.slice(0, 80)}`);
restoreBle().catch((e) => { console.warn('restore', e); blog('restore failed ' + e.message); });
refreshEmpty();
// Embedded preview (no Bluetooth, nothing saved): show demo lights so there's something to try.
if (window.top !== window && !navigator.bluetooth && !lights.size && !hubs.size) startDemo();

// Offline: cache the app so it opens with no signal once installed.
if ('serviceWorker' in navigator && window.top === window && location.protocol !== 'file:') {
  // When a new build installs, switch to it straight away instead of on the next visit.
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded) { reloaded = true; location.reload(); } });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
}
