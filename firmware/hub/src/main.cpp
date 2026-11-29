// Studio Lights ESP32 hub.
// Holds Bluetooth links to Neewer lights and exposes them over Wi-Fi (WebSocket /ws),
// and serves the web app itself, so any phone or laptop on the network can drive the lights.
//
// WebSocket API (JSON text frames), shared with the RC60B node:
//   app -> hub  {"t":"set","id":"<id>","on":true,"mode":"cct"|"hsi","bri":0-100,"cct":K,"gm":-50..50,"hue":0-360,"sat":0-100}
//               {"t":"scan"}   {"t":"forget","id":"<id>"}   {"t":"config","id":"<id>","name":"..","cfg":{..}}
//   hub -> app  {"t":"hello","name":"..","kind":"hub"}
//               {"t":"lights","lights":[{id,name,kind,connected,error,mac,caps:{rgb,gm,cctMin,cctMax},cfg:{..},state:{..}}]}
//               {"t":"state","id":"<id>","state":{..}}   {"t":"error","msg":".."}
#include <Arduino.h>
#include <NimBLEDevice.h>
#include <ArduinoJson.h>
#include <StudioNet.h>
#include <vector>
#include "neewer.h"

using namespace studionet;

static const uint32_t RECONNECT_MS = 8000;  // retry a lost light this often
static const uint32_t WRITE_GAP_MS = 20;     // min gap between packets to one light
static const uint32_t SCAN_SECONDS = 8;

struct Light {
  String id;        // MAC without colons, stable
  String addr;      // "aa:bb:cc:dd:ee:ff"
  uint8_t addrType = BLE_ADDR_PUBLIC;
  String bleName, name;
  NeewerCfg cfg;
  LightState st;
  NimBLEClient *client = nullptr;
  NimBLERemoteCharacteristic *ctl = nullptr;
  bool dirty = false, powerDirty = true, forgotten = false;
  uint32_t lastTry = 0;
  String err;
};

static std::vector<Light *> lights;
static SemaphoreHandle_t mtx;
struct Lock { Lock() { xSemaphoreTake(mtx, portMAX_DELAY); } ~Lock() { xSemaphoreGive(mtx); } };

static volatile bool listDirty = true, saveDirty = false, scanning = false, scanRequested = false;
static uint32_t saveAt = 0;
struct Found { std::string addr; uint8_t type; std::string name; };
static std::vector<Found> found;  // filled by scan callback, consumed in loop

static Light *findLight(const String &id) {
  for (auto *l : lights) if (l->id == id && !l->forgotten) return l;
  return nullptr;
}

static void parseMac(const String &addr, uint8_t out[6]) {
  for (int i = 0; i < 6; i++) out[i] = (uint8_t)strtol(addr.substring(i * 3, i * 3 + 2).c_str(), nullptr, 16);
}

// ---------- JSON ----------
static void cfgToJson(const NeewerCfg &c, JsonObject o) {
  o["profile"] = profileName(c.profile); o["rgb"] = c.rgb; o["gm"] = c.gm;
  o["cctMin"] = c.cctMin; o["cctMax"] = c.cctMax; o["model"] = c.model;
}
static void stateToJson(const LightState &s, JsonObject o) {
  o["on"] = s.on; o["mode"] = s.hsi ? "hsi" : "cct"; o["bri"] = s.bri; o["cct"] = s.cct;
  o["gm"] = s.gm; o["hue"] = s.hue; o["sat"] = s.sat;
}
static void stateFromJson(LightState &s, JsonVariantConst v) {
  if (v["on"].is<bool>()) s.on = v["on"];
  if (v["mode"].is<const char *>()) s.hsi = String((const char *)v["mode"]) == "hsi";
  if (v["bri"].is<int>()) s.bri = clampi(v["bri"], 0, 100);
  if (v["cct"].is<int>()) s.cct = clampi(v["cct"], 1500, 12000);
  if (v["gm"].is<int>()) s.gm = clampi(v["gm"], -50, 50);
  if (v["hue"].is<int>()) s.hue = clampi(v["hue"], 0, 360);
  if (v["sat"].is<int>()) s.sat = clampi(v["sat"], 0, 100);
}
static void cfgFromJson(NeewerCfg &c, JsonVariantConst v) {
  if (v["profile"].is<const char *>()) c.profile = profileFrom(v["profile"].as<String>());
  if (v["rgb"].is<bool>()) c.rgb = v["rgb"];
  if (v["gm"].is<bool>()) c.gm = v["gm"];
  if (v["cctMin"].is<int>()) c.cctMin = clampi(v["cctMin"], 1500, 12000);
  if (v["cctMax"].is<int>()) c.cctMax = clampi(v["cctMax"], c.cctMin, 12000);
  if (v["model"].is<const char *>()) c.model = v["model"].as<String>();
}

static String lightsJson() {
  JsonDocument doc;
  doc["t"] = "lights";
  JsonArray arr = doc["lights"].to<JsonArray>();
  Lock lk;
  for (auto *l : lights) {
    if (l->forgotten) continue;
    JsonObject o = arr.add<JsonObject>();
    o["id"] = l->id; o["name"] = l->name; o["kind"] = "neewer"; o["bleName"] = l->bleName;
    o["mac"] = l->addr; o["connected"] = l->ctl != nullptr;
    if (l->err.length()) o["error"] = l->err;
    JsonObject caps = o["caps"].to<JsonObject>();
    caps["rgb"] = l->cfg.rgb; caps["gm"] = l->cfg.gm; caps["cctMin"] = l->cfg.cctMin; caps["cctMax"] = l->cfg.cctMax;
    cfgToJson(l->cfg, o["cfg"].to<JsonObject>());
    stateToJson(l->st, o["state"].to<JsonObject>());
  }
  String out; serializeJson(doc, out); return out;
}

// ---------- persistence ----------
static void saveLights() {
  JsonDocument doc;
  JsonArray arr = doc.to<JsonArray>();
  {
    Lock lk;
    for (auto *l : lights) {
      if (l->forgotten) continue;
      JsonObject o = arr.add<JsonObject>();
      o["addr"] = l->addr; o["type"] = l->addrType; o["ble"] = l->bleName; o["name"] = l->name;
      cfgToJson(l->cfg, o["cfg"].to<JsonObject>());
      stateToJson(l->st, o["st"].to<JsonObject>());
    }
  }
  String s; serializeJson(doc, s);
  prefs.putString("lights", s);
  Serial.printf("Saved %u lights\n", (unsigned)arr.size());
}
static Light *addLight(const String &addr, uint8_t type, const String &bleName) {
  Light *l = new Light();
  l->addr = addr; l->addr.toLowerCase(); l->addrType = type; l->bleName = bleName;
  l->id = l->addr; l->id.replace(":", "");
  l->cfg = guessNeewer(bleName);
  parseMac(l->addr, l->cfg.mac);
  l->name = bleName.length() ? bleName : l->id;
  lights.push_back(l);
  return l;
}
static void loadLights() {
  JsonDocument doc;
  if (deserializeJson(doc, prefs.getString("lights", "[]"))) return;
  for (JsonObject o : doc.as<JsonArray>()) {
    Light *l = addLight(o["addr"].as<String>(), o["type"] | 0, o["ble"].as<String>());
    l->name = o["name"] | l->name.c_str();
    cfgFromJson(l->cfg, o["cfg"]);
    stateFromJson(l->st, o["st"]);
  }
  Serial.printf("Loaded %u lights\n", (unsigned)lights.size());
}
static void markSave() { saveDirty = true; saveAt = millis() + 5000; }

// ---------- WebSocket ----------
static void sendHello(AsyncWebSocketClient *c) {
  JsonDocument d; d["t"] = "hello"; d["name"] = hostName; d["kind"] = "hub";
  String s; serializeJson(d, s); c->text(s);
}
static void broadcastState(Light *l) {
  JsonDocument d; d["t"] = "state"; d["id"] = l->id;
  stateToJson(l->st, d["state"].to<JsonObject>());
  String s; serializeJson(d, s); ws.textAll(s);
}

static void handleMsg(AsyncWebSocketClient *client, const char *data, size_t len) {
  JsonDocument m;
  if (deserializeJson(m, data, len)) return;
  String t = m["t"] | "";
  if (t == "scan") { scanRequested = true; return; }
  String id = m["id"] | "";
  Light *l;
  {
    Lock lk;
    l = findLight(id);
    if (!l) return;
    if (t == "set") {
      bool wasOn = l->st.on;
      stateFromJson(l->st, m.as<JsonVariantConst>());
      if (l->st.on != wasOn) l->powerDirty = true;
      l->dirty = true;
    } else if (t == "config") {
      if (m["name"].is<const char *>()) l->name = m["name"].as<String>();
      if (m["cfg"].is<JsonObject>()) cfgFromJson(l->cfg, m["cfg"]);
      l->dirty = true; l->powerDirty = true; listDirty = true;
    } else if (t == "forget") {
      l->forgotten = true;  // removed by loop(), which owns the BLE client
      l = nullptr; listDirty = true;
    }
  }
  markSave();
  if (t == "set" && l) broadcastState(l);
}

static void onWsEvent(AsyncWebSocket *, AsyncWebSocketClient *client, AwsEventType type, void *arg, uint8_t *data, size_t len) {
  if (type == WS_EVT_CONNECT) { sendHello(client); client->text(lightsJson()); }
  if (type == WS_EVT_DATA) {
    auto *info = (AwsFrameInfo *)arg;
    if (info->final && info->index == 0 && info->len == len && info->opcode == WS_TEXT) handleMsg(client, (const char *)data, len);
  }
}

// ---------- BLE ----------
class ScanCB : public NimBLEAdvertisedDeviceCallbacks {
  void onResult(NimBLEAdvertisedDevice *d) override {
    std::string name = d->getName();
    bool svc = d->isAdvertisingService(NimBLEUUID(NEEWER_SVC));
    if (!svc && !looksLikeNeewer(name)) return;
    Lock lk;
    found.push_back({d->getAddress().toString(), d->getAddress().getType(), name});
  }
};
static ScanCB scanCB;
static void onScanEnd(NimBLEScanResults) { scanning = false; }

static void startScan() {
  if (scanning) return;
  scanning = true;
  Serial.println("BLE scan…");
  NimBLEScan *scan = NimBLEDevice::getScan();
  scan->setAdvertisedDeviceCallbacks(&scanCB, false);
  scan->setActiveScan(true);
  scan->setInterval(97); scan->setWindow(67);
  scan->start(SCAN_SECONDS, onScanEnd, false);
}

static void absorbFound() {
  bool added = false;
  {
    Lock lk;
    for (auto &f : found) {
      String id = String(f.addr.c_str()); id.replace(":", "");
      if (findLight(id)) continue;
      Light *l = addLight(f.addr.c_str(), f.type, f.name.c_str());
      Serial.printf("New light %s (%s) -> %s\n", l->name.c_str(), l->addr.c_str(), profileName(l->cfg.profile));
      added = true;
    }
    found.clear();
  }
  if (added) { listDirty = true; markSave(); }
}

static void connectLight(Light *l) {
  l->lastTry = millis();
  if (!l->client) {
    l->client = NimBLEDevice::createClient();
    if (!l->client) { l->err = "No free BLE connection slots"; return; }
    l->client->setConnectTimeout(4);
    l->client->setConnectionParams(12, 24, 0, 300);
  }
  Serial.printf("Connecting %s…\n", l->name.c_str());
  if (!l->client->connect(NimBLEAddress(std::string(l->addr.c_str()), l->addrType), true)) {
    l->err = "Not reachable (off, out of range, or connected to a phone app)";
    return;
  }
  NimBLERemoteService *svc = l->client->getService(NEEWER_SVC);
  NimBLERemoteCharacteristic *ch = svc ? svc->getCharacteristic(NEEWER_CTL) : nullptr;
  if (!ch) { l->err = "Connected, but it doesn't have the Neewer control service"; l->client->disconnect(); return; }
  Lock lk;
  l->ctl = ch; l->err = ""; l->dirty = true; l->powerDirty = true;  // push our state on (re)connect
  listDirty = true;
  Serial.printf("Connected %s\n", l->name.c_str());
}

static void writePackets(Light *l) {
  std::vector<Packet> pkts;
  NimBLERemoteCharacteristic *ch;
  {
    Lock lk;
    ch = l->ctl;
    if (!ch || !l->dirty) return;
    if (l->powerDirty) { auto p = neewerPower(l->cfg, l->st.on); pkts.insert(pkts.end(), p.begin(), p.end()); }
    if (l->st.on) {
      auto p = (l->st.hsi && l->cfg.rgb) ? neewerHsi(l->cfg, l->st.bri, l->st.hue, l->st.sat)
                                         : neewerCct(l->cfg, l->st.bri, l->st.cct, l->st.gm);
      pkts.insert(pkts.end(), p.begin(), p.end());
    }
    l->dirty = false; l->powerDirty = false;
  }
  bool noRsp = ch->canWriteNoResponse();
  for (auto &p : pkts) {
    if (!ch->writeValue(p.data(), p.size(), !noRsp)) { Lock lk; l->err = "Write failed"; }
    delay(WRITE_GAP_MS);
  }
}

// ---------- main ----------
void setup() {
  Serial.begin(115200);
  delay(200);
  mtx = xSemaphoreCreateMutex();
  studionet::begin("studiolights", true);
  NimBLEDevice::init("StudioLightsHub");
  NimBLEDevice::setPower(ESP_PWR_LVL_P9);
  loadLights();
  ws.onEvent(onWsEvent);
  studionet::start();
  startScan();
}

static void reapForgotten() {
  Light *dead = nullptr;
  {
    Lock lk;
    for (size_t i = 0; i < lights.size(); i++)
      if (lights[i]->forgotten) { dead = lights[i]; lights.erase(lights.begin() + i); break; }
  }
  if (!dead) return;
  if (dead->client) { dead->client->disconnect(); NimBLEDevice::deleteClient(dead->client); }
  Serial.printf("Forgot %s\n", dead->name.c_str());
  delete dead;
}

void loop() {
  studionet::loop();
  reapForgotten();
  absorbFound();
  if (scanRequested) { scanRequested = false; startScan(); }

  for (size_t i = 0; i < lights.size(); i++) {
    Light *l;
    { Lock lk; if (i >= lights.size()) break; l = lights[i]; }
    if (l->forgotten) continue;
    if (l->ctl && l->client && !l->client->isConnected()) {
      Lock lk; l->ctl = nullptr; l->err = "Connection lost, retrying"; listDirty = true;
      Serial.printf("Lost %s\n", l->name.c_str());
    }
    if (!l->ctl && !scanning && millis() - l->lastTry > RECONNECT_MS) {
      connectLight(l);
      listDirty = true;
      break;  // one blocking connect per loop pass, keeps the web side responsive
    }
    writePackets(l);
  }

  static uint32_t lastList = 0;
  if (listDirty && millis() - lastList > 300) { listDirty = false; lastList = millis(); ws.textAll(lightsJson()); }
  if (saveDirty && (int32_t)(millis() - saveAt) > 0) { saveDirty = false; saveLights(); }
  delay(2);
}
