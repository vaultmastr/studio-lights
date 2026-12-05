// Bluetooth Mesh pieces for SmallRig lights (RC 60C and friends). Mirrors web/smallrig.js,
// keep the two in sync. Pure C++ apart from aes128()/randomBytes(), so it can be checked
// on a computer against the web app (see firmware/hub/test/).
#pragma once
#include <stdint.h>
#include <string.h>
#include <string>
#include <vector>
#include <initializer_list>

namespace mesh {
using Bytes = std::vector<uint8_t>;

void aes128(const uint8_t key[16], const uint8_t in[16], uint8_t out[16]);  // AES-128-ECB, one block
void randomBytes(uint8_t *out, size_t n);

inline Bytes cat(std::initializer_list<Bytes> parts) {
  Bytes o; for (auto &p : parts) o.insert(o.end(), p.begin(), p.end()); return o;
}
inline Bytes be16(uint32_t v) { return {(uint8_t)(v >> 8), (uint8_t)v}; }
inline Bytes be24(uint32_t v) { return {(uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v}; }
inline Bytes be32(uint32_t v) { return {(uint8_t)(v >> 24), (uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v}; }
inline Bytes ascii(const char *s) { return Bytes(s, s + strlen(s)); }
inline Bytes sub(const Bytes &b, size_t from, size_t n = SIZE_MAX) {
  if (from > b.size()) from = b.size();
  if (n > b.size() - from) n = b.size() - from;
  return Bytes(b.begin() + from, b.begin() + from + n);
}
inline std::string hex(const Bytes &b) {
  static const char *H = "0123456789abcdef"; std::string s;
  for (uint8_t x : b) { s += H[x >> 4]; s += H[x & 15]; }
  return s;
}
inline Bytes unhex(const std::string &s) {
  Bytes o; auto v = [](char c) { return c <= '9' ? c - '0' : (c | 0x20) - 'a' + 10; };
  for (size_t i = 0; i + 1 < s.size(); i += 2) o.push_back((uint8_t)(v(s[i]) << 4 | v(s[i + 1])));
  return o;
}
inline Bytes aes(const Bytes &key, const Bytes &block) { Bytes o(16); aes128(key.data(), block.data(), o.data()); return o; }

// ---------- AES-CMAC (RFC 4493) ----------
inline Bytes cmac(const Bytes &key, const Bytes &msg) {
  uint8_t L[16], K1[16], K2[16], z[16] = {0};
  aes128(key.data(), z, L);
  auto shl = [](const uint8_t *in, uint8_t *out) {
    for (int i = 0; i < 16; i++) out[i] = (uint8_t)((in[i] << 1) | (i < 15 ? in[i + 1] >> 7 : 0));
  };
  shl(L, K1); if (L[0] & 0x80) K1[15] ^= 0x87;
  shl(K1, K2); if (K1[0] & 0x80) K2[15] ^= 0x87;
  size_t n = msg.empty() ? 1 : (msg.size() + 15) / 16;
  bool full = !msg.empty() && msg.size() % 16 == 0;
  uint8_t x[16] = {0}, blk[16];
  for (size_t b = 0; b < n; b++) {
    for (int i = 0; i < 16; i++) {
      size_t j = b * 16 + i;
      uint8_t m = j < msg.size() ? msg[j] : (j == msg.size() ? 0x80 : 0);
      if (b == n - 1) m ^= full ? K1[i] : K2[i];
      blk[i] = x[i] ^ m;
    }
    aes128(key.data(), blk, x);
  }
  return Bytes(x, x + 16);
}

// ---------- key derivations (Mesh Profile 3.8.2) ----------
inline Bytes s1(const Bytes &m) { return cmac(Bytes(16, 0), m); }
inline Bytes s1(const char *m) { return s1(ascii(m)); }
inline Bytes k1(const Bytes &n, const Bytes &salt, const char *p) { return cmac(cmac(salt, n), ascii(p)); }
struct K2 { uint8_t nid; Bytes enc, priv; };
inline K2 k2(const Bytes &n, const Bytes &p) {
  Bytes t = cmac(s1("smk2"), n);
  Bytes t1 = cmac(t, cat({p, {1}}));
  Bytes t2 = cmac(t, cat({t1, p, {2}}));
  Bytes t3 = cmac(t, cat({t2, p, {3}}));
  return {(uint8_t)(t1[15] & 0x7f), t2, t3};
}
inline Bytes k3(const Bytes &n) { return sub(cmac(cmac(s1("smk3"), n), cat({ascii("id64"), {1}})), 8); }
inline uint8_t k4(const Bytes &n) { return cmac(cmac(s1("smk4"), n), cat({ascii("id6"), {1}}))[15] & 0x3f; }

// ---------- AES-CCM, 13-byte nonce, no associated data ----------
inline Bytes ccmKs(const Bytes &key, const Bytes &nonce, uint16_t i) { return aes(key, cat({{0x01}, nonce, be16(i)})); }
inline Bytes ccmTag(const Bytes &key, const Bytes &nonce, const Bytes &pt, int micLen) {
  Bytes x = aes(key, cat({{(uint8_t)((((micLen - 2) / 2) << 3) | 0x01)}, nonce, be16(pt.size())}));
  for (size_t b = 0; b < pt.size(); b += 16) {
    Bytes blk(16, 0);
    for (size_t i = 0; i < 16 && b + i < pt.size(); i++) blk[i] = pt[b + i];
    for (int i = 0; i < 16; i++) blk[i] ^= x[i];
    x = aes(key, blk);
  }
  x.resize(micLen); return x;
}
inline Bytes ccmCtr(const Bytes &key, const Bytes &nonce, const Bytes &in) {
  Bytes o(in.size());
  for (size_t b = 0; b < in.size(); b += 16) {
    Bytes s = ccmKs(key, nonce, (uint16_t)(b / 16 + 1));
    for (size_t i = 0; i < 16 && b + i < in.size(); i++) o[b + i] = in[b + i] ^ s[i];
  }
  return o;
}
// Returns ciphertext || MIC.
inline Bytes ccmEncrypt(const Bytes &key, const Bytes &nonce, const Bytes &pt, int micLen) {
  Bytes tag = ccmTag(key, nonce, pt, micLen), s0 = ccmKs(key, nonce, 0);
  for (int i = 0; i < micLen; i++) tag[i] ^= s0[i];
  return cat({ccmCtr(key, nonce, pt), tag});
}
inline bool ccmDecrypt(const Bytes &key, const Bytes &nonce, const Bytes &ctMic, int micLen, Bytes &pt) {
  if (ctMic.size() < (size_t)micLen) return false;
  Bytes ct = sub(ctMic, 0, ctMic.size() - micLen), mic = sub(ctMic, ctMic.size() - micLen);
  pt = ccmCtr(key, nonce, ct);
  Bytes tag = ccmTag(key, nonce, pt, micLen), s0 = ccmKs(key, nonce, 0);
  uint8_t d = 0; for (int i = 0; i < micLen; i++) d |= (uint8_t)(tag[i] ^ s0[i] ^ mic[i]);
  return d == 0;
}

// ---------- proxy PDU framing (20-byte writes work at any MTU) ----------
inline std::vector<Bytes> proxyPdus(uint8_t type, const Bytes &data, size_t max = 20) {
  std::vector<Bytes> out; size_t room = max - 1;
  if (data.size() <= room) { out.push_back(cat({{type}, data})); return out; }
  for (size_t i = 0; i < data.size(); i += room) {
    uint8_t sar = i == 0 ? 1 : (i + room >= data.size() ? 3 : 2);
    out.push_back(cat({{(uint8_t)((sar << 6) | type)}, sub(data, i, room)}));
  }
  return out;
}
struct Reasm {
  Bytes parts; int ptype = -1;
  // Feed one notification; returns true and fills type/data when a whole PDU is in.
  bool feed(const Bytes &b, uint8_t &type, Bytes &data) {
    if (b.empty()) return false;
    uint8_t sar = b[0] >> 6, t = b[0] & 0x3f; Bytes d = sub(b, 1);
    if (sar == 0) { type = t; data = d; return true; }
    if (sar == 1) { parts = d; ptype = t; return false; }
    if (ptype != t) return false;
    parts.insert(parts.end(), d.begin(), d.end());
    if (sar == 3) { type = t; data = parts; parts.clear(); ptype = -1; return true; }
    return false;
  }
};

// ---------- SmallRig "Lq" commands ----------
inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }
inline Bytes lqFrame(uint8_t op, const Bytes &p) { uint8_t x = 0; for (auto b : p) x ^= b; return cat({{op, (uint8_t)p.size(), x}, p}); }
inline Bytes lqCct(int kelvin, int bri, int gm10) { int k = clampi(kelvin, 0, 0xffff); return lqFrame(0x34, {(uint8_t)(k >> 8), (uint8_t)k, (uint8_t)clampi(bri, 0, 100), (uint8_t)((clampi(gm10, -10, 10) + 10) * 5)}); }
inline Bytes lqHsi(int hue, int sat, int bri) { int h = clampi(hue, 0, 360); return lqFrame(0x33, {(uint8_t)(h >> 8), (uint8_t)h, (uint8_t)clampi(sat, 0, 100), (uint8_t)clampi(bri, 0, 100)}); }
inline Bytes lqPower(bool on) { return lqFrame(0x42, {(uint8_t)(on ? 0xfe : 0xfc), 0x00}); }
inline Bytes lqStatus() { return {0x43}; }
static const Bytes PREFIXES[2] = {{0x24}, {0xe4, 0xf6, 0x03}};  // SmallGoGo data opcode, then the 3-byte vendor form
static const Bytes VENDOR_MODEL = {0xf6, 0x03, 0x00, 0x10};     // 0x100003F6, little-endian
static const uint8_t TTL = 5;

// ---------- network: keys, sequence numbers, encryption ----------
struct Net {
  Bytes netKey, appKey;
  uint32_t iv = 0, seq = 0;
  uint16_t src = 0x0001, next = 2;
  // derived
  uint8_t nid = 0, aid = 0; Bytes enc, priv, netId, identityKey;
  void derive() {
    K2 k = k2(netKey, {0}); nid = k.nid; enc = k.enc; priv = k.priv;
    aid = k4(appKey); netId = k3(netKey);
    identityKey = k1(netKey, s1("nkik"), "id128\x01");
  }
  uint32_t nextSeq() { return seq++; }
};

// One network PDU (before proxy framing).
inline Bytes networkPdu(const Net &n, int ctl, int ttl, uint16_t dst, const Bytes &transport, uint32_t seq, bool proxyCfg = false) {
  Bytes nonce = proxyCfg ? cat({{0x03, 0x00}, be24(seq), be16(n.src), {0, 0}, be32(n.iv)})
                         : cat({{0x00, (uint8_t)((ctl << 7) | ttl)}, be24(seq), be16(n.src), {0, 0}, be32(n.iv)});
  Bytes encd = ccmEncrypt(n.enc, nonce, cat({be16(dst), transport}), ctl ? 8 : 4);
  Bytes pecb = aes(n.priv, cat({{0, 0, 0, 0, 0}, be32(n.iv), sub(encd, 0, 7)}));
  Bytes hdr = cat({{(uint8_t)((ctl << 7) | ttl)}, be24(seq), be16(n.src)});
  for (int i = 0; i < 6; i++) hdr[i] ^= pecb[i];
  return cat({{(uint8_t)(((n.iv & 1) << 7) | n.nid)}, hdr, encd});
}
// An access message as one or more network PDUs (segmented when it doesn't fit).
inline std::vector<Bytes> accessPdus(Net &n, uint16_t dst, const Bytes &access, const Bytes *devKey, uint8_t ttl = TTL) {
  uint32_t seq = n.nextSeq();
  int akf = devKey ? 0 : 1; uint8_t aid = devKey ? 0 : n.aid;
  Bytes nonce = cat({{(uint8_t)(devKey ? 0x02 : 0x01), 0x00}, be24(seq), be16(n.src), be16(dst), be32(n.iv)});
  Bytes upper = ccmEncrypt(devKey ? *devKey : n.appKey, nonce, access, 4);
  std::vector<Bytes> out;
  if (upper.size() <= 15) { out.push_back(networkPdu(n, 0, ttl, dst, cat({{(uint8_t)((akf << 6) | aid)}, upper}), seq)); return out; }
  int segN = (int)((upper.size() + 11) / 12) - 1; uint32_t seqZero = seq & 0x1fff;
  for (int o = 0; o <= segN; o++) {
    Bytes hdr = {(uint8_t)(0x80 | (akf << 6) | aid), (uint8_t)((seqZero >> 6) & 0x7f), (uint8_t)(((seqZero & 0x3f) << 2) | (o >> 3)), (uint8_t)(((o & 7) << 5) | segN)};
    out.push_back(networkPdu(n, 0, ttl, dst, cat({hdr, sub(upper, o * 12, 12)}), o == 0 ? seq : n.nextSeq()));
  }
  return out;
}
struct NetIn { int ctl; uint32_t seq; uint16_t src, dst; Bytes transport; };
inline bool decodeNetwork(const Net &n, const Bytes &pdu, NetIn &out) {
  if (pdu.size() < 14 || (pdu[0] & 0x7f) != n.nid) return false;
  Bytes encd = sub(pdu, 7);
  Bytes pecb = aes(n.priv, cat({{0, 0, 0, 0, 0}, be32(n.iv), sub(encd, 0, 7)}));
  Bytes hdr = sub(pdu, 1, 6);
  for (int i = 0; i < 6; i++) hdr[i] ^= pecb[i];
  int ctl = hdr[0] >> 7, micLen = ctl ? 8 : 4;
  Bytes nonce = cat({{0x00, hdr[0]}, sub(hdr, 1, 5), {0, 0}, be32(n.iv)});
  Bytes plain;
  if (!ccmDecrypt(n.enc, nonce, encd, micLen, plain) || plain.size() < 3) return false;
  out.ctl = ctl; out.seq = (uint32_t)hdr[1] << 16 | hdr[2] << 8 | hdr[3]; out.src = hdr[4] << 8 | hdr[5];
  out.dst = plain[0] << 8 | plain[1]; out.transport = sub(plain, 2);
  return true;
}
inline bool decryptAccess(const Net &n, const Bytes &key, bool akf, uint32_t seqAuth, uint16_t src, uint16_t dst, const Bytes &upper, Bytes &access) {
  Bytes nonce = cat({{(uint8_t)(akf ? 0x01 : 0x02), 0x00}, be24(seqAuth), be16(src), be16(dst), be32(n.iv)});
  return ccmDecrypt(key, nonce, upper, 4, access);
}
// Node Identity advert (service data type 1): does this hash belong to unicast address addr?
inline bool identityMatches(const Net &n, const Bytes &hash8, const Bytes &random8, uint16_t addr, bool priv = false) {
  Bytes pad(6, 0); if (priv) pad[5] = 0x03;
  Bytes h = aes(n.identityKey, cat({pad, random8, be16(addr)}));
  return sub(h, 8) == hash8;
}
// Private Network Identity: Hash = e(IdentityKey, NetworkID || Random), low 64 bits.
inline bool privateNetMatches(const Net &n, const Bytes &hash8, const Bytes &random8) {
  return sub(aes(n.identityKey, cat({n.netId, random8})), 8) == hash8;
}
}  // namespace mesh
