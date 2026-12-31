// What the dial box and the hub say to each other. Shared by firmware/dial and firmware/hub, and
// plain C++ (plus ArduinoJson) so it can be tested on a computer.
//
// While the dial turns, levels go by UDP: a lost packet is simply overtaken by the next one, where a
// TCP link (the WebSocket) would freeze until the lost one was sent again. Once the dial stops, the
// last levels go over the WebSocket too, so the end result always arrives. The hub gets both and
// ignores whatever is older than, or the same as, what it already did.
//
//   {"t":"dim","s":<start id>,"n":<count>,"b":{"<light id>":<0-100>, ...}}    levels
//   {"t":"dim","s":<start id>,"n":<count>,"o":{"<light id>":<true|false>}}    press: on / off
#pragma once
#include <ArduinoJson.h>
#include <stdint.h>

namespace dialproto {
static const uint16_t PORT = 4810;

// Newest message done so far, per dial start id. Levels and presses count separately.
class Seen {
  struct E { uint32_t s = 0, n = 0, at = 0; } e[6];
  uint32_t clock = 0;
public:
  bool fresh(uint32_t s, uint32_t n) {
    if (!s || !n) return false;
    E *slot = &e[0];
    for (auto &x : e) {
      if (x.s == s) { if (n <= x.n) return false; x.n = n; x.at = ++clock; return true; }
      if (x.at < slot->at) slot = &x;
    }
    *slot = {s, n, ++clock};
    return true;
  }
};

template <class F> void eachLevel(JsonObjectConst m, F f) {
  for (JsonPairConst kv : m["b"].as<JsonObjectConst>()) {
    if (!kv.value().is<int>()) continue;
    int v = kv.value(); f(kv.key().c_str(), v < 0 ? 0 : v > 100 ? 100 : v);
  }
}
template <class F> void eachSwitch(JsonObjectConst m, F f) {
  for (JsonPairConst kv : m["o"].as<JsonObjectConst>()) if (kv.value().is<bool>()) f(kv.key().c_str(), kv.value().as<bool>());
}

// ---------- Match all ----------
// With it on, every ticked light has the same brightness. The hub does this, whatever the dial sends.
// L is a pointer to the hub's Light: dial, forgotten, st.on, st.bri, glide, glideBy, dirty, tell, reached().
static const uint32_t GLIDE_MS = 20;

// The brightness to match to: the brightest ticked light that's on and connected, else that's on, else
// any (but not `except`). -1: there is none. `liveOnly` stops at the first kind.
template <class V, class L> int matchLevel(const V &lights, const L *except, bool liveOnly = false) {
  int best[3] = {-1, -1, -1};
  for (auto *l : lights) {
    if (!l->dial || l->forgotten || l == except) continue;
    int k = !l->st.on ? 2 : l->reached() ? 0 : 1;
    if (l->st.bri > best[k]) best[k] = l->st.bri;
  }
  if (best[0] >= 0 || liveOnly) return best[0];
  return best[1] >= 0 ? best[1] : best[2];
}
// Send a light to a level: at once when it's close, else a quick fade. Never switches it on.
template <class L> void goTo(L *l, int level, int by) {
  int d = level - l->st.bri; if (d < 0) d = -d;
  if (d > by) { l->glide = level; l->glideBy = by; return; }
  l->glide = -1;
  if (d) { l->st.bri = level; l->tell = true; if (l->st.on) l->dirty = true; }
}
template <class V> void matchTo(const V &lights, int level, int by) {
  if (level >= 0) for (auto *l : lights) if (l->dial && !l->forgotten) goTo(l, level, by);
}
// Call every GLIDE_MS.
template <class V> void glideAll(const V &lights) {
  for (auto *l : lights) {
    if (l->glide < 0) continue;
    int d = l->glide - l->st.bri;
    if (d > l->glideBy) d = l->glideBy; else if (d < -l->glideBy) d = -l->glideBy;
    if (d) { l->st.bri += d; l->tell = true; if (l->st.on) l->dirty = true; }
    if (l->st.bri == l->glide) l->glide = -1;
  }
}
}  // namespace dialproto
