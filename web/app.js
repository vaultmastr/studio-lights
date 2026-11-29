// Studio Lights web app. One page that drives lights two ways:
//   1. Direct: Web Bluetooth from Chrome/Edge (desktop, Android). No extra hardware.
//   2. Hub: WebSocket to an ESP32 hub (holds the BLE links) or an RC60B Wi-Fi node.
import { NEEWER, neewer, guessNeewer, MODEL_PRESETS, PROFILES, toHex, fromHex } from './protocols.js';
import { SMALLRIG, MeshNet, SmallRigLink, lq } from './smallrig.js';

const $ = (sel, el = document) => el.querySelector(sel);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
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
  setStatus(status, error = '') { this.status = status; this.error = error; render(this); }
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
      const server = await this.device.gatt.connect();
      const svc = await server.getPrimaryService(NEEWER.service);
      this.ctl = await svc.getCharacteristic(NEEWER.control);
      this.setStatus('ok');
      this.push({ on: this.state.on, mode: this.state.mode }); // resend full state
    } catch (e) {
      this.ctl = null;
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
      else this.setStatus('ok', e.message);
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
    this.wanted = true; this.link = null; this.setStatus('wait', 'Connecting…');
    const link = new SmallRigLink(this.device, mesh(), (msg) => this.setStatus('wait', msg));
    try {
      await link.connect();
      this.link = link; this.setStatus('ok');
      this.push({ on: this.state.on });
    } catch (e) {
      this.link = null; this.setStatus('off', e.message);
      // Pairing problems need the person, not a retry loop.
      this.fatal = /SmallGoGo|not a SmallRig|refused|control model|check failed/i.test(e.message);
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
      else this.setStatus('ok', e.message);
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
    if (this.isUp()) this.tries = 0;
    else if (this.wanted && !this.fatal) this.retryLater();
  };
  p.retryLater = function () {
    this.tries = (this.tries || 0) + 1;
    const wait = Math.min(20000, 1000 * 2 ** Math.min(this.tries, 5));
    const why = this.error && !/retrying/i.test(this.error) ? ` (${this.error.replace(/^Could not connect: /, '')})` : '';
    this.setStatus('wait', `Light not reachable, retrying by itself${why}`);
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
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return wakeAll();
  clearTimeout(parkTimer); parkTimer = setTimeout(parkAll, 15000);
});

async function addBleLight(showAll = false, kind = 'neewer') {
  notice(showAll ? 'Opening the Bluetooth picker (all devices)…' : 'Opening the Bluetooth picker…');
  if (!navigator.bluetooth) return notice(noBleReason(), true);
  const sr = kind === 'smallrig';
  const optionalServices = [NEEWER.service, SMALLRIG.prov, SMALLRIG.proxy];
  const filters = sr
    ? [{ services: [SMALLRIG.prov] }, { services: [SMALLRIG.proxy] }, ...['SmallRig', 'SMALLRIG', 'Smallrig', 'SR', 'RC', 'RM', 'LQ', 'Leqi'].map((namePrefix) => ({ namePrefix }))]
    : [{ namePrefix: 'NEEWER' }, { namePrefix: 'NW' }, { namePrefix: 'SL' }, { services: [NEEWER.service] }];
  // iPhone Web Bluetooth browsers (Bluefy) often don't match lights by name, so list everything there.
  if (/iPhone|iPad|iPod/.test(navigator.userAgent)) showAll = true;
  let device;
  try {
    device = await pickDevice(showAll ? { acceptAllDevices: true, optionalServices } : { filters, optionalServices });
  } catch (e) {
    // Ask after the fact: awaiting before requestDevice can use up the click that Chrome requires.
    let off = false; try { off = navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability()); } catch {}
    if (off) return notice(BT_OFF, true);
    const msg = sr && /cancel/i.test(e.message)
      ? 'SmallRig not in the list? A SmallRig light hides while a phone is connected to it. Close SmallGoGo and turn Bluetooth off on your phone, then try again. Or show every device and pick it there.'
      : bleErrorText(e);
    return notice(msg, true, /cancel/i.test(e.message) && !showAll
      ? { label: 'Light not in the list? Show every Bluetooth device', run: () => addBleLight(true, kind) } : null);
  }
  try {
    const isSr = sr || /smallrig|^RC[ -]?\d/i.test(device.name || '');
    const id = (isSr ? 'sr:' : 'ble:') + device.id;
    const l = lights.get(id) || (isSr ? new SmallRigLight(device, srSaved[device.id]) : new BleNeewerLight(device, bleSaved[device.id]));
    lights.set(id, l); render(l); isSr ? saveSr() : saveBle(); refreshEmpty(); hideNotice(); l.connect();
  } catch (e) { notice('Could not add that light: ' + e.message, true); }
}

// Some Web Bluetooth browsers (Bluefy on iPhone among them) reject filter shapes Chrome accepts.
// If the picker refuses our filters, open it with every device instead of failing.
async function pickDevice(opts) {
  try { return await navigator.bluetooth.requestDevice(opts); }
  catch (e) {
    if (opts.acceptAllDevices || !(e.name === 'TypeError' || /filter|invalid|not supported|unsupported/i.test(e.message || ''))) throw e;
    console.warn('Picker refused filters, showing all devices', e);
    return navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: opts.optionalServices });
  }
}

const BT_OFF = 'Bluetooth is off or Chrome is not allowed to use it. Turn Bluetooth on, and on a Mac allow Google Chrome in System Settings > Privacy & Security > Bluetooth, then quit and reopen Chrome.';
function bleErrorText(e) {
  const m = e && e.message || String(e);
  if (/cancel/i.test(m)) return 'No light picked. Make sure the light is on, the Neewer and SmallGoGo apps are closed on every phone (a light only takes one connection), then try again.';
  if (/adapter|not available|unavailable|powered/i.test(m)) return BT_OFF;
  if (/globally disabled|not allowed|permission|denied|blocked/i.test(m) || e.name === 'NotAllowedError' || e.name === 'SecurityError')
    return 'Chrome blocked Bluetooth for this page. Click the icon left of the address bar > Site settings > Bluetooth > Allow, and check chrome://settings/content/bluetoothDevices. On a Mac also allow Chrome in System Settings > Privacy & Security > Bluetooth.';
  return `Bluetooth error (${e?.name || 'Error'}): ${m}`;
}

// Brave and some Chrome builds forget Bluetooth permission when the page reloads unless this flag is on.
const isBrave = !!navigator.brave;
const FLAG_URL = `${isBrave ? 'brave' : 'chrome'}://flags/#enable-web-bluetooth-new-permissions-backend`;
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
  const seen = new Set();
  for (const d of devices) {
    if (srSaved[d.id]) { seen.add(d.id); const l = new SmallRigLight(d, srSaved[d.id]); lights.set(l.id, l); render(l); l.connect(); continue; }
    if (!bleSaved[d.id]) continue;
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
  $('#repickMsg').textContent = left.length === 1
    ? `The browser forgot ${left[0].name} when the page reloaded.`
    : `The browser forgot ${left.length} lights when the page reloaded.`;
  $('#repickBtn').textContent = left.length === 1 ? `Reconnect ${left[0].name}` : `Reconnect lights (${left.length} left)`;
  $('#repickFlag').textContent = FLAG_URL;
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
    device = await pickDevice({ filters, optionalServices: [NEEWER.service, SMALLRIG.prov, SMALLRIG.proxy] });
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
const CCT_PRESETS = [2700, 3200, 4300, 5600, 6500];
const COLOUR_PRESETS = [[0, 100, 'Red'], [25, 100, 'Orange'], [45, 90, 'Amber'], [120, 100, 'Green'], [180, 100, 'Cyan'], [225, 100, 'Blue'], [275, 100, 'Purple'], [310, 100, 'Magenta'], [340, 60, 'Pink']];

function render(l) {
  if (!l.el) {
    l.el = $('#tplLight').content.firstElementChild.cloneNode(true);
    bindCard(l);
    $('#lights').append(l.el);
  }
  const el = l.el, s = l.state, c = l.caps;
  $('.name', el).textContent = l.name;
  $('.subt', el).textContent = l.subtitle;
  $('.dot', el).className = 'dot ' + (l.status === 'ok' ? 'ok' : l.status === 'wait' ? 'wait' : '');
  const col = swatchColor(s);
  const glow = $('.glow', el);
  glow.style.background = col;
  glow.style.boxShadow = s.on ? `0 0 ${8 + s.bri * 0.28}px ${2 + s.bri * 0.08}px ${col}` : 'none';
  $('.power', el).checked = !!s.on;
  el.classList.toggle('off', !s.on);
  const mode = c.rgb ? s.mode : 'cct';
  $('.seg', el).hidden = !c.rgb;
  for (const b of el.querySelectorAll('.seg button')) b.classList.toggle('on', b.dataset.mode === mode);
  for (const x of el.querySelectorAll('.m-cct')) x.hidden = mode !== 'cct';
  for (const x of el.querySelectorAll('.m-hsi')) x.hidden = mode !== 'hsi';
  if (!c.gm) $('.m-gm', el).hidden = true;
  const cct = $('input.cct', el); cct.min = c.cctMin; cct.max = c.cctMax;
  const key = `${c.cctMin}-${c.cctMax}`;
  if (el.dataset.chips !== key) {
    el.dataset.chips = key;
    $('.cctChips', el).innerHTML = CCT_PRESETS.filter((k) => k >= c.cctMin && k <= c.cctMax)
      .map((k) => `<button data-cct="${k}" class="num">${k}K</button>`).join('');
  }
  for (const b of el.querySelectorAll('.cctChips button')) b.classList.toggle('on', +b.dataset.cct === s.cct);
  for (const b of el.querySelectorAll('.colChips button')) b.classList.toggle('on', +b.dataset.hue === s.hue && +b.dataset.sat === s.sat);
  if (!l.dragging) {
    $('input.bri', el).value = s.bri; cct.value = s.cct; $('input.gm', el).value = s.gm;
    $('input.hue', el).value = s.hue; $('input.sat', el).value = s.sat;
  }
  $('input.sat', el).style.setProperty('--hc', `hsl(${s.hue} 100% 50%)`);
  $('.briV', el).textContent = s.bri + '%';
  $('.cctV', el).textContent = Math.max(c.cctMin, Math.min(c.cctMax, s.cct)) + 'K';
  $('.gmV', el).textContent = (s.gm > 0 ? '+' : '') + s.gm;
  $('.hueV', el).textContent = s.hue + '°';
  $('.satV', el).textContent = s.sat + '%';
  $('.err', el).textContent = l.error || '';
  $('.reconnectBtn', el).hidden = !(l.needsPick || ((l instanceof BleNeewerLight || l instanceof SmallRigLight) && l.status !== 'ok' && !l.connecting));
  refreshEmpty();
}
function bindCard(l) {
  const el = l.el;
  $('.power', el).onchange = (e) => l.set({ on: e.target.checked });
  for (const b of el.querySelectorAll('.seg button')) b.onclick = () => l.set({ mode: b.dataset.mode });
  for (const key of ['bri', 'cct', 'gm', 'hue', 'sat']) {
    const input = $('input.' + key, el);
    input.addEventListener('pointerdown', () => (l.dragging = true));
    input.addEventListener('pointerup', () => (l.dragging = false));
    input.addEventListener('input', () => {
      const patch = { [key]: +input.value };
      if (key === 'bri' && !l.state.on) patch.on = true;
      l.set(patch);
    });
    input.addEventListener('change', () => (l.dragging = false));
  }
  for (const b of el.querySelectorAll('[data-step]')) b.onclick = () => {
    const [k, d] = b.dataset.step.split(':');
    const lo = k === 'bri' ? 0 : l.caps.cctMin, hi = k === 'bri' ? 100 : l.caps.cctMax;
    l.set({ [k]: Math.max(lo, Math.min(hi, l.state[k] + +d)), ...(k === 'bri' ? { on: true } : {}) });
  };
  $('.colChips', el).innerHTML = COLOUR_PRESETS.map(([h, sat, n]) =>
    `<button class="sw" data-hue="${h}" data-sat="${sat}" title="${n}" aria-label="${n}" style="background:hsl(${h} ${sat}% ${100 - sat / 2}%)"></button>`).join('');
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.cct) l.set({ cct: +b.dataset.cct, mode: 'cct' });
    if (b.dataset.hue) l.set({ hue: +b.dataset.hue, sat: +b.dataset.sat, mode: 'hsi' });
  });
  $('.gear', el).onclick = () => openSettings(l);
  $('.reconnectBtn', el).onclick = () => {
    if (l instanceof BleNeewerLight || l instanceof SmallRigLight) { l.tries = 0; l.fatal = false; return l.connect(); }
    repickNext(); // pick again
  };
}
function refreshEmpty() {
  const n = lights.size;
  $('#empty').hidden = n > 0; $('#master').hidden = n < 2;
  updateRepick();
}
function renderHubs() {
  const bar = $('#hubBar');
  bar.innerHTML = '';
  for (const h of hubs.values()) {
    const b = document.createElement('button');
    b.className = 'pill'; b.style.padding = '4px 10px';
    b.innerHTML = `<span class="dot ${h.ok ? 'ok' : ''}"></span>`; b.append(h.name);
    b.onclick = () => openHubs();
    bar.append(b);
  }
}
let noticeTimer;
function notice(msg, sticky = false, action = null) {
  const n = $('#notice'); n.textContent = msg; n.hidden = false;
  if (action) {
    const b = document.createElement('button'); b.textContent = action.label; b.className = 'noteBtn';
    b.onclick = () => action.run(); n.append(document.createElement('br'), b);
  }
  if (sticky) n.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  clearTimeout(noticeTimer); noticeTimer = setTimeout(() => (n.hidden = true), sticky ? 60000 : 12000);
}
function hideNotice() { clearTimeout(noticeTimer); $('#notice').hidden = true; }

// ---------- settings dialog ----------
function openSettings(l) {
  const dlg = $('#dlgLight'), f = $('#formLight');
  const neewerLike = l instanceof BleNeewerLight || (l instanceof HubLight && l.cfg);
  f.name.value = l.name;
  $('#neewerFields').hidden = !neewerLike;
  const cfg = l.cfg || {};
  $('#dlgInfo').textContent = l instanceof BleNeewerLight ? `Bluetooth name: ${l.device.name || '?'}` : l instanceof HubLight ? `On hub ${l.hub.name}${l.mac ? ' · MAC ' + l.mac : ''}` : '';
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
    if (dlg.returnValue === 'forget') { l.forget(); l.el?.remove(); lights.delete(l.id); refreshEmpty(); return; }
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
function forAll(patch) { for (const l of lights.values()) if (!l.needsPick) l.set(typeof patch === 'function' ? patch(l) : patch); }
$('#allOn').onclick = () => forAll({ on: true });
$('#allOff').onclick = () => forAll({ on: false });
$('#mBri').oninput = (e) => masterBri(+e.target.value);
function masterCct(k) {
  $('#mCct').value = k; $('#mCctV').textContent = k + 'K';
  for (const b of document.querySelectorAll('#mChips button')) b.classList.toggle('on', +b.dataset.k === k);
  forAll((l) => ({ cct: Math.max(l.caps.cctMin, Math.min(l.caps.cctMax, k)), mode: 'cct' }));
}
function masterBri(v) { $('#mBri').value = v; $('#mBriV').textContent = v + '%'; forAll({ bri: v, on: true }); }
$('#mCct').oninput = (e) => masterCct(+e.target.value);
$('#mChips').innerHTML = CCT_PRESETS.map((k) => `<button class="num" data-k="${k}">${k}K</button>`).join('');
$('#mChips').onclick = (e) => { const b = e.target.closest('button'); if (b) masterCct(+b.dataset.k); };
for (const b of document.querySelectorAll('[data-mstep]')) b.onclick = () => {
  const [k, d] = b.dataset.mstep.split(':');
  if (k === 'bri') masterBri(Math.max(0, Math.min(100, +$('#mBri').value + +d)));
  else masterCct(Math.max(2500, Math.min(10000, +$('#mCct').value + +d)));
};

// ---------- raw BLE explorer ----------
const COMMON_SERVICES = [
  NEEWER.service, 0xffe0, 0xfff0, 0xffd0, 0xffc0, 0xffb0, 0xff00, 0xfee7, 0xae00, 0x1910, 0xfe59,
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
    .map((s) => (/^[0-9a-f]{4}$/.test(s) ? parseInt(s, 16) : s));
  try {
    rawDev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [...COMMON_SERVICES, ...extra] });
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
    new DemoLight('demo1', 'TL90C key', 'Demo · TL90C', { rgb: true, gm: true, cctMin: 2500, cctMax: 10000 }, { bri: 70, cct: 5600 }),
    new DemoLight('demo2', 'TL90C fill', 'Demo · TL90C', { rgb: true, gm: true, cctMin: 2500, cctMax: 10000 }, { bri: 35, cct: 5600 }),
    new DemoLight('demo3', 'TL21C hair', 'Demo · TL21C', tl, { mode: 'hsi', bri: 60, hue: 225, sat: 100 }),
    new DemoLight('demo4', 'TL97C practical', 'Demo · TL97C', tl, { bri: 40, cct: 2700 }),
    new DemoLight('demo5', 'RC60B bounce', 'Demo · RC60B via Wi-Fi', { rgb: false, gm: false, cctMin: 2700, cctMax: 6500 }, { bri: 80, cct: 4300 }),
  ].forEach((l) => { lights.set(l.id, l); render(l); });
  notice('Demo mode: these lights are pretend. Add your real ones with + Add light.');
}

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
for (const b of document.querySelectorAll('[data-add]')) b.onclick = () => (b.dataset.add === 'ble' ? addBleLight() : b.dataset.add === 'sr' ? addBleLight(false, 'smallrig') : openHubDialog());
$('#demoBtn').onclick = () => { for (const l of [...lights.values()]) if (l instanceof DemoLight) { l.el.remove(); lights.delete(l.id); } startDemo(); };
if (!navigator.bluetooth) {
  // Buttons stay clickable so a click always explains itself.
  $('#bleWhy').hidden = false; $('#bleWhy').textContent = noBleReason();
}

// Opened from a hub or node? Then that device is our first hub.
const servedByHub = location.protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(location.hostname);
for (const a of store.get('sl.hubs', [])) addHub(a);
if (servedByHub) addHub(location.host);
restoreBle().catch((e) => console.warn('restore', e));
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
