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
#include <string.h>
#include <string>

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
// lit, dirty, powerDirty, tell, toldAt, reached().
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
  if (same) return;
  if (!top) {  // all at 0: the balance from before, counted from the lights that are on now
    float hi = 0;
    for (auto *l : lights) if (l->dial && !l->forgotten && (l->st.on || !on) && l->share > hi) hi = l->share;
    if (hi > 0) for (auto *l : lights) if (l->dial && !l->forgotten) l->share /= hi;
    return;
  }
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
// The hub's side of the dial. The dial is shown one light, "group", standing for the whole group:
// it turns that light's level and switches it, and the hub works out each real light from there. So
// what the knob does (direction, lowest step, balance) is decided here, not in the dial's software.
// Reversed, the dial is shown 100 minus the level: turning it up then turns the lights down, with
// every step and both ends as they should be.
class DialSide {
  int thinks = -1, told = -1;    // the level the dial has now (-1: not known), and the last one it was told
  bool toldOn = true, toldLock = false, toldAny = false, offByDial = false; int toldStep = 0;
  uint32_t at = 0, wait = 0;
  int goal = -1, cur = 0;        // on the way to this level (-1: there), and how far it is
  template <class V> static bool lit(const V &lights) {
    bool any = false, near = false, nearOn = false;
    for (auto *l : lights) if (l->dial && !l->forgotten) { any |= l->st.on; if (l->reached()) { near = true; nearOn |= l->st.on; } }
    return near ? nearOn : any;
  }
public:
  void linked(uint32_t now) { thinks = -1; at = now; wait = 400; }  // first its last turn from before the link dropped, if any
  void stop() { goal = -1; }  // something else moved the lights
  // Clicks bigger than 1% (`smooth`) run through every 1% on the way, one each GLIDE_MS. When the knob
  // gets more than 20% ahead (a hard spin) the steps grow, so the lights are never far behind it.
  // Call every GLIDE_MS.
  template <class V> void run(const V &lights, int by, bool match) {
    if (goal < 0) return;
    if (topOf(lights) != cur) { goal = -1; return; }
    int d = goal - cur, n = ((d < 0 ? -d : d) + 19) / 20;
    cur += d < 0 ? -n : n;
    levelTo(lights, cur, by, match);
    if (cur == goal) goal = -1;
  }
  // `floor`: turning down stops there instead of at 0 (0: no limit). A group already lower stays put.
  template <class V> void turned(const V &lights, JsonObjectConst m, int by, bool match, int floor, bool rev, bool smooth) {
    eachLevel(m, [&](const char *id, int v) {
      if (strcmp(id, "group")) return;
      thinks = v;
      int level = rev ? 100 - v : v, now = goal >= 0 ? goal : topOf(lights), low = floor < now ? floor : now;
      if (level < low) level = low;
      if (!smooth) { goal = -1; levelTo(lights, level, by, match); return; }
      bool going = goal >= 0;
      if (!going) { balance(lights); cur = topOf(lights); }
      goal = level;
      if (goal == cur) { goal = -1; levelTo(lights, level, by, match); }
      else if (!going) run(lights, by, match);  // the first step is at once
    });
  }
  // Off, and back on to what the dial switched off.
  template <class V> void pressed(const V &lights, JsonObjectConst m) {
    eachSwitch(m, [&](const char *id, bool on) {
      if (strcmp(id, "group")) return;
      toldOn = on;
      bool some = false;
      for (auto *l : lights) if (l->dial && !l->forgotten) { if (!on) l->lit = l->st.on; some |= l->lit; }
      for (auto *l : lights) {
        if (!l->dial || l->forgotten) continue;
        bool y = on && (!offByDial || !some || l->lit);
        if (l->st.on != y) { l->st.on = y; l->dirty = l->powerDirty = l->tell = true; l->toldAt = 0; }
      }
      offByDial = !on;
    });
  }
  // True: send the dial `none` (if there is one), then `all`. While it has a light, the dial keeps its
  // own level; with none for a moment, it takes the next one as it is.
  template <class V> bool next(const V &lights, bool lock, int step, bool rev, uint32_t now, std::string &none, std::string &all) {
    if (now - at < 20 || (wait && now - at < wait)) return false;
    bool any = false; for (auto *l : lights) any |= l->dial && !l->forgotten;
    int level = goal >= 0 ? goal : topOf(lights), v = rev ? 100 - level : level; bool on = lit(lights), fresh = any && v != thinks;
    if (on) offByDial = false;
    if (!wait && !fresh && any == toldAny && on == toldOn && lock == toldLock && step == toldStep && (v == told || now - at < 100)) return false;
    fresh |= wait != 0;
    at = now; wait = 0; told = v; toldOn = on; toldLock = lock; toldStep = step; toldAny = any; thinks = v;
    JsonDocument d; d["t"] = "lights"; d["dial"]["lock"] = lock; d["dial"]["step"] = step;
    JsonArray a = d["lights"].to<JsonArray>();
    none.clear(); all.clear();
    if (fresh) serializeJson(d, none);
    if (any) { JsonObject o = a.add<JsonObject>(); o["id"] = "group"; o["dial"] = true; o["state"]["on"] = on; o["state"]["bri"] = v; }
    serializeJson(d, all);
    return true;
  }
};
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
