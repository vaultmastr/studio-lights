// Studio Lights light service. Everything that talks to lights lives here; the screens (ui.js)
// only see the `svc` interface at the bottom. Three implementations sit behind it:
//   Direct: Web Bluetooth (Bluefy on iPhone, Chrome/Edge elsewhere) to Neewer and SmallRig lights.
//   Hub:    WebSocket to the ESP32 hub, which holds the Bluetooth links.
//   Demo:   pretend lights and a pretend hub, for trying every screen with no hardware.
import { NEEWER, neewer, guessNeewer, MODEL_PRESETS, PROFILES, toHex, fromHex } from './protocols.js';
// Standard Bluetooth Battery Service. Full 128-bit strings: Bluefy rejects the short forms.
const BATTERY = { service: '0000180f-0000-1000-8000-00805f9b34fb', level: '00002a19-0000-1000-8000-00805f9b34fb' };
import { SMALLRIG, MeshNet, SmallRigLink, lq, within, asError } from './smallrig.js';
import { EFFECTS, FxRunner } from './fx.js';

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
    this.status = 'wait'; this.error = ''; this.editable = true;
  }
  get subtitle() { return ''; }
  set(patch) {
    if ('on' in patch && patch.on === this.state.on) { patch = { ...patch }; delete patch.on; } // only send power when it changes
    Object.assign(this.state, patch); this.push(patch); render(this);
  }
  push() {}
  forget() {}
  // Battery level from the standard Bluetooth Battery Service, when the light has one (most don't say).
  async watchBattery(server) {
    try {
      const svc = await within(4000, server.getPrimaryService(BATTERY.service), 'Battery');
      const ch = await within(4000, svc.getCharacteristic(BATTERY.level), 'Battery');
      const put = (dv) => { const b = Math.min(100, dv.getUint8(0)); if (b !== this.bat) { this.bat = b; render(this); } };
      put(await ch.readValue());
      try { ch.addEventListener('characteristicvaluechanged', (e) => put(e.target.value)); await ch.startNotifications(); } catch {}
    } catch { /* not offered: battery shows as not reported */ }
  }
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
      : null);
  }
  try {
    const isSr = sr || /smallrig|^RC[ -]?\d/i.test(device.name || '');
    const id = (isSr ? 'sr:' : 'ble:') + device.id;
    let saved = isSr ? srSaved[device.id] : bleSaved[device.id];
    // Finishing a pairing whose light came back under a new Bluetooth identity: this replaces that card.
    const half = isSr && !lights.has(id) && [...lights.values()].find((x) => x.needsRepick);
    if (half) { saved = { name: half.name, state: half.state }; half.forget(); }
    const l = lights.get(id) || (isSr ? new SmallRigLight(device, saved) : new BleNeewerLight(device, saved));
    lights.set(id, l); render(l); isSr ? saveSr() : saveBle(); hideNotice(); l.tries = 0; l.fatal = false; l.cancelled = false; l.connect();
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
function blog(msg) { btLog.push(`${new Date().toLocaleTimeString()} ${msg}`); if (btLog.length > 60) btLog.shift(); }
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
function updateRepick() { changed(); }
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
  // Keep the light where it was in the list.
  const order = [...lights.entries()], at = order.findIndex(([k]) => k === ph.id);
  const l = isSr ? new SmallRigLight(device, saved) : new BleNeewerLight(device, saved);
  order.splice(at, 1, [l.id, l]); lights.clear(); for (const [k, v] of order) lights.set(k, v);
  render(l);
  isSr ? saveSr() : saveBle(); l.connect();
  updateRepick();
}

function noBleReason() {
  if (!window.isSecureContext) return 'Bluetooth needs a secure page. You opened this from the hub, so lights go through the hub. For direct Bluetooth, open the app from https or http://localhost in Chrome.';
  return 'This browser has no Web Bluetooth. Use Chrome or Edge on a computer or Android, or use the Wi-Fi hub (works on iPhone too).';
}

// ---------- Wi-Fi hub (ESP32 hub or RC60B node) ----------
// What a finger is setting wins over what the hub last reported, until 1.5 s after the last move.
const userHolds = (l) => performance.now() - (l.touched || -1e9) < 1500;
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
    this.ws.onopen = () => { this.ok = true; this.seen = true; this.lostLong = false; this.warned = false; clearTimeout(this.lostT); this.send({ t: 'export' }); this.ping(); changed(); };
    this.ws.onclose = () => {
      if (ws !== this.ws) return; // replaced by a fresh socket already
      this.ok = false; changed();
      // Still unreachable after a few seconds: almost always the phone and hub are on different Wi-Fi.
      clearTimeout(this.lostT);
      // Still unreachable after a few seconds: the banner says which Wi-Fi to switch to.
      this.lostT = setTimeout(() => { if (!this.ok && hubs.get(this.addr) === this) { this.lostLong = true; changed(); } }, 6000);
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
      return;
    }
    if (m.t === 'export') { this.exp = m; return; }
    if (m.t === 'hello') {
      // After an update, only call it done once the hub comes back on a new version.
      if (this.updFrom && m.version) {
        if (m.version !== this.updFrom) { this.upd = 'done'; notice(`Hub updated to ${m.version}.`); if (servedByHub) setTimeout(() => location.reload(), 1500); }
        else { this.upd = null; notice(`The update didn't take. The hub is still on ${m.version}. Tap Update hub again.`, true); }
        this.updFrom = null;
      }
      this.name = m.name || this.addr; this.info = m;
      if (this.moving && m.online && m.wifi === this.moving) this.moving = null;
      if (this.moving && m.joinFailed === this.moving) this.moving = null;
      changed();
    }
    if (m.t === 'scenes' && Array.isArray(m.scenes)) {
      // The hub's list wins, but scenes saved here before the hub had any are handed to it.
      if (!m.scenes.length && scenes.length) this.send({ t: 'scenes', scenes }); else { scenes = m.scenes; saveScenes(true); }
    }
    if (m.t === 'wifilist') { this.scanning = false; this.wifiList = m.nets.sort((a, b) => b.rssi - a.rssi); changed(); }
    if (m.t === 'hello') { const prev = store.get('sl.hubwifi', {}) || {}; store.set('sl.hubwifi', { ...prev, ...(m.online ? { wifi: m.wifi, ip: m.ip } : {}), ...(m.appass != null ? { appass: m.appass } : {}) }); }
    if (m.t === 'update') {
      if (m.pct != null) this.upd = m.pct;
      else if (m.done) { if (/Done/.test(m.msg)) { this.upd = 'restarting'; this.updFrom = this.info?.version || '?'; } else { this.upd = null; notice(m.msg, true); } }
      else if (this.upd == null) this.upd = 0;
      this.updMsg = m.msg || this.updMsg; changed();
    }
    if (m.t === 'lights') {
      this.dial = m.dial || null; // the dial box: { on: linked now, lock: pressing it does nothing }
      const seen = new Set();
      for (const r of m.lights) { seen.add(this.upsert(r).id); }
      for (const id of this.known) if (!seen.has(id)) lights.delete(id);
      if (this.looking && seen.size > this.looking.before) this.looking.found = seen.size - this.looking.before;
      this.known = seen; changed();
    }
    if (m.t === 'state') { const l = lights.get(`hub:${this.addr}:${m.id}`); if (l) this.heard(l, m.state); }
    if (m.t === 'groups' && Array.isArray(m.groups)) { this.groups = { groups: m.groups, active: m.active || '' }; changed(); }
    if (m.t === 'error') notice(`${this.name}: ${m.msg}`);
    if (m.t === 'joined') {
      // A light just found by Look for lights is connected: the hub flashes it so you can see which one.
      const id = `hub:${this.addr}:${m.id}`;
      notice(`${m.name || 'New light'} joined. It’s flashing now.`);
      flashing.add(id); changed(); setTimeout(() => { flashing.delete(id); changed(); }, 2300);
    }
  }
  // What the hub says a light is doing. While someone here is moving it, that waits until they let go.
  heard(l, state) {
    clearTimeout(l.lateT);
    if (userHolds(l)) { l.lateT = setTimeout(() => this.heard(l, state), 300); return; }
    Object.assign(l.state, state); render(l);
  }
  upsert(r) {
    const id = `hub:${this.addr}:${r.id}`;
    let l = lights.get(id);
    if (!l) { l = new HubLight(id, this, r.id); lights.set(id, l); }
    l.name = r.name; l.kind = r.kind; l.caps = r.caps; l.cfg = r.cfg || null; l.mac = r.mac || ''; l.bleName = r.bleName || ''; l.hubKey = r.id;
    l.rssi = r.connected ? r.rssi || 0 : 0;
    l.bat = r.bat ?? null; l.pw = r.pw || null;
    l.ext = r.connected && r.via ? r.via : ''; // driven by a range extender
    l.hubMeta = { ...(r.role != null ? { role: r.role } : {}), ...(r.tag ? { tag: r.tag } : {}) }; l.model = r.kind === 'smallrig' ? 'RC 60C' : '';
    if (!userHolds(l)) { clearTimeout(l.lateT); Object.assign(l.state, r.state || {}); }
    l.status = r.connected ? 'ok' : 'wait'; l.error = r.connected ? '' : (r.error || 'Hub is connecting…');
    l.progress = r.progress ?? null; l.retrying = !r.connected && /Not reachable/.test(r.error || '');
    l.away = r.connected ? null : r.away ?? null; // true: no answer for a few tries, so it's off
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
  close() { hubs.delete(this.addr); try { this.ws.close(); } catch {} for (const id of this.known) lights.delete(id); saveHubs(); changed(); }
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
  hubs.set(addr, new Hub(addr)); saveHubs(); changed();
}

// ---------- change notifications to the screens ----------
const listeners = new Set();
let changeT = 0;
function changed() { if (changeT) return; changeT = setTimeout(() => { changeT = 0; for (const f of listeners) f(); }, 16); }
let fxQuiet = false; // effect frames don't redraw the screen each time (it catches up a few times a second)
const render = () => { if (!fxQuiet) changed(); };
let current = null; // { msg, sticky, action: { label, run } }
let noticeT;
function notice(msg, sticky = false, action = null) {
  current = { msg, sticky, action, at: Date.now() }; changed();
  clearTimeout(noticeT); noticeT = setTimeout(() => { current = null; changed(); }, sticky ? 60000 : 9000);
}
function hideNotice() { clearTimeout(noticeT); current = null; changed(); }

// ---------- identity, labels ----------
const servedByHub = location.protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(location.hostname);
const isDirect = (l) => l instanceof BleNeewerLight || l instanceof SmallRigLight || (l.needsPick && !(l instanceof DemoLight));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const clampK = (l, k) => clamp(k, l.caps?.cctMin || 2700, l.caps?.cctMax || 6500);
function brandOf(l) {
  if (l.brand) return l.brand;
  if (l instanceof BleNeewerLight || l.needsPick === 'ble') return 'Neewer';
  if (l instanceof SmallRigLight || l.needsPick === 'sr') return 'SmallRig';
  if (l instanceof HubLight) return l.kind === 'rc60b' ? 'SmallRig' : l.kind === 'smallrig' ? 'SmallRig' : 'Neewer';
  return 'Light';
}
const modelOf = (l) => (l.cfg?.model && !/^Neewer light$/.test(l.cfg.model) ? l.cfg.model : l.model || (l.kind === 'rc60b' ? 'RC 60B' : ''));
const TAGS = ['#FF5A5F', '#FF9F1C', '#FFE14D', '#3DDC84', '#2EC4B6', '#4D9BFF', '#B07CFF', '#FF7AC6'];
const ROLES = ['KEY', 'FILL', 'BACK', 'HAIR', 'BG', 'PRAC'];
const metaStore = store.get('sl.meta', {});
const guessRole = (name) => { const n = (name || '').toLowerCase(); return n.includes('key') ? 'KEY' : n.includes('fill') ? 'FILL' : n.includes('hair') ? 'HAIR' : /back(?!drop)|rim/.test(n) ? 'BACK' : /backdrop|background|bg/.test(n) ? 'BG' : /prac|lamp/.test(n) ? 'PRAC' : 'KEY'; };
function metaOf(l) {
  const m = { ...(metaStore[l.id] || {}), ...(metaStore[keyOf(l)] || {}), ...(l.hubMeta || {}) };
  if (!m.tag) {
    // Each new light gets a colour nobody else is using yet.
    const used = new Set([...lights.values()].filter((x) => x !== l).map((x) => ({ ...(metaStore[x.id] || {}), ...(metaStore[keyOf(x)] || {}), ...(x.hubMeta || {}) }).tag));
    m.tag = TAGS.find((t) => !used.has(t)) || TAGS[[...lights.keys()].indexOf(l.id) % TAGS.length] || TAGS[0];
    metaStore[keyOf(l)] = { ...(metaStore[keyOf(l)] || {}), tag: m.tag }; store.set('sl.meta', metaStore);
  }
  if (!m.role) {
    // Name says it ("Key", "Fill"…)? Use that. Otherwise the first role no other light has.
    const used = new Set([...lights.values()].filter((x) => x !== l).map((x) => ({ ...(metaStore[x.id] || {}), ...(metaStore[keyOf(x)] || {}), ...(x.hubMeta || {}) }).role).filter(Boolean));
    const g = guessRole(l.name);
    m.role = g !== 'KEY' || /key/i.test(l.name) ? g : ROLES.find((r) => !used.has(r)) || 'KEY';
    metaStore[keyOf(l)] = { ...(metaStore[keyOf(l)] || {}), role: m.role }; store.set('sl.meta', metaStore);
  }
  return m;
}
function setMeta(l, patch) {
  metaStore[keyOf(l)] = { ...(metaStore[keyOf(l)] || {}), ...patch }; store.set('sl.meta', metaStore);
  if (l instanceof HubLight) { l.hubMeta = { ...(l.hubMeta || {}), ...patch }; l.hub.send({ t: 'config', id: l.remoteId, ...patch }); }
  changed();
}
function persist(l) {
  if (l instanceof BleNeewerLight) saveBle();
  else if (l instanceof SmallRigLight) saveSr();
  else if (l.needsPick) { const m = l.needsPick === 'sr' ? srSaved : bleSaved; if (m[l.devId]) { m[l.devId].name = l.name; store.set(l.needsPick === 'sr' ? 'sl.sr' : 'sl.ble', m); } }
}
// No answer after a few tries. The hub says so itself; a phone counts its own tries.
const isAway = (l) => (l instanceof HubLight ? l.away === true && !(Date.now() - l.askedAt < 8000) : l.retrying && l.tries >= 3 && l.progress == null);
function retryNow(l) {
  if (l instanceof HubLight) { l.askedAt = Date.now(); setTimeout(changed, 8100); } // show it looking for a moment
  l.tries = 0; l.fatal = false; l.pairFails = 0; l.cancelled = false; l.wanted = true; l.connect?.(); }
function cancelConnect(l) {
  l.cancelled = true; l.wanted = false; l.fatal = true; clearTimeout(l.retryT);
  try { l.device?.gatt.disconnect(); } catch {}
  l.progress = null; l.retrying = false; l.setStatus('off', '');
}
// Is the hub known to be holding this light? Only when we can actually see the hub has it.
function heldByHub(l) {
  if (!isDirect(l) || !l.hubKey) return false;
  for (const h of hubs.values()) if (h.ok) { const hl = lights.get(`hub:${h.addr}:${l.hubKey}`); if (hl && hl.status === 'ok') return true; }
  return !!(hubSeen && hubSeen.held.has(l.hubKey) && Date.now() - hubSeen.at < 120000);
}
let hubSeen = null; // what the quiet hub check in Bluefy last saw

// Status for a light: kind (ok, connecting, reconnecting, range, away, held, pick, failed, off, offline),
// a label, one fix (label + what it does) and a sentence for the light screen.
function statusOf(l) {
  const n = l.name, retry = () => retryNow(l);
  if (l.needsPick && l.devId?.startsWith('hub-')) return { k: 'pick', label: 'Pick once', fix: 'Pick it', run: repickNext, why: `Copied from the hub. Tap Pick it and choose ${n} in the Bluetooth list. Only needed the first time. If the hub is on, unplug it first.` };
  if (l.needsPick) return { k: 'pick', label: 'Forgotten', fix: 'Reconnect', run: repickNext, why: `Your browser forgot ${n} when the page reloaded. One tap brings it back.` };
  if (l.needsRepick) return { k: 'pick', label: 'Almost paired', fix: 'Pick again', run: () => addBleLight(false, 'smallrig'), why: l.error };
  if (l.status === 'ok') return { k: heldByHub(l) ? 'held' : 'ok', label: 'Connected' };
  if (heldByHub(l)) return { k: 'held', label: 'Held by hub', fix: 'Use hub', run: () => svc.setCtrl('hub'), why: 'Hub is holding this light – turn the hub off to control it directly.' };
  if (l.status !== 'off' || !(l instanceof HubLight)) {
    if (isAway(l)) return { k: 'away', label: 'Off', fix: 'Try now', quiet: true, run: retry, why: isDirect(l) && l.hubKey ? `No answer from ${n}. It’s off, or the hub is holding it.` : `No answer from ${n}. It’s off or out of range. It comes back by itself when it’s on.` };
    if (l instanceof HubLight && l.retrying && l.away === false) return { k: 'reconnecting', label: 'Reconnecting', fix: 'Retry now', run: retry, why: 'Signal dropped. Trying again automatically.' };
    if (l instanceof HubLight && l.away && l.retrying) return { k: 'connecting', label: 'Looking', fix: null, why: `Looking for ${n}.` };
  }
  if (l.status === 'wait' && /Reconnect/.test(l.error)) return { k: 'reconnecting', label: 'Reconnecting', fix: 'Retry now', run: retry, why: 'Signal dropped. Trying again automatically.' };
  if (l.status === 'wait' && l.progress != null) return { k: 'connecting', label: 'Pairing', fix: isDirect(l) ? 'Cancel' : null, quiet: true, run: () => cancelConnect(l), why: l.error, progress: l.progress };
  if (l.retrying) return { k: 'range', label: 'Out of range', fix: 'Scan again', run: retry, why: isDirect(l) && l.hubKey ? `Can’t reach ${n}. If the hub is on, it’s holding this light – turn the hub off to control it directly.` : `Can’t reach ${n}. Move closer, then scan.` };
  if (l.status === 'wait') return { k: 'connecting', label: 'Connecting', fix: isDirect(l) || l instanceof DemoLight ? 'Cancel' : null, quiet: true, run: () => cancelConnect(l), why: l.error && !/^Connecting/.test(l.error) ? l.error : 'Keep the phone near the light.' };
  if (l.cancelled) return { k: 'off', label: 'Not connected', fix: 'Connect', run: retry, why: 'You stopped connecting to this light.' };
  if (l.fatal && l instanceof SmallRigLight) return { k: 'failed', label: 'Not paired', fix: 'Pair again', run: retry, why: l.error };
  if (l.fatal && l instanceof BleNeewerLight) return { k: 'failed', label: 'Not a Neewer', fix: 'Forget', run: () => svc.forget(l.id), why: l.error };
  if (l.parked) return { k: 'off', label: 'Paused', fix: 'Connect', run: retry, why: 'Let go while the app was in the background, so another device can use it. Comes back when you open the app.' };
  if (l instanceof HubLight) return { k: 'offline', label: 'Hub offline', fix: null, why: 'The hub is not answering. Check the phone is on the hub’s Wi-Fi.' };
  return { k: 'off', label: 'Not connected', fix: 'Try now', run: retry, why: l.error || `Can’t reach ${n}.` };
}
function sigOf(l) {
  if (l.sig) return l.sig;
  if (!l.rssi) return null;
  return l.rssi > -70 ? 3 : l.rssi > -82 ? 2 : 1;
}
const UI_MODE = { cct: 'white', hsi: 'colour' };
function viewOf(l) {
  const s = l.state, m = metaOf(l), st = statusOf(l);
  return {
    id: l.id, key: keyOf(l), name: l.name, role: m.role, tag: m.tag, model: modelOf(l), brand: brandOf(l),
    via: l instanceof HubLight ? 'hub' : l instanceof DemoLight ? (l.via || 'direct') : 'direct',
    ext: l.ext || '', grp: inGroup(l), flashing: flashing.has(l.id), st, sig: st.k === 'ok' ? sigOf(l) : null, bat: l.bat ?? null, pw: l.pw || null,
    on: !!s.on, mode: s.mode === 'hsi' && l.caps.rgb ? 'colour' : 'white', bri: s.bri, cct: clampK(l, s.cct), tint: Math.round((s.gm || 0) / 5), hue: s.hue, sat: s.sat,
    rgb: !!l.caps.rgb, gm: l.caps.gm !== false, cctMin: l.caps.cctMin || 2700, cctMax: l.caps.cctMax || 6500,
    neewer: l instanceof BleNeewerLight || (l instanceof HubLight && !!l.cfg),
    scenes: scenes.filter((sc) => sc.lights[keyOf(l)]?.on).length,
  };
}
// Identify: the light flashes three times and its swatch on screen blinks with it.
// Via the hub, the hub runs the flash itself (steady timing, and it puts the setting back even if the phone sleeps).
const flashing = new Set();
async function flashLight(l) {
  if (flashing.has(l.id)) return;
  flashing.add(l.id); changed();
  try {
    if (l instanceof HubLight) { l.hub.send({ t: 'identify', id: l.remoteId }); await sleep(2300); return; }
    const keep = { ...l.state };
    for (const bri of [100, 3, 100, 3, 100, 3]) { l.set({ on: true, bri }); await sleep(320); }
    l.set(keep);
  } finally { flashing.delete(l.id); changed(); }
}
// Try each Neewer protocol in turn: blink the light, ask whether it blinked.
let finding = null; // { msg, ask: resolve fn | null }
async function findProtocol(l) {
  const base = l.cfg || {}, mac = l.mac || base.mac || '';
  const order = [base.profile || 'classic', ...PROFILES.filter((p) => p !== (base.profile || 'classic'))].filter((p) => !(p === 'infinity' && l instanceof BleNeewerLight && !mac));
  const apply = (profile) => {
    const cfg = { ...base, profile, ...(mac ? { mac: mac.toUpperCase() } : {}) };
    if (l instanceof BleNeewerLight) { l.cfg = cfg; saveBle(); } else if (l.hub) l.hub.send({ t: 'config', id: l.remoteId, cfg });
  };
  for (let i = 0; i < order.length; i++) {
    finding = { msg: `Trying ${i + 1} of ${order.length}… watch the light.` }; changed();
    apply(order[i]);
    for (const bri of [100, 5, 100, 5, 60]) { l.set({ on: true, mode: 'cct', bri }); await sleep(450); }
    const yes = await new Promise((res) => { finding = { msg: 'Did it just blink?', ask: res }; changed(); });
    if (yes) { finding = { msg: 'Found it. Saved.' }; changed(); setTimeout(() => { finding = null; changed(); }, 2500); return; }
  }
  apply(base.profile || 'classic');
  finding = { msg: 'None of them worked. Tell Claude the model and it will look into it.' }; changed();
  setTimeout(() => { finding = null; changed(); }, 8000);
}

// ---------- scenes: every light's settings under a name, back in one tap ----------
// Kept in this browser and, when a hub is connected, on the hub too, so every phone sees them.
// Each light is stored under its stable key, so a scene works through the hub and direct alike.
let scenes = store.get('sl.scenes', []);
let live = store.get('sl.live', null);
const SCENE_KEYS = ['on', 'mode', 'bri', 'cct', 'gm', 'hue', 'sat'];
const pick = (st) => Object.fromEntries(SCENE_KEYS.map((k) => [k, st[k]]));
function setLive(name) { if (live === name) return; live = name; store.set('sl.live', name); changed(); }
function saveScenes(fromHub = false) {
  store.set('sl.scenes', scenes);
  if (!fromHub) for (const h of hubs.values()) h.send({ t: 'scenes', scenes });
  changed();
}
const renderScenes = changed;
function lightsByKey() {
  const m = new Map();
  for (const l of lights.values()) if (!m.has(keyOf(l)) || m.get(keyOf(l)).needsPick) m.set(keyOf(l), l);
  return m;
}
const controllable = (l) => l.editable && !l.needsPick && !l.cancelled;
function snapshot() { const out = {}; for (const l of visible()) if (controllable(l)) out[keyOf(l)] = pick(l.state); return out; }
function applyScene(sc) {
  if (fxRun.running) fxStop(false);
  const by = lightsByKey();
  for (const [id, st] of Object.entries(sc.lights)) {
    const l = by.get(id); if (!l || !controllable(l)) continue;
    delete l.trim; l.set({ ...st });
  }
  setLive(sc.name);
}

// ---------- master: scales every light, keeping the balance ----------
// Each light remembers its level at 100% (trim); touching a light's own brightness resets that.
let masterV = store.get('sl.master', 100);
function setMaster(v) {
  const m0 = masterV; masterV = v; store.set('sl.master', v);
  for (const l of visible()) {
    if (!controllable(l)) continue;
    if (l.trim == null) l.trim = m0 > 0 ? (l.state.bri * 100) / m0 : l.state.bri;
    const bri = clamp(Math.round((l.trim * v) / 100), 0, 100);
    if (bri !== l.state.bri) l.set({ bri });
  }
  setLive(null); changed();
}

// ---------- control mode: Direct (Bluetooth from this phone) or Hub ----------
// On an iPhone these are two different pages: the hub's own page (Safari, no Bluetooth) and the
// GitHub page in Bluefy. So switching moves you to the other one, carrying lights and scenes.
let ctrl = store.get('sl.ctrl', null) || (servedByHub || (!navigator.bluetooth && hubs.size) ? 'hub' : 'direct');
// The GitHub page (https) can never reach the hub, so an old 'hub' choice there means Direct.
if (ctrl === 'hub' && location.protocol === 'https:') ctrl = 'direct';
let switchHelp = null; // why switching needs a step, shown as a banner
// The order of the lights on the Lights screen, by light key (hub id where there is one), so it
// survives a hub restart and travels with the setup link to the GitHub app.
let order = store.get('sl.order', []);
function ordered(arr) {
  const pos = new Map(order.map((k, i) => [k, i]));
  return arr.map((l, i) => [l, pos.has(keyOf(l)) ? pos.get(keyOf(l)) : 1e6 + i]).sort((a, b) => a[1] - b[1]).map((x) => x[0]);
}
function visible() {
  const all = [...lights.values()];
  if (demo) return all.filter((l) => l instanceof DemoLight);
  return all.filter((l) => (ctrl === 'hub' ? l instanceof HubLight : !(l instanceof HubLight)));
}

// ---------- demo: the same screens with pretend lights and a pretend hub ----------
let demo = false;
const demoHub = { name: 'Studio', wifi: 'Studio', ip: '192.168.1.42', rssi: -55, nets: ['Studio', 'Stage B'], found: null, scanning: false, joining: null, upd: null, look: null, version: 'demo', ok: true, appass: 'abcd1234', rtt: 12 };
const DEMO_NETS = { Studio: -50, 'Stage B': -58, 'Stage B Guest': -66, 'Production office': -70, 'iPhone hotspot': -80 };
// ---------- same lights without the hub ----------
// The hub's page (http://studiolights.local) and the Bluefy app (https://…github.io) are two
// separate sites to the phone, so neither can read the other's storage. The hub's page packs
// everything into a link; opening it in Bluefy fills that app in. Bluefy also tries to read the
// hub by itself whenever the hub is reachable.
const APP_URL = 'https://vaultmastr.github.io/studio-lights/';
const b64u = (str) => btoa(String.fromCharCode(...new TextEncoder().encode(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
function setupOf(h) {
  const out = { v: 1, lights: [], scenes, order, mesh: h.exp?.mesh || null };
  for (const l of lights.values()) {
    if (!(l instanceof HubLight) || l.hub !== h || l.kind === 'rc60b') continue;
    const m = metaOf(l);
    out.lights.push({ id: l.remoteId, kind: l.kind, name: l.name, ble: l.bleName || '', mac: l.mac || '', ...(l.cfg ? { cfg: l.cfg } : {}), state: pick(l.state), role: m.role, tag: m.tag });
  }
  return out;
}
function importSetup(b) {
  let added = 0, upd = 0;
  if (Array.isArray(b.order) && b.order.length && JSON.stringify(b.order) !== JSON.stringify(order)) { order = b.order.map(String); store.set('sl.order', order); upd++; }
  if (b.mesh && mesh().adoptHub(b.mesh)) upd++;
  const used = new Set();
  for (const r of b.lights || []) {
    // The hub knows each light's MAC from Bluetooth; a phone never sees it, and newer Neewers need it.
    if (r.cfg && !r.cfg.mac && r.mac) r.cfg = { ...r.cfg, mac: r.mac.toUpperCase() };
    const sr = r.kind === 'smallrig', bag = sr ? srSaved : bleSaved, pre = sr ? 'sr:' : 'ble:';
    const prevMeta = JSON.stringify(metaStore[r.id] || {});
    metaStore[r.id] = { ...(metaStore[r.id] || {}), ...(r.role != null ? { role: r.role } : {}), ...(r.tag ? { tag: r.tag } : {}) };
    if (JSON.stringify(metaStore[r.id]) !== prevMeta) upd++;
    // Already here? Same hub id first, then the same Bluetooth name (or the one SmallRig).
    let dev = Object.keys(bag).find((k) => bag[k]?.hubId === r.id)
      || Object.keys(bag).find((k) => !bag[k]?.hubId && !used.has(k) && (sr || (r.ble && bag[k]?.bleName === r.ble)));
    const isNew = !dev; dev ||= 'hub-' + r.id; used.add(dev);
    const old = bag[dev] || {};
    bag[dev] = { ...old, name: r.name, bleName: r.ble || old.bleName || '', hubId: r.id, ...(r.cfg ? { cfg: r.cfg } : {}), state: old.state || r.state };
    const live = lights.get(pre + dev);
    if (live) {
      if (live.name !== r.name || live.hubKey !== r.id) upd++;
      live.name = r.name; live.hubKey = r.id; live.saved = bag[dev];
      if (r.cfg && live instanceof BleNeewerLight) { live.cfg = r.cfg; live.applyCaps(); }
      render(live);
    } else if (isNew) { placeholder(dev, bag[dev], sr ? 'sr' : 'ble'); added++; }
  }
  store.set('sl.meta', metaStore); store.set('sl.ble', bleSaved); store.set('sl.sr', srSaved);
  if (Array.isArray(b.scenes) && JSON.stringify(b.scenes) !== JSON.stringify(scenes)) { scenes = b.scenes; store.set('sl.scenes', scenes); upd++; }
  changed();
  return { added, changed: upd };
}
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
  const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  ta.remove(); return ok;
}
// The hub's page open in Bluefy (it has Bluetooth): the GitHub app is in the same browser, so go
// straight there with the setup in the link. No copy and paste, and the backup is always current.
const sameBrowserBackup = () => servedByHub && (!!navigator.bluetooth || /bluefy/i.test(navigator.userAgent));
async function copySetup(h) {
  if (!h.exp) { h.send({ t: 'export' }); await sleep(800); }
  if (!h.exp) return notice('The hub needs the latest update for this. Tap Update hub first.', true);
  const link = APP_URL + '#setup=' + b64u(JSON.stringify(setupOf(h)));
  if (sameBrowserBackup()) { location.href = link; return; }
  if (await copyText(link)) notice('Copied. Open Bluefy, tap its address bar, paste and go. Your lights, names, colours, scenes and the SmallRig pairing appear there. The link holds your SmallRig keys, so keep it to yourself.', true);
  else notice('Copy didn’t work here. Long-press this link, copy it, and paste it into Bluefy: ' + link, true);
}
// Bluefy, on the same Wi-Fi as the hub: try to read the hub directly. iPhone (and Chrome) block an
// https page from opening ws:// to the hub, so in practice this does nothing; the hub's page hands
// its setup over instead (Direct button or Back up, see copySetup).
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
    ws.onmessage = (ev) => { try { const m = JSON.parse(ev.data); if (m.t === 'lights') { got.lights = m.lights; hubSeen = { at: Date.now(), held: new Set(m.lights.filter((r) => r.connected).map((r) => r.id)) }; changed(); } if (m.t === 'scenes') got.scenes = m.scenes; if (m.t === 'export') got.exp = m; done(); } catch {} };
    ws.onerror = () => {};
    setTimeout(() => { try { ws.close(); } catch {} }, 8000);
  }
}

// ---------- demo lights ----------
// They act like the prototype: Connecting first, then connected; one stays out of range.
class DemoLight extends Light {
  constructor(id, name, model, brand, state, extra = {}) {
    super(id, name); this.model = model; this.brand = brand; this.caps = { rgb: true, gm: true, cctMin: 2700, cctMax: 6500 };
    Object.assign(this.state, state); Object.assign(this, extra); this.status = extra.status || 'ok';
  }
  isUp() { return this.status === 'ok'; }
  async connect() {
    if (this.connecting) return;
    this.cancelled = false; this.retrying = false; this.connecting = true; this.setStatus('wait'); await sleep(2200); this.connecting = false;
    if (this.cancelled) return;
    this.away = false; this.setStatus('ok');
  }
  forget() { lights.delete(this.id); }
}
function startDemo() {
  demo = true;
  for (const l of [...lights.values()]) if (l instanceof DemoLight) lights.delete(l.id);
  [
    new DemoLight('demo-key', 'NEEWER-TL97C', 'TL97C', 'Neewer', { bri: 80, cct: 5600 }, { sig: 3, bat: 64 }),
    new DemoLight('demo-fill', 'Smallrig 60C Mesh Device', 'RC 60C', 'SmallRig', { bri: 45, cct: 4300 }, { sig: 2, via: 'hub', pw: 'mains' }),
    new DemoLight('demo-hair', 'Hair', 'TL21C', 'Neewer', { bri: 60, cct: 3200 }, { sig: 1, status: 'wait', error: 'Reconnecting…', bat: 18 }),
    new DemoLight('demo-back', 'Backdrop', 'TL90C', 'Neewer', { mode: 'hsi', bri: 70, hue: 215, sat: 85 }, { sig: 3, bat: 9 }),
    new DemoLight('demo-prac', 'Desk lamp', 'TL90C', 'Neewer', { bri: 30, cct: 2700 }, { sig: 1, status: 'off', retrying: true, tries: 3, bat: 31 }),
  ].concat(Array.from({ length: 6 }, (_, k) => new DemoLight(`demo-x${k}`, ['NEEWER-TL97C Left rim light on the long boom arm', 'Smallrig 60C Mesh Device (studio B, back wall)', 'NEEWER-CB60B', 'Smallrig 60C Mesh Device', 'NEEWER-TL21C', 'NEEWER-RGB660 PRO II'][k], ['TL97C', 'RC 60C', 'CB60B', 'RC 60C', 'TL21C', 'RGB660'][k], k % 2 ? 'SmallRig' : 'Neewer', { bri: 20 + k * 12, cct: 3200 + k * 500 }, { sig: 1 + (k % 3), bat: [82, null, 47, 100, 22, null][k] })))
    // ?demo=N shows N lights (1 to 11), for testing one, two, and more than fit.
    .slice(0, Math.max(1, Math.min(11, +new URLSearchParams(location.search).get('demo') || 5)))
    .forEach((l, i) => { lights.set(l.id, l); metaStore[l.id] = { role: ['KEY', 'FILL', 'HAIR', 'BG', 'PRAC', 'KEY', 'FILL', 'BACK', 'HAIR', 'BG', 'PRAC'][i], tag: ['#FFE14D', '#4D9BFF', '#FF7AC6', '#B07CFF', '#3DDC84', '#FF5A5F', '#FF9F1C', '#2EC4B6', '#FFE14D', '#4D9BFF', '#FF7AC6'][i] }; });
  if (new URLSearchParams(location.search).has('long')) lights.get('demo-key').name = 'NEEWER-RGB660 PRO II STUDIO B';
  if (!scenes.length) {
    const snap = (rows) => Object.fromEntries(rows.map(([id, bri, mode, v, sat]) => [id, { on: bri > 0, bri: bri || 50, mode, cct: mode === 'cct' ? v : 5600, hue: mode === 'hsi' ? v : 35, sat: sat ?? 100, gm: 0 }]));
    scenes = [
      { name: 'Interview', lights: snapshot() },
      { name: 'Night', lights: snap([['demo-key', 35, 'cct', 3200], ['demo-fill', 0, 'cct', 4300], ['demo-hair', 20, 'cct', 2700], ['demo-back', 55, 'hsi', 232], ['demo-prac', 60, 'cct', 2700]]) },
      { name: 'Product', lights: snap([['demo-key', 100, 'cct', 5600], ['demo-fill', 90, 'cct', 5600], ['demo-hair', 0, 'cct', 3200], ['demo-back', 40, 'cct', 6500], ['demo-prac', 0, 'cct', 2700]]) },
    ];
    live = 'Interview';
  }
  changed();
}
function stopDemo() { demo = false; for (const l of [...lights.values()]) if (l instanceof DemoLight) lights.delete(l.id); if (scenes.some((s) => Object.keys(s.lights).some((k) => k.startsWith('demo-')))) scenes = store.get('sl.scenes', []); changed(); }

// ---------- the light-service interface the screens use ----------
const theHub = () => [...hubs.values()][0] || null;
const get = (id) => lights.get(id);
const UI2 = (p) => {
  const out = {};
  if ('on' in p) out.on = p.on;
  if ('mode' in p) out.mode = p.mode === 'colour' ? 'hsi' : 'cct';
  for (const k of ['bri', 'cct', 'hue', 'sat']) if (k in p) out[k] = p[k];
  if ('tint' in p) out.gm = p.tint * 5;
  return out;
};
// ---------- effects (FX page) ----------
const fxSaved = store.get('sl.fx', {});
const fx = {
  id: fxSaved.id || 'strobe',
  only: new Set(fxSaved.only || []), // empty = every connected light
  opts: { speed: 50, bri: 80, hue: 0, sat: 100, cct: 5600, useColour: false, ...(fxSaved.opts || {}) },
  keep: null, // each light's state before the effect, put back on Stop
};
const saveFx = () => store.set('sl.fx', { id: fx.id, only: [...fx.only], opts: fx.opts });
let fxPaint = 0, wakeLock = null;
const fxRun = new FxRunner((id, st) => {
  const l = get(id); if (!l || !controllable(l)) return;
  fxQuiet = true; try { l.set(UI2(st)); } finally { fxQuiet = false; }
}, () => { const now = Date.now(); if (now - fxPaint > 250) { fxPaint = now; changed(); } });
const fxTargets = () => visible().filter((l) => controllable(l) && statusOf(l).k === 'ok' && (!fx.only.size || fx.only.has(keyOf(l))));
function fxStart() {
  const ls = fxTargets(); if (!ls.length) { notice('No connected lights for the effect.'); return; }
  if (!fxRun.running) fx.keep = new Map(ls.map((l) => [l.id, pick(l.state)]));
  else {
    for (const l of ls) if (!fx.keep.has(l.id)) fx.keep.set(l.id, pick(l.state));
    for (const [id, st] of [...fx.keep]) if (!ls.some((l) => l.id === id)) { const l = get(id); if (l && controllable(l)) l.set({ ...st }); fx.keep.delete(id); }
  }
  const e = EFFECTS.find((x) => x.id === fx.id) || EFFECTS[0];
  fxRun.start(e, ls.map((l) => ({ id: l.id, rgb: !!l.caps.rgb, cctMin: l.caps.cctMin || 2700, cctMax: l.caps.cctMax || 6500 })), { ...fx.opts });
  setLive(null);
  try { navigator.wakeLock?.request('screen').then((w) => { wakeLock = w; }).catch(() => {}); } catch {}
  changed();
}
function fxStop(restore = true) {
  fxRun.stop();
  if (restore && fx.keep) for (const [id, st] of fx.keep) { const l = get(id); if (l && controllable(l)) l.set({ ...st }); }
  fx.keep = null;
  try { wakeLock?.release(); } catch {} wakeLock = null;
  changed();
}
// A light you change by hand leaves the effect (and keeps what you set).
function fxRelease(id) { if (!fxRun.running) return; fxRun.lights = fxRun.lights.filter((x) => x.id !== id); fx.keep?.delete(id); if (!fxRun.lights.length) fxStop(false); }

// ---------- groups (Group page): several lights controlled as one ----------
// On the hub they're kept by the hub, so every phone and the dial share them, and the hub moves the
// lights (firmware/common/DialProto has the same rules). Direct and the demo keep and move their own.
let ownGroups = store.get('sl.groups', null) || { groups: [], active: '' };
let demoGroups = { groups: [], active: '' };
const onHub = () => !demo && ctrl === 'hub';
const groupStore = () => (demo ? demoGroups : onHub() ? theHub()?.groups || { groups: [], active: '' } : ownGroups);
const activeGroup = () => { const g = groupStore(); return g.groups.find((x) => x.id === g.active) || g.groups[0] || null; };
const inGroup = (l) => !!activeGroup()?.lights.includes(keyOf(l));
const groupLights = () => visible().filter(inGroup);
function saveGroups(groups, active) {
  const g = { groups, active: groups.some((x) => x.id === active) ? active : groups[0]?.id || '' };
  if (demo) demoGroups = g;
  else if (onHub()) { const h = theHub(); if (!h?.ok) return notice('The hub isn’t answering, so the group wasn’t changed.'); h.groups = g; h.send({ t: 'groups', ...g }); }
  else { ownGroups = g; store.set('sl.groups', g); }
  changed();
}
const editGroup = (id, patch) => { const g = groupStore(); saveGroups(g.groups.map((x) => (x.id === id ? { ...x, ...patch } : x)), g.active); };
const levelOf = (ls) => { const on = ls.filter((l) => l.state.on); return Math.max(0, ...(on.length ? on : ls).map((l) => l.state.bri)); };
// Each light's share of the level, taken afresh only when something else has changed a light since.
function moveGroup(ls, v, match) {
  const top = levelOf(ls), as = activeGroup()?.id;
  if (match) for (const l of ls) l.share = 1;
  else if (top && ls.some((l) => l.gset !== l.state.bri || l.gon !== l.state.on || l.gof !== as)) for (const l of ls) l.share = l.state.bri / top;
  for (const l of ls) {
    const s = l.share ?? 1, bri = clamp(Math.max(v >= 1 && s > 0 ? 1 : 0, Math.round(s * v)), 0, 100);
    l.touched = performance.now(); delete l.trim; fxRelease(l.id);
    l.gset = bri; l.gon = l.state.on; l.gof = as;
    if (bri === l.state.bri) continue;
    if (l instanceof HubLight) { l.state.bri = bri; render(l); } else l.set({ bri });
  }
  setLive(null);
}
const wasLit = {}; // group id: which lights it switched off
let glevel = null; // on its way to the hub: at most one every 40 ms, the latest wins
function sendLevel(v) {
  if (glevel) { glevel.v = v; return; }
  theHub()?.send({ t: 'glevel', v }); glevel = { v: null };
  setTimeout(() => { const n = glevel.v; glevel = null; if (n != null) sendLevel(n); }, 40);
}
const svc = {
  onChange(f) { listeners.add(f); },
  get demo() { return demo; },
  startDemo, stopDemo,
  get ble() { return !!navigator.bluetooth; },
  servedByHub, IOS, TAGS, ROLES,
  lights() { return ordered(visible()).map(viewOf); },
  moveLight(id, d) {
    const ks = ordered(visible()).map(keyOf), l = lights.get(id); if (!l) return;
    const i = ks.indexOf(keyOf(l)), j = i + d; if (i < 0 || j < 0 || j >= ks.length) return;
    [ks[i], ks[j]] = [ks[j], ks[i]]; order = ks; store.set('sl.order', order); changed();
  },
  count() { const v = visible(); return { ok: v.filter((l) => statusOf(l).k === 'ok').length, all: v.length }; },
  set(id, patch) {
    const l = get(id); if (!l || !controllable(l)) return;
    l.touched = performance.now();  // the hub's own updates wait while someone is moving this light
    fxRelease(id);
    if ('bri' in patch) delete l.trim;
    l.set(UI2(patch)); setLive(null);
  },
  fix(id) { const l = get(id); const st = l && statusOf(l); if (st?.run) st.run(); changed(); },
  rename(id, name) {
    const l = get(id); name = (name || '').trim(); if (!l || !name) return;
    l.name = name; persist(l); if (l instanceof HubLight) l.hub.send({ t: 'config', id: l.remoteId, name }); changed();
  },
  setRole(id, role) { const l = get(id); if (l) setMeta(l, { role }); },
  setTag(id, tag) { const l = get(id); if (l) setMeta(l, { tag }); },
  // groups: the active one is what the Group page and the dial control
  get groups() { const g = groupStore(), a = activeGroup(); return { list: g.groups, active: a?.id || '', group: a, ready: !onHub() || !!theHub()?.groups }; },
  get groupLevel() { return levelOf(groupLights()); },
  setGroupLevel(v) {
    const ls = groupLights(), match = !!activeGroup()?.match; if (!ls.length) return;
    if (this.dial?.floor && levelOf(ls)) v = Math.max(1, v);
    moveGroup(ls, v, match); if (onHub()) sendLevel(v);
  },
  addGroup() {
    const g = groupStore(), used = new Set(g.groups.map((x) => x.name)); let n = 1; while (used.has('Group ' + n)) n++;
    const x = { id: 'g' + Date.now().toString(36), name: 'Group ' + n, lights: [], match: true };
    saveGroups([...g.groups, x], x.id); return x;
  },
  pickGroup(id) { saveGroups(groupStore().groups, id); },
  renameGroup(id, name) { name = (name || '').trim(); if (name) editGroup(id, { name }); },
  moveGroup(id, d) {
    const g = groupStore(), l = [...g.groups], i = l.findIndex((x) => x.id === id), j = i + d; if (i < 0 || j < 0 || j >= l.length) return;
    [l[i], l[j]] = [l[j], l[i]]; saveGroups(l, g.active);
  },
  deleteGroup(id) { const g = groupStore(); saveGroups(g.groups.filter((x) => x.id !== id), g.active); },
  toggleGroupLight(id) {
    const l = get(id); if (!l) return;
    const g = activeGroup() || this.addGroup(), k = keyOf(l), add = !g.lights.includes(k), before = groupLights();
    editGroup(g.id, { lights: add ? [...g.lights, k] : g.lights.filter((x) => x !== k) });
    if (add && g.match && before.length && !onHub()) l.set({ bri: levelOf(before) }); // the hub fades it there itself
  },
  setGroupMatch(match) {
    const g = activeGroup(); if (!g) return;
    editGroup(g.id, { match }); if (match && !onHub()) this.setGroupLevel(this.groupLevel);
  },
  // Off, and back on to what was on before.
  groupOnOff() {
    const all = groupLights(), up = all.filter((l) => statusOf(l).k === 'ok'), ls = up.length ? up : all, g = activeGroup(); if (!ls.length) return;
    const lit = ls.filter((l) => l.state.on);
    if (lit.length) { wasLit[g.id] = lit.map(keyOf); for (const l of lit) this.set(l.id, { on: false }); return; }
    const back = ls.filter((l) => wasLit[g.id]?.includes(keyOf(l))); for (const l of back.length ? back : ls) this.set(l.id, { on: true });
  },
  // the dial box: how far one click goes, and whether pressing it switches the group
  get dial() { return demo ? { on: true, lock: !!demoHub.dialLock, step: demoHub.dialStep || 1, floor: demoHub.dialFloor !== false, rev: !!demoHub.dialRev } : (ctrl === 'hub' && theHub()?.dial) || null; },
  setDialStep(step) { // % per click of the knob
    if (demo) demoHub.dialStep = step; else { const h = theHub(); if (!h?.dial) return; h.dial.step = step; h.send({ t: 'dialcfg', step }); }
    changed();
  },
  setDialFloor(floor) { // turning down stops at one click instead of 0
    if (demo) demoHub.dialFloor = floor; else { const h = theHub(); if (!h?.dial) return; h.dial.floor = floor; h.send({ t: 'dialcfg', floor }); }
    changed();
  },
  setDialRev(rev) { // clockwise dims
    if (demo) demoHub.dialRev = rev; else { const h = theHub(); if (!h?.dial) return; h.dial.rev = rev; h.send({ t: 'dialcfg', rev }); }
    changed();
  },
  setDialLock(lock) {
    if (demo) demoHub.dialLock = lock; else { const h = theHub(); if (!h?.dial) return; h.dial.lock = lock; h.send({ t: 'dialcfg', lock }); }
    changed();
  },
  async flash(id) { const l = get(id); if (l && controllable(l)) await flashLight(l); },
  forget(id) {
    const l = get(id); if (!l) return;
    const k = keyOf(l);
    l.forget(); lights.delete(l.id);
    let touched = false; for (const sc of scenes) if (sc.lights[k]) { delete sc.lights[k]; touched = true; }
    if (touched && !demo) saveScenes();
    const g = groupStore(); if (g.groups.some((x) => x.lights.includes(k))) saveGroups(g.groups.map((x) => ({ ...x, lights: x.lights.filter((y) => y !== k) })), g.active);
    changed();
  },
  findProtocol(id) { const l = get(id); if (l && !finding) findProtocol(l); },
  get finding() { return finding; },
  answerFind(yes) { finding?.ask?.(yes); },
  // master
  get master() { return masterV; },
  fx: {
    list: EFFECTS.map(({ id, name, hint, colour }) => ({ id, name, hint, colour: !!colour })),
    get id() { return fx.id; }, get opts() { return fx.opts; }, get running() { return fxRun.running; },
    get running_id() { return fxRun.running ? fxRun.fx.id : null; },
    has(key) { return !fx.only.size || fx.only.has(key); },
    pick(id) { fx.id = id; saveFx(); if (fxRun.running) fxStart(); changed(); },
    set(k, v) { fx.opts[k] = v; saveFx(); if (fxRun.running) fxRun.set({ [k]: v }); },
    toggleLight(key) {
      const all = visible().filter((l) => controllable(l) && statusOf(l).k === 'ok').map(keyOf);
      if (!fx.only.size) all.forEach((k) => fx.only.add(k));
      if (fx.only.has(key)) fx.only.delete(key); else fx.only.add(key);
      if (all.every((k) => fx.only.has(k))) fx.only.clear();
      saveFx(); if (fxRun.running) fxStart(); changed();
    },
    start: fxStart, stop: () => fxStop(true),
  },
  setMaster,
  anyOn() { return visible().some((l) => statusOf(l).k === 'ok' && l.state.on); },
  allOnOff() { if (fxRun.running) fxStop(false); const on = !this.anyOn(); for (const l of visible()) if (statusOf(l).k === 'ok') l.set({ on }); setLive(null); },
  // scenes
  scenes() { return scenes.map((s) => ({ name: s.name, lights: s.lights })); },
  get live() { return live; },
  applyScene(i) { if (scenes[i]) applyScene(scenes[i]); },
  saveScene(name) {
    name = (name || '').trim() || `Scene ${scenes.length + 1}`;
    scenes = [...scenes.filter((x) => x.name !== name), { name, lights: snapshot() }];
    setLive(name); if (!demo) saveScenes(); else changed();
  },
  renameScene(i, name) { const s = scenes[i]; name = (name || '').trim(); if (!s || !name) return; if (live === s.name) setLive(name); s.name = name; demo ? changed() : saveScenes(); },
  updateScene(i) { const s = scenes[i]; if (!s) return; s.lights = snapshot(); setLive(s.name); demo ? changed() : saveScenes(); },
  deleteScene(i) { const s = scenes[i]; if (!s) return; if (live === s.name) setLive(null); scenes.splice(i, 1); demo ? changed() : saveScenes(); },
  // add
  add(kind) {
    if (demo) {
      const n = lights.size + 1, l = new DemoLight('demo-' + Date.now(), 'Light ' + n, kind === 'neewer' ? 'TL97C' : 'RC 60C', kind === 'neewer' ? 'Neewer' : 'SmallRig', { bri: 50, cct: 5600 }, { sig: 2 });
      lights.set(l.id, l); metaOf(l); metaStore[l.id] = { ...metaStore[l.id], role: 'BACK' }; l.connect(); return;
    }
    if (ctrl === 'hub' && theHub()) return this.look();
    if (!navigator.bluetooth) return notice(servedByHub ? 'On the hub, lights are found by the hub: tap Hub > Look for lights. To add a light straight to this phone, use Direct (opens in Bluefy).' : 'This browser has no Bluetooth. On iPhone use Bluefy.', true);
    addBleLight(false, kind === 'smallrig' ? 'smallrig' : 'neewer');
  },
  // control mode
  get ctrl() { return ctrl; },
  get switchHelp() { return switchHelp; },
  setCtrl(m) {
    if (demo) { ctrl = m; return changed(); }
    if (m === ctrl && !switchHelp) return;
    // On the hub's page in Bluefy, Direct means the GitHub app: go there carrying the hub's lights,
    // names, scenes and SmallRig keys, so the backup is refreshed every time.
    if (m === 'direct' && sameBrowserBackup() && theHub()?.ok) { copySetup(theHub()); return; }
    if (m === 'direct' && !navigator.bluetooth) {
      switchHelp = { text: 'Direct runs in Bluefy (Safari has no Bluetooth). Copy your setup, then paste it into Bluefy’s address bar.', btn: 'Copy setup', run: () => { const h = theHub(); if (h) copySetup(h); switchHelp = null; changed(); } };
      return changed();
    }
    // An https page can't talk to the hub (the browser blocks ws:// from https), so Hub mode is
    // the hub's own page: open it in this browser. Lights stay paired on both sides.
    if (m === 'hub' && location.protocol === 'https:') {
      // If the page is still here a moment later, the hub didn't open (phone not on the hub's Wi-Fi, or
      // .local not found): say so, and offer the hub's fixed address on its own StudioLights Wi-Fi.
      switchHelp = null; location.href = 'http://studiolights.local/';
      setTimeout(() => {
        if (document.visibilityState !== 'visible') return;
        switchHelp = { text: 'Hub didn’t open. Join the StudioLights Wi-Fi (abcd1234) or the hub’s Wi-Fi, then try again.', btn: 'Open 192.168.4.1', run: () => { switchHelp = null; location.href = 'http://192.168.4.1/'; } };
        changed();
      }, 3000);
      return;
    }
    if (m === 'hub' && !servedByHub) {
      if (!hubs.size) addHub('studiolights.local');
      ctrl = 'hub'; store.set('sl.ctrl', ctrl);
      setTimeout(() => {
        if (ctrl === 'hub' && !theHub()?.ok) {
          switchHelp = { text: 'Can’t reach the hub from here. Hub mode runs in Safari: join the hub’s Wi-Fi, then open studiolights.local (or 192.168.4.1).', btn: 'Back to Direct', run: () => { switchHelp = null; ctrl = 'direct'; store.set('sl.ctrl', ctrl); changed(); } };
          changed();
        }
      }, 4000);
      return changed();
    }
    switchHelp = null; ctrl = m; store.set('sl.ctrl', ctrl); changed();
  },
  dismissHelp() { switchHelp = null; changed(); },
  // notices and banners
  get notice() { return current; },
  hideNotice,
  banners() {
    const out = [];
    const h = theHub();
    if (!demo && ctrl === 'hub' && h && !h.ok && h.seen && h.lostLong) {
      const last = store.get('sl.hubwifi', null) || {};
      out.push({ text: `Phone and hub are on different networks – switch to ${last.wifi || 'StudioLights'}`, btn: 'Check again', run: () => { try { h.ws?.close(); } catch {} h.open?.(); } });
    }
    if (demo && demoHub.phoneOff) out.push({ text: `Phone and hub are on different networks – switch to ${demoHub.wifi}`, btn: 'Check again', run: () => { demoHub.phoneOff = false; changed(); } });
    return out;
  },
  // hub
  hub() {
    if (demo) return { ...demoHub, present: true };
    const h = theHub(); if (!h) return { present: false, servedByHub };
    const i = h.info || {};
    return {
      present: true, ok: h.ok, name: h.name, wifi: i.online ? i.wifi : null, ip: i.online ? i.ip : (servedByHub ? location.hostname : null), apOnly: !i.online,
      rssi: i.rssi || 0, version: i.version, nets: i.nets || [], found: h.wifiList ? h.wifiList.map((n) => n.ssid) : null, foundInfo: h.wifiList || [],
      scanning: !!h.scanning, joining: i.joining || h.moving || null, joinFailed: i.joinFailed || null, upd: h.upd ?? null, updMsg: h.updMsg || '',
      look: h.looking ? (h.looking.done ? (h.looking.found ? `Found ${h.looking.found} new light${h.looking.found > 1 ? 's' : ''}` : 'No new lights') : 'busy') : null,
      appass: i.appass, rtt: h.rtt, canCopy: !!h.exp, sameBrowser: sameBrowserBackup(), exts: i.exts || [],
    };
  },
  findNets() {
    if (demo) { demoHub.scanning = true; changed(); return setTimeout(() => { demoHub.scanning = false; demoHub.found = Object.keys(DEMO_NETS); changed(); }, 1400); }
    const h = theHub(); if (!h) return; h.scanning = true; h.wifiList = null; h.send({ t: 'wifiscan' }); changed();
  },
  netInfo(ssid) {
    if (demo) return { rssi: DEMO_NETS[ssid] ?? -70, lock: ssid !== 'Stage B Guest' };
    const n = theHub()?.wifiList?.find((x) => x.ssid === ssid); return { rssi: n?.rssi ?? (theHub()?.info?.wifi === ssid ? theHub()?.info?.rssi : -75), lock: n ? !!n.lock : true };
  },
  join(ssid, pass) {
    if (demo) { demoHub.joining = ssid; changed(); return setTimeout(() => { demoHub.joining = null; demoHub.wifi = ssid; if (!demoHub.nets.includes(ssid)) demoHub.nets.push(ssid); changed(); }, 1800); }
    const h = theHub(); if (!h) return; h.send({ t: 'wifi', ssid, pass }); h.moving = ssid; changed();
  },
  useSaved(ssid) {
    if (demo) { if (ssid === demoHub.wifi) return; return this.join(ssid, ''); }
    const h = theHub(); if (!h || h.info?.wifi === ssid) return; h.send({ t: 'wifi', ssid, use: true }); h.moving = ssid; changed();
  },
  removeNet(ssid) { if (demo) { demoHub.nets = demoHub.nets.filter((n) => n !== ssid); return changed(); } theHub()?.send({ t: 'wifi', ssid, remove: true }); },
  look() {
    if (demo) { demoHub.look = 'busy'; changed(); return setTimeout(() => { demoHub.look = 'No new lights'; changed(); }, 2000); }
    const h = theHub(); if (!h) return;
    h.looking = { before: h.known.size, found: 0, done: false }; h.send({ t: 'scan' }); changed();
    setTimeout(() => { if (h.looking) { h.looking.done = true; changed(); setTimeout(() => { h.looking = null; changed(); }, 6000); } }, 9000);
  },
  update() {
    if (demo) {
      if (demoHub.upd != null && demoHub.upd !== 'done') return;
      demoHub.upd = 0; const t = setInterval(() => { demoHub.upd += 4; if (demoHub.upd >= 100) { clearInterval(t); demoHub.upd = 'done'; } changed(); }, 160); return changed();
    }
    const h = theHub(); if (!h || (h.upd != null && h.upd !== 'done')) return; h.upd = 0; h.updMsg = 'Starting…'; h.send({ t: 'update' }); changed();
  },
  setApPass(p) {
    p = (p || '').trim();
    if (p && p.length < 8) return notice('Wi-Fi passwords need at least 8 characters (a Wi-Fi rule). Try abcd1234, or leave it blank for none.', true);
    if (demo) { demoHub.appass = p; return changed(); }
    theHub()?.send({ t: 'appass', pass: p });
    notice(`Saved. The hub’s own Wi-Fi restarts now. If your phone is on StudioLights, join it again ${p ? `with ${p}` : '(no password)'}.`, true);
  },
  copySetup() { const h = theHub(); if (h) copySetup(h); },
  log: () => btLog.slice(),
};
window.SL = { svc, lights }; // for testing in the browser console
export { svc };

// ---------- boot ----------
if (/setup=/.test(location.hash)) {
  try {
    const b = JSON.parse(unb64u(/setup=([A-Za-z0-9_-]+)/.exec(location.hash)[1]));
    setTimeout(() => {
      const res = importSetup(b);
      ctrl = 'direct'; store.set('sl.ctrl', ctrl);
      const nl = (b.lights || []).length, ns = (b.scenes || []).length;
      notice(`Copied from the hub: ${nl} light${nl === 1 ? '' : 's'} and ${ns} scene${ns === 1 ? '' : 's'}.${res.added ? ' Tap Pick it on each light once (first time only). Unplug the hub first, or it keeps hold of them.' : ''}`, true);
    }, 300);
  } catch (e) { setTimeout(() => notice('That setup link did not work: ' + e.message, true), 0); }
  history.replaceState(null, '', location.pathname + location.search);
}
if (/mesh=/.test(location.hash)) {
  try {
    mesh().importFrom(location.hash);
    setTimeout(() => notice('Your SmallRig network is now on this device. Tap + then SmallRig and pick the light.', true), 0);
  } catch (e) { setTimeout(() => notice('That SmallRig link did not work: ' + e.message, true), 0); }
  history.replaceState(null, '', location.pathname + location.search);
}
window.addEventListener('unhandledrejection', (ev) => {
  const e = ev.reason; console.error(e);
  notice(`Something went wrong (${e?.name || 'Error'}): ${e?.message || e}. Send Claude a screenshot of this.`, true);
});
window.addEventListener('error', (ev) => notice(`Something went wrong: ${ev.message}. Send Claude a screenshot of this.`, true));

// Opened from a hub? Then that device is our hub.
for (const a of store.get('sl.hubs', [])) if (servedByHub || a !== 'studiolights.local') addHub(a);
if (servedByHub) addHub(location.host);
if (servedByHub) ctrl = 'hub';
blog(`start · Bluetooth API ${navigator.bluetooth ? 'yes' : 'NO'} · ${navigator.userAgent.slice(0, 80)}`);
if (location.hash === '#hub') history.replaceState(null, '', location.pathname);
if (/[?&]demo\b/.test(location.search)) startDemo();
restoreBle().catch((e) => { console.warn('restore', e); blog('restore failed ' + e.message); }).finally(() => setTimeout(trySilentSync, 500));
document.addEventListener('visibilitychange', () => { if (!document.hidden) for (const h of hubs.values()) h.ping(); });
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
