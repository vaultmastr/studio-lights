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
}  // namespace dialproto
