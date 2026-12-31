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
  { // the hub's side: the group's lights with the code the hub really uses, and the dial as it is
    struct ML { std::string id; bool dial = true, forgotten = false, conn = true, dirty = false, powerDirty = false, tell = false, lit = false, gon = true; uint32_t toldAt = 0; struct { bool on = true; int bri = 0; } st; int glide = -1, glideBy = 2, gset = -1; float share = 1; bool reached() const { return conn; } };
    struct World {
      ML a, b, c, d; std::vector<ML *> v{&a, &b, &c, &d}; Core k; uint32_t now = 1000; dialproto::Seen seen; dialproto::DialSide side;
      bool match = true, rev = false; int step = 10, floor = 0, jump = 0, least = 100; std::vector<int> path;
      World() { a.id = "a"; b.id = "b"; c.id = "c"; d.id = "d"; }
      void hear(const std::string &s) { JsonDocument j; deserializeJson(j, s); k.hear(j.as<JsonObjectConst>(), now); }
      void take(const std::string &s) { JsonDocument j; deserializeJson(j, s); JsonObjectConst m = j.as<JsonObjectConst>(); if (!seen.fresh(m["s"] | 0u, m["n"] | 0u)) return; side.turned(v, m, 8, match, floor, rev, step > 1); side.pressed(v, m); }
      void run(int ms) {
        for (int i = 0; i < ms; i += 2) {
          now += 2; int was = a.st.bri;
          if (k.tick(now) != Core::NOTHING) take(k.levels());
          if (now % 20 == 0) { side.run(v, 8, match); dialproto::glideAll(v); }
          std::string none, all; if (side.next(v, false, step, rev, now, none, all)) { if (none.size()) hear(none); hear(all); }
          if (a.st.bri != was) { path.push_back(a.st.bri); jump = std::max(jump, abs(a.st.bri - was)); }
          least = std::min({least, a.st.bri, b.st.bri});
        }
      }
      void click(int n, int ms) { k.turn(n, now); run(ms); }
      void press() { if (k.press(now)) take(k.switches()); run(200); }
      void set(int x, int y) { side.stop(); a.st.bri = x; b.st.bri = y; a.glide = b.glide = -1; run(1800); path.clear(); jump = 0; least = 100; }
      void slider(int x) { side.stop(); dialproto::levelTo(v, x, 8, match); }
    };
    { World w; w.a.st.bri = 80; w.b.st.bri = 40; w.c.st.bri = 100; w.c.st.on = false; w.d.st.bri = 66; w.d.dial = false; w.side.linked(w.now); w.run(1000);
      ok("linking changes no light", w.a.st.bri == 80 && w.b.st.bri == 40 && w.d.st.bri == 66);
      dialproto::levelTo(w.v, dialproto::matchLevel(w.v, (ML *)nullptr), 2, true); w.run(300); ok("match on: fades, not there yet at 0.3 s", w.b.st.bri > 60 && w.b.st.bri < 80); w.run(2500);
      ok("then all are at the brightest one that's on", w.a.st.bri == 80 && w.b.st.bri == 80 && w.c.st.bri == 80);
      ok("the light that's off stays off, the one outside the group stays put", !w.c.st.on && !w.c.dirty && w.d.st.bri == 66);
      w.click(-1, 400); ok("one 10% click: all at 70", w.a.st.bri == 70 && w.b.st.bri == 70 && w.c.st.bri == 70); w.run(2000);
      w.b.st.bri = 20; w.click(1, 400); ok("a turn brings a stray one back", w.a.st.bri == 80 && w.b.st.bri == 80);
      for (int i = 0; i < 12; i++) w.click(-1, 60); w.run(1200); ok("down to 0 together", w.a.st.bri == 0 && w.b.st.bri == 0);
      for (int i = 0; i < 12; i++) w.click(1, 60); w.run(1200); ok("up to 100 together", w.a.st.bri == 100 && w.b.st.bri == 100);
      w.a.conn = w.b.conn = false; w.c.st.on = false; ok("nothing connected: a light coming on keeps its own level", dialproto::matchLevel(w.v, &w.a, true) == -1); }
    { World w; w.match = false; w.c.dial = w.d.dial = false; w.d.st.bri = 20; w.side.linked(w.now); w.run(500); w.set(80, 40);
      w.slider(40); w.run(500); ok("slider to 40: 80/40 becomes 40/20", w.a.st.bri == 40 && w.b.st.bri == 20);
      w.click(1, 400); ok("then a click straight after: 50/25", w.a.st.bri == 50 && w.b.st.bri == 25);
      for (int i = 50; i >= 0; i--) { w.slider(i); w.run(20); } w.run(300); ok("slider down to 0: both 0", !w.a.st.bri && !w.b.st.bri);
      for (int i = 0; i < 6; i++) w.click(1, 300); ok("knob up from 0 keeps the balance: 60/30", w.a.st.bri == 60 && w.b.st.bri == 30);
      w.set(60, 60); w.slider(30); w.run(400); ok("one changed by hand is the new balance", w.a.st.bri == 30 && w.b.st.bri == 30);
      w.set(80, 40); w.slider(0); w.run(400); w.a.st.on = false; w.run(200); w.click(1, 1000); ok("at 0, the brightest switched off: the other one follows the knob", w.b.st.bri == 10); w.a.st.on = true;
      w.set(30, 30); w.side.stop(); w.a.dial = w.b.dial = false; w.d.dial = true; for (auto *l : w.v) { l->gset = -1; l->share = 1; } w.run(100);
      ok("switching group changes no light", w.d.st.bri == 20 && w.a.st.bri == 30); w.click(1, 400); ok("the dial starts from the new group's level: 20 to 30", w.d.st.bri == 30 && w.a.st.bri == 30); }
    for (bool rev : {false, true}) for (int st : {1, 5, 20}) for (int gap : {30, 90, 500}) {
      World w; w.match = false; w.rev = rev; w.c.dial = w.d.dial = false; w.step = w.floor = st; w.side.linked(w.now); w.run(500); w.set(80, 40); int up = rev ? -1 : 1;
      for (int i = 0; i < 90; i++) w.click(-up, gap); w.run(700);
      int lo = w.a.st.bri, lob = w.b.st.bri; w.click(up, 500); int up1 = w.a.st.bri; w.click(up, 500); int up2 = w.a.st.bri;
      for (int i = 0; w.a.st.bri < 80 && i < 90; i++) w.click(up, 500); int ba = w.a.st.bri, bb = w.b.st.bri; for (int i = 0; i < 60; i++) w.click(up, 60); w.run(700);
      bool y = lo == st && lob >= 1 && w.least >= 1 && up1 == 2 * st && up2 == 3 * st && ba == 80 && bb == 40 && w.a.st.bri == 100;
      if (!y) printf("     lowest %d/%d (%d), up %d, %d, back to %d/%d, top %d\n", lo, lob, w.least, up1, up2, ba, bb, w.a.st.bri);
      char t[160]; snprintf(t, sizeof t, "%d%% clicks every %d ms%s: stops at one click, same steps up, balance back, 100 reachable", st, gap, rev ? ", reversed" : ""); ok(t, y);
    }
    { World w; w.c.dial = w.d.dial = false; w.step = w.floor = 20; w.side.linked(w.now); w.run(500); w.set(3, 3);
      w.click(-1, 500); ok("already lower (3%): turning down doesn't lift it", w.a.st.bri == 3); w.click(1, 600); ok("and up goes up", w.a.st.bri == 23);
      w.floor = 0; for (int i = 0; i < 3; i++) w.click(-1, 500); ok("switched off: goes to 0", w.a.st.bri == 0); w.floor = 20; w.click(1, 600); ok("switched on at 0: up is 20", w.a.st.bri == 20); }
    for (int st : {5, 20}) { // smooth clicks
      World w; w.c.dial = w.d.dial = false; w.step = st; w.side.linked(w.now); w.run(500); w.set(40, 40);
      uint32_t t0 = w.now; w.k.turn(1, w.now); while (w.path.empty() && w.now - t0 < 500) w.run(2); int first = w.now - t0; while (w.a.st.bri != 40 + st && w.now - t0 < 2000) w.run(2);
      printf("     a %d%% click: first step after %d ms, done after %d ms, biggest step %d%%\n", st, first, (int)(w.now - t0), w.jump);
      ok("it runs through every 1%, starting at once", first <= 6 && w.jump == 1 && (int)w.path.size() == st && w.now - t0 <= st * 20u + 60);
    }
    { World w; w.c.dial = w.d.dial = false; w.step = 20; w.side.linked(w.now); w.run(500); w.set(20, 20);
      w.click(1, 100); int at = w.a.st.bri; w.k.turn(-1, w.now); w.run(80); ok("turning back half way turns around at once", at > 22 && at < 30 && w.a.st.bri < at); w.run(500); ok("and ends where it began", w.a.st.bri == 20);
      w.set(0, 0); uint32_t t0 = w.now; for (int i = 0; i < 5; i++) w.click(1, 20); while (w.a.st.bri < 100 && w.now - t0 < 5000) w.run(2);
      printf("     hard spin 0 to 100: %d ms, biggest step %d%%\n", (int)(w.now - t0), w.jump); ok("a hard spin keeps up", w.now - t0 < 1300 && w.jump <= 5);
      w.click(-1, 100); w.slider(50); w.run(600); ok("the slider takes over from a running click", w.a.st.bri == 50); w.click(1, 600); ok("and the knob carries on from there", w.a.st.bri == 70); }
    { World w; w.c.dial = false; w.d.dial = true; w.match = false; w.d.st.on = false; w.side.linked(w.now); w.run(500); w.set(50, 25);
      w.press(); ok("press: the group goes off", !w.a.st.on && !w.b.st.on); w.press(); ok("press again: back to what was on", w.a.st.on && w.b.st.on && !w.d.st.on && w.a.st.bri == 50 && w.b.st.bri == 25);
      w.run(2000); w.a.st.on = w.b.st.on = false; w.run(2000); w.press(); ok("all off from the app: press switches them all on", w.a.st.on && w.b.st.on && w.d.st.on);
      w.run(2000); w.rev = true; w.run(200); w.click(1, 400); ok("reversed mid-shoot: clockwise now dims, no jump", w.a.st.bri == 40 && w.b.st.bri == 20); w.press(); ok("press works reversed", !w.a.st.on); }
    { World w; w.c.dial = w.d.dial = false; w.side.linked(w.now); w.run(500); w.set(50, 50); // the link drops during a turn
      w.k.turn(2, w.now); for (int i = 0; i < 60; i++) { w.now += 2; w.k.tick(w.now); } w.side.linked(w.now); w.k.relinked(w.now); w.run(1500); ok("a turn made while the link was down still arrives", w.a.st.bri == 70); }
  }
  printf(bad ? "%d FAILED\n" : "all good\n", bad);
  return bad;
}
