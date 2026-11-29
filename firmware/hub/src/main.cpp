// Studio Lights ESP32 hub.
// Holds Bluetooth links to Neewer lights and SmallRig (Bluetooth Mesh) lights and exposes them
// over Wi-Fi (WebSocket /ws). It also serves the web app itself, so any phone or laptop on the
// network can drive the lights. Every light it has seen is remembered (NVS) and kept connected:
// reconnects on boot and after a drop, and gets its last state back, with nothing to press.
//
// WebSocket API (JSON text frames), shared with the RC60B node:
//   app -> hub  {"t":"set","id":"<id>","on":true,"mode":"cct"|"hsi","bri":0-100,"cct":K,"gm":-50..50,"hue":0-360,"sat":0-100}
//               {"t":"scan"}   {"t":"forget","id":"<id>"}   {"t":"config","id":"<id>","name":"..","cfg":{..}}
//               {"t":"wifi","ssid":"..","pass":".."}   {"t":"update"}
//   hub -> app  {"t":"hello","name":"..","kind":"hub","version":"..","wifi":"..","ip":"..","online":bool}
//               {"t":"lights","lights":[{id,name,kind,connected,error,progress,mac,caps:{rgb,gm,cctMin,cctMax},cfg:{..},state:{..}}]}
//               {"t":"state","id":"<id>","state":{..}}   {"t":"error","msg":".."}   {"t":"update","msg":"..","done":bool}
#include <Arduino.h>
#include <NimBLEDevice.h>
#include <ArduinoJson.h>
#include <StudioNet.h>
#include <HTTPUpdate.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <vector>
#include <map>
#include "mbedtls/ecdh.h"
#include "mbedtls/aes.h"
#include "esp_random.h"
#include "neewer.h"
#include "mesh.h"

#ifndef FW_VERSION
#define FW_VERSION "dev"
#endif

using namespace studionet;
using mesh::Bytes;

namespace mesh {
void aes128(const uint8_t key[16], const uint8_t in[16], uint8_t out[16]) {
  mbedtls_aes_context c; mbedtls_aes_init(&c);
  mbedtls_aes_setkey_enc(&c, key, 128);
  mbedtls_aes_crypt_ecb(&c, MBEDTLS_AES_ENCRYPT, in, out);
  mbedtls_aes_free(&c);
}
void randomBytes(uint8_t *out, size_t n) { esp_fill_random(out, n); }
}  // namespace mesh

static const uint32_t RETRY_MIN_MS = 3000;   // first retry of a lost light
static const uint32_t RETRY_MAX_MS = 20000;  // then back off to this
static const uint32_t RETRY_IDLE_MS = 60000; // a light that stays away (switched off) is tried once a minute
static const uint32_t WRITE_GAP_MS = 20;     // min gap between packets to one light
static const uint32_t SCAN_SECONDS = 6;
static const char *OTA_BASE = "https://vaultmastr.github.io/studio-lights/firmware/hub/";

enum class Kind : uint8_t { Neewer, SmallRig };

struct Light {
  Kind kind = Kind::Neewer;
  String id;        // MAC without colons at first sight, stable
  String addr;      // "aa:bb:cc:dd:ee:ff" (a SmallRig may move to a new address after pairing)
  uint8_t addrType = BLE_ADDR_PUBLIC;
  String bleName, name;
  String role, tag;  // shown in the app: role badge ("KEY") and tag colour ("#5B8CFF")
  NeewerCfg cfg;
  LightState st;
  NimBLEClient *client = nullptr;
  NimBLERemoteCharacteristic *ctl = nullptr;  // Neewer control, or SmallRig proxy data-in
  bool dirty = false, powerDirty = true, forgotten = false;
  volatile bool live = false, writing = false;  // live: ready for the writer task; writing: it is mid-write
  int8_t rssi = 0;
  uint32_t lastTry = 0, lostAt = 0, tries = 0;
  String err;
  float progress = -1;
  // SmallRig mesh node
  uint16_t unicast = 0, elems = 1, elem = 0;
  Bytes devKey;
  bool configured = false, unprovisioned = false;
  int8_t prefix = -1;
  mesh::Reasm reasm;
};

static std::vector<Light *> lights;
static SemaphoreHandle_t mtx;
struct Lock { Lock() { xSemaphoreTake(mtx, portMAX_DELAY); } ~Lock() { xSemaphoreGive(mtx); } };
// Mesh sequence numbers and proxy PDUs are shared by the writer task and loop(): one at a time.
static SemaphoreHandle_t meshMtx;
struct MeshLock { MeshLock() { xSemaphoreTakeRecursive(meshMtx, portMAX_DELAY); } ~MeshLock() { xSemaphoreGiveRecursive(meshMtx); } };

static uint32_t lastUserCmd = 0;
static volatile bool listDirty = true, saveDirty = false, scanning = false, scanRequested = false, updateRequested = false;
static uint32_t saveAt = 0, lastScan = 0;
struct Found { std::string addr; uint8_t type; std::string name; bool neewer, srNew, srProxy; std::string svcData; };
static std::vector<Found> found;  // filled by scan callback, consumed in loop
static mesh::Net net;
static uint32_t seqSaved = 0;

static Light *findLight(const String &id) {
  for (auto *l : lights) if (l->id == id && !l->forgotten) return l;
  return nullptr;
}
static Light *findByAddr(const String &addr) {
  for (auto *l : lights) if (l->addr.equalsIgnoreCase(addr) && !l->forgotten) return l;
  return nullptr;
}
static void parseMac(const String &addr, uint8_t out[6]) {
  for (int i = 0; i < 6; i++) out[i] = (uint8_t)strtol(addr.substring(i * 3, i * 3 + 2).c_str(), nullptr, 16);
}
static String S(const std::string &s) { return String(s.c_str()); }
// Everything the hub prints also goes to a small in-memory log, readable at http://<hub>/log,
// so a problem can be read over Wi-Fi without a USB cable.
static char logRing[6144]; static size_t logHead = 0; static bool logWrapped = false;
static portMUX_TYPE logMux = portMUX_INITIALIZER_UNLOCKED;
static void hlog(const char *fmt, ...) {
  char b[240]; int n = snprintf(b, 16, "[%lu] ", (unsigned long)(millis() / 1000));
  va_list a; va_start(a, fmt); vsnprintf(b + n, sizeof(b) - n, fmt, a); va_end(a);
  Serial.print(b + n);
  size_t len = strlen(b);
  portENTER_CRITICAL(&logMux);
  for (size_t i = 0; i < len; i++) { logRing[logHead++] = b[i]; if (logHead == sizeof(logRing)) { logHead = 0; logWrapped = true; } }
  portEXIT_CRITICAL(&logMux);
}
static String logText() {
  String s; s.reserve(sizeof(logRing) + 1);
  portENTER_CRITICAL(&logMux);
  size_t head = logHead; bool wrapped = logWrapped;
  portEXIT_CRITICAL(&logMux);
  if (wrapped) for (size_t i = head; i < sizeof(logRing); i++) s += logRing[i];
  for (size_t i = 0; i < head; i++) s += logRing[i];
  return s;
}

// ---------- mesh network state ----------
static void saveNet() {
  JsonDocument d;
  d["netKey"] = S(mesh::hex(net.netKey)); d["appKey"] = S(mesh::hex(net.appKey));
  d["iv"] = net.iv; d["src"] = net.src; d["next"] = net.next;
  String s; serializeJson(d, s); prefs.putString("mesh", s);
}
static void loadNet() {
  JsonDocument d;
  if (!deserializeJson(d, prefs.getString("mesh", "")) && d["netKey"].is<const char *>()) {
    net.netKey = mesh::unhex(d["netKey"].as<std::string>()); net.appKey = mesh::unhex(d["appKey"].as<std::string>());
    net.iv = d["iv"] | 0; net.src = d["src"] | 1; net.next = d["next"] | 2;
  } else {
    // First boot: the hub makes its own SmallRig network.
    net.netKey.resize(16); net.appKey.resize(16);
    mesh::randomBytes(net.netKey.data(), 16); mesh::randomBytes(net.appKey.data(), 16);
    net.src = 0x0001; net.next = 2;
    saveNet();
  }
  // A light ignores sequence numbers that go backwards, so never reuse one: jump past the last saved block.
  net.seq = prefs.getUInt("seq", 0) + 256; seqSaved = net.seq; prefs.putUInt("seq", net.seq);
  net.derive();
}
static void persistSeq() { if (net.seq >= seqSaved + 128) { seqSaved = net.seq; prefs.putUInt("seq", seqSaved); } }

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
    bool sr = l->kind == Kind::SmallRig;
    o["id"] = l->id; o["name"] = l->name; o["kind"] = sr ? "smallrig" : "neewer"; o["bleName"] = l->bleName;
    o["mac"] = l->addr; o["connected"] = l->ctl != nullptr;
    if (l->role.length()) o["role"] = l->role;
    if (l->tag.length()) o["tag"] = l->tag;
    if (l->ctl && l->rssi) o["rssi"] = l->rssi;
    if (l->err.length()) o["error"] = l->err;
    if (l->progress >= 0) o["progress"] = l->progress;
    JsonObject caps = o["caps"].to<JsonObject>();
    if (sr) { caps["rgb"] = true; caps["gm"] = true; caps["cctMin"] = 2700; caps["cctMax"] = 6500; }
    else {
      caps["rgb"] = l->cfg.rgb; caps["gm"] = l->cfg.gm; caps["cctMin"] = l->cfg.cctMin; caps["cctMax"] = l->cfg.cctMax;
      cfgToJson(l->cfg, o["cfg"].to<JsonObject>());
    }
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
      o["id"] = l->id; o["addr"] = l->addr; o["type"] = l->addrType; o["ble"] = l->bleName; o["name"] = l->name;
      if (l->role.length()) o["ro"] = l->role;
      if (l->tag.length()) o["tg"] = l->tag;
      stateToJson(l->st, o["st"].to<JsonObject>());
      if (l->kind == Kind::SmallRig) {
        o["kind"] = "sr"; o["u"] = l->unicast; o["e"] = l->elems; o["el"] = l->elem;
        o["dk"] = S(mesh::hex(l->devKey)); o["c"] = l->configured; o["p"] = l->prefix; o["new"] = l->unprovisioned;
      } else cfgToJson(l->cfg, o["cfg"].to<JsonObject>());
    }
  }
  String s; serializeJson(doc, s);
  prefs.putString("lights", s);
  hlog("Saved %u lights\n", (unsigned)arr.size());
}
static Light *addLight(Kind kind, const String &addr, uint8_t type, const String &bleName) {
  Light *l = new Light();
  l->kind = kind;
  l->addr = addr; l->addr.toLowerCase(); l->addrType = type; l->bleName = bleName;
  l->id = l->addr; l->id.replace(":", "");
  if (kind == Kind::Neewer) { l->cfg = guessNeewer(bleName); parseMac(l->addr, l->cfg.mac); }
  l->name = bleName.length() ? bleName : (kind == Kind::SmallRig ? String("SmallRig") : l->id);
  lights.push_back(l);
  return l;
}
static void loadLights() {
  JsonDocument doc;
  if (deserializeJson(doc, prefs.getString("lights", "[]"))) return;
  for (JsonObject o : doc.as<JsonArray>()) {
    bool sr = String(o["kind"] | "") == "sr";
    Light *l = addLight(sr ? Kind::SmallRig : Kind::Neewer, o["addr"].as<String>(), o["type"] | 0, o["ble"].as<String>());
    if (o["id"].is<const char *>()) l->id = o["id"].as<String>();
    l->name = o["name"] | l->name.c_str();
    l->role = o["ro"] | ""; l->tag = o["tg"] | "";
    stateFromJson(l->st, o["st"]);
    if (sr) {
      l->unicast = o["u"] | 0; l->elems = o["e"] | 1; l->elem = o["el"] | 0;
      l->devKey = mesh::unhex(o["dk"] | ""); l->configured = o["c"] | false; l->prefix = o["p"] | -1; l->unprovisioned = o["new"] | false;
    } else cfgFromJson(l->cfg, o["cfg"]);
  }
  hlog("Loaded %u lights\n", (unsigned)lights.size());
}
static void markSave() { saveDirty = true; saveAt = millis() + 3000; }

// ---------- WebSocket ----------
static String joining, joinFailed;
static uint32_t apRestartAt = 0;
static uint32_t joinStart = 0;
static String helloJson() {
  JsonDocument d; d["t"] = "hello"; d["name"] = hostName; d["kind"] = "hub"; d["version"] = FW_VERSION;
  bool on = WiFi.status() == WL_CONNECTED;
  d["online"] = on;
  d["appass"] = apPass();
  if (on) d["rssi"] = WiFi.RSSI();
  if (on) { d["wifi"] = WiFi.SSID(); d["ip"] = WiFi.localIP().toString(); }
  JsonArray a = d["nets"].to<JsonArray>();
  for (auto &n : nets) a.add(n.ssid);
  if (joining.length()) d["joining"] = joining;
  if (joinFailed.length()) d["joinFailed"] = joinFailed;
  String s; serializeJson(d, s); return s;
}
static void broadcastState(Light *l) {
  JsonDocument d; d["t"] = "state"; d["id"] = l->id;
  stateToJson(l->st, d["state"].to<JsonObject>());
  String s; serializeJson(d, s); ws.textAll(s);
}
static void wsMsg(const char *t, const String &msg, bool done = false) {
  JsonDocument d; d["t"] = t; d["msg"] = msg; if (done) d["done"] = true;
  String s; serializeJson(d, s); ws.textAll(s);
}

// Scenes live in NVS as a blob (strings there stop at 4 KB), so they survive hub updates.
static String scenesJson() {
  String body = "[]";
  size_t n = prefs.getBytesLength("scenes");
  if (n > 1 && n < 16384) { std::string b(n, '\0'); prefs.getBytes("scenes", &b[0], n); body = b.c_str(); }
  return "{\"t\":\"scenes\",\"scenes\":" + body + "}";
}
// Everything a phone needs to run these lights without the hub: the mesh keys and each SmallRig's
// pairing. Sent only to the client that asks.
static String exportJson() {
  JsonDocument d; d["t"] = "export";
  JsonObject mo = d["mesh"].to<JsonObject>();
  {
    MeshLock ml;
    mo["netKey"] = S(mesh::hex(net.netKey)); mo["appKey"] = S(mesh::hex(net.appKey)); mo["iv"] = net.iv; mo["next"] = net.next;
  }
  JsonObject nodes = mo["nodes"].to<JsonObject>();
  Lock lk;
  for (auto *l : lights) {
    if (l->forgotten || l->kind != Kind::SmallRig || !l->unicast) continue;
    JsonObject n = nodes[l->id].to<JsonObject>();
    n["addr"] = l->unicast; n["elems"] = l->elems; n["elem"] = l->elem; n["devKey"] = S(mesh::hex(l->devKey));
    n["configured"] = l->configured; if (l->prefix >= 0) n["prefix"] = l->prefix;
  }
  String s; serializeJson(d, s); return s;
}
static void handleMsg(AsyncWebSocketClient *client, const char *data, size_t len) {
  JsonDocument m;
  if (deserializeJson(m, data, len)) return;
  String t = m["t"] | "";
  if (t != "ping" && t != "hello") lastUserCmd = millis();
  if (t == "scan") { scanRequested = true; return; }
  if (t == "update") { updateRequested = true; return; }
  if (t == "wifiscan") { requestScan(); return; }
  if (t == "ping") { client->text("{\"t\":\"pong\",\"n\":" + String((uint32_t)(m["n"] | 0)) + "}"); return; }
  if (t == "scenes" && m["scenes"].is<JsonArray>()) {
    String out; serializeJson(m["scenes"], out);
    if (out.length() > 12000) { wsMsg("error", "Too many scenes to keep on the hub. Delete a few."); return; }
    prefs.putBytes("scenes", out.c_str(), out.length());
    ws.textAll(scenesJson());
    return;
  }
  if (t == "export") { client->text(exportJson()); return; }
  if (t == "appass") {
    String p = m["pass"] | "";
    if (p.length() && (p.length() < 8 || p.length() > 63)) { wsMsg("error", "The hub's Wi-Fi password needs 8 to 63 characters, or none at all."); return; }
    prefs.putString("appass", p);
    apRestartAt = millis() + 1500;  // let this reply reach the phone before the hotspot restarts
    ws.textAll(helloJson());
    return;
  }
  if (t == "wifi") {
    String ssid = m["ssid"] | "";
    if (m["remove"] | false) { removeNet(ssid); ws.textAll(helloJson()); return; }
    if (!ssid.length()) return;
    addNet(ssid, m["pass"] | "", false);
    joining = ssid; joinStart = millis(); joinFailed = "";
    joinNow(ssid);
    ws.textAll(helloJson());
    return;
  }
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
      if (m["role"].is<const char *>()) l->role = m["role"].as<String>().substring(0, 8);
      if (m["tag"].is<const char *>()) l->tag = m["tag"].as<String>().substring(0, 9);
      if (!m["cfg"].is<JsonObject>() && !m["name"].is<const char *>()) { listDirty = true; markSave(); return; }  // looks only: no need to re-send to the light
      if (m["cfg"].is<JsonObject>() && l->kind == Kind::Neewer) cfgFromJson(l->cfg, m["cfg"]);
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
  if (type == WS_EVT_CONNECT) { client->text(helloJson()); client->text(lightsJson()); client->text(scenesJson()); }
  if (type == WS_EVT_DATA) {
    auto *info = (AwsFrameInfo *)arg;
    if (info->final && info->index == 0 && info->len == len && info->opcode == WS_TEXT) handleMsg(client, (const char *)data, len);
  }
}

// Keep the web side alive while a long Bluetooth step runs in loop().
static void pump() {
  studionet::loop();
  static uint32_t lastList = 0;
  if (listDirty && millis() - lastList > 300) { listDirty = false; lastList = millis(); ws.textAll(lightsJson()); }
}
static void waitMs(uint32_t ms) { uint32_t until = millis() + ms; while ((int32_t)(until - millis()) > 0) { pump(); delay(5); } }
static void setStep(Light *l, const String &msg, float prog) { { Lock lk; l->err = msg; l->progress = prog; } listDirty = true; pump(); }

// ---------- BLE scan ----------
static const NimBLEUUID UUID_PROV((uint16_t)0x1827), UUID_PROXY((uint16_t)0x1828);
class ScanCB : public NimBLEAdvertisedDeviceCallbacks {
  void onResult(NimBLEAdvertisedDevice *d) override {
    std::string name = d->getName();
    Found f{d->getAddress().toString(), d->getAddress().getType(), name, false, false, false, ""};
    f.neewer = d->isAdvertisingService(NimBLEUUID(NEEWER_SVC)) || looksLikeNeewer(name);
    f.srNew = d->isAdvertisingService(UUID_PROV);
    f.srProxy = d->isAdvertisingService(UUID_PROXY);
    if (f.srProxy) f.svcData = d->getServiceData(UUID_PROXY);
    if (!f.neewer && !f.srNew && !f.srProxy) return;
    Lock lk;
    for (auto &x : found) if (x.addr == f.addr) { x = f; return; }
    found.push_back(f);
  }
};
static ScanCB scanCB;
static void onScanEnd(NimBLEScanResults) { scanning = false; }

static void startScan() {
  if (scanning) return;
  scanning = true; lastScan = millis();
  hlog("BLE scan…" "\n");
  NimBLEScan *scan = NimBLEDevice::getScan();
  scan->setAdvertisedDeviceCallbacks(&scanCB, true);
  scan->setActiveScan(true);
  scan->setInterval(97); scan->setWindow(67);
  scan->start(SCAN_SECONDS, onScanEnd, false);
}

// Does this proxy advert belong to our network, and to which of our lights (if it says)?
static Light *proxyOwner(const std::string &sd, bool &ours) {
  ours = false;
  if (sd.size() >= 9 && sd[0] == 0x00) { ours = Bytes(sd.begin() + 1, sd.begin() + 9) == net.netId; return nullptr; }
  if (sd.size() >= 17 && sd[0] == 0x01) {
    Bytes hash(sd.begin() + 1, sd.begin() + 9), rnd(sd.begin() + 9, sd.begin() + 17);
    for (auto *l : lights)
      if (l->kind == Kind::SmallRig && l->unicast && mesh::identityMatches(net, hash, rnd, l->unicast)) { ours = true; return l; }
  }
  return nullptr;
}

#include <set>
static std::set<std::string> foreign;  // mesh lights paired to another app, seen this scan
static bool userScan = false, pairedNew = false;
// After a scan someone asked for: if all we saw were lights paired elsewhere, say what to do.
static void scanReport() {
  static bool was = false;
  if (was && !scanning && userScan) {
    userScan = false;
    if (!foreign.empty() && !pairedNew)
      wsMsg("error", String("Found ") + foreign.size() + " SmallRig/mesh light" + (foreign.size() > 1 ? "s" : "") +
            " paired to another app (SmallGoGo, or this app in Bluefy). Delete it there or reset the light, then press Look for lights again. The hub pairs it by itself.");
  }
  was = scanning;
}
static void absorbFound() {
  bool added = false;
  std::vector<Found> got;
  { Lock lk; got.swap(found); }
  for (auto &f : got) {
    String addr = S(f.addr);
    Light *known = findByAddr(addr);
    if (f.srProxy) {
      bool ours; Light *owner = proxyOwner(f.svcData, ours);
      if (!ours) { foreign.insert(f.addr); continue; }  // someone else's mesh (SmallGoGo, another app)
      if (!owner && !known) {
        // Ours, at an address we don't know: a light of ours that moved after pairing. Give it to the
        // SmallRig light that's been unreachable longest (the only one, in practice).
        for (auto *l : lights) if (l->kind == Kind::SmallRig && !l->ctl && l->unicast) { owner = l; break; }
      }
      if (owner && !owner->ctl && !owner->addr.equalsIgnoreCase(addr)) {
        Lock lk;
        hlog("%s moved to %s\n", owner->name.c_str(), addr.c_str());
        owner->addr = addr; owner->addr.toLowerCase(); owner->addrType = f.type; owner->lastTry = 0;
        if (owner->client) { NimBLEDevice::deleteClient(owner->client); owner->client = nullptr; }
        added = true;
      }
      continue;
    }
    if (known) continue;
    Lock lk;
    if (f.srNew) {
      Light *l = addLight(Kind::SmallRig, addr, f.type, S(f.name));
      l->unprovisioned = true; pairedNew = true;
      if (!f.name.size() || f.name == "") l->name = "SmallRig";
      hlog("New SmallRig %s (%s)\n", l->name.c_str(), l->addr.c_str());
    } else if (f.neewer) {
      Light *l = addLight(Kind::Neewer, addr, f.type, S(f.name));
      hlog("New Neewer %s (%s) -> %s\n", l->name.c_str(), l->addr.c_str(), profileName(l->cfg.profile));
    }
    added = true;
  }
  if (added) { listDirty = true; markSave(); }
}

// ---------- notifications ----------
// NimBLE delivers notifications on its own task; they're queued and handled in loop().
struct Rx { Light *l; uint16_t len; uint8_t d[256]; };  // big enough for a whole notification at any MTU
static QueueHandle_t rxq;
static void onNotify(Light *l, uint8_t *data, size_t len) {
  Rx r; r.l = l; r.len = (uint16_t)min(len, sizeof(r.d)); memcpy(r.d, data, r.len);
  xQueueSend(rxq, &r, 0);
}
struct Inbox { Light *l; uint16_t src; bool akf; Bytes access; };
static std::vector<Inbox> inbox;
static std::map<uint32_t, std::map<int, Bytes>> segs;

static bool srWrite(Light *l, NimBLERemoteCharacteristic *ch, uint8_t type, const Bytes &pdu) {
  MeshLock ml;
  for (auto &p : mesh::proxyPdus(type, pdu)) {
    bool ok = false;
    for (int t = 0; t < 6 && !ok; t++) {
      if (!l->client || !l->client->isConnected()) return false;
      ok = ch->writeValue(p.data(), p.size(), false);
      if (!ok) delay(15 + t * 10);  // Bluetooth buffers full for a moment: wait and resend this piece
    }
    if (!ok) return false;
    delay(6);
  }
  return true;
}
static bool srSendNet(Light *l, const Bytes &pdu) { persistSeq(); return srWrite(l, l->ctl, 0, pdu); }
static bool srSendAccess(Light *l, uint16_t dst, const Bytes &access, bool devKey) {
  MeshLock ml;
  auto pdus = mesh::accessPdus(net, dst, access, devKey ? &l->devKey : nullptr);
  for (auto &p : pdus) if (!srSendNet(l, p)) return false;
  return true;
}

static void onNetworkPdu(Light *l, const Bytes &pdu) {
  mesh::NetIn in;
  if (!mesh::decodeNetwork(net, pdu, in) || in.ctl || in.dst != net.src || in.transport.empty()) return;
  const Bytes &tp = in.transport;
  bool akf = (tp[0] >> 6) & 1; uint32_t seqAuth = in.seq; Bytes upper;
  if (tp[0] & 0x80) {
    if (tp.size() < 5) return;
    uint32_t seqZero = ((tp[1] & 0x7f) << 6) | (tp[2] >> 2); int segO = ((tp[2] & 3) << 3) | (tp[3] >> 5), segN = tp[3] & 0x1f;
    seqAuth = in.seq - ((in.seq - seqZero) & 0x1fff);
    uint32_t key = (uint32_t)in.src << 16 | seqZero;
    auto &got = segs[key]; got[segO] = mesh::sub(tp, 4);
    uint32_t ack = 0; for (auto &kv : got) ack |= 1u << kv.first;
    MeshLock ml;
    srSendNet(l, mesh::networkPdu(net, 1, mesh::TTL, in.src, mesh::cat({{0x00, (uint8_t)((seqZero >> 6) & 0x7f), (uint8_t)((seqZero & 0x3f) << 2)}, mesh::be32(ack)}), net.nextSeq()));
    if ((int)got.size() != segN + 1) return;
    for (int i = 0; i <= segN; i++) upper.insert(upper.end(), got[i].begin(), got[i].end());
    segs.erase(key);
  } else upper = mesh::sub(tp, 1);
  Bytes access;
  if (!mesh::decryptAccess(net, akf ? net.appKey : l->devKey, akf, seqAuth, in.src, in.dst, upper, access)) return;
  inbox.push_back({l, in.src, akf, access});
}

// Handle queued notifications. Returns a provisioning PDU for `want` when one arrives.
static bool drainRx(Light *want, Bytes *prov, uint32_t ms) {
  uint32_t until = millis() + ms;
  do {
    Rx r;
    while (xQueueReceive(rxq, &r, ms ? pdMS_TO_TICKS(10) : 0) == pdTRUE) {
      Light *l = r.l; bool live = false;
      { Lock lk; for (auto *x : lights) if (x == l) live = true; }
      if (!live) continue;
      uint8_t type; Bytes data;
      if (prov) hlog("%s notify %u bytes, header %02x\n", l->name.c_str(), (unsigned)r.len, r.len ? r.d[0] : 0);
      if (!l->reasm.feed(Bytes(r.d, r.d + r.len), type, data)) continue;
      if (type == 0) onNetworkPdu(l, data);
      else if (type == 3 && prov && l == want) { *prov = data; return true; }
      if (!prov && !inbox.empty() && ms) return true;
    }
    if (ms) pump();
  } while (ms && (int32_t)(until - millis()) > 0);
  return false;
}
// Wait for an access message from light l matching pred.
template <typename F> static bool waitAccess(Light *l, uint16_t lo, uint16_t hi, uint32_t ms, F pred, Inbox *out) {
  uint32_t until = millis() + ms;
  while ((int32_t)(until - millis()) > 0) {
    for (size_t i = 0; i < inbox.size(); i++) {
      auto &m = inbox[i];
      if (m.l == l && m.src >= lo && m.src < hi && pred(m)) { if (out) *out = m; inbox.erase(inbox.begin() + i); return true; }
    }
    inbox.clear();
    drainRx(nullptr, nullptr, 50);
  }
  return false;
}

// ---------- SmallRig: pairing (provisioning) ----------
static int rng(void *, unsigned char *o, size_t n) { esp_fill_random(o, n); return 0; }
static const char *PSTEP[] = {"invite", "capabilities", "start", "public key", "input", "confirmation", "random", "keys", "complete"};

static bool provision(Light *l) {
  NimBLERemoteService *svc = l->client->getService(UUID_PROV);
  NimBLERemoteCharacteristic *in = svc ? svc->getCharacteristic((uint16_t)0x2adb) : nullptr, *out = svc ? svc->getCharacteristic((uint16_t)0x2adc) : nullptr;
  if (!in || !out) { l->err = "Pairing service incomplete"; return false; }
  if (!out->subscribe(true, [l](NimBLERemoteCharacteristic *, uint8_t *d, size_t n, bool) { onNotify(l, d, n); })) { l->err = "Couldn't start pairing"; return false; }
  l->reasm = mesh::Reasm();
  auto send = [&](uint8_t type, const Bytes &params) {
    hlog("%s prov -> %s (%u bytes)\n", l->name.c_str(), PSTEP[type], (unsigned)params.size() + 1);
    if (srWrite(l, in, 3, mesh::cat({{type}, params}))) return true;
    bool up = l->client && l->client->isConnected();
    l->err = String("Pairing stopped at ") + PSTEP[type] + (up ? " (couldn't send to the light)" : " (the light dropped the Bluetooth link)") + ". Retrying.";
    hlog("%s: %s\n", l->name.c_str(), l->err.c_str());
    return false;
  };
  auto recv = [&](uint8_t type, Bytes &outp) -> bool {
    Bytes d;
    if (!drainRx(l, &d, 15000)) { l->err = String("Pairing stopped (no ") + PSTEP[type] + " from the light" + (l->client && l->client->isConnected() ? "" : ", link dropped") + "). Retrying."; hlog("%s: %s\n", l->name.c_str(), l->err.c_str()); return false; }
    hlog("%s prov <- type %d (%u bytes)\n", l->name.c_str(), d.empty() ? -1 : d[0], (unsigned)d.size());
    if (!d.empty() && d[0] == 0x09) { l->err = "The light refused pairing (error " + String(d.size() > 1 ? d[1] : 0) + "). Reset it."; return false; }
    if (d.empty() || d[0] != type) { l->err = "Pairing: unexpected reply"; return false; }
    outp = mesh::sub(d, 1); return true;
  };
  Bytes invite = {0x00}, caps, start = {0, 0, 0, 0, 0}, devPub, devConf, rd, done;
  if (!send(0x00, invite) || !recv(0x01, caps)) return false;
  setStep(l, "Pairing · step 2 of 4", 0.4);
  uint16_t elems = caps.size() ? max<int>(1, caps[0]) : 1;
  if (!send(0x02, start)) return false;

  // ECDH P-256
  mbedtls_ecp_group grp; mbedtls_mpi d, z; mbedtls_ecp_point Q, P;
  mbedtls_ecp_group_init(&grp); mbedtls_mpi_init(&d); mbedtls_mpi_init(&z); mbedtls_ecp_point_init(&Q); mbedtls_ecp_point_init(&P);
  uint8_t pub65[65]; size_t olen = 0; uint8_t secret[32]; bool ok = false;
  do {
    if (mbedtls_ecp_group_load(&grp, MBEDTLS_ECP_DP_SECP256R1)) break;
    if (mbedtls_ecdh_gen_public(&grp, &d, &Q, rng, nullptr)) break;
    if (mbedtls_ecp_point_write_binary(&grp, &Q, MBEDTLS_ECP_PF_UNCOMPRESSED, &olen, pub65, sizeof(pub65)) || olen != 65) break;
    if (!send(0x03, Bytes(pub65 + 1, pub65 + 65)) || !recv(0x03, devPub) || devPub.size() != 64) break;
    Bytes dp = mesh::cat({{0x04}, devPub});
    if (mbedtls_ecp_point_read_binary(&grp, &P, dp.data(), dp.size()) || mbedtls_ecp_check_pubkey(&grp, &P)) { l->err = "Pairing: bad key from the light"; break; }
    if (mbedtls_ecdh_compute_shared(&grp, &z, &P, &d, rng, nullptr) || mbedtls_mpi_write_binary(&z, secret, 32)) break;
    ok = true;
  } while (0);
  mbedtls_ecp_group_free(&grp); mbedtls_mpi_free(&d); mbedtls_mpi_free(&z); mbedtls_ecp_point_free(&Q); mbedtls_ecp_point_free(&P);
  if (!ok) { if (l->err.startsWith("Pairing ·")) l->err = "Pairing: key exchange failed"; hlog("%s: %s\n", l->name.c_str(), l->err.c_str()); return false; }

  Bytes sec(secret, secret + 32), pub(pub65 + 1, pub65 + 65);
  Bytes salt = mesh::s1(mesh::cat({invite, caps, start, pub, devPub}));
  Bytes confKey = mesh::k1(sec, salt, "prck");
  Bytes rp(16); mesh::randomBytes(rp.data(), 16);
  if (!send(0x05, mesh::cmac(confKey, mesh::cat({rp, Bytes(16, 0)}))) || !recv(0x05, devConf)) return false;
  if (!send(0x06, rp) || !recv(0x06, rd)) return false;
  if (mesh::cmac(confKey, mesh::cat({rd, Bytes(16, 0)})) != devConf) { l->err = "Pairing check failed"; return false; }
  setStep(l, "Pairing · step 3 of 4", 0.6);
  Bytes psalt = mesh::s1(mesh::cat({salt, rp, rd}));
  Bytes sessionKey = mesh::k1(sec, psalt, "prsk");
  Bytes sessionNonce = mesh::sub(mesh::k1(sec, psalt, "prsn"), 3);
  Bytes devKey = mesh::k1(sec, psalt, "prdk");
  uint16_t addr = net.next; net.next += elems; saveNet();
  Bytes data = mesh::cat({net.netKey, {0, 0}, {0}, mesh::be32(net.iv), mesh::be16(addr)});
  // Remember the light before it gets the keys, so an interrupted pairing is recoverable.
  { Lock lk; l->unicast = addr; l->elems = elems; l->devKey = devKey; l->configured = false; l->unprovisioned = false; l->prefix = -1; }
  saveLights();
  Bytes ack;
  if (!send(0x07, mesh::ccmEncrypt(sessionKey, sessionNonce, data, 8)) || !recv(0x08, ack)) return false;
  hlog("Paired %s as 0x%04x (%u elements)\n", l->name.c_str(), addr, elems);
  return true;
}

// ---------- SmallRig: proxy, setup, control ----------
static bool openProxy(Light *l) {
  NimBLERemoteService *svc = l->client->getService(UUID_PROXY);
  NimBLERemoteCharacteristic *in = svc ? svc->getCharacteristic((uint16_t)0x2add) : nullptr, *out = svc ? svc->getCharacteristic((uint16_t)0x2ade) : nullptr;
  if (!in || !out) return false;
  l->reasm = mesh::Reasm();
  if (!out->subscribe(true, [l](NimBLERemoteCharacteristic *, uint8_t *d, size_t n, bool) { onNotify(l, d, n); })) return false;
  // Empty reject list = the proxy forwards everything to us.
  MeshLock ml;
  Bytes filt = mesh::networkPdu(net, 1, 0, 0x0000, {0x00, 0x01}, net.nextSeq(), true);
  if (!srWrite(l, in, 2, filt)) return false;
  l->ctl = in;
  return true;
}
static bool request(Light *l, const Bytes &access, bool devKey, uint8_t op0, uint8_t op1, Inbox &out) {
  for (int i = 0; i < 3; i++) {
    inbox.clear();
    if (!srSendAccess(l, l->unicast, access, devKey)) return false;
    if (waitAccess(l, l->unicast, l->unicast + 8, 4000, [&](const Inbox &m) { return m.access.size() >= 3 && m.access[0] == op0 && m.access[1] == op1; }, &out)) return true;
  }
  return false;
}
static bool configure(Light *l) {
  Inbox r;
  if (!request(l, mesh::cat({{0x00, 0x00, 0x00, 0x00}, net.appKey}), true, 0x80, 0x03, r)) { l->err = "The light didn't answer during setup. Retrying."; return false; }
  if (r.access[2] != 0x00 && r.access[2] != 0x06) { l->err = "The light refused the key (status " + String(r.access[2]) + ")"; return false; }
  int bound = -1;
  for (uint16_t e = l->unicast; e < l->unicast + l->elems && bound < 0; e++) {
    Bytes bind = mesh::cat({{0x80, 0x3d, (uint8_t)e, (uint8_t)(e >> 8), 0x00, 0x00}, mesh::VENDOR_MODEL});
    if (!request(l, bind, true, 0x80, 0x3e, r)) { l->err = "The light didn't answer during setup. Retrying."; return false; }
    if (r.access[2] == 0x00) bound = e;
  }
  if (bound < 0) { l->err = "This light has no SmallRig control model"; return false; }
  Lock lk; l->elem = bound; l->configured = true;
  return true;
}
static void probePrefix(Light *l) {
  for (int i = 0; i < 2; i++) {
    inbox.clear();
    if (!srSendAccess(l, l->elem, mesh::cat({mesh::PREFIXES[i], mesh::lqStatus()}), false)) return;
    if (waitAccess(l, l->unicast, l->unicast + 8, 1500, [](const Inbox &m) { return m.akf; }, nullptr)) { l->prefix = i; return; }
  }
  l->prefix = 0;  // nothing answered: SmallGoGo's form is the best guess
}

// ---------- connecting ----------
// A light that was switched off and on should be back within a couple of seconds: try every 1.5 s
// for the first few minutes, then every 5 s (each try takes at most 3 s of radio time).
static uint32_t retryWait(Light *l) { return l->tries < 120 ? 1500 : 5000; }

static bool bleConnect(Light *l) {
  if (!l->client) {
    l->client = NimBLEDevice::createClient();
    if (!l->client) { l->err = "No free Bluetooth slots (9 lights max)"; return false; }
    l->client->setConnectTimeout(3);
    l->client->setConnectionParams(12, 24, 0, 600);
  }
  while (l->writing) delay(2);  // the writer task may still be finishing a write on the old link
  return l->client->connect(NimBLEAddress(std::string(l->addr.c_str()), l->addrType), true);
}

static void connectNeewer(Light *l) {
  if (!bleConnect(l)) { if (!l->client) return; l->err = "Not reachable (off, out of range, or held by a phone app)"; return; }
  NimBLERemoteService *svc = l->client->getService(NEEWER_SVC);
  NimBLERemoteCharacteristic *ch = svc ? svc->getCharacteristic(NEEWER_CTL) : nullptr;
  if (!ch) { l->err = "Connected, but it doesn't have the Neewer control service"; l->client->disconnect(); return; }
  Lock lk;
  l->ctl = ch; l->err = ""; l->dirty = true; l->powerDirty = true; l->live = true;  // push our state on (re)connect
}

static void connectSmallRigInner(Light *l);
// Pairing and first setup trade many packets with the light in a few seconds. Give Bluetooth the
// radio for that (the hotspot normally wins), and always report how it ended so the app never
// sits on a stale "step 2 of 4".
static void connectSmallRig(Light *l) {
  bool setup = l->unprovisioned || !l->configured || !l->unicast;
  if (setup) esp_coex_preference_set(ESP_COEX_PREFER_BT);
  connectSmallRigInner(l);
  if (setup) esp_coex_preference_set(ESP_COEX_PREFER_WIFI);
  { Lock lk; if (!l->live && l->err.startsWith("Pairing ·")) l->err = l->err.substring(10) + ": pairing didn't finish. Trying again…"; }
  if (!l->live) hlog("%s not connected: %s\n", l->name.c_str(), l->err.c_str());
  listDirty = true;
}
static void connectSmallRigInner(Light *l) {
  setStep(l, l->unprovisioned ? "Pairing · step 1 of 4" : "Connecting…", l->unprovisioned ? 0.2 : -1);
  if (!bleConnect(l)) { if (l->client) l->err = "Not reachable (off, out of range, or held by SmallGoGo)"; l->progress = -1; return; }
  bool hasProv = l->client->getService(UUID_PROV) != nullptr, hasProxy = l->client->getService(UUID_PROXY) != nullptr;
  hlog("%s connected (MTU %u, pairing service %s, proxy %s)\n", l->name.c_str(), (unsigned)l->client->getMTU(), hasProv ? "yes" : "no", hasProxy ? "yes" : "no");
  if (hasProv && !(l->unicast && l->configured && hasProxy)) {
    // Unpaired (or reset): pair it to the hub's network, then it restarts as a mesh proxy.
    if (!provision(l)) { l->client->disconnect(); l->progress = -1; markSave(); return; }
    l->client->disconnect();
    setStep(l, "Pairing · step 3 of 4", 0.7);
    bool back = false;
    for (int i = 0; i < 6 && !back; i++) {
      waitMs(1500 + i * 1000);
      back = bleConnect(l) && l->client->getService(UUID_PROXY);
      if (!back && l->client && l->client->isConnected()) l->client->disconnect();
    }
    if (!back) { l->err = "Paired. Waiting for the light to come back…"; l->progress = -1; scanRequested = true; markSave(); return; }
    hasProxy = true;
  }
  if (!hasProxy || !l->unicast) {
    l->client->disconnect();
    l->err = l->unicast ? "Not answering as a mesh light. Turn it off and on." : "Paired to another app. Delete it in SmallGoGo (or reset the light), then press Look for lights.";
    l->progress = -1; return;
  }
  if (!openProxy(l)) { l->client->disconnect(); l->err = "Couldn't open the light"; l->progress = -1; return; }
  if (!l->configured) {
    setStep(l, "Pairing · step 4 of 4", 0.85);
    if (!configure(l)) { Lock lk; l->ctl = nullptr; l->live = false; l->client->disconnect(); l->progress = -1; markSave(); return; }
    markSave();
  }
  if (l->prefix < 0) { probePrefix(l); markSave(); }
  Lock lk;
  l->err = ""; l->progress = -1; l->dirty = true; l->powerDirty = true; l->live = true;
}

static void writeState(Light *l) {
  if (l->kind == Kind::SmallRig) {
    LightState s; bool power;
    { Lock lk; if (!l->ctl || !l->dirty) return; s = l->st; power = l->powerDirty; l->dirty = false; l->powerDirty = false; }
    const Bytes &pre = mesh::PREFIXES[l->prefix > 0 ? 1 : 0];
    bool ok = srSendAccess(l, l->elem, mesh::cat({pre, mesh::lqPower(s.on)}), false);  // also wakes a light put in standby by hand
    if (ok && s.on) ok = srSendAccess(l, l->elem, mesh::cat({pre, s.hsi ? mesh::lqHsi(s.hue, s.sat, s.bri) : mesh::lqCct(s.cct, s.bri, (int)lround(s.gm / 5.0))}), false);
    if (!ok) { Lock lk; l->dirty = true; }
    (void)power;
    return;
  }
  std::vector<Packet> pkts;
  NimBLERemoteCharacteristic *ch;
  {
    Lock lk;
    ch = l->ctl;
    if (!ch || !l->dirty) return;
    // Always lead with power-on: a light put in standby from its own button ignores colour packets.
    if (l->powerDirty || l->st.on) { auto p = neewerPower(l->cfg, l->st.on); pkts.insert(pkts.end(), p.begin(), p.end()); }
    if (l->st.on) {
      auto p = (l->st.hsi && l->cfg.rgb) ? neewerHsi(l->cfg, l->st.bri, l->st.hue, l->st.sat)
                                         : neewerCct(l->cfg, l->st.bri, l->st.cct, l->st.gm);
      pkts.insert(pkts.end(), p.begin(), p.end());
    }
    l->dirty = false; l->powerDirty = false;
  }
  bool noRsp = ch->canWriteNoResponse();
  for (auto &p : pkts) {
    if (!ch->writeValue(p.data(), p.size(), !noRsp)) { Lock lk; l->err = "Write failed"; l->dirty = true; }
    delay(WRITE_GAP_MS);
  }
}

// Writes run in their own task, so a slow connect or a scan in loop() never holds up a slider.
static void writerTask(void *) {
  for (;;) {
    bool any = false;
    for (size_t i = 0;; i++) {
      Light *l;
      {
        Lock lk;
        if (i >= lights.size()) break;
        l = lights[i];
        if (l->forgotten || !l->live || !l->ctl || !l->dirty) continue;
        l->writing = true;
      }
      writeState(l);
      l->writing = false;
      any = true;
    }
    vTaskDelay(pdMS_TO_TICKS(any ? 1 : 4));
  }
}

// ---------- over-the-air update from GitHub ----------
static void runUpdate();
// Automatic updates: once the hub is online, check GitHub for a newer build shortly after start
// and then every 30 minutes, and install it when nobody has touched the lights for 5 minutes and
// nothing is pairing. The Update hub button still works any time.
static String latestVersion() {
  WiFiClientSecure c; c.setInsecure(); c.setTimeout(10);
  HTTPClient h; h.setTimeout(10000);
  if (!h.begin(c, String(OTA_BASE) + "manifest.json")) return "";
  String v;
  if (h.GET() == 200) { JsonDocument d; if (!deserializeJson(d, h.getString())) v = d["version"] | ""; }
  h.end(); return v;
}
static void autoUpdate() {
  static uint32_t lastCheck = 0; static bool checked = false; static String pendingVer;
  if (WiFi.status() != WL_CONNECTED || String(FW_VERSION) == "dev") return;
  uint32_t now = millis();
  if (!checked ? now > 90000 : now - lastCheck > 30UL * 60 * 1000) {
    checked = true; lastCheck = now;
    String v = latestVersion();
    pendingVer = (v.length() && v != FW_VERSION) ? v : "";
    hlog("Update check: running %s, latest %s\n", FW_VERSION, v.length() ? v.c_str() : "(couldn't check)");
  }
  if (!pendingVer.length() || now - lastUserCmd < 5UL * 60 * 1000) return;
  for (auto *l : lights) if (l->kind == Kind::SmallRig && (l->unprovisioned || !l->configured) && l->tries < 6 && !l->forgotten) return;  // pairing
  hlog("Installing update %s by itself\n", pendingVer.c_str());
  pendingVer = ""; runUpdate();
}
static void runUpdate() {
  if (WiFi.status() != WL_CONNECTED) { wsMsg("update", "The hub isn't on a Wi-Fi with internet. Add your van Wi-Fi first (Hub settings > Van Wi-Fi).", true); return; }
  wsMsg("update", "Updating. Lights pause for about a minute, then come back by themselves.");
  NimBLEDevice::getScan()->stop();
  for (auto *l : lights) l->live = false;
  for (auto *l : lights) { while (l->writing) delay(2); if (l->client && l->client->isConnected()) l->client->disconnect(); }
  saveLights(); prefs.putUInt("seq", net.seq + 1); waitMs(300);
  WiFiClientSecure client; client.setInsecure(); client.setTimeout(30);
  httpUpdate.rebootOnUpdate(false);
  // Progress for the app's Update button: app files are the first 30%, the hub itself the rest.
  static int phaseBase = 0, phaseSpan = 30, lastPct = -1;
  phaseBase = 0; phaseSpan = 30; lastPct = -1;
  httpUpdate.onProgress([](int cur, int total) {
    if (total <= 0) return;
    int pct = phaseBase + (int)((int64_t)cur * phaseSpan / total);
    if (pct >= lastPct + 4 || pct == 100) { lastPct = pct; ws.textAll("{\"t\":\"update\",\"pct\":" + String(min(pct, 99)) + "}"); }
  });
  LittleFS.end();  // the app files are being replaced
  t_httpUpdate_return r = httpUpdate.updateSpiffs(client, String(OTA_BASE) + "littlefs.bin");
  if (r == HTTP_UPDATE_FAILED) { wsMsg("update", "Update failed (app files): " + httpUpdate.getLastErrorString(), true); return; }
  wsMsg("update", "App updated. Now the hub itself…");
  phaseBase = 30; phaseSpan = 70;
  r = httpUpdate.update(client, String(OTA_BASE) + "firmware.bin");
  if (r == HTTP_UPDATE_OK) { wsMsg("update", "Done. The hub is restarting. Reopen the app in 20 seconds.", true); waitMs(800); ESP.restart(); }
  wsMsg("update", r == HTTP_UPDATE_NO_UPDATES ? "Already up to date." : "Update failed: " + httpUpdate.getLastErrorString(), true);
}

// ---------- main ----------
void setup() {
  Serial.begin(115200);
  delay(200);
  mtx = xSemaphoreCreateMutex();
  meshMtx = xSemaphoreCreateRecursiveMutex();
  rxq = xQueueCreate(32, sizeof(Rx));
  studionet::begin("studiolights", true);
  NimBLEDevice::init("StudioLightsHub");
  NimBLEDevice::setPower(ESP_PWR_LVL_P9);
  loadNet();
  loadLights();
  ws.onEvent(onWsEvent);
  studionet::server.on("/log", HTTP_GET, [](AsyncWebServerRequest *r) { r->send(200, "text/plain", logText()); });
  studionet::start();
  startScan();
  xTaskCreatePinnedToCore(writerTask, "writer", 6144, nullptr, 2, nullptr, 1);
  hlog("Studio Lights hub %s\n", FW_VERSION);
}

static void reapForgotten() {
  Light *dead = nullptr;
  {
    Lock lk;
    for (size_t i = 0; i < lights.size(); i++)
      if (lights[i]->forgotten) { dead = lights[i]; lights.erase(lights.begin() + i); break; }
  }
  if (!dead) return;
  while (dead->writing) delay(2);
  if (dead->client) { dead->client->disconnect(); NimBLEDevice::deleteClient(dead->client); }
  hlog("Forgot %s\n", dead->name.c_str());
  delete dead;
  markSave();
}

// USB serial rescue: type "reset-hotspot" to put the hotspot password back to the default.
static void serialCommands() {
  static String line;
  while (Serial.available()) {
    char c = Serial.read();
    if (c != '\n' && c != '\r') { if (line.length() < 40) line += c; continue; }
    line.trim();
    if (line == "reset-hotspot") {
      studionet::prefs.remove("appass"); studionet::startAp();
      hlog("Hotspot reset: 'StudioLights' password %s\n", studionet::apPass().c_str());
    }
    line = "";
  }
}

void loop() {
  serialCommands();
  pump();
  reapForgotten();
  absorbFound();
  drainRx(nullptr, nullptr, 0);
  inbox.clear();
  if (updateRequested) { updateRequested = false; runUpdate(); }
  autoUpdate();
  if (scanRequested) { scanRequested = false; if (!scanning) { foreign.clear(); pairedNew = false; userScan = true; } startScan(); }
  scanReport();

  bool anyLost = false;
  for (size_t i = 0; i < lights.size(); i++) {
    Light *l;
    { Lock lk; if (i >= lights.size()) break; l = lights[i]; }
    if (l->forgotten) continue;
    if (l->ctl && l->client && !l->client->isConnected()) {
      Lock lk; l->ctl = nullptr; l->live = false; l->rssi = 0; l->err = "Reconnecting…"; l->lostAt = millis(); l->tries = 0; listDirty = true;
      hlog("Lost %s\n", l->name.c_str());
    }
    if (!l->ctl) anyLost = true;
    bool settingUp = l->kind == Kind::SmallRig && (l->unprovisioned || !l->configured) && l->tries < 6;
    if (!l->ctl && !scanning && (settingUp || !studionet::hotspotBusy()) && millis() - l->lastTry > (settingUp ? 4000 : retryWait(l))) {
      l->lastTry = millis(); l->tries++;
      hlog("Connecting %s…\n", l->name.c_str());
      if (l->kind == Kind::SmallRig) connectSmallRig(l); else connectNeewer(l);
      listDirty = true;
      if (l->ctl) { l->tries = 0; hlog("Connected %s\n", l->name.c_str()); }
      l->lastTry = millis();
      listDirty = true;
      break;  // one blocking connect per loop pass, keeps the web side responsive
    }
  }
  // Signal strength, so a weak link shows in the app before it drops.
  static uint32_t lastRssi = 0;
  if (millis() - lastRssi > 3000) {
    lastRssi = millis();
    for (auto *l : lights) {
      if (!l->live || !l->client || !l->client->isConnected()) continue;
      int r = l->client->getRssi();
      if (r < 0 && abs(r - l->rssi) >= 4) { l->rssi = (int8_t)r; listDirty = true; }
    }
  }
  // A light that's been away a while may have come back at a new address: look around now and then.
  if (anyLost && !scanning && !studionet::hotspotBusy() && millis() - lastScan > 90000) startScan();

  if (saveDirty && (int32_t)(millis() - saveAt) > 0) { saveDirty = false; saveLights(); }
  if (scanReady) { scanReady = false; ws.textAll(scanJson); }
  static uint32_t lastHello = 0;  // keeps the hub's Wi-Fi signal fresh in the app
  if (millis() - lastHello > 15000) { lastHello = millis(); if (ws.count()) ws.textAll(helloJson()); }
  if (apRestartAt && (int32_t)(millis() - apRestartAt) > 0) { apRestartAt = 0; startAp(); hlog("Hotspot restarted with the new password" "\n"); }
  if (joining.length()) {
    if (WiFi.status() == WL_CONNECTED && WiFi.SSID() == joining) { joining = ""; ws.textAll(helloJson()); }
    else if (millis() - joinStart > 20000) { joinFailed = joining; joining = ""; ws.textAll(helloJson()); }
  }
  static wl_status_t lastWifi = WL_IDLE_STATUS;
  if (WiFi.status() != lastWifi) { lastWifi = WiFi.status(); ws.textAll(helloJson()); if (lastWifi == WL_CONNECTED) hlog("On %s as %s\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str()); }
  delay(2);
}
