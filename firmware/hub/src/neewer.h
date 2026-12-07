// Neewer BLE packet builder. Mirrors web/protocols.js, keep the two in sync.
#pragma once
#include <Arduino.h>
#include <vector>

static const char *NEEWER_SVC = "69400001-b5a3-f393-e0a9-e50e24dcca99";
static const char *NEEWER_CTL = "69400002-b5a3-f393-e0a9-e50e24dcca99";
static const char *NEEWER_NTF = "69400003-b5a3-f393-e0a9-e50e24dcca99";  // the light's replies

enum class Profile : uint8_t { Classic, ClassicShort, CctOnly, Infinity };

inline const char *profileName(Profile p) {
  switch (p) {
    case Profile::ClassicShort: return "classic-short";
    case Profile::CctOnly: return "cct-only";
    case Profile::Infinity: return "infinity";
    default: return "classic";
  }
}
inline Profile profileFrom(const String &s) {
  if (s == "classic-short") return Profile::ClassicShort;
  if (s == "cct-only") return Profile::CctOnly;
  if (s == "infinity") return Profile::Infinity;
  return Profile::Classic;
}

struct NeewerCfg {
  Profile profile = Profile::Classic;
  bool rgb = true;
  bool gm = false;
  int cctMin = 3200;
  int cctMax = 5600;
  String model = "Neewer light";
  uint8_t mac[6] = {0};
};

struct LightState {
  bool on = true;
  bool hsi = false;  // false = CCT/white, true = colour
  int bri = 50, cct = 5600, gm = 0, hue = 0, sat = 100;
};

using Packet = std::vector<uint8_t>;

inline Packet finish(std::initializer_list<int> bytes) {
  Packet p;
  int sum = 0;
  for (int b : bytes) { p.push_back((uint8_t)b); sum += (uint8_t)b; }
  p.push_back((uint8_t)(sum & 0xff));
  return p;
}
inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

inline std::vector<Packet> neewerPower(const NeewerCfg &c, bool on) {
  if (c.profile == Profile::Infinity) {
    const uint8_t *m = c.mac;
    return {finish({0x78, 0x8D, 0x08, m[0], m[1], m[2], m[3], m[4], m[5], 0x81, on ? 0x01 : 0x02})};
  }
  return {finish({0x78, 0x81, 0x01, on ? 0x01 : 0x02})};
}

inline std::vector<Packet> neewerCct(const NeewerCfg &c, int bri, int kelvin, int gm) {
  int b = clampi(bri, 0, 100);
  int k = clampi((kelvin + 50) / 100, c.cctMin / 100, c.cctMax / 100);
  int g = clampi(gm, -50, 50) + 50;
  const uint8_t *m = c.mac;
  switch (c.profile) {
    case Profile::Infinity:
      return {finish({0x78, 0x90, 0x0B, m[0], m[1], m[2], m[3], m[4], m[5], 0x87, b, k, g, 0x04})};
    case Profile::ClassicShort:
      return {finish({0x78, 0x87, 0x02, b, k})};
    case Profile::CctOnly:
      return {finish({0x78, 0x82, 0x01, b}), finish({0x78, 0x83, 0x01, k})};
    default:
      return {finish({0x78, 0x87, 0x05, b, k, c.gm ? g : 0x32, 0x00, 0x00})};
  }
}

inline std::vector<Packet> neewerHsi(const NeewerCfg &c, int bri, int hue, int sat) {
  int b = clampi(bri, 0, 100), h = clampi(hue, 0, 360), s = clampi(sat, 0, 100);
  if (c.profile == Profile::Infinity) {
    const uint8_t *m = c.mac;
    return {finish({0x78, 0x8F, 0x0C, m[0], m[1], m[2], m[3], m[4], m[5], 0x86, h & 0xff, h >> 8, s, b, 0x00})};
  }
  return {finish({0x78, 0x86, 0x04, h & 0xff, h >> 8, s, b})};
}

// Starting guesses by advertised name (same table as the web app). Editable from the app.
inline NeewerCfg guessNeewer(const String &rawName) {
  String n = rawName;
  n.toUpperCase();
  NeewerCfg c;
  // Unknown names get TL-wand style defaults (same as the web app). Editable from the app.
  c.profile = Profile::ClassicShort; c.cctMin = 2500; c.cctMax = 8500;
  auto set = [&](const char *model, Profile p, bool rgb, bool gm, int lo, int hi) {
    c.model = model; c.profile = p; c.rgb = rgb; c.gm = gm; c.cctMin = lo; c.cctMax = hi;
  };
  if (n.indexOf("TL97C") >= 0) set("TL97C", Profile::ClassicShort, true, false, 2500, 8500);
  else if (n.indexOf("TL21C") >= 0) set("TL21C", Profile::ClassicShort, true, false, 2500, 8500);
  else if (n.indexOf("TL90C") >= 0) set("TL90C", Profile::ClassicShort, true, true, 2500, 10000);
  else if (n.indexOf("SL90 PRO") >= 0 || n.indexOf("SL90PRO") >= 0) set("SL90 Pro", Profile::Infinity, true, true, 2500, 10000);
  else if (n.startsWith("NW-20240073") || n.startsWith("NW-20200037")) set("SL90", Profile::Infinity, true, true, 2500, 8500);
  else if (n.indexOf("HS60C") >= 0 || n.startsWith("NW-20230042")) set("HS60C", Profile::Infinity, true, true, 2500, 10000);
  else if (n.indexOf("BH20C") >= 0 || n.startsWith("NW-20240063")) set("BH20C", Profile::Infinity, true, true, 2500, 10000);
  else if (n.indexOf("CB60 RGB") >= 0 || n.startsWith("NW-20210012")) set("CB60 RGB", Profile::Classic, true, true, 2700, 6500);
  else if (n.indexOf("CB60B") >= 0 || n.startsWith("NW-20220014")) set("CB60B", Profile::Classic, false, false, 2700, 6500);
  else if (n.indexOf("RGB168") >= 0) set("RGB168", Profile::Classic, true, false, 2500, 8500);
  else if (n.indexOf("SL80") >= 0 || n.indexOf("SL140") >= 0) set("SL80/SL140", Profile::Classic, true, false, 2500, 8500);
  else if (n.indexOf("TL60") >= 0) set("TL60 RGB", Profile::Classic, true, false, 2500, 10000);
  else if (n.indexOf("GL1C") >= 0) set("GL1C", Profile::Classic, false, false, 2900, 7000);
  else if (n.indexOf("SNL") >= 0 || n.indexOf("GL1") >= 0 || n.indexOf("NL-") >= 0) set("Panel", Profile::Classic, false, false, 3200, 5600);
  else if (n.indexOf("RGB") >= 0) set("RGB light", Profile::Classic, true, false, 3200, 5600);
  return c;
}

inline bool looksLikeNeewer(const std::string &name) {
  String n = name.c_str();
  n.toUpperCase();
  return n.startsWith("NEEWER") || n.startsWith("NW-") || n.startsWith("NWR") || n.startsWith("SL");
}
