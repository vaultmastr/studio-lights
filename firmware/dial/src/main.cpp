// Studio Lights dial. Turn: dims the lights ticked for the dial in the app (Hub > Dial), keeping the
// balance between them. Press: those lights off, press again: back on. Every other light is left alone.
//
// Board: Seeed XIAO ESP32S3 with its external antenna fitted. Keyestudio rotary encoder:
//   CLK -> D3   DT -> D4   SW -> D5   VCC -> 3V3 (never 5V)   GND -> GND
//
// It joins the hub's own StudioLights Wi-Fi by itself. Nothing to set up. Built for no lag:
// contacts are read by interrupt, Wi-Fi power saving is off, levels go by UDP the moment they
// change (at most every 20 ms, always the newest), and Wi-Fi work runs on the other core.
//
// USB serial commands (115200), kept across restarts:
//   status        what it sees            flip          turn direction the other way round
//   steps 2 / 4   if one click counts double / as nothing
//   pass <text>   the hub's hotspot password, if it was changed from the standard one
#include <Arduino.h>
#include <Preferences.h>
#include <WebSocketsClient.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <algorithm>
#include <DialProto.h>
#include "dial.h"

#ifndef FW_VERSION
#define FW_VERSION "dev"
#endif
static const int PIN_CLK = D3, PIN_DT = D4, PIN_SW = D5, PIN_LED = LED_BUILTIN;  // LED: lit when LOW
static const char *SSID = "StudioLights";

static Preferences prefs;
static dial::Knob knob;
static dial::Button button;
static dial::Core core;
static SemaphoreHandle_t mtx;
struct Lock { Lock() { xSemaphoreTake(mtx, portMAX_DELAY); } ~Lock() { xSemaphoreGive(mtx); } };
static WebSocketsClient link_;
static WiFiUDP udp;
static volatile bool linked = false;
static bool flip = false;
static String pass;

// ---------- knob, by interrupt: no click is ever missed, whatever else is going on ----------
static volatile int clicks = 0;
static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
static void IRAM_ATTR onKnob() {
  portENTER_CRITICAL_ISR(&mux);
  clicks += knob.update(digitalRead(PIN_CLK), digitalRead(PIN_DT));
  portEXIT_CRITICAL_ISR(&mux);
}
static int takeClicks() { portENTER_CRITICAL(&mux); int c = clicks; clicks = 0; portEXIT_CRITICAL(&mux); return flip ? -c : c; }

// ---------- Wi-Fi and the link to the hub: own task, so a slow join never holds up the knob ----------
struct Msg { String s; bool levels; uint32_t at; };
static std::vector<Msg> certain;  // messages for the WebSocket
static const uint32_t STALE_MS = 3000;  // a press or turn from longer ago must not suddenly happen when the link comes back
static void onLink(WStype_t type, uint8_t *p, size_t len) {
  if (type == WStype_CONNECTED) {
    linked = true;
    link_.sendTXT("{\"t\":\"dial\",\"version\":\"" FW_VERSION "\"}");
    Lock lk; core.relinked(millis());
    Serial.println("Linked to the hub");
  } else if (type == WStype_DISCONNECTED) {
    if (linked) Serial.println("Lost the hub");
    linked = false;
  } else if (type == WStype_TEXT) {
    // Only the light list and changes matter here; scenes are big, so they are skipped unread.
    if (len < 12 || (strncmp((const char *)p, "{\"t\":\"lights\"", 13) && strncmp((const char *)p, "{\"t\":\"state\"", 12))) return;
    JsonDocument m;
    if (deserializeJson(m, (const char *)p, len)) return;
    Lock lk; core.hear(m.as<JsonObjectConst>(), millis());
  }
}
static void netTask(void *) {
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);  // joining is handled below, faster
  WiFi.setHostname("studiolights-dial");
  WiFi.setSleep(false);          // power saving would hold packets back by up to 100 ms or more
  WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN); WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
  uint8_t bssid[6]; int ch = prefs.getInt("ch", 0);
  bool known = prefs.getBytes("bssid", bssid, 6) == 6 && ch > 0;
  bool quick = known, begun = false, was = false; uint32_t tryAt = 0;
  link_.onEvent(onLink);
  link_.setReconnectInterval(500);
  link_.enableHeartbeat(3000, 2500, 2);
  for (;;) {
    bool on = WiFi.status() == WL_CONNECTED;
    uint32_t now = millis();
    if (on && !was) {
      was = true;
      WiFi.setTxPower(WIFI_POWER_15dBm);  // softer current spikes: kinder to the small battery
      memcpy(bssid, WiFi.BSSID(), 6);
      if (!known || ch != WiFi.channel() || !quick) { ch = WiFi.channel(); prefs.putInt("ch", ch); prefs.putBytes("bssid", bssid, 6); }
      known = quick = true;
      Serial.printf("On %s, channel %d, signal %d\n", SSID, ch, WiFi.RSSI());
      if (begun) link_.disconnect();
      link_.begin(WiFi.gatewayIP().toString(), 80, "/ws"); begun = true;
    } else if (!on) {
      if (was) { was = false; linked = false; tryAt = 0; quick = known; Serial.println("Off the hub's Wi-Fi, joining again"); }
      // First straight to where the hub was last time (well under a second), else look on every channel.
      if (!tryAt || now - tryAt > (quick ? 2500u : 9000u)) {
        if (tryAt) quick = quick ? false : known;
        tryAt = now | 1;
        WiFi.disconnect(false); vTaskDelay(pdMS_TO_TICKS(20));
        const char *pw = pass.length() ? pass.c_str() : nullptr;
        if (quick) WiFi.begin(SSID, pw, ch, bssid); else WiFi.begin(SSID, pw);
      }
    }
    if (on) {
      link_.loop();
      std::vector<Msg> out;
      if (linked) { Lock lk; out.swap(certain); }
      for (auto &m : out) if (millis() - m.at < STALE_MS) link_.sendTXT(m.s);
    }
    vTaskDelay(pdMS_TO_TICKS(on ? 2 : 20));
  }
}

// ---------- sending ----------
static void fast(const std::string &s) {
  if (WiFi.status() != WL_CONNECTED) return;
  udp.beginPacket(WiFi.gatewayIP(), dialproto::PORT);
  udp.write((const uint8_t *)s.data(), s.size());
  udp.endPacket();
}
// The newest levels and the newest press wait here for the link; a newer one replaces an older one.
static void sure(const std::string &s, bool levels) {
  Lock lk;
  certain.erase(std::remove_if(certain.begin(), certain.end(), [levels](const Msg &m) { return m.levels == levels; }), certain.end());
  certain.push_back({s.c_str(), levels, millis()});
}

static void serialCommands() {
  static String line;
  while (Serial.available()) {
    char c = Serial.read();
    if (c != '\n' && c != '\r') { if (line.length() < 80) line += c; continue; }
    if (line == "flip") { flip = !flip; prefs.putBool("flip", flip); Serial.println(flip ? "Direction: flipped" : "Direction: normal"); }
    else if (line == "steps 2" || line == "steps 4") { knob.perClick = line.endsWith("2") ? 2 : 4; prefs.putUChar("steps", knob.perClick); Serial.printf("Steps per click: %u\n", knob.perClick); }
    else if (line.startsWith("pass ") || line == "pass") { pass = line.length() > 5 ? line.substring(5) : ""; prefs.putString("pass", pass); Serial.println("Password saved. Restarting"); delay(200); ESP.restart(); }
    else if (line == "status") {
      Lock lk;
      Serial.printf("Dial %s: Wi-Fi %s (signal %d), hub %s, %u ticked light(s), level %.0f%%, %d%% per click, press %s\n", FW_VERSION, WiFi.status() == WL_CONNECTED ? "on" : "off", WiFi.RSSI(),
                    linked ? "linked" : "not linked", (unsigned)core.lights.size(), core.at(), core.stepSize, core.lock ? "locked" : "on");
      for (auto &l : core.lights) Serial.printf("  %s %s %d%%\n", l.id.c_str(), l.on ? "on" : "off", l.seen);
    }
    line = "";
  }
}

void setup() {
  Serial.begin(115200);
  Serial.setTxTimeoutMs(0);  // never wait for a computer that isn't there
  setCpuFrequencyMhz(160);
  prefs.begin("dial", false);
  flip = prefs.getBool("flip", false); knob.perClick = prefs.getUChar("steps", 4); pass = prefs.getString("pass", "abcd1234");
  mtx = xSemaphoreCreateMutex();
  core.session = (esp_random() & 0x7fffffffu) | 1;
  pinMode(PIN_LED, OUTPUT);
  pinMode(PIN_CLK, INPUT_PULLUP); pinMode(PIN_DT, INPUT_PULLUP); pinMode(PIN_SW, INPUT_PULLUP);
  onKnob(); clicks = 0;
  attachInterrupt(PIN_CLK, onKnob, CHANGE); attachInterrupt(PIN_DT, onKnob, CHANGE);
  xTaskCreatePinnedToCore(netTask, "net", 8192, nullptr, 1, nullptr, 0);
  Serial.printf("Studio Lights dial %s\n", FW_VERSION);
}

void loop() {
  uint32_t now = millis();
  serialCommands();
  bool pressed = button.update(digitalRead(PIN_SW) == LOW, now);
  int c = takeClicks();
  if (button.down()) c = 0;  // pushing the knob often nudges it: that's not a turn
  if (c) Serial.printf("turn %+d\n", c);
  if (pressed) Serial.println("press");

  std::string msg; dial::Core::Send what; std::string sw;
  {
    Lock lk;
    if (c) core.turn(c, now);
    if (pressed && core.press(now)) sw = core.switches();
    what = core.tick(now);
    if (what != dial::Core::NOTHING) msg = core.levels();
  }
  if (sw.size()) { fast(sw); sure(sw, false); }
  if (what != dial::Core::NOTHING) fast(msg);
  if (what == dial::Core::SETTLED) sure(msg, true);

  // The board's own light: blinks while looking for the hub, steady when linked.
  digitalWrite(PIN_LED, linked || (now / 300) % 2 ? LOW : HIGH);
  delay(2);
}
