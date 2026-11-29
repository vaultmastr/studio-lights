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
// A light's stable key: the hub's id for it (its Bluetooth MAC), so scenes, roles and colours
// follow a light between the hub and direct Bluetooth. Direct-only lights use their own id.
const keyOf = (l) => l.hubKey || l.id;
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
  for (const l of lights.values()) if (l instanceof BleNeewerLight) out[l.device.id] = { name: l.name, bleName: l.device.name || '', cfg: l.cfg, state: l.state, ...(l.hubKey ? { hubId: l.hubKey } : {}) };
  for (const l of lights.values()) if (l.needsPick === 'ble') out[l.devId] = l.saved; // not picked yet: keep it
  store.set('sl.ble', out);
}

class BleNeewerLight extends Light {
  constructor(device, saved) {
    const guess = guessNeewer(device.name);
    // "NW-20220014&00000000" style names mean nothing to a person, so start from the model name.
    super('ble:' + device.id, saved?.name || (/^NW-\d/.test(device.name || '') ? guess.model : (device.name || '').replace(/^NEEWER-/i, '')) || 'Neewer light');
    this.device = device; this.hubKey = saved?.hubId || ''; this.saved = saved || null;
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
  for (const l of lights.values()) if (l instanceof SmallRigLight) out[l.device.id] = { name: l.name, bleName: l.device.name || '', state: l.state, ...(l.hubKey ? { hubId: l.hubKey } : {}) };
  for (const l of lights.values()) if (l.needsPick === 'sr') out[l.devId] = l.saved;
  store.set('sl.sr', out);
}
class SmallRigLight extends Light {
  constructor(device, saved) {
    super('sr:' + device.id, saved?.name || (device.name || '').replace(/^SmallRig[-_ ]*/i, '') || 'SmallRig light');
    this.device = device; this.hubKey = saved?.hubId || ''; this.saved = saved || null;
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
    // Cancel pressed while it was still connecting: let go of whatever came up.
    if (this.cancelled) { this.ctl = null; this.link = null; try { this.device.gatt.disconnect(); } catch {} this.setStatus('off', ''); return; }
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
    lights.set(id, l); render(l); isSr ? saveSr() : saveBle(); refreshEmpty(); hideNotice(); l.tries = 0; l.fatal = false; l.cancelled = false; l.connect();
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
// A saved light the browser can't hand back silently gets a card with a one-tap Reconnect
// (it reopens the picker). Chrome and Brave hand them back when getDevices() is available.
function placeholder(devId, saved, kind) {
  const ph = new Light((kind === 'sr' ? 'sr:' : 'ble:') + devId, saved.name || 'Bluetooth light');
  ph.state = { ...DEFAULT_STATE, ...saved.state }; ph.status = 'off'; ph.needsPick = kind; ph.editable = false;
  ph.devId = devId; ph.saved = saved; ph.hubKey = saved.hubId || ''; ph.error = 'Tap “Reconnect lights” at the top.';
  if (kind === 'ble' && saved.cfg) ph.cfg = saved.cfg;
  if (kind === 'sr') ph.model = 'RC 60C';
  ph.forget = () => { const m = kind === 'sr' ? srSaved : bleSaved; delete m[devId]; store.set(kind === 'sr' ? 'sl.sr' : 'sl.ble', m); lights.delete(ph.id); };
  lights.set(ph.id, ph); render(ph);
  return ph;
}
async function restoreBle() {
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
      // A light copied from the hub that this browser already knows: no picking needed.
      const hubDev = Object.keys(bleSaved).find((k) => k.startsWith('hub-') && !seen.has(k) && bleSaved[k].bleName && bleSaved[k].bleName === d.name);
      if (hubDev) { bleSaved[d.id] = bleSaved[hubDev]; delete bleSaved[hubDev]; seen.add(hubDev); }
    }
    seen.add(d.id);
    const l = new BleNeewerLight(d, bleSaved[d.id]);
    lights.set(l.id, l); render(l); l.connect();
  }
  for (const [id, saved] of Object.entries(bleSaved)) if (!seen.has(id) && !lights.has('ble:' + id)) placeholder(id, saved, 'ble');
  for (const [id, saved] of Object.entries(srSaved)) if (!seen.has(id) && !lights.has('sr:' + id)) placeholder(id, saved, 'sr');
  saveBle();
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
  } catch (e) {
    if (!/cancel/i.test(e.message)) notice(bleErrorText(e), true);
    else if (left.some((l) => l.hubKey)) notice('Light not in the list? While the hub is on it stays connected to your lights, and connected lights hide. Unplug the hub, wait 5 seconds, then tap Reconnect again.', true);
    return;
  }
  const ph = left.find((l) => l.devId === device.id) || left.find((l) => l.saved.bleName && l.saved.bleName === device.name)
    || left.find((l) => l.needsPick === (/smallrig|^RC[ -]?\d/i.test(device.name || '') ? 'sr' : 'ble')) || left[0];
  const isSr = ph.needsPick === 'sr', saved = ph.saved;
  const bag = isSr ? srSaved : bleSaved;
  delete bag[ph.devId]; bag[device.id] = saved;
  const spot = ph.el?.nextSibling || null; // keep the card where it was
  lights.delete(ph.id); ph.el?.remove();
  const l = isSr ? new SmallRigLight(device, saved) : new BleNeewerLight(device, saved);
  lights.set(l.id, l); render(l); if (spot && l.el) spot.parentNode?.insertBefore(l.el, spot);
  isSr ? saveSr() : saveBle(); l.connect();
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
    let ws;
    try { ws = this.ws = new WebSocket(this.url()); } catch (e) { return notice(`Can't open ${this.addr}: ${e.message}`); }
    this.ws.onopen = () => { this.ok = true; this.warned = false; clearTimeout(this.lostT); this.send({ t: 'export' }); this.ping(); renderHubs(); };
    this.ws.onclose = () => {
      if (ws !== this.ws) return; // replaced by a fresh socket already
      this.ok = false; renderHubs();
      // Still unreachable after a few seconds: almost always the phone and hub are on different Wi-Fi.
      clearTimeout(this.lostT);
      if (!this.warned) this.lostT = setTimeout(() => {
        if (this.ok || hubs.get(this.addr) !== this) return;
        this.warned = true;
        const last = store.get('sl.hubwifi', null);
        notice(`Can't reach the hub. Your phone and the hub are probably on different Wi-Fi. Switch your phone to ${last?.wifi ? '“' + last.wifi + '” (the hub’s Wi-Fi) or ' : ''}“StudioLights” (${last?.appass === '' ? 'no password' : 'password ' + (last?.appass || 'abcd1234')}).`, true);
      }, 6000);
      for (const id of this.known) lights.get(id)?.setStatus('off', 'Hub offline');
      clearTimeout(this.pingT);
      if (hubs.get(this.addr) === this) setTimeout(() => this.open(), 1000);
    };
    this.ws.onmessage = (ev) => { try { this.onMsg(JSON.parse(ev.data)); } catch {} };
  }
  send(obj) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  // Heartbeat: measures the link and replaces a socket that died quietly (phone slept, Wi-Fi
  // hiccup) within seconds instead of leaving sliders that do nothing.
  ping() {
    clearTimeout(this.pingT);
    if (this.ws?.readyState !== 1) return;
    const n = (this.pingN = (this.pingN || 0) + 1); this.pingAt = performance.now(); this.send({ t: 'ping', n });
    this.pingT = setTimeout(() => {
      if (this.pongN === n) return this.ping();
      if (!this.hasPong) return this.ping(); // older hubs never answer: don't treat that as dead
      blog(`${this.name}: no answer in 3 s, reconnecting`);
      const dead = this.ws; dead.onclose?.(); this.ws = null; try { dead.close(); } catch {}
    }, 3000);
  }
  onMsg(m) {
    if (m.t === 'pong') {
      this.hasPong = true; this.pongN = m.n; this.rtt = Math.round(performance.now() - this.pingAt);
      clearTimeout(this.pingT); this.pingT = setTimeout(() => this.ping(), 4000);
      if ($('#dlgHubs').open) { const r = $('#hubList .rtt'); if (r) r.textContent = `Link ${this.rtt} ms`; }
      return;
    }
    if (m.t === 'export') { this.exp = m; return; }
    if (m.t === 'hello') { this.name = m.name || this.addr; this.info = m; renderHubs(); if ($('#dlgHubs').open) openHubs(); }
    if (m.t === 'scenes' && Array.isArray(m.scenes)) {
      // The hub's list wins, but scenes saved here before the hub had any are handed to it.
      if (!m.scenes.length && scenes.length) this.send({ t: 'scenes', scenes }); else { scenes = m.scenes; saveScenes(true); }
    }
    if (m.t === 'wifilist') { this.wifiList = m.nets.sort((a, b) => b.rssi - a.rssi); if ($('#dlgHubs').open) openHubs(); }
    if (m.t === 'hello') { const prev = store.get('sl.hubwifi', {}) || {}; store.set('sl.hubwifi', { ...prev, ...(m.online ? { wifi: m.wifi, ip: m.ip } : {}), ...(m.appass != null ? { appass: m.appass } : {}) }); }
    if (m.t === 'update') { this.updating = !m.done; notice(`${this.name}: ${m.msg}`, true); if ($('#dlgHubs').open) openHubs(); }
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
    l.name = r.name; l.kind = r.kind; l.caps = r.caps; l.cfg = r.cfg || null; l.mac = r.mac || ''; l.bleName = r.bleName || ''; l.hubKey = r.id;
    l.rssi = r.connected ? r.rssi || 0 : 0;
    l.hubMeta = { ...(r.role != null ? { role: r.role } : {}), ...(r.tag ? { tag: r.tag } : {}) }; l.model = r.kind === 'smallrig' ? 'RC 60C' : '';
    if (!l.dragging) Object.assign(l.state, r.state || {});
    l.status = r.connected ? 'ok' : 'wait'; l.error = r.connected ? '' : (r.error || 'Hub is connecting…');
    l.progress = r.progress ?? null; l.retrying = !r.connected && /Not reachable/.test(r.error || '');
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
  connect() { this.hub.send({ t: 'scan' }); }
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
// Built from the Claude Design canvas. Phone: one screen at a time (list, light, settings).
// Laptop: the list beside the selected light.
const CCT_PRESETS = [2700, 3200, 4300, 5600, 6500];
const COLOUR_PRESETS = [['Red', 0], ['Amber', 35], ['Green', 120], ['Cyan', 180], ['Blue', 215], ['Magenta', 300]];
const isDirect = (l) => l instanceof BleNeewerLight || l instanceof SmallRigLight;
const D = (id) => document.getElementById(id);
let selected = null, view = 'list';
const wide = matchMedia('(min-width: 900px)');
const clampK = (l, k) => Math.max(l.caps.cctMin, Math.min(l.caps.cctMax, k));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function swatchOf(s) {
  if (s.mode === 'hsi') return `hsl(${s.hue} 100% ${100 - s.sat / 2}%)`;
  return `rgb(${kelvinToRgb(s.cct)})`;
}
function brandOf(l) {
  if (l.brand) return l.brand;
  if (l instanceof BleNeewerLight || l.needsPick === 'ble') return 'Neewer';
  if (l instanceof SmallRigLight || l.needsPick === 'sr') return 'SmallRig';
  if (l instanceof HubLight) return l.kind === 'rc60b' ? 'RC 60B' : l.kind === 'smallrig' ? 'SmallRig · hub' : 'Neewer · hub';
  return 'Light';
}
// Each light's identity: a role badge and a tag colour, so lights are told apart at a glance.
const TAGS = ['#5B8CFF', '#A78BFA', '#F472B6', '#2DD4BF', '#A3E635', '#38BDF8', '#D6C29B', '#E5E7EB'];
const ROLES = ['KEY', 'FILL', 'BACK', 'HAIR', 'BG', 'PRAC'];
const metaStore = store.get('sl.meta', {});
const guessRole = (name) => { const n = (name || '').toLowerCase(); return n.includes('key') ? 'KEY' : n.includes('fill') ? 'FILL' : n.includes('hair') ? 'HAIR' : /back(?!drop)|rim/.test(n) ? 'BACK' : /backdrop|background|bg/.test(n) ? 'BG' : /prac/.test(n) ? 'PRAC' : ''; };
function metaOf(l) {
  const m = { ...(metaStore[l.id] || {}), ...(metaStore[keyOf(l)] || {}), ...(l.hubMeta || {}) };
  if (!m.tag) { let h = 0; for (const c of l.id) h = (h * 31 + c.charCodeAt(0)) >>> 0; m.tag = TAGS[h % TAGS.length]; }
  if (m.role == null) m.role = guessRole(l.name);
  return m;
}
function setMeta(l, patch) {
  metaStore[keyOf(l)] = { ...(metaStore[keyOf(l)] || {}), ...patch }; store.set('sl.meta', metaStore);
  if (l instanceof HubLight) { l.hubMeta = { ...(l.hubMeta || {}), ...patch }; l.hub.send({ t: 'config', id: l.remoteId, ...patch }); }
  render(l);
}
async function flashLight(l) {
  const keep = { ...l.state };
  for (const bri of [100, 3, 100, 3, 100, 3]) { l.set({ on: true, bri }); await sleep(320); }
  l.set(keep);
}
const modelOf = (l) => (l.cfg?.model && !/^Neewer light$/.test(l.cfg.model) ? l.cfg.model : l.model || '');
const modeOf = (l) => (l.state.mode === 'hsi' && l.caps.rgb ? `Hue ${l.state.hue}°` : clampK(l, l.state.cct) + 'K');

// Status label, colour and the one thing to do about it. Always a text label, never colour alone.
const ICON = {
  spin: '<span class="spin" aria-hidden="true"></span>',
  recon: '<svg class="spinR" aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M17 10a7 7 0 1 1-2.2-5.1"/><path d="M17 3v4h-4"/></svg>',
};
function stateOf(l) {
  const n = l.name, retry = () => retryNow(l);
  if (l.needsPick && l.devId?.startsWith('hub-')) return { label: 'Pick once', c: 'conn', text: `Copied from the hub. Tap below and pick ${n} in the Bluetooth list. Only needed the first time. If the hub is on, unplug it first.`, act: 'Pick it', run: repickNext, acc: true };
  if (l.needsPick) return { label: 'Forgotten', c: 'bad', text: `Your browser forgot ${n} when the page reloaded. One tap brings it back.`, act: 'Reconnect', run: repickNext, acc: true };
  if (l.needsRepick) return { label: 'Almost paired', c: 'conn', text: l.error, act: 'Pick it again', run: () => addBleLight(false, 'smallrig'), acc: true };
  if (l.status === 'ok' && l.rssi && l.rssi < -84) return { ok: true, label: 'Weak signal', c: 'conn', text: l.error || `${n} is at the edge of the hub's range (${l.rssi} dBm). It may lag or drop. Move the hub closer to it.` };
  if (l.status === 'ok') return { ok: true, label: l.rssi ? (l.rssi > -70 ? 'Strong signal' : 'Good signal') : 'Connected', c: 'ok', text: l.error || '' };
  if (l.status === 'wait' && /Reconnect/.test(l.error)) return { big: 'recon', label: 'Reconnecting', c: 'recon', text: 'Signal dropped. Trying again automatically.', act: 'Retry now', run: retry, acc: true };
  if (l.status === 'wait' && l.progress != null) return { big: 'spin', label: 'Pairing', c: 'conn', text: l.error, prog: l.progress, act: isDirect(l) ? 'Cancel' : null, run: () => cancelConnect(l) };
  if (l.retrying) return { label: 'Out of range', c: 'bad', dim: true, text: l.connecting ? `Looking for ${n}…` : (isDirect(l) && l.hubKey ? `Can't reach ${n}. If the hub is on, it's holding this light: unplug the hub to control it from here.` : `Can't reach ${n}. Move closer, then scan.`), act: 'Scan again', run: retry, acc: true };
  if (l.status === 'wait') return { big: 'spin', label: 'Connecting', c: 'conn', text: l.error && !/^Connecting/.test(l.error) ? l.error : `Finding ${n}. Keep the phone near the light.`, act: isDirect(l) ? 'Cancel' : null, run: () => cancelConnect(l) };
  if (l.cancelled) return { label: 'Not connected', c: 'mut', dim: true, text: '', act: 'Connect', run: retry };
  if (l.fatal && l instanceof SmallRigLight) return { label: 'Not paired', c: 'bad', dim: true, text: l.error, act: 'Pair again', run: retry, acc: true };
  if (l.fatal && l instanceof BleNeewerLight) return { label: 'Not a Neewer', c: 'bad', dim: true, text: l.error, act: 'Open settings', run: () => openLight(l, 'settings') };
  if (l.parked) return { label: 'Paused', c: 'mut', dim: true, text: 'Let go while the app was in the background. Comes back when you open the app.' };
  return { label: l instanceof HubLight ? 'Hub offline' : 'Not connected', c: 'bad', dim: true, text: isDirect(l) && l.hubKey && !l.error ? `If the hub is on, it's holding ${n}. Unplug the hub to control it from here.` : l.error, act: isDirect(l) ? 'Try now' : null, run: retry };
}
function retryNow(l) { l.tries = 0; l.fatal = false; l.pairFails = 0; l.cancelled = false; l.wanted = true; l.connect?.(); }
function cancelConnect(l) {
  l.cancelled = true; l.wanted = false; l.fatal = true; clearTimeout(l.retryT);
  try { l.device?.gatt.disconnect(); } catch {}
  l.progress = null; l.retrying = false; l.setStatus('off', '');
}
const canSwitch = (l) => l.editable && !l.needsPick && !l.retrying && !(l.status === 'off' && (l.fatal || l.parked || l.cancelled));

// The text and button under a card or the light's header. Rebuilt only when it changes, so a
// button never disappears under a finger while sliders re-render.
function paintFix(box, st) {
  const show = !!(st.text || st.act);
  box.hidden = !show; if (!show) return;
  const key = [st.text, st.act, st.acc].join('|');
  if (box.dataset.k !== key) {
    box.dataset.k = key; box.innerHTML = '';
    const pg = document.createElement('div'); pg.className = 'prog'; pg.innerHTML = '<i></i>'; box.append(pg);
    if (st.text) { const p = document.createElement('p'); p.textContent = st.text; box.append(p); }
    if (st.act) { const b = document.createElement('button'); b.className = 'btn' + (st.acc ? ' acc' : ''); b.textContent = st.act; box.append(b); }
  }
  const pg = box.querySelector('.prog'); pg.hidden = st.prog == null;
  if (st.prog != null) pg.firstChild.style.width = Math.round(st.prog * 100) + '%';
  const b = box.querySelector('button'); if (b) b.onclick = (e) => { e.stopPropagation(); st.run(); };
}
function paintStat(el, st) {
  el.style.setProperty('--c', `var(--${st.c})`);
  el.lastElementChild.textContent = st.label;
}
function paintTog(b, on, enabled, label) {
  b.setAttribute('aria-pressed', String(!!on)); b.disabled = !enabled; b.setAttribute('aria-label', label);
}

function render(l) {
  if (!l.el) {
    l.el = $('#tplLight').content.firstElementChild.cloneNode(true);
    $('.open', l.el).onclick = () => openLight(l);
    $('.tog', l.el).onclick = () => { if (canSwitch(l)) { l.set({ on: !l.state.on }); } };
    $('#lights').append(l.el);
  }
  const el = l.el, s = l.state, st = stateOf(l), on = s.on && !st.dim && !l.needsPick;
  const meta = metaOf(l);
  el.style.setProperty('--id', meta.tag);
  $('.role', el).textContent = meta.role || '';
  $('.nm', el).textContent = l.name;
  const model = modelOf(l);
  $('.bm', el).textContent = (model ? model + ' · ' : '') + brandOf(l) + (st.big || model ? '' : ' · ' + modeOf(l));
  const sw = $('.sw', el); sw.style.background = swatchOf(s); sw.style.opacity = on && st.ok ? 1 : 0.3; sw.setAttribute('aria-label', 'Light colour now: ' + modeOf(l));
  paintStat($('.stat', el), st);
  $('.stat', el).hidden = !!st.big;
  const big = $('.bigst', el); big.hidden = !st.big;
  if (st.big) { big.style.setProperty('--c', `var(--${st.c})`); big.innerHTML = ICON[st.big]; big.append(st.label); }
  const pct = $('.pct', el); pct.hidden = !!st.big; pct.textContent = on ? s.bri + '%' : 'OFF'; pct.style.color = on ? '' : 'var(--mut)';
  const tog = $('.tog', el); tog.hidden = !!st.big; paintTog(tog, on, canSwitch(l), `${l.name} on or off`);
  $('.open', el).setAttribute('aria-label', `${l.name}, ${brandOf(l)}, ${st.label}${st.big ? '' : ', ' + (on ? s.bri + '%' : 'off')}. Open controls`);
  el.classList.toggle('sel', l === selected && wide.matches);
  paintFix($('.fix', el), st.ok ? { text: st.text } : st);
  if (l === selected) renderDetail();
  refreshEmpty();
  renderScenes();
}

// ---------- faders: drag or tap anywhere on the track ----------
function fader(el, o) {
  const fromX = (x) => {
    const r = el.getBoundingClientRect(), f = clamp((x - r.left) / r.width, 0, 1);
    return clamp(Math.round((o.min() + f * (o.max() - o.min())) / o.step) * o.step, o.min(), o.max());
  };
  const off = () => el.getAttribute('aria-disabled') === 'true';
  el.addEventListener('pointerdown', (e) => {
    if (off()) return;
    el.setPointerCapture(e.pointerId); el.dragging = true; o.start?.(); o.set(fromX(e.clientX));
  });
  el.addEventListener('pointermove', (e) => { if (el.dragging) o.set(fromX(e.clientX)); });
  const up = () => { if (el.dragging) { el.dragging = false; o.end?.(); } };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up); el.addEventListener('lostpointercapture', up);
  el.addEventListener('keydown', (e) => {
    const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 }[e.key];
    if (d == null || off()) return;
    e.preventDefault(); o.set(clamp(o.get() + d * o.step, o.min(), o.max()));
  });
}
function paintFader(el, v, min, max, text, disabled = false) {
  const p = max > min ? ((v - min) / (max - min)) * 100 : 0;
  const f = el.querySelector('.fill') || el.querySelector('.handle');
  if (f.classList.contains('fill')) f.style.width = p + '%'; else f.style.left = p + '%';
  el.setAttribute('aria-valuenow', v); el.setAttribute('aria-valuemin', min); el.setAttribute('aria-valuemax', max);
  el.setAttribute('aria-valuetext', text); el.setAttribute('aria-disabled', String(disabled)); el.tabIndex = disabled ? -1 : 0;
}

// ---------- screens ----------
function setView(v, push = false) {
  if (push && !wide.matches) history.pushState({ v }, '');
  view = v;
  document.body.classList.toggle('v-light', v === 'light');
  document.body.classList.toggle('v-settings', v === 'settings');
  D('vLight').hidden = v === 'settings'; D('vSettings').hidden = v !== 'settings';
  if (v === 'settings') fillSettings();
  for (const l of lights.values()) l.el?.classList.toggle('sel', l === selected && wide.matches);
  renderDetail();
  if (!wide.matches) scrollTo(0, 0);
}
function openLight(l, v = 'light') {
  selected = l;
  if (v === 'settings' && view === 'list' && !wide.matches) setView('light', true);
  setView(v, true);
}
function select(l) { selected = l; renderDetail(); for (const x of lights.values()) x.el?.classList.toggle('sel', x === selected && wide.matches); }
const goBack = () => (history.state?.v ? history.back() : setView(view === 'settings' ? 'light' : 'list'));
addEventListener('popstate', () => setView(history.state?.v || (wide.matches ? 'light' : 'list')));
D('dBack').onclick = goBack;
D('sBack').onclick = () => (wide.matches ? setView('light') : goBack());
D('dGear').onclick = () => selected && openLight(selected, 'settings');
wide.addEventListener('change', () => setView(wide.matches ? (view === 'settings' ? 'settings' : 'light') : 'list'));

function renderDetail() {
  if (selected && !lights.has(selected.id)) selected = null;
  if (!selected && wide.matches) selected = lights.values().next().value || null;
  const l = selected;
  D('pane').classList.toggle('none', !l);
  if (!l) { if (view !== 'list') setView('list'); return; }
  if (view === 'settings') return fillSettingsStatus();
  const s = l.state, c = l.caps, st = stateOf(l), mode = c.rgb ? s.mode : 'cct';
  const ed = l.editable && !l.needsPick, on = s.on && !st.dim;
  D('dName').textContent = l.name;
  { const m = metaOf(l); D('vLight').style.setProperty('--id', m.tag); D('dRole').textContent = m.role || ''; D('dRole').style.setProperty('--id', m.tag); }
  D('dBrand').textContent = (modelOf(l) ? modelOf(l) + ' · ' : '') + brandOf(l);
  paintStat(D('dStat'), st);
  paintTog(D('dPower'), on, canSwitch(l), `${l.name} on or off`);
  paintFix(D('dFix'), st.ok ? { text: st.text } : st);
  for (const seg of document.querySelectorAll('#vLight .seg')) {
    seg.hidden = !c.rgb;
    for (const b of seg.children) { b.setAttribute('aria-pressed', String(b.dataset.mode === mode)); b.disabled = !ed; }
  }
  D('vLight').classList.toggle('mode-hsi', mode === 'hsi');
  for (const x of document.querySelectorAll('#vLight .m-cct')) x.hidden = mode !== 'cct';
  for (const x of document.querySelectorAll('#vLight .m-hsi')) x.hidden = mode !== 'hsi';
  // Brightness
  D('dBriV').textContent = s.bri + '%';
  paintFader(D('fBri'), s.bri, 0, 100, s.bri + ' percent', !ed);
  for (const b of document.querySelectorAll('#vLight [data-step]')) b.disabled = !ed;
  // White
  const k = clampK(l, s.cct);
  D('dCctV').textContent = k + 'K';
  paintFader(D('fCct'), k, c.cctMin, c.cctMax, k + ' kelvin', !ed);
  const key = `${c.cctMin}-${c.cctMax}`;
  if (D('dCctP').dataset.k !== key) {
    D('dCctP').dataset.k = key;
    D('dCctP').innerHTML = CCT_PRESETS.filter((x) => x >= c.cctMin && x <= c.cctMax).map((x) => `<button class="preset" data-cct="${x}" aria-label="${x} kelvin">${x}</button>`).join('');
  }
  for (const b of D('dCctP').children) { b.setAttribute('aria-pressed', String(+b.dataset.cct === k)); b.disabled = !ed; }
  D('tintSec').hidden = !c.gm;
  const t = tintOf(s);
  D('dTintV').textContent = tintText(t);
  paintFader(D('fTint'), t, -10, 10, tintText(t), !ed);
  D('tintG').disabled = D('tintM').disabled = !ed;
  // Colour
  D('dHueV').textContent = s.hue + '°';
  D('dHueSw').style.background = swatchOf({ ...s, mode: 'hsi' });
  paintFader(D('fHue'), s.hue, 0, 360, s.hue + ' degrees', !ed);
  D('dSatV').textContent = s.sat + '%';
  D('fSat').style.setProperty('--pure', `hsl(${s.hue} 100% 50%)`);
  paintFader(D('fSat'), s.sat, 0, 100, s.sat + ' percent', !ed);
  for (const b of D('dColP').children) { b.setAttribute('aria-pressed', String(+b.dataset.hue === s.hue && s.sat === 100)); b.disabled = !ed; }
}
// Tint in the design's steps: G10 … 0 … M10. Internally gm runs −50 (magenta) to +50 (green).
const tintOf = (s) => -Math.round((s.gm || 0) / 5);
const tintText = (t) => (t === 0 ? '0' : t < 0 ? 'G' + -t : 'M' + t);

// Controls for the selected light. A touched brightness forgets the master's scaling for that light.
const edit = (patch) => { const l = selected; if (!l || !l.editable || l.needsPick) return; if ('bri' in patch) delete l.trim; l.set(l.state.on ? patch : { ...patch, on: true }); };
const drag = { start: () => selected && (selected.dragging = true), end: () => { if (selected) { selected.dragging = false; render(selected); } } };
fader(D('fBri'), { ...drag, min: () => 0, max: () => 100, step: 1, get: () => selected?.state.bri ?? 0, set: (v) => edit({ bri: v }) });
fader(D('fCct'), { ...drag, min: () => selected?.caps.cctMin ?? 2700, max: () => selected?.caps.cctMax ?? 6500, step: 100, get: () => clampK(selected, selected.state.cct), set: (v) => edit({ cct: v, mode: 'cct' }) });
fader(D('fTint'), { ...drag, min: () => -10, max: () => 10, step: 1, get: () => tintOf(selected.state), set: (v) => edit({ gm: -v * 5, mode: 'cct' }) });
fader(D('fHue'), { ...drag, min: () => 0, max: () => 360, step: 1, get: () => selected?.state.hue ?? 0, set: (v) => edit({ hue: v, mode: 'hsi' }) });
fader(D('fSat'), { ...drag, min: () => 0, max: () => 100, step: 1, get: () => selected?.state.sat ?? 0, set: (v) => edit({ sat: v, mode: 'hsi' }) });
for (const b of document.querySelectorAll('#vLight [data-step]')) b.onclick = () => selected && edit({ bri: clamp(selected.state.bri + +b.dataset.step, 0, 100) });
D('tintG').onclick = () => selected && edit({ gm: -clamp(tintOf(selected.state) - 1, -10, 10) * 5, mode: 'cct' });
D('tintM').onclick = () => selected && edit({ gm: -clamp(tintOf(selected.state) + 1, -10, 10) * 5, mode: 'cct' });
for (const seg of document.querySelectorAll('#vLight .seg')) for (const b of seg.children) b.onclick = () => edit({ mode: b.dataset.mode });
D('dPower').onclick = () => { const l = selected; if (l && canSwitch(l)) l.set({ on: !l.state.on }); };
D('dCctP').onclick = (e) => { const b = e.target.closest('button'); if (b) edit({ cct: +b.dataset.cct, mode: 'cct' }); };
D('dColP').innerHTML = COLOUR_PRESETS.map(([n, h]) => `<button data-hue="${h}"><i style="background:hsl(${h} 100% 50%)" aria-hidden="true"></i>${n}</button>`).join('');
D('dColP').onclick = (e) => { const b = e.target.closest('button'); if (b) edit({ hue: +b.dataset.hue, sat: 100, mode: 'hsi' }); };

// ---------- settings for one light (inline, no pop-ups) ----------
function paintIdentity(l) {
  const m = metaOf(l);
  D('sRoles').innerHTML = ''; D('sTags').innerHTML = '';
  for (const r of ['', ...ROLES]) {
    const b = document.createElement('button'); b.textContent = r || 'NONE'; b.setAttribute('aria-pressed', String((m.role || '') === r));
    b.onclick = () => { setMeta(l, { role: r }); paintIdentity(l); }; D('sRoles').append(b);
  }
  TAGS.forEach((c, i) => {
    const b = document.createElement('button'); b.style.setProperty('--c', c); b.setAttribute('aria-label', 'Tag colour ' + (i + 1)); b.setAttribute('aria-pressed', String(m.tag === c));
    b.onclick = () => { setMeta(l, { tag: c }); paintIdentity(l); }; D('sTags').append(b);
  });
}
D('sFlash').onclick = async () => { const l = selected; if (!l || !l.editable) return; D('sFlash').disabled = true; D('sFlash').textContent = 'Flashing…'; await flashLight(l); D('sFlash').disabled = false; D('sFlash').textContent = 'Flash this light to find it'; };
const neewerLike = (l) => l instanceof BleNeewerLight || (l instanceof HubLight && l.cfg);
function fillSettingsStatus() {
  const l = selected; if (!l) return;
  const st = stateOf(l);
  D('sMeta').textContent = l.name;
  D('sBrand').textContent = brandOf(l);
  paintStat(D('sStat'), st);
  D('sBtRow').hidden = !(isDirect(l) || l instanceof HubLight);
  D('sBt').textContent = isDirect(l) ? (l.device.name || '(no name)') : l instanceof HubLight ? `via ${l.hub.name}${l.mac ? ' · ' + l.mac : ''}` : '';
  D('sBtRow').firstElementChild.textContent = l instanceof HubLight ? 'Connected' : 'Bluetooth name';
}
function fillSettings() {
  const l = selected; if (!l) return;
  paintIdentity(l);
  D('sName').value = l.name; D('sSave').textContent = 'Save name';
  D('sForgetIdle').hidden = false; D('sForgetAsk').hidden = true;
  fillSettingsStatus();
  const nl = neewerLike(l);
  D('sNeewer').hidden = !nl; D('findBox').hidden = true;
  if (!nl) return;
  const cfg = l.cfg || {};
  D('fProfile').value = cfg.profile || 'classic'; D('fMac').value = cfg.mac || l.mac || '';
  D('fMin').value = cfg.cctMin; D('fMax').value = cfg.cctMax; D('fRgb').checked = !!cfg.rgb; D('fGm').checked = !!cfg.gm;
  D('fMac').closest('.field').hidden = l instanceof HubLight; // the hub reads the MAC itself
  D('fModel').innerHTML = [...MODEL_PRESETS.map((m) => m.model), 'Other'].map((m) => `<option>${m}</option>`).join('');
  D('fModel').value = MODEL_PRESETS.some((m) => m.model === cfg.model) ? cfg.model : 'Other';
}
function persist(l) {
  if (l instanceof BleNeewerLight) saveBle();
  else if (l instanceof SmallRigLight) saveSr();
  else if (l.needsPick) { const m = l.needsPick === 'sr' ? srSaved : bleSaved; if (m[l.devId]) { m[l.devId].name = l.name; store.set(l.needsPick === 'sr' ? 'sl.sr' : 'sl.ble', m); } }
}
D('fModel').onchange = () => {
  const m = MODEL_PRESETS.find((x) => x.model === D('fModel').value); if (!m) return;
  D('fProfile').value = m.profile; D('fMin').value = m.cctMin; D('fMax').value = m.cctMax; D('fRgb').checked = m.rgb; D('fGm').checked = m.gm;
};
D('sName').oninput = () => (D('sSave').textContent = 'Save name');
D('sName').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); D('sSave').click(); D('sName').blur(); } };
D('sSave').onclick = () => {
  const l = selected, n = D('sName').value.trim(); if (!l || !n) return;
  l.name = n; persist(l);
  if (l instanceof HubLight) l.hub.send({ t: 'config', id: l.remoteId, name: n });
  D('sSave').textContent = 'Saved'; render(l); fillSettingsStatus();
};
D('sAdvSave').onclick = () => {
  const l = selected; if (!l || !neewerLike(l)) return;
  const cfg = l.cfg || {};
  const next = {
    ...cfg, model: D('fModel').value === 'Other' ? (cfg.model || 'Neewer light') : D('fModel').value, profile: D('fProfile').value, mac: D('fMac').value.trim().toUpperCase(),
    cctMin: +D('fMin').value || 3200, cctMax: +D('fMax').value || 5600, rgb: D('fRgb').checked, gm: D('fGm').checked,
  };
  if (l instanceof BleNeewerLight) { l.cfg = next; l.applyCaps(); saveBle(); l.push({ on: l.state.on }); }
  if (l instanceof HubLight) l.hub.send({ t: 'config', id: l.remoteId, cfg: next });
  D('sAdvSave').textContent = 'Saved'; setTimeout(() => (D('sAdvSave').textContent = 'Save'), 2000);
  render(l);
};
D('btnFind').onclick = () => selected && findProtocol(selected, { mac: D('fMac'), profile: D('fProfile') });
D('sForgetBtn').onclick = () => { D('sForgetQ').textContent = `Forget ${selected?.name}?`; D('sForgetIdle').hidden = true; D('sForgetAsk').hidden = false; D('sKeep').focus(); };
D('sKeep').onclick = () => { D('sForgetIdle').hidden = false; D('sForgetAsk').hidden = true; D('sForgetBtn').focus(); };
D('sForgetYes').onclick = () => {
  const l = selected; if (!l) return;
  l.forget(); l.el?.remove(); lights.delete(l.id); selected = null;
  if (!wide.matches && history.state?.v) { const back = history.state.v === 'settings' ? 2 : 1; history.go(-back); }
  setView(wide.matches ? 'light' : 'list'); refreshEmpty();
};
// Try each protocol in turn: blink the light, ask (inline) whether it blinked.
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

// ---------- scenes: every light's settings under a name, back in one tap ----------
// Kept in this browser and, when a hub is connected, on the hub too, so every phone sees them.
let scenes = store.get('sl.scenes', []);
let sceneEdit = false;
const SCENE_KEYS = ['on', 'mode', 'bri', 'cct', 'gm', 'hue', 'sat'];
const pick = (st) => Object.fromEntries(SCENE_KEYS.map((k) => [k, st[k]]));
function saveScenes(fromHub = false) {
  store.set('sl.scenes', scenes);
  if (!fromHub) for (const h of hubs.values()) h.send({ t: 'scenes', scenes });
  renderScenes();
}
function lightsByKey() {
  const m = new Map();
  for (const l of lights.values()) if (!m.has(keyOf(l)) || m.get(keyOf(l)).needsPick) m.set(keyOf(l), l);
  return m;
}
function sceneMatches(sc) {
  const by = lightsByKey();
  const ids = Object.keys(sc.lights).filter((id) => by.has(id) && !by.get(id).needsPick);
  if (!ids.length) return false;
  return ids.every((id) => {
    const a = by.get(id).state, b = sc.lights[id];
    if (a.on !== b.on) return false;
    if (!b.on) return true;
    if (a.bri !== b.bri || a.mode !== b.mode) return false;
    return b.mode === 'hsi' ? a.hue === b.hue && a.sat === b.sat : a.cct === b.cct && (a.gm || 0) === (b.gm || 0);
  });
}
function applyScene(sc) {
  const by = lightsByKey();
  for (const [id, st] of Object.entries(sc.lights)) {
    const l = by.get(id); if (!l || !l.editable || l.needsPick) continue;
    delete l.trim; l.set({ ...st });
  }
  renderScenes();
}
let scenesT;
function renderScenes() {
  clearTimeout(scenesT); scenesT = setTimeout(paintScenes, 30); // many lights render at once: paint once
}
function paintScenes() {
  const box = $('#scenes'); if (!box) return;
  $('#scenesSec').hidden = !lights.size;
  box.innerHTML = '';
  for (const sc of scenes) {
    const b = document.createElement('button'); b.className = 'scene' + (sceneEdit ? ' del' : '');
    b.append(sceneEdit ? `Delete ${sc.name}` : sc.name);
    if (!sceneEdit) {
      b.setAttribute('aria-pressed', String(sceneMatches(sc)));
      const dots = document.createElement('span'); dots.className = 'dots'; dots.setAttribute('aria-hidden', 'true');
      for (const st of Object.values(sc.lights).filter((x) => x.on).slice(0, 4)) { const i = document.createElement('i'); i.style.background = swatchOf(st); dots.append(i); }
      b.append(dots);
    }
    b.onclick = () => {
      if (!sceneEdit) return applyScene(sc);
      scenes = scenes.filter((x) => x !== sc); saveScenes();
      notice(`Deleted “${sc.name}”.`, false, { label: 'Undo', run: () => { scenes.push(sc); saveScenes(); } });
    };
    box.append(b);
  }
  if (!sceneEdit) {
    const add = document.createElement('button'); add.className = 'scene add'; add.textContent = '+ Save scene';
    add.onclick = () => { $('#scSave').hidden = false; $('#scName').value = ''; $('#scName').focus(); };
    box.append(add);
  }
  $('#scEdit').hidden = !scenes.length && !sceneEdit;
  $('#scEdit').textContent = sceneEdit ? 'Done' : 'Edit';
}
$('#scEdit').onclick = () => { sceneEdit = !sceneEdit; paintScenes(); };
$('#scCancel').onclick = () => ($('#scSave').hidden = true);
$('#scName').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#scSaveBtn').click(); } };
$('#scSaveBtn').onclick = () => {
  const name = $('#scName').value.trim(); if (!name) return $('#scName').focus();
  const sc = { name, lights: {} };
  for (const l of lights.values()) if (l.editable && !l.needsPick) sc.lights[keyOf(l)] = pick(l.state);
  scenes = [...scenes.filter((x) => x.name !== name), sc];
  $('#scSave').hidden = true; saveScenes();
};

// ---------- list chrome: summary, master, banners ----------
const reachable = () => [...lights.values()].filter((l) => l.editable && !l.needsPick && l.status === 'ok');
function refreshEmpty() {
  const n = lights.size, up = reachable().length;
  $('#empty').hidden = n > 0; $('#master').hidden = n === 0;
  document.body.classList.toggle('noLights', !n);
  $('#summary').textContent = n ? `${up} of ${n} connected` : '';
  paintMaster();
  updateRepick();
}
// Master fader scales every light by the same factor, so a lighting balance is kept as it moves.
// Each light remembers its level at 100% (trim); touching a light's own brightness resets that.
let masterV = store.get('sl.master', 100);
function paintMaster() {
  $('#mPct').textContent = masterV + '%';
  paintFader($('#mFader'), masterV, 0, 100, masterV + ' percent');
  const r = reachable();
  paintTog($('#mPower'), r.some((l) => l.state.on), r.length > 0, 'All lights on or off');
}
function setMaster(v) {
  const m0 = masterV; masterV = v; store.set('sl.master', v);
  for (const l of lights.values()) {
    if (!l.editable || l.needsPick) continue;
    if (l.trim == null) l.trim = m0 > 0 ? (l.state.bri * 100) / m0 : l.state.bri;
    const bri = clamp(Math.round((l.trim * v) / 100), 0, 100);
    if (bri !== l.state.bri) l.set({ bri });
  }
  paintMaster();
}
fader($('#mFader'), { min: () => 0, max: () => 100, step: 1, get: () => masterV, set: setMaster });
$('#mPower').onclick = () => { const r = reachable(), on = !r.some((l) => l.state.on); for (const l of r) l.set({ on }); paintMaster(); };

function renderHubs() {
  const bar = $('#hubBar');
  bar.innerHTML = ''; bar.hidden = !hubs.size;
  for (const h of hubs.values()) {
    const b = document.createElement('button');
    b.className = 'btn sm'; b.style.justifyContent = 'flex-start';
    b.innerHTML = `<span class="stat" style="--c:var(--${h.ok ? 'ok' : 'bad'})"><i></i><span>${h.ok ? 'Hub connected' : 'Hub offline'}</span></span>`;
    b.append(' · ' + h.name);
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
  if (view !== 'list' && !wide.matches) { const v = view; setView('list'); if (history.state?.v) history.go(v === 'settings' ? -2 : -1); }
  if (sticky) n.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  clearTimeout(noticeTimer); noticeTimer = setTimeout(() => (n.hidden = true), sticky ? 60000 : 12000);
}
function hideNotice() { clearTimeout(noticeTimer); $('#notice').hidden = true; }
$('#noticeX').onclick = hideNotice;

// Hub settings: where it is, which Wi-Fi it joins (van Wi-Fi, phone hotspot), updates.
function openHubs() {
  const list = $('#hubList'); list.innerHTML = '';
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  for (const h of hubs.values()) {
    const i = h.info || {}, card = el('div', 'card');
    card.style.cssText = 'padding:14px;display:flex;flex-direction:column;gap:12px;margin-bottom:10px';
    const head = el('div'); head.style.cssText = 'display:flex;align-items:center;gap:10px';
    head.innerHTML = `<span class="stat" style="--c:var(--${h.ok ? 'ok' : 'bad'})"><i></i><span>${h.ok ? 'Connected' : 'Offline'}</span></span>`;
    const nm = el('b', null, h.name); nm.style.flex = '1';
    head.append(nm, Object.assign(el('span', 'lede rtt', h.ok && h.rtt != null ? `Link ${h.rtt} ms` : ''), { style: 'white-space:nowrap' }), el('span', 'lede', i.version ? 'v ' + i.version : ''));
    card.append(head);
    const where = i.online
      ? `On “${i.wifi}” at ${i.ip}. On that Wi-Fi, open http://studiolights.local (or http://${i.ip}). It also keeps its own “StudioLights” Wi-Fi (http://192.168.4.1).`
      : i.joining ? `Joining “${i.joining}”… Your phone may drop off StudioLights for a few seconds.`
      : 'Only on its own “StudioLights” Wi-Fi (http://192.168.4.1). Pick a Wi-Fi below to put it on that too.';
    card.append(el('p', 'lede', where));
    if (i.joinFailed) { const f = el('p', 'lede', `Couldn't join “${i.joinFailed}”. Check the password and try again.`); f.style.color = 'var(--bad)'; card.append(f); }
    if (i.online && h.asked === i.wifi) {
      const ok = el('div', 'banner');
      ok.innerHTML = `<div class="t"></div><div class="d"></div>`;
      ok.firstChild.textContent = `Hub is on “${i.wifi}”.`;
      ok.lastChild.textContent = `Now switch your phone to “${i.wifi}” and open http://studiolights.local (or http://${i.ip}). Add that to your Home Screen.`;
      card.append(ok);
    }
    // saved networks
    card.append(el('div', 'eyebrow', 'Saved Wi-Fi (joins the strongest one around)'));
    for (const ssid of i.nets || []) {
      const row = el('div'); row.style.cssText = 'display:flex;align-items:center;gap:10px;min-height:44px';
      const t = el('span', null, ssid + (i.online && i.wifi === ssid ? ' · joined' : '')); t.style.flex = '1';
      const rm = el('button', 'linkish', 'Remove'); rm.onclick = () => h.send({ t: 'wifi', ssid, remove: true });
      row.append(t, rm); card.append(row);
    }
    if (!(i.nets || []).length) card.append(el('p', 'lede', 'None yet.'));
    // nearby networks: tap one, type the password, join
    const find = el('button', 'btn acc', h.wifiList ? 'Look again' : 'Find Wi-Fi networks'); find.disabled = !h.ok;
    find.onclick = () => { h.wifiList = null; h.pick = null; h.send({ t: 'wifiscan' }); find.textContent = 'Looking…'; find.disabled = true; };
    card.append(find);
    for (const n of h.wifiList || []) {
      const bars = n.rssi > -60 ? 'Strong' : n.rssi > -72 ? 'OK' : 'Weak';
      const b = el('button', 'opt'); b.style.minHeight = '60px';
      b.innerHTML = '<span style="flex:1"><span class="t" style="font-size:17px"></span><span class="d"></span></span>';
      b.querySelector('.t').textContent = n.ssid; b.querySelector('.d').textContent = `${bars} signal${n.lock ? '' : ' · open'}${(i.nets || []).includes(n.ssid) ? ' · saved' : ''}`;
      b.onclick = () => { h.pick = n.ssid; openHubs(); };
      card.append(b);
      if (h.pick === n.ssid) {
        const f = el('div'); f.style.cssText = 'display:flex;flex-direction:column;gap:10px';
        f.innerHTML = '<div class="field"><label class="eyebrow">Password</label><input class="small" type="password" autocomplete="off" enterkeyhint="go"></div>';
        const pw = f.querySelector('input'); const go = el('button', 'btn acc', `Join “${n.ssid}”`);
        go.onclick = () => { h.send({ t: 'wifi', ssid: n.ssid, pass: pw.value }); h.asked = n.ssid; h.pick = null; h.wifiList = null; openHubs(); };
        pw.onkeydown = (e) => e.key === 'Enter' && go.click();
        f.append(go); card.append(f); setTimeout(() => pw.focus(), 50);
      }
    }
    const two = el('div', 'two');
    const upd = el('button', 'btn', h.updating ? 'Updating…' : 'Update hub'); upd.disabled = !h.ok || h.updating;
    upd.onclick = () => { h.updating = true; h.send({ t: 'update' }); upd.textContent = 'Updating…'; upd.disabled = true; };
    const scan = el('button', 'btn', 'Look for lights'); scan.disabled = !h.ok;
    scan.onclick = () => { h.send({ t: 'scan' }); $('#dlgHubs').close(); notice('The hub is looking for lights. New ones appear by themselves, SmallRig lights pair by themselves.'); };
    two.append(upd, scan); card.append(two);
    if (i.appass != null) {
      card.append(el('div', 'eyebrow', 'The hub’s own Wi-Fi'));
      card.append(el('p', 'lede', `Name “StudioLights”, ${i.appass ? `password “${i.appass}”` : 'no password'}. Change it below (8+ characters, or blank for none). Phones already joined need to join again with the new one.`));
      const f = el('div'); f.style.cssText = 'display:flex;gap:10px';
      f.innerHTML = '<input class="small" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" style="flex:1" placeholder="Blank = no password">';
      const pw = f.querySelector('input'); pw.value = i.appass;
      const set = el('button', 'btn', 'Save'); set.disabled = !h.ok;
      set.onclick = () => {
        const v = pw.value.trim();
        if (v && v.length < 8) return notice('Wi-Fi passwords need at least 8 characters (that’s a Wi-Fi rule). Try “abcd1234”, or leave it blank for none.', true);
        h.send({ t: 'appass', pass: v });
        notice(`Saved. The hub’s Wi-Fi restarts now. If your phone is on StudioLights, rejoin it ${v ? `with “${v}”` : '(no password)'}.`, true);
      };
      f.append(set); card.append(f);
    }
    card.append(el('div', 'eyebrow', 'Use without the hub'));
    card.append(el('p', 'lede', 'To run these lights straight from Bluefy with the hub off: tap below, then paste into Bluefy’s address bar. Lights, names, colours, scenes and the SmallRig pairing come across. Do it again after adding a light.'));
    const cp = el('button', 'btn', 'Copy setup for Bluefy'); cp.disabled = !h.ok; cp.onclick = () => copySetup(h);
    card.append(cp);
    if (!servedByHub) { const rm = el('button', 'btn danger', 'Remove hub from this app'); rm.onclick = () => { h.close(); openHubs(); }; card.append(rm); }
    list.append(card);
  }
  if (!hubs.size) list.append(el('p', 'lede', 'No hub added.'));
  if (!$('#dlgHubs').open) $('#dlgHubs').showModal();
}

// ---------- same lights without the hub ----------
// The hub's page (http://studiolights.local) and the Bluefy app (https://…github.io) are two
// separate sites to the phone, so neither can read the other's storage. The hub's page packs
// everything into a link; opening it in Bluefy fills that app in. Bluefy also tries to read the
// hub by itself whenever the hub is reachable.
const APP_URL = 'https://vaultmastr.github.io/studio-lights/';
const b64u = (str) => btoa(String.fromCharCode(...new TextEncoder().encode(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
function setupOf(h) {
  const out = { v: 1, lights: [], scenes, mesh: h.exp?.mesh || null };
  for (const l of lights.values()) {
    if (!(l instanceof HubLight) || l.hub !== h || l.kind === 'rc60b') continue;
    const m = metaOf(l);
    out.lights.push({ id: l.remoteId, kind: l.kind, name: l.name, ble: l.bleName || '', mac: l.mac || '', ...(l.cfg ? { cfg: l.cfg } : {}), state: pick(l.state), role: m.role, tag: m.tag });
  }
  return out;
}
function importSetup(b) {
  let added = 0, changed = 0;
  if (b.mesh && mesh().adoptHub(b.mesh)) changed++;
  const used = new Set();
  for (const r of b.lights || []) {
    // The hub knows each light's MAC from Bluetooth; a phone never sees it, and newer Neewers need it.
    if (r.cfg && !r.cfg.mac && r.mac) r.cfg = { ...r.cfg, mac: r.mac.toUpperCase() };
    const sr = r.kind === 'smallrig', bag = sr ? srSaved : bleSaved, pre = sr ? 'sr:' : 'ble:';
    const prevMeta = JSON.stringify(metaStore[r.id] || {});
    metaStore[r.id] = { ...(metaStore[r.id] || {}), ...(r.role != null ? { role: r.role } : {}), ...(r.tag ? { tag: r.tag } : {}) };
    if (JSON.stringify(metaStore[r.id]) !== prevMeta) changed++;
    // Already here? Same hub id first, then the same Bluetooth name (or the one SmallRig).
    let dev = Object.keys(bag).find((k) => bag[k]?.hubId === r.id)
      || Object.keys(bag).find((k) => !bag[k]?.hubId && !used.has(k) && (sr || (r.ble && bag[k]?.bleName === r.ble)));
    const isNew = !dev; dev ||= 'hub-' + r.id; used.add(dev);
    const old = bag[dev] || {};
    bag[dev] = { ...old, name: r.name, bleName: r.ble || old.bleName || '', hubId: r.id, ...(r.cfg ? { cfg: r.cfg } : {}), state: old.state || r.state };
    const live = lights.get(pre + dev);
    if (live) {
      if (live.name !== r.name || live.hubKey !== r.id) changed++;
      live.name = r.name; live.hubKey = r.id; live.saved = bag[dev];
      if (r.cfg && live instanceof BleNeewerLight) { live.cfg = r.cfg; live.applyCaps(); }
      render(live);
    } else if (isNew) { placeholder(dev, bag[dev], sr ? 'sr' : 'ble'); added++; }
  }
  store.set('sl.meta', metaStore); store.set('sl.ble', bleSaved); store.set('sl.sr', srSaved);
  if (Array.isArray(b.scenes) && JSON.stringify(b.scenes) !== JSON.stringify(scenes)) { scenes = b.scenes; store.set('sl.scenes', scenes); changed++; }
  renderScenes(); updateRepick(); refreshEmpty();
  for (const l of lights.values()) render(l);
  return { added, changed };
}
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
  const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  ta.remove(); return ok;
}
async function copySetup(h) {
  if (!h.exp) { h.send({ t: 'export' }); await sleep(800); }
  if (!h.exp) return notice('The hub needs the latest update for this. Tap Update hub first.', true);
  const link = APP_URL + '#setup=' + b64u(JSON.stringify(setupOf(h)));
  if (await copyText(link)) notice('Copied. Now open Bluefy, tap its address bar, paste and go. Your lights, names, colours, scenes and the SmallRig pairing appear there. The link holds your SmallRig keys, so keep it to yourself.', true);
  else prompt('Copy this, then paste it into Bluefy’s address bar:', link);
}
// Bluefy, on the same Wi-Fi as the hub: try to read the hub directly. Browsers usually block this
// from an https page; when they do, nothing happens and the copied link does the job instead.
function trySilentSync() {
  if (location.protocol !== 'https:' || !navigator.bluetooth) return;
  for (const addr of ['studiolights.local', '192.168.4.1']) {
    let ws; try { ws = new WebSocket(`ws://${addr}/ws`); } catch { continue; }
    const got = { lights: null, scenes: null, exp: null };
    const done = () => {
      if (!got.lights || !got.exp) return;
      try { ws.close(); } catch {}
      const b = { v: 1, mesh: got.exp.mesh, scenes: got.scenes || scenes, lights: got.lights.filter((r) => r.kind !== 'rc60b').map((r) => ({ id: r.id, kind: r.kind, name: r.name, ble: r.bleName || '', mac: r.mac || '', cfg: r.cfg, state: r.state, role: r.role, tag: r.tag })) };
      const res = importSetup(b);
      if (res.added || res.changed) notice(`Synced with the hub: ${b.lights.length} light${b.lights.length === 1 ? '' : 's'}, ${b.scenes.length} scene${b.scenes.length === 1 ? '' : 's'}.`);
    };
    ws.onopen = () => ws.send(JSON.stringify({ t: 'export' }));
    ws.onmessage = (ev) => { try { const m = JSON.parse(ev.data); if (m.t === 'lights') got.lights = m.lights; if (m.t === 'scenes') got.scenes = m.scenes; if (m.t === 'export') got.exp = m; done(); } catch {} };
    ws.onerror = () => {};
    setTimeout(() => { try { ws.close(); } catch {} }, 8000);
  }
}

// ---------- raw BLE explorer ----------
// Full 128-bit strings only: Bluefy rejects the short numeric form Chrome accepts.
const U16 = (n) => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
const COMMON_SERVICES = [
  NEEWER.service, ...[0xffe0, 0xfff0, 0xffd0, 0xffc0, 0xffb0, 0xff00, 0xfee7, 0xae00, 0x1910, 0xfe59, 0x1827, 0x1828].map(U16),
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e', '0000cdd0-0000-1000-8000-00805f9b0131', '0003cdd0-0000-1000-8000-00805f9b0131',
];
let rawDev = null; const rawLines = [];
function rawLog(s) { rawLines.push(`${new Date().toLocaleTimeString()}  ${s}`); const pre = $('#rawLog'); pre.textContent = rawLines.slice(-300).join('\n'); pre.scrollTop = pre.scrollHeight; }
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
// They act like real ones: Connecting first, then connected; Practical stays out of range.
class DemoLight extends Light {
  constructor(id, name, brand, caps, state, away = false) { super(id, name); this.brand = brand; this.caps = caps; Object.assign(this.state, state); this.away = away; this.status = 'ok'; }
  isUp() { return this.status === 'ok'; }
  async connect() {
    if (this.connecting) return;
    this.connecting = true; this.setStatus('wait'); await sleep(1500); this.connecting = false;
    if (this.cancelled) return;
    if (this.away) { this.retrying = true; return this.setStatus('off', ''); }
    this.retrying = false; this.setStatus('ok');
  }
  forget() { lights.delete(this.id); }
}
function startDemo() {
  const w = { rgb: true, gm: true, cctMin: 2700, cctMax: 6500 };
  [
    new DemoLight('demo1', 'Key', 'Neewer', w, { bri: 80, cct: 5600 }),
    new DemoLight('demo2', 'Fill', 'SmallRig', w, { bri: 45, cct: 4300 }),
    new DemoLight('demo3', 'Hair', 'Neewer', w, { bri: 60, cct: 3200 }),
    new DemoLight('demo4', 'Backdrop', 'ESP32 Hub', w, { mode: 'hsi', bri: 70, hue: 215, sat: 100 }),
    new DemoLight('demo5', 'Practical', 'SmallRig', w, { bri: 30, cct: 2700, on: false }, true),
  ].forEach((l, i) => { l.model = ['TL97C', 'RC 60C', 'TL21C', 'TL90C', 'TL90C'][i]; lights.set(l.id, l); if (l.away) { l.status = 'off'; l.retrying = true; } render(l); });
  select([...lights.values()][0]);
  notice('Demo mode: these lights are pretend. Add your real ones with +.');
}
window.SL = { lights, render, setView, openLight }; // for testing in the browser console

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
if (/setup=/.test(location.hash)) {
  try {
    const b = JSON.parse(unb64u(/setup=([A-Za-z0-9_-]+)/.exec(location.hash)[1]));
    setTimeout(() => {
      const res = importSetup(b);
      const nl = (b.lights || []).length, ns = (b.scenes || []).length;
      notice(`Copied from the hub: ${nl} light${nl === 1 ? '' : 's'} and ${ns} scene${ns === 1 ? '' : 's'}.${res.added ? ' Tap each light once to pick it in the Bluetooth list (first time only). Unplug the hub first, or it keeps hold of them.' : ''}`, true);
    }, 300);
  } catch (e) { setTimeout(() => notice('That setup link did not work: ' + e.message, true), 0); }
  history.replaceState(null, '', location.pathname + location.search);
}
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
function openAdd(step = 'choose') {
  $('#addChoose').hidden = step !== 'choose'; $('#addHubStep').hidden = step !== 'hub';
  $('#shareMesh').hidden = !Object.keys(store.get('sl.mesh', {})?.nodes || {}).length;
  if (!dlgAdd.open) dlgAdd.showModal();
}
function openHubDialog() { $('#hubAddr').value = ''; openAdd('hub'); $('#hubAddr').focus(); }
for (const d of document.querySelectorAll('dialog.sheet')) d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
$('#openAdd').onclick = () => openAdd();
$('#addCancel').onclick = () => dlgAdd.close();
$('#addBle').onclick = () => { dlgAdd.close(); addBleLight(); };
$('#addBleAll').onclick = () => { dlgAdd.close(); addBleLight(true); };
$('#addSr').onclick = () => { dlgAdd.close(); addBleLight(false, 'smallrig'); };
$('#addHub').onclick = () => (servedByHub || hubs.size ? (dlgAdd.close(), openHubs()) : openHubDialog());
$('#hubBack').onclick = () => openAdd();
$('#hubGo').onclick = () => { const a = $('#hubAddr').value || '192.168.4.1'; dlgAdd.close(); addHub(a); };
$('#hubAddr').onkeydown = (e) => { if (e.key === 'Enter') $('#hubGo').click(); };
$('#repickBtn').onclick = () => repickNext();
$('#shareMesh').onclick = () => shareMesh();
$('#openRaw').onclick = () => { dlgAdd.close(); $('#dlgRaw').showModal(); };
for (const b of document.querySelectorAll('[data-add]')) b.onclick = () => openAdd();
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
if (location.hash === '#hub') { history.replaceState(null, '', location.pathname); if (servedByHub) setTimeout(openHubs, 300); }
restoreBle().catch((e) => { console.warn('restore', e); blog('restore failed ' + e.message); }).finally(() => setTimeout(trySilentSync, 500));
document.addEventListener('visibilitychange', () => { if (!document.hidden) for (const h of hubs.values()) h.ping(); });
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
