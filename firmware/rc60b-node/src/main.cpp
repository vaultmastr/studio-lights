// Studio Lights: SmallRig RC60B Wi-Fi node.
// "Electronic thumb": turns the light's own encoders and presses its buttons electrically, so the
// stock MCU keeps doing thermal derating, battery management and the display.
// Speaks the same WebSocket API as the hub (see firmware/hub/src/main.cpp), as a one-light hub.
#include <Arduino.h>
#include <ArduinoJson.h>
#include <StudioNet.h>
#include "config.h"

using namespace studionet;

// ---------- knob emulation ----------
struct Knob {
  const char *name;
  int pinA, pinB, pinSw, senseA, senseB;
  int minV, maxV, stepV;
  bool invert;
  int pos;       // what we believe the light shows
  int target;    // what the app wants
  volatile int quarter = 0;  // manual turns, in quadrature transitions
  volatile uint8_t last = 3;
};

static Knob kInt{"intensity", PIN_INT_A, PIN_INT_B, PIN_INT_SW, SENSE_INT_A, SENSE_INT_B, INT_MIN, INT_MAX, INT_STEP, INVERT_INT, 50, 50};
static Knob kCct{"cct", PIN_CCT_A, PIN_CCT_B, PIN_CCT_SW, SENSE_CCT_A, SENSE_CCT_B, CCT_MIN, CCT_MAX, CCT_STEP, INVERT_CCT, 5600, 5600};
static volatile bool emitting = false;

static bool on = true;
static int savedBri = 50;        // brightness to restore when switched back on
static String lightName = "RC60B";
static bool homed = false, needHome = HOME_ON_BOOT;
static volatile bool listDirty = true, stateDirty = false;

// Pin level that "closes" a contact. 74LVC07 buffer: LOW. 2N7000 MOSFET per line: HIGH.
static const uint8_t PRESSED = DRIVE_ACTIVE_HIGH ? HIGH : LOW;
static const uint8_t RELEASED = DRIVE_ACTIVE_HIGH ? LOW : HIGH;
static inline void release(int pin) { if (pin >= 0) digitalWrite(pin, RELEASED); }
static inline void assertLow(int pin) { if (pin >= 0) digitalWrite(pin, PRESSED); }

// One detent of quadrature. dir +1 = clockwise (A leads), -1 = counter-clockwise.
static void emitDetent(Knob &k, int dir) {
  if (k.invert) dir = -dir;
  // Asserted-contact sequence from rest (both open): A, A+B, B, none  (CW). Reverse for CCW.
  static const uint8_t cw[4] = {0b01, 0b11, 0b10, 0b00};
  static const uint8_t ccw[4] = {0b10, 0b11, 0b01, 0b00};
  const uint8_t *seq = dir > 0 ? cw : ccw;
  const int phases = DETENT_PHASES == 2 ? 2 : 4;
  emitting = true;
  for (int i = 0; i < 4; i++) {
    if (phases == 2 && (i == 0 || i == 2)) continue;  // half-cycle encoders: rest -> both -> rest
    uint8_t s = seq[i];
    digitalWrite(k.pinA, (s & 0b01) ? PRESSED : RELEASED);
    digitalWrite(k.pinB, (s & 0b10) ? PRESSED : RELEASED);
    delay(STEP_GAP_MS);
  }
  release(k.pinA); release(k.pinB);
  delay(STEP_GAP_MS);
  emitting = false;
}

static void press(int pin, int ms = 80) { assertLow(pin); delay(ms); release(pin); delay(120); }

// ---------- manual knob tracking ----------
// Standard quadrature decode table: index = (last << 2) | now
static const int8_t QDEC[16] = {0, -1, 1, 0, 1, 0, 0, -1, -1, 0, 0, 1, 0, 1, -1, 0};
static void IRAM_ATTR senseIsr(void *arg) {
  Knob *k = (Knob *)arg;
  uint8_t now = (digitalRead(k->senseA) ? 1 : 0) | (digitalRead(k->senseB) ? 2 : 0);
  if (!emitting) k->quarter += QDEC[(k->last << 2) | now];
  k->last = now;
}
static void absorbManual(Knob &k) {
  int detents = k.quarter / DETENT_PHASES;
  if (!detents) return;
  noInterrupts(); k.quarter -= detents * DETENT_PHASES; interrupts();
  if (k.invert) detents = -detents;
  k.pos = constrain(k.pos + detents * k.stepV, k.minV, k.maxV);
  k.target = k.pos;  // the knob wins: the app follows what you did by hand
  if (&k == &kInt) { if (k.pos > 0) { savedBri = k.pos; on = true; } }
  stateDirty = true;
}

static void setupKnob(Knob &k) {
  for (int p : {k.pinA, k.pinB, k.pinSw}) if (p >= 0) { digitalWrite(p, RELEASED); pinMode(p, OUTPUT); digitalWrite(p, RELEASED); }
  if (k.senseA >= 0 && k.senseB >= 0) {
    pinMode(k.senseA, INPUT); pinMode(k.senseB, INPUT);
    k.last = (digitalRead(k.senseA) ? 1 : 0) | (digitalRead(k.senseB) ? 2 : 0);
    if (k.last != 3) Serial.printf("WARNING: %s encoder does not rest with both contacts open (A/B=%d). Parallel injection may not work, see docs.\n", k.name, k.last);
    attachInterruptArg(digitalPinToInterrupt(k.senseA), senseIsr, &k, CHANGE);
    attachInterruptArg(digitalPinToInterrupt(k.senseB), senseIsr, &k, CHANGE);
  }
}

// Overshoot past the minimum so we know exactly where the light is.
static void home() {
  if (!ENDS_CLAMP) { Serial.println("ENDS_CLAMP=false: use Sync instead of Home"); return; }
  int ni = (kInt.maxV - kInt.minV) / kInt.stepV + 10;
  int nc = (kCct.maxV - kCct.minV) / kCct.stepV + 10;
  for (int i = 0; i < max(ni, nc); i++) {
    if (i < ni) emitDetent(kInt, -1);
    if (i < nc) emitDetent(kCct, -1);
  }
  kInt.pos = kInt.minV; kCct.pos = kCct.minV;
  homed = true; needHome = false; stateDirty = true;
  Serial.println("Homed");
}

// Move one detent per knob per call, so new targets from the app take effect immediately.
static void pursue(Knob &k) {
  if (k.pos == k.target) return;
  int dir = k.target > k.pos ? 1 : -1;
  emitDetent(k, dir);
  k.pos = constrain(k.pos + dir * k.stepV, k.minV, k.maxV);
  if (k.pos == k.target) stateDirty = true;
}

// ---------- WebSocket API ----------
static void stateJson(JsonObject s) {
  s["on"] = on; s["mode"] = "cct";
  s["bri"] = on ? kInt.target : savedBri; s["cct"] = kCct.target; s["gm"] = 0; s["hue"] = 0; s["sat"] = 0;
}
static String lightsJson() {
  JsonDocument d; d["t"] = "lights";
  JsonObject o = d["lights"].to<JsonArray>().add<JsonObject>();
  o["id"] = "rc60b"; o["name"] = lightName; o["kind"] = "rc60b"; o["connected"] = homed;
  if (!homed) o["error"] = ENDS_CLAMP ? "Homing…" : "Not synced: open the calibrate page";
  JsonObject c = o["caps"].to<JsonObject>();
  c["rgb"] = false; c["gm"] = false; c["cctMin"] = CCT_MIN; c["cctMax"] = CCT_MAX;
  stateJson(o["state"].to<JsonObject>());
  String s; serializeJson(d, s); return s;
}
static String stateMsg() {
  JsonDocument d; d["t"] = "state"; d["id"] = "rc60b"; stateJson(d["state"].to<JsonObject>());
  String s; serializeJson(d, s); return s;
}
static int snap(Knob &k, int v) { v = constrain(v, k.minV, k.maxV); return k.minV + ((v - k.minV + k.stepV / 2) / k.stepV) * k.stepV; }

static volatile bool reqHome = false, reqStepTest = false, reqMode = false;
static void handleMsg(const char *data, size_t len) {
  JsonDocument m;
  if (deserializeJson(m, data, len)) return;
  String t = m["t"] | "";
  if (t == "set") {
    if (m["cct"].is<int>()) kCct.target = snap(kCct, m["cct"]);
    if (m["bri"].is<int>()) { int b = snap(kInt, m["bri"]); if (b > 0) savedBri = b; if (on) kInt.target = b; }
    if (m["on"].is<bool>()) { on = m["on"]; kInt.target = on ? savedBri : kInt.minV; }
    stateDirty = true;
  } else if (t == "config") {
    if (m["name"].is<const char *>()) { lightName = m["name"].as<String>(); prefs.putString("name", lightName); listDirty = true; }
  } else if (t == "home") reqHome = true;
  else if (t == "steptest") reqStepTest = true;
  else if (t == "mode") reqMode = true;
  else if (t == "sync") {  // "the light currently shows bri / cct"
    if (m["bri"].is<int>()) kInt.pos = kInt.target = snap(kInt, m["bri"]);
    if (m["cct"].is<int>()) kCct.pos = kCct.target = snap(kCct, m["cct"]);
    homed = true; needHome = false; listDirty = true;
  }
}
static void onWsEvent(AsyncWebSocket *, AsyncWebSocketClient *client, AwsEventType type, void *arg, uint8_t *data, size_t len) {
  if (type == WS_EVT_CONNECT) {
    JsonDocument d; d["t"] = "hello"; d["name"] = hostName; d["kind"] = "node";
    String s; serializeJson(d, s); client->text(s); client->text(lightsJson());
  }
  if (type == WS_EVT_DATA) {
    auto *info = (AwsFrameInfo *)arg;
    if (info->final && info->index == 0 && info->len == len && info->opcode == WS_TEXT) handleMsg((const char *)data, len);
  }
}

static const char CAL_HTML[] PROGMEM = R"HTML(<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1">
<title>RC60B calibrate</title><style>body{font:16px system-ui;background:#111214;color:#eee;max-width:460px;margin:24px auto;padding:0 16px}
button{font:inherit;padding:10px 14px;margin:4px 4px 4px 0;border-radius:8px;border:0;background:#ffb547;color:#1a1205;font-weight:600}
input{font:inherit;width:90px;padding:8px;border-radius:8px;border:1px solid #333;background:#1b1c1f;color:#eee}p{color:#aaa}</style></head><body>
<h2>RC60B calibrate</h2>
<p><b>Step test</b> sends 10 intensity steps up. The screen should move exactly 10%. If it moves more, raise STEP_GAP_MS in config.h.</p>
<button onclick="go({t:'steptest'})">Step test</button>
<p><b>Home</b> drives both knobs to the minimum, so the node knows where the light is.</p>
<button onclick="go({t:'home'})">Home</button>
<p><b>Sync</b>: type what the light's screen shows right now.</p>
<input id=b type=number placeholder="% e.g. 50"> <input id=c type=number step=100 placeholder="K e.g. 5600">
<button onclick="go({t:'sync',bri:+b.value,cct:+c.value})">Sync</button>
<p><b>Mode</b> presses the MODE button once.</p><button onclick="go({t:'mode'})">Press MODE</button>
<p id=s></p><p><a style="color:#ffb547" href="/">Back to the lights app</a></p>
<script>const ws=new WebSocket('ws://'+location.host+'/ws');ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.t=='state'||m.t=='lights'){const st=m.state||m.lights[0].state;s.textContent='Node thinks: '+st.bri+'% / '+st.cct+'K'}};
function go(o){ws.send(JSON.stringify(o))}</script></body></html>)HTML";

// ---------- main ----------
void setup() {
  Serial.begin(115200);
  delay(200);
  setupKnob(kInt);
  setupKnob(kCct);
  if (PIN_MODE >= 0) { digitalWrite(PIN_MODE, RELEASED); pinMode(PIN_MODE, OUTPUT); digitalWrite(PIN_MODE, RELEASED); }
  studionet::begin("rc60b-1", false);
  lightName = prefs.getString("name", hostName);
  kCct.target = snap(kCct, prefs.getInt("cct", 5600));
  savedBri = prefs.getInt("bri", 50); kInt.target = savedBri;
  server.on("/calibrate", HTTP_GET, [](AsyncWebServerRequest *r) { r->send(200, "text/html", FPSTR(CAL_HTML)); });
  ws.onEvent(onWsEvent);
  studionet::start();
}

void loop() {
  studionet::loop();
  static const uint32_t bootAt = millis();
  if (needHome && millis() - bootAt > BOOT_SETTLE_MS) { home(); listDirty = true; }
  if (reqHome) { reqHome = false; home(); listDirty = true; }
  if (reqMode) { reqMode = false; press(PIN_MODE); }
  if (reqStepTest) {
    reqStepTest = false;
    for (int i = 0; i < 10; i++) emitDetent(kInt, +1);
    kInt.pos = constrain(kInt.pos + 10 * kInt.stepV, kInt.minV, kInt.maxV);
    kInt.target = kInt.pos; stateDirty = true;
  }

  absorbManual(kInt);
  absorbManual(kCct);
  if (homed) { pursue(kInt); pursue(kCct); }

  static uint32_t lastPush = 0, lastSave = 0;
  if (listDirty) { listDirty = false; ws.textAll(lightsJson()); }
  if (stateDirty && millis() - lastPush > 100) {
    stateDirty = false; lastPush = millis(); ws.textAll(stateMsg());
  }
  if (millis() - lastSave > 10000) {  // keep last values for the next power-up
    lastSave = millis();
    if (prefs.getInt("cct", 0) != kCct.target) prefs.putInt("cct", kCct.target);
    if (prefs.getInt("bri", 0) != savedBri) prefs.putInt("bri", savedBri);
  }
  delay(1);
}
