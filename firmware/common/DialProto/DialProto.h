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

// ---------- the group: several lights as one ----------
// The app's Group page picks which lights the dial and the page's slider move together (Light::dial).
// Match all: they share one brightness. Otherwise each keeps its share of the level. The hub does
// this, whatever the dial sends, so a change here needs no new software on the dial.
// L is a pointer to the hub's Light: dial, forgotten, st.on, st.bri, glide, glideBy, share, gset, gon,
// dirty, tell, reached().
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
// Where a light is, or is fading to.
template <class L> int aimOf(const L *l) { return l->glide >= 0 ? l->glide : l->st.bri; }
template <class L> void mark(L *l) { l->gset = aimOf(l); l->gon = l->st.on; }
// Each light's share of the level (the brightest one that's on, else the brightest). Taken afresh only
// when something else has changed a light since the group last moved: rounding never creeps in, and at
// 0%, with nothing left to compare, the balance from before is kept.
template <class V> void balance(const V &lights) {
  bool same = true, on = false; int top = 0;
  for (auto *l : lights) if (l->dial && !l->forgotten) { on |= l->st.on; if (aimOf(l) != l->gset || l->st.on != l->gon) same = false; }
  for (auto *l : lights) if (l->dial && !l->forgotten && (l->st.on || !on) && aimOf(l) > top) top = aimOf(l);
  if (same || !top) return;
  for (auto *l : lights) if (l->dial && !l->forgotten) l->share = (float)aimOf(l) / top;
}
// Move the whole group to a level.
template <class V> void levelTo(const V &lights, int level, int by, bool match) {
  if (level < 0) return;
  if (!match) balance(lights);
  for (auto *l : lights) {
    if (!l->dial || l->forgotten) continue;
    if (match) l->share = 1;
    int v = (int)(l->share * level + 0.5f);
    if (v < 1 && level >= 1 && l->share > 0) v = 1;  // the dimmest light goes out last, with the others
    goTo(l, v > 100 ? 100 : v, by); mark(l);
  }
}
// The group's level: the brightest light that's on, else the brightest.
template <class V> int topOf(const V &lights) {
  int on = -1, any = 0;
  for (auto *l : lights) if (l->dial && !l->forgotten) { int v = aimOf(l); any = v > any ? v : any; if (l->st.on && v > on) on = v; }
  return on >= 0 ? on : any;
}
// The dial moved: m holds a level for each light, but only the group's level is taken from it. Each
// light's share comes from the hub, which keeps it exact where the dial's rounds off at low levels.
// `floor`: turning down stops there instead of at 0 (0: no limit). A group already lower stays put.
// True: it was stopped, so the dial has to be told where its lights are now (see hear() in the dial).
template <class V> bool dialTo(const V &lights, JsonObjectConst m, int by, bool match, int floor) {
  int on = -1, any = -1;
  eachLevel(m, [&](const char *id, int v) {
    for (auto *l : lights) if (l->dial && !l->forgotten && l->id == id) { any = v > any ? v : any; if (l->st.on && v > on) on = v; }
  });
  if (any < 0) return false;
  int level = on >= 0 ? on : any, now = topOf(lights), low = floor < now ? floor : now;
  bool stopped = level < low;
  levelTo(lights, stopped ? low : level, by, match);
  return stopped;
}
// For the dial's `lights` message: the group's lights as they are, or are about to be. Sent after an
// empty list, it makes the dial start afresh from here.
template <class V> void groupTo(const V &lights, JsonArray a) {
  for (auto *l : lights) if (l->dial && !l->forgotten) {
    JsonObject o = a.add<JsonObject>(); o["id"] = l->id; o["dial"] = true; o["state"]["on"] = l->st.on; o["state"]["bri"] = aimOf(l);
  }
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
