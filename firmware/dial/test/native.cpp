// Checks the dial's thinking without hardware, against a stand-in for the hub and its lights.
// g++ -std=c++17 -I../src -I../../common/DialProto -I<ArduinoJson/src> native.cpp && ./a.out
#include <algorithm>
#include <cstdio>
#include <map>
#include "DialProto.h"
#include "dial.h"
using namespace dial;
static int bad = 0;
static void ok(const char *what, bool y) { printf("%s %s\n", y ? "ok  " : "FAIL", what); if (!y) bad++; }

struct Hub {  // the same rules as handleDim() in the hub
  struct L { bool on = true; int bri = 0; bool dial = false; };
  std::map<std::string, L> l; bool lock = false; int step = 1; dialproto::Seen seen; int done = 0;
  void take(const std::string &s) {
    JsonDocument d; deserializeJson(d, s); JsonObjectConst m = d.as<JsonObjectConst>();
    if (!seen.fresh(m["s"] | 0u, m["n"] | 0u)) return;
    done++;
    dialproto::eachLevel(m, [&](const char *id, int v) { auto i = l.find(id); if (i != l.end() && i->second.dial) i->second.bri = v; });
    dialproto::eachSwitch(m, [&](const char *id, bool on) { auto i = l.find(id); if (i != l.end() && i->second.dial) i->second.on = on; });
  }
  JsonDocument list() {
    JsonDocument d; d["t"] = "lights"; d["dial"]["lock"] = lock; d["dial"]["step"] = step;
    JsonArray a = d["lights"].to<JsonArray>();
    for (auto &k : l) { JsonObject o = a.add<JsonObject>(); o["id"] = k.first; if (k.second.dial) o["dial"] = true; o["state"]["on"] = k.second.on; o["state"]["bri"] = k.second.bri; }
    return d;
  }
};
struct Rig {
  Hub hub; Core c; uint32_t now = 1000; int sends = 0; bool lossy = false; int lastSendAt = 0, minGap = 9999;
  void sync() { JsonDocument d = hub.list(); c.hear(d.as<JsonObjectConst>(), now); }
  void run(int ms) {
    for (int i = 0; i < ms; i += 2) {
      now += 2;
      auto w = c.tick(now);
      if (w == Core::LEVELS) { if (sends && (int)now - lastSendAt < minGap) minGap = now - lastSendAt; lastSendAt = now; sends++; if (!lossy) hub.take(c.levels()); }
      if (w == Core::SETTLED) hub.take(c.levels());
    }
    sync();
  }
  void click(int d, int gap) { c.turn(d, now); run(gap); }
};

int main() {
  { // knob: clean clicks, bounce, and turning back half way
    Knob k; int n = 0; auto step = [&](int a, int b) { n += k.update(a, b); };
    for (int i = 0; i < 20; i++) { step(0, 1); step(0, 0); step(1, 0); step(1, 1); }
    int one = n; ok("20 clicks, CLK leading (clockwise), count as +20", one == 20);
    n = 0; for (int i = 0; i < 20; i++) { step(1, 0); step(0, 0); step(0, 1); step(1, 1); } ok("and back again", n == -one);
    n = 0; for (int i = 0; i < 20; i++) { for (int j = 0; j < 7; j++) { step(0, 1); step(1, 1); } step(0, 1); for (int j = 0; j < 7; j++) { step(0, 0); step(0, 1); } step(0, 0); step(1, 0); step(0, 0); step(1, 0); step(1, 1); step(1, 0); step(1, 1); }
    ok("bouncing contacts still count as 20", n == one);
    n = 0; step(0, 1); step(0, 0); step(0, 1); step(1, 1); ok("half a click and back is nothing", n == 0);
  }
  { Button c; int n = c.update(true, 100); ok("press acts on first contact", n == 1); n += c.update(false, 103); n += c.update(true, 105); n += c.update(false, 300); ok("bounce adds none", n == 1); }
  { // only ticked lights, balance kept
    Rig r; r.hub.l["a"] = {true, 80, true}; r.hub.l["b"] = {true, 40, true}; r.hub.l["c"] = {true, 66, false}; r.sync();
    r.run(500); ok("nothing is sent until the knob moves", r.sends == 0);
    r.click(-1, 0); auto w = r.c.tick(r.now + 4); if (w == Core::LEVELS) r.hub.take(r.c.levels());
    ok("one click goes out within 4 ms", w == Core::LEVELS); r.now += 4;
    r.run(200); ok("one click is 1%", r.hub.l["a"].bri == 79);
    for (int i = 0; i < 39; i++) r.click(-1, 100);
    ok("40 slow clicks: 80 -> 40, 40 -> 20", r.hub.l["a"].bri == 40 && r.hub.l["b"].bri == 20);
    ok("the unticked light never moved", r.hub.l["c"].bri == 66);
    for (int i = 0; i < 60; i++) r.click(-1, 100);
    ok("all the way down is 0", r.hub.l["a"].bri == 0 && r.hub.l["b"].bri == 0);
    for (int i = 0; i < 80; i++) r.click(1, 100);
    ok("and back up keeps the balance", r.hub.l["a"].bri == 80 && r.hub.l["b"].bri == 40);
    r.run(3000); r.hub.l["b"].bri = 80; r.sync(); for (int i = 0; i < 10; i++) r.click(-1, 100);
    ok("a change in the app is the new balance", r.hub.l["a"].bri == 70 && r.hub.l["b"].bri == 70);
    r.run(3000); r.hub.l["c"].dial = true; int s = r.sends; r.sync(); r.run(500);
    ok("ticking a light doesn't change it", r.sends == s && r.hub.l["c"].bri == 66);
    r.click(-1, 200); ok("a light ticked mid-shoot follows", r.hub.l["c"].bri == 65);
    r.hub.l["a"].dial = false; r.sync(); r.click(-1, 200); r.click(-1, 200);
    ok("an unticked one stays put", r.hub.l["a"].bri == 69 && r.hub.l["b"].bri == 67);
  }
  { // bigger clicks, chosen in the app
    Rig r; r.hub.l["a"] = {true, 73, true}; r.hub.l["b"] = {true, 36, true}; r.hub.step = 20; r.sync();
    r.click(1, 10); r.click(1, 200); ok("20% clicks: 73 up two, however quick, is exactly 100", r.hub.l["a"].bri == 100 && r.hub.l["b"].bri == 49);
    r.click(-1, 200); ok("one back is 80", r.hub.l["a"].bri == 80);
    for (int i = 0; i < 4; i++) r.click(-1, 10);
    r.run(400); ok("four quick ones more is exactly 0", r.hub.l["a"].bri == 0 && r.hub.l["b"].bri == 0);
    r.hub.step = 5; r.sync(); r.click(1, 200); ok("changed to 5% mid-shoot: next click is 5", r.hub.l["a"].bri == 5);
    Rig g; g.hub.l["a"] = {true, 20, true}; g.hub.step = 20; g.sync(); int worst = 0, prev = 20; g.c.turn(1, g.now);
    for (int i = 0; i < 60; i++) { g.run(4); int d = g.hub.l["a"].bri - prev; prev = g.hub.l["a"].bri; if (d > worst) worst = d; }
    printf("     a 20%% click glides in steps of up to %d%%\n", worst); ok("a big click glides", prev == 40 && worst <= 8);
  }
  { // a hard spin: glides, and never floods
    Rig r; r.hub.l["a"] = {true, 100, true}; r.sync();
    int worst = 0, prev = 100; for (int i = 0; i < 40; i++) { r.click(-1, 10); int d = abs(r.hub.l["a"].bri - prev); prev = r.hub.l["a"].bri; if (d > worst) worst = d; }
    ok("40 clicks in 0.4 s reaches 0", r.hub.l["a"].bri == 0);
    printf("     biggest step %d%%, shortest gap %d ms\n", worst, r.minGap);
    ok("biggest step 8% or less, 20 ms apart or more", worst <= 8 && r.minGap >= 20);
  }
  { // lost packets
    Rig r; r.hub.l["a"] = {true, 50, true}; r.sync(); r.lossy = true; for (int i = 0; i < 10; i++) r.click(1, 60); r.run(300);
    ok("every fast packet lost: the end level still arrives", r.hub.l["a"].bri == 60);
    r.lossy = false; r.click(1, 0); r.c.tick(r.now += 4); std::string old = r.c.levels(); r.hub.take(old); r.click(1, 300); int v = r.hub.l["a"].bri; r.hub.take(old);
    ok("a late old packet is ignored", r.hub.l["a"].bri == v && v > 61);
  }
  { // press
    Rig r; r.hub.l["a"] = {true, 50, true}; r.hub.l["b"] = {false, 50, true}; r.hub.l["c"] = {true, 50, false}; r.sync();
    if (r.c.press(r.now)) r.hub.take(r.c.switches());
    ok("press: ticked lights off, others stay", !r.hub.l["a"].on && !r.hub.l["b"].on && r.hub.l["c"].on);
    r.run(200); if (r.c.press(r.now)) r.hub.take(r.c.switches());
    ok("press again: back to what was on", r.hub.l["a"].on && !r.hub.l["b"].on);
    r.hub.lock = true; r.sync(); ok("locked: press does nothing", !r.c.press(r.now));
  }
  { Rig r; r.hub.l["a"] = {true, 50, false}; r.sync(); r.click(5, 200); ok("nothing ticked: nothing sent", r.sends == 0 && !r.c.press(r.now)); }
  { // Match all, done by the hub with the code it really uses; the dial knows nothing about it
    struct ML { std::string id; bool dial = true, forgotten = false, conn = true, dirty = false, tell = false; struct { bool on = true; int bri = 0; } st; int glide = -1, glideBy = 2, gset = -1; float share = 1; bool gon = true; bool reached() const { return conn; } };
    ML a, b, c, d; a.id = "a"; a.st.bri = 80; b.id = "b"; b.st.bri = 40; c.id = "c"; c.st.bri = 100; c.st.on = false; d.id = "d"; d.st.bri = 66; d.dial = false;
    std::vector<ML *> v{&a, &b, &c, &d}; Core k; uint32_t now = 1000; int jump = 0; dialproto::Seen seen; bool match = true, sync = false; int step = 10, floor = 0;
    auto hear = [&] { JsonDocument j; j["t"] = "lights"; j["dial"]["step"] = step; JsonArray x = j["lights"].to<JsonArray>(); for (auto *l : v) { JsonObject o = x.add<JsonObject>(); o["id"] = l->id; if (l->dial) o["dial"] = true; o["state"]["on"] = l->st.on; o["state"]["bri"] = l->st.bri; } k.hear(j.as<JsonObjectConst>(), now); };
    auto take = [&](const std::string &s) { JsonDocument j; deserializeJson(j, s); JsonObjectConst m = j.as<JsonObjectConst>(); if (!seen.fresh(m["s"] | 0u, m["n"] | 0u)) return; if (dialproto::dialTo(v, m, 8, match, floor)) sync = true; };
    auto tell = [&] { sync = false; for (int full = 0; full < 2; full++) { JsonDocument j; j["t"] = "lights"; j["dial"]["step"] = step; JsonArray x = j["lights"].to<JsonArray>(); if (full) dialproto::groupTo(v, x); k.hear(j.as<JsonObjectConst>(), now); } };
    auto run = [&](int ms) { for (int i = 0; i < ms; i += 2) { now += 2; if (sync && now % 10 == 0) tell(); int was = b.st.bri; if (k.tick(now) != Core::NOTHING) take(k.levels()); if (now % 20 == 0) dialproto::glideAll(v); if (abs(b.st.bri - was) > jump) jump = abs(b.st.bri - was); if (now % 120 == 0) hear(); } };
    hear(); dialproto::levelTo(v, dialproto::matchLevel(v, (ML *)nullptr), 2, true); run(300);
    ok("match on: fades, not there yet at 0.3 s", b.st.bri > 60 && b.st.bri < 80 && jump <= 2); run(2500);
    ok("then all ticked are at the brightest one that's on", a.st.bri == 80 && b.st.bri == 80 && c.st.bri == 80);
    ok("the light that's off stays off, the unticked one stays put", !c.st.on && !c.dirty && d.st.bri == 66);
    k.turn(-1, now); run(300); ok("one 10% click: all at 70", a.st.bri == 70 && b.st.bri == 70 && c.st.bri == 70); run(2000);
    d.dial = true; dialproto::goTo(&d, dialproto::matchLevel(v, &d), 2); hear(); run(1500); ok("a light ticked later joins them", d.st.bri == 70);
    jump = 0; b.st.bri = 20; hear(); k.turn(1, now); run(300); ok("a turn brings a stray one back, fading", a.st.bri == 80 && b.st.bri == 80 && jump <= 8);
    for (int i = 0; i < 12; i++) { k.turn(-1, now); run(60); } run(300); ok("down to 0 together", a.st.bri == 0 && b.st.bri == 0 && d.st.bri == 0);
    for (int i = 0; i < 12; i++) { k.turn(1, now); run(60); } run(2500); ok("up to 100 together", a.st.bri == 100 && b.st.bri == 100 && d.st.bri == 100);
    // The page's slider, and Match all off: the dial and the slider take turns
    match = false; run(2000); a.st.bri = 80; b.st.bri = 40; d.dial = false; hear();
    dialproto::levelTo(v, 40, 6, match); run(500); ok("slider to 40: 80/40 becomes 40/20", a.st.bri == 40 && b.st.bri == 20);
    run(2000); k.turn(1, now); run(400); ok("then one 10% click up: 50/25", a.st.bri == 50 && b.st.bri == 25);
    for (int i = 50; i >= 0; i--) { dialproto::levelTo(v, i, 6, match); run(20); } run(400); ok("slider down to 0: both 0", a.st.bri == 0 && b.st.bri == 0);
    run(2000); for (int i = 0; i < 6; i++) { k.turn(1, now); run(200); } run(400); printf("     knob back up from 0: %d/%d\n", a.st.bri, b.st.bri); ok("knob up from 0 keeps the balance: 60/30", a.st.bri == 60 && b.st.bri == 30);
    run(2000); b.st.bri = 60; hear(); dialproto::levelTo(v, 30, 6, match); run(400); ok("one changed by hand on the Lights page is the new balance", a.st.bri == 30 && b.st.bri == 30);
    // Another group: the hub tells the dial "no lights", then the new list
    run(2000); a.dial = b.dial = false; d.dial = true; d.st.bri = 20; for (auto *l : v) { l->gset = -1; l->share = 1; }
    { JsonDocument j; j["t"] = "lights"; j["dial"]["step"] = 10; j["lights"].to<JsonArray>(); k.hear(j.as<JsonObjectConst>(), now); } hear(); run(300);
    ok("switching group changes no light", d.st.bri == 20 && a.st.bri == 30); k.turn(1, now); run(400);
    ok("the dial starts from the new group's level: 20 to 30", d.st.bri == 30 && a.st.bri == 30 && b.st.bri == 30);
    // Never turn down to 0: the dial stops at one click, and comes back up from there without a dead click
    a.dial = b.dial = true; d.dial = false; run(2000);
    for (int st : {1, 5, 20}) for (int gap : {30, 90, 300}) {
      step = floor = st; match = false; a.st.bri = 80; b.st.bri = 40; for (auto *l : v) { l->gset = l->glide = -1; } tell(); run(1700);
      int least = 100; for (int i = 0; i < 90; i++) { k.turn(-1, now); run(gap); least = std::min({least, a.st.bri, b.st.bri}); }
      run(300); int lo = a.st.bri, lob = b.st.bri; k.turn(1, now); run(300); int up1 = a.st.bri; k.turn(1, now); run(300); int up2 = a.st.bri;
      for (int i = 0; a.st.bri < 80 && i < 90; i++) { k.turn(1, now); run(100); } run(300); int ba = a.st.bri, bb = b.st.bri;
      for (int i = 0; i < 40; i++) { k.turn(1, now); run(60); } run(300);
      printf("     %d%% clicks, one per %d ms: lowest %d/%d, up %d, %d, back to %d/%d, top %d\n", st, gap, lo, lob, up1, up2, ba, bb, a.st.bri);
      ok("stops at one click, never 0, same steps up, balance back, 100 reachable", lo == st && lob >= 1 && least >= 1 && up1 == 2 * st && up2 == 3 * st && ba == 80 && bb == 40 && a.st.bri == 100);
    }
    match = true; k.turn(-9, now); run(500); for (int i = 0; i < 9; i++) { k.turn(-1, now); run(100); } ok("Match all: both stop at 20", a.st.bri == 20 && b.st.bri == 20);
    dialproto::levelTo(v, 3, 8, true); hear(); run(2000); hear(); k.turn(-1, now); run(400); ok("already lower (slider at 3%): turning down doesn't lift it", a.st.bri == 3); k.turn(1, now); run(400); ok("and up goes up", a.st.bri == 23);
    floor = 0; for (int i = 0; i < 3; i++) { k.turn(-1, now); run(300); } ok("switched off: goes to 0", a.st.bri == 0); floor = 20; k.turn(1, now); run(400); ok("switched on at 0: up is 20", a.st.bri == 20);
    match = false; step = 10; floor = 0;
    a.dial = b.dial = d.dial = true; a.st.bri = b.st.bri = d.st.bri = 50;
    a.conn = b.conn = d.conn = false; ok("nothing connected: a light coming on keeps its own level", dialproto::matchLevel(v, &a, true) == -1);
  }
  printf(bad ? "%d FAILED\n" : "all good\n", bad);
  return bad;
}
