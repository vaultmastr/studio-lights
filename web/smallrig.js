// SmallRig lights from the SmallGoGo app (RC 60C, RM75 and friends).
// They are Bluetooth Mesh nodes (Realtek stack), driven over GATT:
//   1. Provisioning (service 0x1827) hands the light our network key. A light that is
//      still paired to SmallGoGo must be removed there (or factory reset) first.
//   2. Proxy (service 0x1828) carries encrypted mesh messages. We add our app key,
//      bind it to SmallRig's vendor model (0x100003F6) and send "Lq" commands.
// Written from the protocol notes published at github.com/poncho-dlv/klixa-lan-devices
// (devices/smallrig/docs/RM75_SPEC_DEV.md) and the Bluetooth Mesh Profile 1.0.1.
// All crypto uses WebCrypto: AES-CMAC/CCM are built on AES-CBC/AES-CTR, ECDH is P-256.

const S16 = (n) => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
export const SMALLRIG = {
  prov: S16(0x1827), provIn: S16(0x2adb), provOut: S16(0x2adc),
  proxy: S16(0x1828), proxyIn: S16(0x2add), proxyOut: S16(0x2ade),
};
const VENDOR_MODEL = [0xf6, 0x03, 0x00, 0x10]; // 0x100003F6, CID first, little-endian
const PROVISIONER = 0x0001;
const TTL = 5;
const PREFIXES = [[0x24], [0xe4, 0xf6, 0x03]]; // SmallGoGo data opcode, then the 3-byte vendor form

// ---------- bytes ----------
export function cat(...parts) {
  let n = 0; for (const p of parts) n += p.length;
  const o = new Uint8Array(n); let i = 0;
  for (const p of parts) { o.set(p, i); i += p.length; }
  return o;
}
export const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export const unhex = (s) => Uint8Array.from((s.match(/../g) || []).map((h) => parseInt(h, 16)));
const ascii = (s) => new TextEncoder().encode(s);
const be16 = (v) => [(v >> 8) & 0xff, v & 0xff];
const be24 = (v) => [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
const be32 = (v) => [(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const xor = (a, b) => a.map((x, i) => x ^ b[i]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const ZERO16 = new Uint8Array(16);
// Older or iOS Web Bluetooth browsers may only have writeValue.
const writeNoResp = (c, v) => (c.writeValueWithoutResponse ? c.writeValueWithoutResponse(v) : c.writeValue(v));

// ---------- AES primitives on WebCrypto ----------
const keyCache = new Map();
async function cryptoKey(key, alg) {
  const id = alg + hex(key);
  let k = keyCache.get(id);
  if (!k) {
    k = await crypto.subtle.importKey('raw', key, alg, false, ['encrypt']);
    if (keyCache.size > 64) keyCache.clear();
    keyCache.set(id, k);
  }
  return k;
}
// CBC-MAC over whole 16-byte blocks: AES-CBC with a zero IV, last block of the real data.
async function cbcMac(key, data) {
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: ZERO16 }, await cryptoKey(key, 'AES-CBC'), data));
  return out.slice(data.length - 16, data.length);
}
export const aes = (key, block) => cbcMac(key, block);
function shl(b) {
  const o = new Uint8Array(16);
  for (let i = 0; i < 16; i++) o[i] = ((b[i] << 1) | (i < 15 ? b[i + 1] >> 7 : 0)) & 0xff;
  return o;
}
export async function cmac(key, msg) {
  const L = await aes(key, ZERO16);
  const K1 = shl(L); if (L[0] & 0x80) K1[15] ^= 0x87;
  const K2 = shl(K1); if (K1[0] & 0x80) K2[15] ^= 0x87;
  const n = Math.max(1, Math.ceil(msg.length / 16));
  const full = msg.length > 0 && msg.length % 16 === 0;
  const m = new Uint8Array(n * 16); m.set(msg);
  if (!full) m[msg.length] = 0x80;
  const last = xor(m.subarray((n - 1) * 16), full ? K1 : K2);
  m.set(last, (n - 1) * 16);
  return cbcMac(key, m);
}
// AES-CCM with a 13-byte nonce, no associated data, 4 or 8 byte MIC (as used by Mesh).
async function ccmStream(key, nonce, len) {
  const ctr = cat([0x01], nonce, [0, 0]);
  const ks = await crypto.subtle.encrypt({ name: 'AES-CTR', counter: ctr, length: 16 }, await cryptoKey(key, 'AES-CTR'), new Uint8Array(16 + len));
  return new Uint8Array(ks);
}
async function ccmTag(key, nonce, pt, micLen) {
  const b0 = cat([((micLen - 2) / 2) << 3 | 0x01], nonce, be16(pt.length));
  const body = new Uint8Array(Math.ceil(pt.length / 16) * 16); body.set(pt);
  return (await cbcMac(key, cat(b0, body))).slice(0, micLen);
}
export async function ccmEncrypt(key, nonce, pt, micLen) {
  const ks = await ccmStream(key, nonce, pt.length);
  const tag = await ccmTag(key, nonce, pt, micLen);
  return { ct: xor(pt, ks.subarray(16)), mic: xor(tag, ks) };
}
export async function ccmDecrypt(key, nonce, ct, mic, micLen) {
  const ks = await ccmStream(key, nonce, ct.length);
  const pt = xor(ct, ks.subarray(16));
  const tag = xor(await ccmTag(key, nonce, pt, micLen), ks);
  let d = 0; for (let i = 0; i < micLen; i++) d |= tag[i] ^ mic[i];
  if (d) throw new Error('bad MIC');
  return pt;
}

// ---------- Mesh key derivations (Mesh Profile §3.8.2) ----------
export const s1 = (m) => cmac(ZERO16, typeof m === 'string' ? ascii(m) : m);
export const k1 = async (n, salt, p) => cmac(await cmac(salt, n), ascii(p));
export async function k2(n, p) {
  const t = await cmac(await s1('smk2'), n);
  const t1 = await cmac(t, cat(p, [1]));
  const t2 = await cmac(t, cat(t1, p, [2]));
  const t3 = await cmac(t, cat(t2, p, [3]));
  return { nid: t1[15] & 0x7f, enc: t2, priv: t3 };
}
export async function k3(n) { return (await cmac(await cmac(await s1('smk3'), n), cat(ascii('id64'), [1]))).slice(8); }
export async function k4(n) { return (await cmac(await cmac(await s1('smk4'), n), cat(ascii('id6'), [1])))[15] & 0x3f; }

// ---------- Proxy PDU framing ----------
export function proxyPdus(type, data, max = 20) {
  const room = max - 1;
  if (data.length <= room) return [cat([type], data)];
  const out = [];
  for (let i = 0; i < data.length; i += room) {
    const sar = i === 0 ? 1 : i + room >= data.length ? 3 : 2;
    out.push(cat([(sar << 6) | type], data.subarray(i, i + room)));
  }
  return out;
}
function reassembler() {
  let parts = null, ptype = 0;
  return (b) => {
    const sar = b[0] >> 6, type = b[0] & 0x3f, d = b.subarray(1);
    if (sar === 0) return { type, data: d };
    if (sar === 1) { parts = [d]; ptype = type; return null; }
    if (!parts || type !== ptype) return null;
    parts.push(d);
    if (sar === 3) { const data = cat(...parts); parts = null; return { type, data }; }
    return null;
  };
}
function queue() {
  const items = [], waiters = [];
  return {
    push(v) { const w = waiters.shift(); if (w) { clearTimeout(w.t); w.res(v); } else items.push(v); },
    shift(ms) {
      if (items.length) return Promise.resolve(items.shift());
      return new Promise((res, rej) => {
        const w = { res, t: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error('timeout')); }, ms) };
        waiters.push(w);
      });
    },
    clear() { items.length = 0; },
  };
}

// ---------- Lq application commands ----------
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
function lqFrame(op, payload) {
  let x = 0; for (const b of payload) x ^= b;
  return [op, payload.length, x, ...payload];
}
export const lq = {
  cct: (kelvin, bri, gm = 0) => { const k = clamp(kelvin, 0, 0xffff); return lqFrame(0x34, [k >> 8, k & 0xff, clamp(bri, 0, 100), (clamp(gm, -10, 10) + 10) * 5]); },
  hsi: (hue, sat, bri) => { const h = clamp(hue, 0, 360); return lqFrame(0x33, [h >> 8, h & 0xff, clamp(sat, 0, 100), clamp(bri, 0, 100)]); },
  power: (on) => lqFrame(0x42, on ? [0xfe, 0x00] : [0xfc, 0x00]),
  status: () => [0x43],
};

// ---------- Network state (keys, sequence number, paired lights) ----------
// Saved in this browser. Clearing site data forgets the keys, and the lights then need
// a reset before they can be paired again.
export class MeshNet {
  constructor(store) {
    this.store = store;
    const st = store.get('sl.mesh', null);
    this.st = st && st.netKey ? st : { netKey: hex(rand(16)), appKey: hex(rand(16)), iv: 0, seq: 0, next: 2, nodes: {} };
    // Skip ahead after a reload so a sequence number is never reused, even if the last save was lost.
    this.st.seq += 64; this.save();
    this.ready = this.derive();
  }
  async derive() {
    this.netKey = unhex(this.st.netKey); this.appKey = unhex(this.st.appKey);
    Object.assign(this, await k2(this.netKey, new Uint8Array([0])));
    this.aid = await k4(this.appKey);
  }
  save() { this.store.set('sl.mesh', this.st); }
  nextSeq() { const s = this.st.seq++; this.save(); return s; }
  alloc(elems) { const a = this.st.next; this.st.next += Math.max(1, elems); this.save(); return a; }
  node(id) { return this.st.nodes[id] || null; }
  setNode(id, n) { this.st.nodes[id] = n; this.save(); }
  dropNode(id) { delete this.st.nodes[id]; this.save(); }
}

const PAIRED_ELSEWHERE = 'This light is still paired to another app. Open SmallGoGo on your phone, delete this light there (or factory reset the light), then add it here again.';

// One Bluetooth link to one SmallRig light. The light also acts as our mesh proxy.
export class SmallRigLink {
  constructor(device, net, onStep = () => {}) {
    this.device = device; this.net = net; this.onStep = onStep;
    this.inC = null; this.inbox = queue(); this.segs = new Map();
  }
  get node() { return this.net.node(this.device.id); }

  async connect() {
    await this.net.ready;
    let server = await this.device.gatt.connect();
    const hasProv = await server.getPrimaryService(SMALLRIG.prov).then(() => true, () => false);
    if (hasProv) {
      this.onStep('Pairing with the light…');
      await this.provision(server);
      server = await this.reconnectProxy();
    } else if (!this.node) {
      const hasProxy = await server.getPrimaryService(SMALLRIG.proxy).then(() => true, () => false);
      try { this.device.gatt.disconnect(); } catch {}
      throw new Error(hasProxy ? PAIRED_ELSEWHERE : 'This is not a SmallRig mesh light (or it is the wrong device). If it is the SmallRig, open + Add light > BLE explorer, connect to it and send Claude a screenshot.');
    }
    await this.openProxy(server);
    if (!this.node.configured) { this.onStep('Setting up the light…'); await this.configure(); }
    if (this.node.prefix == null) await this.probePrefix();
  }

  async reconnectProxy() {
    // After pairing the light restarts as a mesh proxy; give it a moment and reconnect.
    try { this.device.gatt.disconnect(); } catch {}
    let last;
    for (let i = 0; i < 6; i++) {
      await sleep(1500 + i * 1000);
      try {
        const s = await this.device.gatt.connect();
        await s.getPrimaryService(SMALLRIG.proxy);
        return s;
      } catch (e) { last = e; try { this.device.gatt.disconnect(); } catch {} }
    }
    throw new Error('Paired, but the light did not come back: ' + (last?.message || 'timeout') + '. Turn it off and on, then press Reconnect.');
  }

  async provision(server) {
    const svc = await server.getPrimaryService(SMALLRIG.prov);
    const inC = await svc.getCharacteristic(SMALLRIG.provIn);
    const outC = await svc.getCharacteristic(SMALLRIG.provOut);
    const q = queue(), feed = reassembler();
    outC.addEventListener('characteristicvaluechanged', (e) => {
      const m = feed(new Uint8Array(e.target.value.buffer.slice(0)));
      if (m && m.type === 3) q.push(m.data);
    });
    await outC.startNotifications();
    const send = async (type, params) => { for (const p of proxyPdus(3, cat([type], params))) await writeNoResp(inC, p); };
    const recv = async (type) => {
      const d = await q.shift(15000).catch(() => { throw new Error('The light stopped answering while pairing. Move closer and try again.'); });
      if (d[0] === 0x09) throw new Error(`The light refused pairing (error ${d[1]}). Reset it and try again.`);
      if (d[0] !== type) throw new Error(`Pairing: unexpected reply ${d[0]} (wanted ${type})`);
      return d.subarray(1);
    };
    const invite = new Uint8Array([0x00]);
    await send(0x00, invite);
    const caps = await recv(0x01);
    const elems = Math.max(1, caps[0]);
    const start = new Uint8Array([0, 0, 0, 0, 0]); // FIPS P-256, no OOB public key, no OOB auth
    await send(0x02, start);
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)).subarray(1);
    await send(0x03, pub);
    const devPub = await recv(0x03);
    const devKeyObj = await crypto.subtle.importKey('raw', cat([0x04], devPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: devKeyObj }, kp.privateKey, 256));
    const salt = await s1(cat(invite, caps, start, pub, devPub));
    const confKey = await k1(secret, salt, 'prck');
    const rp = rand(16);
    await send(0x05, await cmac(confKey, cat(rp, ZERO16)));
    const devConf = await recv(0x05);
    await send(0x06, rp);
    const rd = await recv(0x06);
    if (hex(await cmac(confKey, cat(rd, ZERO16))) !== hex(devConf)) throw new Error('Pairing check failed (confirmation mismatch).');
    const psalt = await s1(cat(salt, rp, rd));
    const sessionKey = await k1(secret, psalt, 'prsk');
    const sessionNonce = (await k1(secret, psalt, 'prsn')).slice(3);
    const devKey = await k1(secret, psalt, 'prdk');
    const addr = this.net.alloc(elems);
    const data = cat(this.net.netKey, [0, 0], [0], be32(this.net.st.iv), be16(addr));
    const { ct, mic } = await ccmEncrypt(sessionKey, sessionNonce, data, 8);
    // Remember the light before it gets the keys, so an interrupted pairing is recoverable.
    this.net.setNode(this.device.id, { addr, elems, devKey: hex(devKey), configured: false, prefix: null });
    await send(0x07, cat(ct, mic));
    await recv(0x08);
    try { await outC.stopNotifications(); } catch {}
  }

  async openProxy(server) {
    const svc = await server.getPrimaryService(SMALLRIG.proxy);
    this.inC = await svc.getCharacteristic(SMALLRIG.proxyIn);
    const outC = await svc.getCharacteristic(SMALLRIG.proxyOut);
    const feed = reassembler();
    outC.addEventListener('characteristicvaluechanged', (e) => {
      const m = feed(new Uint8Array(e.target.value.buffer.slice(0)));
      if (m && m.type === 0) this.onNetwork(m.data).catch(() => {});
    });
    await outC.startNotifications();
    // An empty reject list = forward everything to us (the default accept list forwards nothing).
    await this.sendNet({ ctl: 1, ttl: 0, dst: 0x0000, transport: new Uint8Array([0x00, 0x01]), proxy: true });
  }

  async write(bytes) { for (const p of bytes) await writeNoResp(this.inC, p); }

  async sendNet({ ctl, ttl, dst, transport, seq = this.net.nextSeq(), proxy = false }) {
    const n = this.net, iv = n.st.iv;
    const nonce = proxy
      ? cat([0x03, 0x00], be24(seq), be16(PROVISIONER), [0, 0], be32(iv))
      : cat([0x00, (ctl << 7) | ttl], be24(seq), be16(PROVISIONER), [0, 0], be32(iv));
    const { ct, mic } = await ccmEncrypt(n.enc, nonce, cat(be16(dst), transport), ctl ? 8 : 4);
    const enc = cat(ct, mic);
    const pecb = await aes(n.priv, cat([0, 0, 0, 0, 0], be32(iv), enc.subarray(0, 7)));
    const hdr = xor(new Uint8Array([(ctl << 7) | ttl, ...be24(seq), ...be16(PROVISIONER)]), pecb);
    const pdu = cat([((iv & 1) << 7) | n.nid], hdr, enc);
    await this.write(proxyPdus(proxy ? 2 : 0, pdu));
  }

  async sendAccess(dst, access, useDevKey = false) {
    const n = this.net, seq = n.nextSeq();
    const key = useDevKey ? unhex(this.node.devKey) : n.appKey;
    const akf = useDevKey ? 0 : 1, aid = useDevKey ? 0 : n.aid;
    const nonce = cat([useDevKey ? 0x02 : 0x01, 0x00], be24(seq), be16(PROVISIONER), be16(dst), be32(n.st.iv));
    const { ct, mic } = await ccmEncrypt(key, nonce, Uint8Array.from(access), 4);
    const upper = cat(ct, mic);
    if (upper.length <= 15) return this.sendNet({ ctl: 0, ttl: TTL, dst, transport: cat([(akf << 6) | aid], upper), seq });
    const segN = Math.ceil(upper.length / 12) - 1, seqZero = seq & 0x1fff;
    for (let o = 0; o <= segN; o++) {
      const hdr = [0x80 | (akf << 6) | aid, (seqZero >> 6) & 0x7f, ((seqZero & 0x3f) << 2) | (o >> 3), ((o & 7) << 5) | segN];
      await this.sendNet({ ctl: 0, ttl: TTL, dst, transport: cat(hdr, upper.subarray(o * 12, o * 12 + 12)), ...(o === 0 ? { seq } : {}) });
    }
  }

  async onNetwork(pdu) {
    const n = this.net, iv = n.st.iv;
    if ((pdu[0] & 0x7f) !== n.nid || pdu.length < 14) return;
    const enc = pdu.subarray(7);
    const pecb = await aes(n.priv, cat([0, 0, 0, 0, 0], be32(iv), enc.subarray(0, 7)));
    const hdr = xor(pdu.subarray(1, 7), pecb);
    const ctl = hdr[0] >> 7, seq = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3], src = (hdr[4] << 8) | hdr[5];
    const micLen = ctl ? 8 : 4;
    const nonce = cat([0x00, hdr[0]], hdr.subarray(1, 6), [0, 0], be32(iv));
    const plain = await ccmDecrypt(n.enc, nonce, enc.subarray(0, enc.length - micLen), enc.subarray(enc.length - micLen), micLen);
    const dst = (plain[0] << 8) | plain[1], tp = plain.subarray(2);
    if (ctl || dst !== PROVISIONER) return;
    let akf = (tp[0] >> 6) & 1, upper, seqAuth = seq;
    if (tp[0] & 0x80) {
      const seqZero = ((tp[1] & 0x7f) << 6) | (tp[2] >> 2), segO = ((tp[2] & 3) << 3) | (tp[3] >> 5), segN = tp[3] & 0x1f;
      seqAuth = seq - ((seq - seqZero) & 0x1fff);
      const k = `${src}:${seqZero}`;
      const got = this.segs.get(k) || new Map(); got.set(segO, tp.slice(4)); this.segs.set(k, got);
      const ack = [...got.keys()].reduce((a, i) => a | (1 << i), 0) >>> 0;
      this.sendNet({ ctl: 1, ttl: TTL, dst: src, transport: new Uint8Array([0x00, (seqZero >> 6) & 0x7f, (seqZero & 0x3f) << 2, ...be32(ack)]) }).catch(() => {});
      if (got.size !== segN + 1) return;
      this.segs.delete(k);
      upper = cat(...[...Array(segN + 1).keys()].map((i) => got.get(i)));
    } else upper = tp.subarray(1);
    const key = akf ? n.appKey : unhex(this.node?.devKey || '');
    const anonce = cat([akf ? 0x01 : 0x02, 0x00], be24(seqAuth), be16(src), be16(dst), be32(iv));
    const access = await ccmDecrypt(key, anonce, upper.subarray(0, upper.length - 4), upper.subarray(upper.length - 4), 4);
    this.inbox.push({ src, akf, access });
  }

  async request(dst, access, useDevKey, match, tries = 3) {
    for (let i = 0; i < tries; i++) {
      this.inbox.clear();
      await this.sendAccess(dst, access, useDevKey);
      const until = Date.now() + 4000;
      while (Date.now() < until) {
        const m = await this.inbox.shift(until - Date.now()).catch(() => null);
        if (m && m.src >= dst && m.src < dst + 8 && match(m.access)) return m.access;
      }
    }
    throw new Error('The light did not answer during setup. Move closer, turn it off and on, then press Reconnect.');
  }

  async configure() {
    const node = this.node, a = node.addr;
    const ks = await this.request(a, cat([0x00, 0x00, 0x00, 0x00], this.net.appKey), true, (x) => x[0] === 0x80 && x[1] === 0x03);
    if (ks[2] !== 0x00 && ks[2] !== 0x06) throw new Error('The light refused the key (status ' + ks[2] + ').');
    let bound = null;
    for (let e = a; e < a + node.elems && bound == null; e++) {
      const st = await this.request(a, [0x80, 0x3d, ...le16(e), 0x00, 0x00, ...VENDOR_MODEL], true, (x) => x[0] === 0x80 && x[1] === 0x3e);
      if (st[2] === 0x00) bound = e;
    }
    if (bound == null) throw new Error('This light has no SmallRig control model. Tell Claude the light model so it can be added.');
    this.net.setNode(this.device.id, { ...node, elem: bound, configured: true });
  }

  // SmallGoGo sends a one-byte data opcode; some stacks want the 3-byte vendor opcode.
  // Ask the light for its status both ways and keep whichever gets an answer.
  async probePrefix() {
    const node = this.node;
    for (let i = 0; i < PREFIXES.length; i++) {
      this.inbox.clear();
      await this.sendAccess(node.elem, [...PREFIXES[i], ...lq.status()]);
      const m = await this.inbox.shift(1500).catch(() => null);
      if (m && m.akf) { this.net.setNode(this.device.id, { ...node, prefix: i }); return; }
    }
    this.net.setNode(this.device.id, { ...node, prefix: 0, prefixGuess: true });
  }

  async sendLq(frame) {
    const node = this.node;
    await this.sendAccess(node.elem, [...PREFIXES[node.prefix || 0], ...frame]);
  }
  get connected() { return !!this.inC && this.device.gatt.connected; }
}
