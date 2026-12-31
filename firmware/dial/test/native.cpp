// Checks the dial's thinking without hardware, against a stand-in for the hub and its lights.
// g++ -std=c++17 -I../src -I../../common/DialProto -I<ArduinoJson/src> native.cpp && ./a.out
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
  printf(bad ? "%d FAILED\n" : "all good\n", bad);
  return bad;
}
