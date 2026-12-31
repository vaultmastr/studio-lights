// The dial's thinking, with no hardware in it, so it can be tested on a computer (test/native.cpp).
#pragma once
#include <ArduinoJson.h>
#include <math.h>
#include <stdint.h>
#include <string.h>
#include <string>
#include <vector>

namespace dial {

// Knob: the two contacts step through 11 -> 01 -> 00 -> 10 -> 11, one full round per click.
// Contact bounce only ever goes back and forth between neighbours, so it cancels out by itself: no
// waiting for it to settle, which would add lag.
class Knob {
  uint8_t prev = 3; int8_t acc = 0;
public:
  uint8_t perClick = 4;  // quarter steps per click: 4 (Keyestudio, KY-040), or 2 on encoders that rest twice per round
  // a, b: the CLK and DT pins now. Returns +1 / -1 when a click completes, else 0.
  int8_t update(bool a, bool b) {
    static const int8_t T[16] = {0, -1, 1, 0, 1, 0, 0, -1, -1, 0, 0, 1, 0, 1, -1, 0};
    uint8_t cur = (a << 1) | b;
    if (cur == prev) return 0;
    acc += T[(prev << 2) | cur]; prev = cur;
    bool rest = cur == 3 || (perClick == 2 && cur == 0);
    if (!rest) return 0;
    int8_t need = perClick == 2 ? 1 : 2, r = acc >= need ? 1 : acc <= -need ? -1 : 0;
    acc = 0;
    return r;
  }
};

// Button: acts on the first contact, then ignores bounce.
class Button {
  bool down_ = false; uint32_t edge = 0; bool any = false;
public:
  bool down() const { return down_; }
  bool update(bool pressed, uint32_t now) {  // true once per press
    if (pressed == down_ || (any && now - edge < 30)) return false;
    down_ = pressed; edge = now; any = true;
    return pressed;
  }
};

struct Light {
  std::string id;
  bool on = true;      // as the hub last said (or as we just asked)
  int seen = 0;        // brightness the hub last said
  int sent = -1;       // brightness we last asked for
  float ratio = 1;     // its share of the dial's level: keeps the balance between lights
};

class Core {
public:
  static constexpr uint32_t GAP_MS = 20;      // at most 50 updates a second: a light can't take more
  static constexpr uint32_t SETTLE_MS = 80;   // stopped this long: send the end result for certain
  static constexpr uint32_t OWN_MS = 1500;    // after our own changes, what the hub says back is our echo
  static constexpr float SLEW = 0.3f;         // % per ms. A click is instant; a hard spin glides instead of jumping

  std::vector<Light> lights;  // only the lights ticked for the dial
  bool lock = false;          // press does nothing
  int stepSize = 1;           // % per click, chosen in the app
  uint32_t session = 1;       // different every start (never 0)

  // A message from the hub.
  void hear(JsonObjectConst m, uint32_t now) {
    const char *t = m["t"] | "";
    if (!strcmp(t, "lights") && m["lights"].is<JsonArrayConst>()) {
      lock = m["dial"]["lock"] | false;
      stepSize = m["dial"]["step"] | 1; stepSize = stepSize < 1 ? 1 : stepSize > 20 ? 20 : stepSize;
      std::vector<Light> next;
      for (JsonObjectConst o : m["lights"].as<JsonArrayConst>()) {
        if (!(o["dial"] | false)) continue;
        std::string id = o["id"] | "";
        Light l; Light *old = find(id);
        if (old) l = *old;
        else { l.id = id; l.on = o["state"]["on"] | true; l.seen = o["state"]["bri"] | 0; l.sent = l.seen; l.ratio = level >= 1 ? l.seen / level : 1; }
        next.push_back(l);
      }
      bool first = lights.empty();
      lights.swap(next);
      for (JsonObjectConst o : m["lights"].as<JsonArrayConst>()) state(o["id"] | "", o["state"], now);
      if (first) rebase();
    } else if (!strcmp(t, "state")) state(m["id"] | "", m["state"], now);
  }

  // The knob moved d clicks of stepSize % each. At 1% clicks in quick succession count for more, so a
  // flick crosses the range and a slow turn stays exact; bigger sizes are always exactly that size.
  // The ends are always reached: the last click before 0 or 100 is as short as it needs to be.
  void turn(int d, uint32_t now) {
    if (!d || lights.empty()) return;
    if (!busy(now) && moved()) rebase();
    uint32_t gap = now - lastTurn;
    int step = !turned || gap >= 45 || (d > 0) != (lastDir > 0) ? 1 : gap >= 25 ? 2 : 3;
    int n = d < 0 ? -d : d; if (n > 1 && step == 1 && gap < 45) step = 2;
    if (stepSize > 1) step = stepSize;
    target += d * step; target = target < 0 ? 0 : target > 100 ? 100 : target;
    lastTurn = now; lastDir = d; turned = active = true;
  }

  // The knob was pressed: true when there's something to send (see switches()).
  bool press(uint32_t now) {
    if (lock || lights.empty()) return false;
    bool any = false; for (auto &l : lights) any |= l.on;
    if (any) { wasOn.clear(); for (auto &l : lights) { if (l.on) wasOn.push_back(l.id); l.on = false; } }
    else {
      // Back on: the ones it switched off (all of them if none of those are ticked any more).
      bool some = false;
      for (auto &l : lights) for (auto &w : wasOn) if (w == l.id) { l.on = true; some = true; }
      if (!some) for (auto &l : lights) l.on = true;
    }
    lastPress = now; pressed = true;
    return true;
  }

  enum Send { NOTHING, LEVELS, SETTLED };
  // Call every few ms. LEVELS: send levels() the fast way. SETTLED: send them the certain way.
  Send tick(uint32_t now) {
    uint32_t dt = now - lastTick; lastTick = now; if (dt > 20) dt = 20;
    float d = target - level, m = SLEW * dt;
    level = fabsf(d) <= m ? target : level + (d > 0 ? m : -m);
    if (active && (now - lastSend >= GAP_MS || !sentAny)) {
      bool ch = false;
      for (auto &l : lights) { int v = valueOf(l); if (v != l.sent) { l.sent = v; ch = true; } }
      if (ch) { lastSend = now; sentAny = true; unsettled = true; count++; return LEVELS; }
    }
    if (active && level == target && now - lastSend >= SETTLE_MS && now - lastTurn >= SETTLE_MS) {
      active = false;
      if (unsettled) { unsettled = false; return SETTLED; }
    }
    return NOTHING;
  }
  // Same count on SETTLED as on the LEVELS before it, so the hub skips it if it has them already.
  std::string levels() const {
    JsonDocument d; d["t"] = "dim"; d["s"] = session; d["n"] = count;
    JsonObject b = d["b"].to<JsonObject>(); for (auto &l : lights) b[l.id] = l.sent;
    std::string s; serializeJson(d, s); return s;
  }
  std::string switches() {
    JsonDocument d; d["t"] = "dim"; d["s"] = session ^ 0x80000000u; d["n"] = ++presses;
    JsonObject o = d["o"].to<JsonObject>(); for (auto &l : lights) o[l.id] = l.on;
    std::string s; serializeJson(d, s); return s;
  }
  // The link just came back up in the middle of a move: make sure the hub gets the last levels.
  void relinked(uint32_t now) { if (sentAny && now - lastTurn < 3000) active = unsettled = true; }
  float at() const { return level; }

private:
  float level = 0, target = 0;
  uint32_t lastTurn = 0, lastTick = 0, lastSend = 0, lastPress = 0, count = 0, presses = 0;
  int lastDir = 0;
  bool turned = false, active = false, sentAny = false, unsettled = false, pressed = false;
  std::vector<std::string> wasOn;

  Light *find(const std::string &id) { for (auto &l : lights) if (l.id == id) return &l; return nullptr; }
  bool busy(uint32_t now) const { return active || level != target || (turned && now - lastTurn < OWN_MS) || (sentAny && now - lastSend < OWN_MS); }
  bool moved() const { for (auto &l : lights) if (l.seen != l.sent) return true; return false; }
  int valueOf(const Light &l) const {
    int v = (int)lroundf(l.ratio * level);
    if (v < 1 && level >= 1 && l.ratio > 0) v = 1;  // the dimmest light goes out last, with the others
    return v > 100 ? 100 : v;
  }
  void state(const char *id, JsonObjectConst s, uint32_t now) {
    Light *l = find(id);
    if (!l || s.isNull()) return;
    if (s["on"].is<bool>() && !(pressed && now - lastPress < OWN_MS)) l->on = s["on"];
    if (s["bri"].is<int>()) l->seen = s["bri"];
    if (!busy(now) && moved()) rebase();  // changed in the app: carry on from there
  }
  // Take the lights as they are now as the new balance. The level is the brightest one that's on.
  void rebase() {
    int hi = 0; bool on = false;
    for (auto &l : lights) on |= l.on;
    for (auto &l : lights) if ((l.on || !on) && l.seen > hi) hi = l.seen;
    for (auto &l : lights) { l.ratio = hi ? (float)l.seen / hi : 1; l.sent = l.seen; }
    level = target = hi;
  }
};
}  // namespace dial
