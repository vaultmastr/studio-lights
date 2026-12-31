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
//               {"t":"dialcfg","lock":bool,"step":1-20,"floor":bool,"rev":bool}: knob press does nothing, % per click, turning down stops at one click (not 0), clockwise dims
//               {"t":"groups","groups":[{"id","name","lights":["<id>"],"match":bool}],"active":"<group id>"}: the Group page (also hub -> app)
//               {"t":"glevel","v":0-100}: the active group's brightness, moved from the app
//   dial -> hub {"t":"dial"} once linked, then {"t":"dim",..} (see common/DialProto)
//   hub -> app  {"t":"hello","name":"..","kind":"hub","version":"..","wifi":"..","ip":"..","online":bool}
//               {"t":"lights","lights":[{id,name,kind,connected,error,progress,mac,caps:{rgb,gm,cctMin,cctMax},cfg:{..},state:{..}}]}
//               {"t":"state","id":"<id>","state":{..}}   {"t":"error","msg":".."}   {"t":"update","msg":"..","done":bool}
#include <Arduino.h>
#include <NimBLEDevice.h>
#include <ArduinoJson.h>
#include <StudioNet.h>
#include <DialProto.h>
#include <AsyncUDP.h>
#include <HTTPUpdate.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebSocketsClient.h>
#include <vector>
#include <map>
#include "mbedtls/ecdh.h"
#include "mbedtls/aes.h"
#include "esp_random.h"
#include "esp_system.h"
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
// Each chip downloads its own build: the original ESP32 from firmware/hub/, the ESP32-S3 from firmware/hub/s3/.
#if CONFIG_IDF_TARGET_ESP32S3
static const char *OTA_BASE = "https://vaultmastr.github.io/studio-lights/firmware/hub/s3/";
#else
static const char *OTA_BASE = "https://vaultmastr.github.io/studio-lights/firmware/hub/";
#endif

enum class Kind : uint8_t { Neewer, SmallRig };

struct Light {
  Kind kind = Kind::Neewer;
  String id;        // MAC without colons at first sight, stable
  String addr;      // "aa:bb:cc:dd:ee:ff" (a SmallRig may move to a new address after pairing)
  uint8_t addrType = BLE_ADDR_PUBLIC;
  String bleName, name;
  String role, tag;  // shown in the app: role badge ("KEY") and tag colour ("#5B8CFF")
  bool lit = false;   // on when the dial switched the group off
  bool dial = false;  // in the active group: the dial and the Group page's slider change this light
  int glide = -1, glideBy = 2;  // fading to this brightness, by this much every 20 ms (-1: not fading)
  float share = 1; int gset = -1; bool gon = true;  // its share of the group's level, and how the group last left it (see DialProto.h)
  bool tell = false; uint32_t toldAt = 0;  // the dial changed it: the phones (and extender) still have to hear
  std::vector<Packet> out; uint32_t nextAt = 0, powerAt = 0;  // writer task only: packets still to send, and when
  NeewerCfg cfg;
  LightState st;
  NimBLEClient *client = nullptr;
  NimBLERemoteCharacteristic *ctl = nullptr;  // Neewer control, or SmallRig proxy data-in
  bool dirty = false, powerDirty = true, forgotten = false;
  volatile bool live = false, writing = false;  // live: ready for the writer task; writing: it is mid-write
  int8_t rssi = 0;
  int8_t bat = -1;  // battery %, from the standard Battery Service when the light has one; -1 = not reported
  bool batTried = false;
  bool heard = false;  // seen advertising since the last connect attempt: try it now
  bool fresh = false;  // just found by Look for lights: flash it when it first connects, so you see which one it is
  uint8_t blink = 0; uint32_t blinkAt = 0;  // identify: steps left of a flash, and when the next one is due
  NimBLERemoteCharacteristic *batCh = nullptr;
  uint32_t lastTry = 0, lostAt = 0, tries = 0;
  String err;
  float progress = -1;
  // SmallRig mesh node
  uint16_t unicast = 0, elems = 1, elem = 0;
  Bytes devKey;
  bool configured = false, unprovisioned = false;
  int8_t prefix = -1;
  mesh::Reasm reasm;
  // Range extenders. On the main hub: which extender holds this light right now.
  String via; uint32_t viaSeen = 0; int8_t viaRssi = 0;
  // On an extender: the main hub (or another extender) holds it; when it last became free.
  bool elsewhere = false, repC = false; uint32_t freeSince = 0;
  bool reached() const { return ctl != nullptr || via.length(); }
};

static std::vector<Light *> lights;
static SemaphoreHandle_t mtx;
struct Lock { Lock() { xSemaphoreTake(mtx, portMAX_DELAY); } ~Lock() { xSemaphoreGive(mtx); } };
// Mesh sequence numbers and proxy PDUs are shared by the writer task and loop(): one at a time.
static SemaphoreHandle_t meshMtx;
struct MeshLock { MeshLock() { xSemaphoreTakeRecursive(meshMtx, portMAX_DELAY); } ~MeshLock() { xSemaphoreGiveRecursive(meshMtx); } };

static uint32_t lastUserCmd = 0;
// The dial box (firmware/dial): linked over the WebSocket, levels over UDP (see DialProto.h).
static bool dialLock = false;  // pressing the knob does nothing
static int dialStep = 1;       // % per click of the knob
static bool dialFloor = true;  // turning down stops at one click (1% at 1%, 5% at 5%), so the lights never go out
static bool dialRev = false;   // clockwise dims
static dialproto::DialSide dialSide;
static bool dialMatch = false; // the active group's Match all: its lights share one brightness (see DialProto.h)
static const int MATCH_FADE = 2, TURN_FADE = 8;  // % per 20 ms: switching it on fades softly, a turn keeps up with the knob
static std::vector<uint32_t> dialCids;
static AsyncUDP dialUdp;
static dialproto::Seen dialSeen;
static bool isExt = false;  // this board is a range extender for a main hub (studionet::extMode)
static bool linked = false;  // extender: linked to the main hub
// Takeover: a new board links to the old main hub like an extender, copies its Wi-Fi, lights, mesh
// keys and scenes, then becomes the main hub itself. Started with the serial command "takeover".
static bool takeover = false, toMesh = false, toLights = false, toScenes = false;
static uint16_t toNext = 2; static uint32_t toSeq = 0, toLog = 0; static uint32_t takeoverAt = 0;
static void extSend(const JsonDocument &d);
static void markSave();
static volatile bool listDirty = true, saveDirty = false, scanning = false, scanRequested = false, updateRequested = false;
static uint32_t saveAt = 0, lastScan = 0;
struct Found { std::string addr; uint8_t type; std::string name; bool neewer, srNew, srProxy; std::string svcData; bool passive = false; };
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
// The last lines before a restart the hub does itself, kept in memory that survives the restart.
RTC_NOINIT_ATTR static char lastWords[1024]; RTC_NOINIT_ATTR static uint32_t lastWordsMagic;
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
static String logText();
static void keepLastWords() {
  String t = logText(); if (t.length() > sizeof(lastWords) - 1) t = t.substring(t.length() - (sizeof(lastWords) - 1));
  memcpy(lastWords, t.c_str(), t.length() + 1); lastWordsMagic = 0x57A7105;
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

// Not answering for a few tries: the app shows it as Off. It is still listened for, and comes back by
// itself. A light with a real problem (pairing refused, no Bluetooth slot left) says that instead.
static bool isAway(const Light *l) {
  return l->tries >= 3 && l->progress < 0 && !l->unprovisioned &&
         (!l->err.length() || l->err.startsWith("Not reachable") || l->err.startsWith("Reconnecting") || l->err.startsWith("Connecting"));
}
static String lightsJson() {
  JsonDocument doc;
  // The dial reads only messages that begin with {"t":"lights" or {"t":"state", and gets its own (see
  // tellDial), so here and in the state messages "t" must not come first.
  doc["dial"]["on"] = studionet::dialLinks > 0; doc["dial"]["lock"] = dialLock; doc["dial"]["step"] = dialStep; doc["dial"]["floor"] = dialFloor; doc["dial"]["rev"] = dialRev;
  doc["t"] = "lights";
  JsonArray arr = doc["lights"].to<JsonArray>();
  Lock lk;
  for (auto *l : lights) {
    if (l->forgotten) continue;
    JsonObject o = arr.add<JsonObject>();
    bool sr = l->kind == Kind::SmallRig;
    o["id"] = l->id; o["name"] = l->name; o["kind"] = sr ? "smallrig" : "neewer"; o["bleName"] = l->bleName;
    bool viaExt = l->via.length() && !l->ctl;
    o["mac"] = l->addr; o["at"] = l->addrType; o["connected"] = l->ctl != nullptr || viaExt;
    if (viaExt) o["via"] = l->via;
    if (l->role.length()) o["role"] = l->role;
    if (l->tag.length()) o["tag"] = l->tag;
    if (l->dial) o["dial"] = true;
    if (l->ctl && l->rssi) o["rssi"] = l->rssi;
    else if (viaExt && l->viaRssi) o["rssi"] = l->viaRssi;
    if (l->bat >= 0) o["bat"] = l->bat;
    if (!viaExt && l->err.length()) o["error"] = l->err;
    if (!l->ctl && !viaExt) o["away"] = isAway(l);
    if (!viaExt && l->progress >= 0) o["progress"] = l->progress;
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
  if (isExt) return;  // an extender's list is the main hub's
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
      if (l->dial) o["dl"] = true;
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
// Luke's TL wands are confirmed to take the short command (NeewerLite agrees). A test once left a
// TL21C on another command type, so it connected but ignored every slider. Known models always get
// their right command type back.
static void pinProfile(Light *l) {
  String n = l->bleName; n.toUpperCase();
  if (n.indexOf("TL21C") < 0 && n.indexOf("TL97C") < 0 && n.indexOf("TL90C") < 0) return;
  NeewerCfg g = guessNeewer(l->bleName);
  if (l->cfg.profile == g.profile) return;
  hlog("%s: command type %s -> %s (right one for this model)\n", l->name.c_str(), profileName(l->cfg.profile), profileName(g.profile));
  l->cfg.profile = g.profile;
}
static void loadLights() {
  if (isExt) return;
  JsonDocument doc;
  if (deserializeJson(doc, prefs.getString("lights", "[]"))) return;
  for (JsonObject o : doc.as<JsonArray>()) {
    bool sr = String(o["kind"] | "") == "sr";
    Light *l = addLight(sr ? Kind::SmallRig : Kind::Neewer, o["addr"].as<String>(), o["type"] | 0, o["ble"].as<String>());
    if (o["id"].is<const char *>()) l->id = o["id"].as<String>();
    l->name = o["name"] | l->name.c_str();
    l->role = o["ro"] | ""; l->tag = o["tg"] | ""; l->dial = o["dl"] | false;
    stateFromJson(l->st, o["st"]);
    if (sr) {
      l->unicast = o["u"] | 0; l->elems = o["e"] | 1; l->elem = o["el"] | 0;
      l->devKey = mesh::unhex(o["dk"] | ""); l->configured = o["c"] | false; l->prefix = o["p"] | -1; l->unprovisioned = o["new"] | false;
    } else {
      cfgFromJson(l->cfg, o["cfg"]);
      pinProfile(l);
    }
  }
  hlog("Loaded %u lights\n", (unsigned)lights.size());
}
static void markSave() { saveDirty = true; saveAt = millis() + 3000; }

// ---------- WebSocket ----------
static String joining, joinFailed;
// Range extenders linked to this (main) hub over its WebSocket.
struct Ext { uint32_t cid; String name, version; };
static std::vector<Ext> exts;
static Ext *extOf(uint32_t cid) { for (auto &e : exts) if (e.cid == cid) return &e; return nullptr; }
// The van Wi-Fi, so an extender can hop on it to fetch updates.
static String extCfgJson() {
  JsonDocument d; d["t"] = "extcfg";
  JsonArray a = d["nets"].to<JsonArray>();
  for (auto &n : nets) { JsonObject o = a.add<JsonObject>(); o["ssid"] = n.ssid; o["pass"] = n.pass; o["hotspot"] = n.hotspot; }
  String s; serializeJson(d, s); return s;
}
static void toExts(const String &s) { for (auto &e : exts) ws.text(e.cid, s); }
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
  d["role"] = isExt ? "ext" : "main";
  Lock lk;
  if (!exts.empty()) {
    JsonArray xa = d["exts"].to<JsonArray>();
    for (auto &e : exts) {
      JsonObject x = xa.add<JsonObject>(); x["name"] = e.name; x["version"] = e.version;
      int n = 0; for (auto *l : lights) if (!l->forgotten && l->via == e.name && !l->ctl) n++;
      x["lights"] = n;
    }
  }
  String s; serializeJson(d, s); return s;
}
static void broadcastState(Light *l) {
  JsonDocument d; d["id"] = l->id; d["t"] = "state";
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
// Groups (the app's Group page): several lights controlled as one. The active one is also what the
// dial turns. Kept in NVS exactly as sent: {"groups":[{"id","name","lights":[ids],"match"}],"active":id}.
static String groupsBody = "{\"groups\":[],\"active\":\"\"}";
static String groupsJson() { Lock lk; return "{\"t\":\"groups\"," + groupsBody.substring(1); }
static bool cleanGroups(JsonVariantConst m, JsonDocument &d) {
  if (!m["groups"].is<JsonArrayConst>()) return false;
  String want = m["active"] | "", first; bool have = false;
  JsonArray a = d["groups"].to<JsonArray>();
  for (JsonObjectConst g : m["groups"].as<JsonArrayConst>()) {
    String id = g["id"] | "";
    if (!id.length() || id.length() > 16 || a.size() >= 24) continue;
    JsonObject o = a.add<JsonObject>();
    o["id"] = id; o["name"] = String(g["name"] | "Group").substring(0, 40);
    JsonArray la = o["lights"].to<JsonArray>();
    for (JsonVariantConst v : g["lights"].as<JsonArrayConst>()) if (v.is<const char *>() && la.size() < 40) la.add(v.as<String>());
    o["match"] = g["match"] | false;
    if (!first.length()) first = id;
    have |= id == want;
  }
  d["active"] = have ? want : first;
  return true;
}
// Make the active group the one that's followed. `live`: changed just now by someone, so with Match all
// on, a light that was just added (or all of them, when it was just switched on) fades to the others.
// Picking another group never changes a light by itself. Call with Lock held.
static void useGroups(JsonVariantConst d, bool live) {
  static String was;
  String active = d["active"] | ""; bool same = live && active == was, matchWas = dialMatch;
  was = active; dialMatch = false;
  JsonArrayConst in;
  for (JsonObjectConst g : d["groups"].as<JsonArrayConst>()) if (active == (g["id"] | "")) { in = g["lights"]; dialMatch = g["match"] | false; }
  int level = dialproto::matchLevel(lights, (Light *)nullptr); bool added = false;
  for (auto *l : lights) {
    bool now = false;
    for (JsonVariantConst v : in) if (l->id == (v | "")) now = true;
    added |= now && !l->dial;
    if (now != l->dial) l->glide = -1;
    l->dial = now; l->gset = -1; l->share = 1;
  }
  if (same && dialMatch && (added || !matchWas)) dialproto::levelTo(lights, level, MATCH_FADE, true);
}
static void loadGroups() {
  JsonDocument m, d;
  size_t n = prefs.getBytesLength("groups");
  if (n > 1 && n < 16384) { std::string b(n, '\0'); prefs.getBytes("groups", &b[0], n); deserializeJson(m, b); }
  if (!cleanGroups(m, d)) {  // first start with this software: the lights ticked for the dial are the first group
    d.clear(); JsonArray a = d["groups"].to<JsonArray>(), la;
    for (auto *l : lights) if (l->dial) {
      if (!a.size()) { JsonObject g = a.add<JsonObject>(); g["id"] = "g1"; g["name"] = "Group 1"; la = g["lights"].to<JsonArray>(); g["match"] = false; }
      la.add(l->id);
    }
    d["active"] = a.size() ? "g1" : "";
  }
  Lock lk;
  groupsBody = ""; serializeJson(d, groupsBody);
  useGroups(d, false);
}
static bool setGroups(JsonVariantConst m) {
  JsonDocument d;
  if (!cleanGroups(m, d)) return false;
  String out; serializeJson(d, out);
  if (out.length() > 12000) return false;
  { Lock lk; dialSide.stop(); groupsBody = out; useGroups(d, true); }
  prefs.putBytes("groups", out.c_str(), out.length());
  ws.textAll(groupsJson());
  ws.textAll(lightsJson());
  markSave();
  return true;
}
// Everything a phone needs to run these lights without the hub: the mesh keys and each SmallRig's
// pairing. Sent only to the client that asks.
static String exportJson() {
  JsonDocument d; d["t"] = "export";
  JsonObject mo = d["mesh"].to<JsonObject>();
  {
    MeshLock ml;
    mo["netKey"] = S(mesh::hex(net.netKey)); mo["appKey"] = S(mesh::hex(net.appKey)); mo["iv"] = net.iv; mo["next"] = net.next; mo["seq"] = net.seq;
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
// The dial turned or was pressed. Arrives by UDP and again over the WebSocket: each change counts once.
static void handleDim(JsonObjectConst m) {
  if (isExt) return;
  {
    Lock lk;
    if (!dialSeen.fresh(m["s"] | 0u, m["n"] | 0u)) return;
    dialSide.turned(lights, m, TURN_FADE, dialMatch, dialFloor ? dialStep : 0, dialRev, dialStep > 1);
    dialSide.pressed(lights, m);
  }
  lastUserCmd = studionet::dialUsed = millis();
  markSave();
}
static void handleMsg(AsyncWebSocketClient *client, const char *data, size_t len) {
  JsonDocument m;
  if (deserializeJson(m, data, len)) return;
  String t = m["t"] | "";
  if (t == "dim") { handleDim(m.as<JsonObjectConst>()); return; }
  if (t == "dial") {  // the dial box introducing itself
    { Lock lk; dialCids.push_back(client->id()); dialSide.linked(millis()); studionet::dialLinks = dialCids.size(); listDirty = true; }
    hlog("Dial linked (%s)\n", client->remoteIP().toString().c_str());
    return;
  }
  if (t == "ext") {  // a range extender introducing itself
    String name = m["name"] | "extender";
    {
      Lock lk;
      Ext *e = extOf(client->id());
      if (!e) { exts.push_back({client->id(), name, ""}); e = &exts.back(); hlog("Range extender %s linked (%s)\n", name.c_str(), client->remoteIP().toString().c_str()); }
      e->name = name; e->version = m["version"] | "";
    }
    client->text(extCfgJson());
    ws.textAll(helloJson());
    return;
  }
  if (t == "extst") {  // which lights an extender holds
    Lock lk;
    Ext *e = extOf(client->id());
    if (!e || !m["lights"].is<JsonArray>()) return;
    uint32_t now = millis();
    for (JsonObject o : m["lights"].as<JsonArray>()) {
      Light *l = findLight(o["id"] | "");
      if (!l) continue;
      if (o["c"] | false) {
        if (l->ctl) continue;  // this hub has it too: the main hub wins, the extender lets go
        if (l->via != e->name) { l->via = e->name; listDirty = true; hlog("%s via %s\n", l->name.c_str(), e->name.c_str()); }
        l->viaSeen = now;
        int8_t r = o["r"] | 0;
        if (abs(r - l->viaRssi) >= 4) { l->viaRssi = r; listDirty = true; }
      } else if (l->via == e->name) { l->via = ""; listDirty = true; }
    }
    return;
  }
  if (t == "found") {  // a new Neewer only an extender can see
    String addr = m["addr"] | "";
    Lock lk;
    if (!extOf(client->id())) return;
    if (addr.length() != 17 || findByAddr(addr)) return;
    Light *l = addLight(Kind::Neewer, addr, m["type"] | 0, m["name"] | "");
    hlog("New Neewer %s (%s) seen by an extender\n", l->name.c_str(), l->addr.c_str());
    listDirty = true; markSave();
    return;
  }
  if (t != "ping" && t != "hello") lastUserCmd = millis();
  if (t == "scan") { scanRequested = true; toExts("{\"t\":\"scan\"}"); return; }
  if (t == "update") { updateRequested = true; return; }
  // Copy everything from the old main hub (see extTakeover), started from a laptop on the same Wi-Fi.
  if (t == "takeover" && !isExt) { prefs.putString("role", "ext"); prefs.putBool("takeover", true); hlog("Takeover: linking to the old hub. Restarting\n"); takeoverAt = millis() + 800; return; }
  if (t == "wifiscan") { requestScan(); return; }
  if (t == "dialcfg") {
    if (m["lock"].is<bool>()) { dialLock = m["lock"]; prefs.putBool("diallock", dialLock); }
    if (m["step"].is<int>()) { dialStep = clampi(m["step"], 1, 20); prefs.putInt("dialstep", dialStep); }
    if (m["floor"].is<bool>()) { dialFloor = m["floor"]; prefs.putBool("dialfloor", dialFloor); }
    if (m["rev"].is<bool>()) { dialRev = m["rev"]; prefs.putBool("dialrev", dialRev); }
    listDirty = true; return;
  }
  if (t == "groups") { if (!setGroups(m)) wsMsg("error", "The hub couldn't keep that group. Delete one you don't use."); return; }
  if (t == "glevel") {
    if (!m["v"].is<int>()) return;
    { Lock lk; dialSide.stop(); dialproto::levelTo(lights, clampi(m["v"], dialFloor && dialproto::topOf(lights) ? 1 : 0, 100), TURN_FADE, dialMatch); }
    markSave(); return;
  }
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
    if (m["remove"] | false) { removeNet(ssid); ws.textAll(helloJson()); toExts(extCfgJson()); return; }
    if (!ssid.length()) return;
    addNet(ssid, m["pass"] | "", false);
    toExts(extCfgJson());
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
      l->glide = -1; if (l->dial) dialSide.stop();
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
    } else if (t == "identify") {
      l->blink = 6; l->blinkAt = millis();
      return;
    } else if (t == "forget") {
      l->forgotten = true;  // removed by loop(), which owns the BLE client
      l = nullptr; listDirty = true;
    }
  }
  markSave();
  if (t == "set" && l) broadcastState(l);
}

static void onWsEvent(AsyncWebSocket *, AsyncWebSocketClient *client, AwsEventType type, void *arg, uint8_t *data, size_t len) {
  if (type == WS_EVT_CONNECT) { client->text(helloJson()); client->text(lightsJson()); client->text(scenesJson()); client->text(groupsJson()); }
  if (type == WS_EVT_DISCONNECT) {
    Lock lk;
    for (size_t i = 0; i < dialCids.size(); i++) if (dialCids[i] == client->id()) {
      dialCids.erase(dialCids.begin() + i); studionet::dialLinks = dialCids.size(); listDirty = true; hlog("Dial dropped\n"); break;
    }
    for (size_t i = 0; i < exts.size(); i++) if (exts[i].cid == client->id()) {
      hlog("Range extender %s dropped\n", exts[i].name.c_str());
      for (auto *l : lights) if (l->via == exts[i].name) l->via = "";
      exts.erase(exts.begin() + i); listDirty = true; break;
    }
  }
  if (type == WS_EVT_DATA) {
    auto *info = (AwsFrameInfo *)arg;
    if (info->final && info->index == 0 && info->len == len && info->opcode == WS_TEXT) handleMsg(client, (const char *)data, len);
    else if (info->final && info->num == 0 && info->message_opcode == WS_TEXT && info->len <= 16384) {
      // Longer than one network packet (many scenes or groups): it comes in pieces.
      static std::map<uint32_t, String> part;
      if (info->index == 0) { if (part.size() > 3) part.clear(); part[client->id()] = ""; part[client->id()].reserve(info->len); }
      auto it = part.find(client->id());
      if (it == part.end()) return;
      if (it->second.length() != info->index) { part.erase(it); return; }
      it->second.concat((const char *)data, len);
      if (info->index + len == info->len) { String all = it->second; part.erase(it); handleMsg(client, all.c_str(), all.length()); }
    }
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
static bool bgScan = false;  // the current scan is a short passive listen (no names, no new lights)
static bool heardLost = false;  // a light we're missing just advertised: stop listening and connect it now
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
    f.passive = bgScan;
    Lock lk;
    for (auto &x : found) if (x.addr == f.addr) { if (f.name.empty()) f.name = x.name; x = f; return; }
    found.push_back(f);
  }
};
static ScanCB scanCB;
static void onScanEnd(NimBLEScanResults) { scanning = false; }

// bg: a short, light listen for lights that went away (switched off), so they're reconnected the moment
// they advertise instead of the hub blindly retrying them and holding up everything else.
static void startScan(bool bg = false) {
  if (scanning) return;
  scanning = true; bgScan = bg; lastScan = millis();
  if (!bg) hlog("BLE scan…" "\n");
  NimBLEScan *scan = NimBLEDevice::getScan();
  scan->setAdvertisedDeviceCallbacks(&scanCB, true);
  scan->setActiveScan(!bg);
  if (bg) { scan->setInterval(160); scan->setWindow(48); } else { scan->setInterval(97); scan->setWindow(67); }
  scan->start(bg ? 2 : SCAN_SECONDS, onScanEnd, false);
}

// Does this proxy advert belong to our network, and to which of our lights (if it says)?
static Light *proxyOwner(const std::string &sd, bool &ours) {
  ours = false;
  if (sd.size() >= 9 && sd[0] == 0x00) { ours = Bytes(sd.begin() + 1, sd.begin() + 9) == net.netId; return nullptr; }
  if (sd.size() >= 17 && (sd[0] == 0x01 || sd[0] == 0x03)) {
    // Node Identity (0x01), or Private Node Identity (0x03, Mesh 1.1) which a light can switch to
    // after a power cycle, at a fresh random address each time.
    Bytes hash(sd.begin() + 1, sd.begin() + 9), rnd(sd.begin() + 9, sd.begin() + 17);
    for (auto *l : lights)
      if (l->kind == Kind::SmallRig && l->unicast && mesh::identityMatches(net, hash, rnd, l->unicast, sd[0] == 0x03)) { ours = true; return l; }
  }
  if (sd.size() >= 17 && sd[0] == 0x02) {  // Private Network Identity (Mesh 1.1)
    Bytes hash(sd.begin() + 1, sd.begin() + 9), rnd(sd.begin() + 9, sd.begin() + 17);
    ours = mesh::privateNetMatches(net, hash, rnd); return nullptr;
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
      if (!ours) {  // someone else's mesh (SmallGoGo, another app)
        if (foreign.size() > 40) foreign.clear();
        if (foreign.insert(f.addr).second) hlog("Mesh light %s (advert type %d) isn't on the hub's network\n", f.addr.c_str(), f.svcData.empty() ? -1 : (int)(uint8_t)f.svcData[0]);
        continue;
      }
      if (!owner && !known) {
        // Ours, at an address we don't know: a light of ours that moved after pairing. Give it to the
        // SmallRig light that's been unreachable longest (the only one, in practice).
        for (auto *l : lights) if (l->kind == Kind::SmallRig && !l->ctl && l->unicast) { owner = l; break; }
      }
      { Light *o = owner ? owner : known; if (o && !o->ctl) { o->heard = true; heardLost = true; } }
      if (owner && !owner->ctl && !owner->addr.equalsIgnoreCase(addr)) {
        Lock lk;
        hlog("%s moved to %s\n", owner->name.c_str(), addr.c_str());
        owner->addr = addr; owner->addr.toLowerCase(); owner->addrType = f.type; owner->lastTry = 0;
        if (owner->client) { NimBLEDevice::deleteClient(owner->client); owner->client = nullptr; }
        added = true;
      }
      continue;
    }
    if (known) {
      if (!known->ctl) { known->heard = true; heardLost = true; }
      // Added without its name (seen first by a passive listen): take the name and model now.
      if (known->kind == Kind::Neewer && known->bleName.isEmpty() && !f.name.empty()) {
        Lock lk; String n = S(f.name);
        uint8_t mac[6]; memcpy(mac, known->cfg.mac, 6);
        known->bleName = n; known->cfg = guessNeewer(n); memcpy(known->cfg.mac, mac, 6); pinProfile(known);
        if (known->name == known->id) known->name = n;
        known->dirty = true; known->powerDirty = true; listDirty = true; markSave();
        hlog("%s identified as %s\n", known->id.c_str(), profileName(known->cfg.profile));
      }
      continue;
    }
    if (f.passive) continue;  // new lights only from a full scan, where the light's name (and model) is known
    if (isExt) {
      if (f.neewer && !f.srNew && linked) {
        JsonDocument d; d["t"] = "found"; d["addr"] = f.addr; d["type"] = f.type; d["name"] = f.name; extSend(d);
      }
      continue;
    }
    Lock lk;
    if (f.srNew) {
      Light *l = addLight(Kind::SmallRig, addr, f.type, S(f.name));
      l->unprovisioned = true; pairedNew = true; l->fresh = true;
      if (!f.name.size() || f.name == "") l->name = "SmallRig";
      hlog("New SmallRig %s (%s)\n", l->name.c_str(), l->addr.c_str());
    } else if (f.neewer) {
      Light *l = addLight(Kind::Neewer, addr, f.type, S(f.name));
      l->fresh = true;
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

// Battery: the standard Bluetooth Battery Service (0x180F / level 0x2A19), if the light has it.
// Neewer and SmallRig don't document one; the services each light offers go to /log so we can see.
static const NimBLEUUID UUID_BATSVC((uint16_t)0x180F), UUID_BATLVL((uint16_t)0x2A19);
static void readBattery(Light *l) {
  if (!l->batCh || !l->batCh->canRead()) return;
  std::string v = l->batCh->readValue();
  if (v.empty()) return;
  int8_t b = (int8_t)std::min<int>((uint8_t)v[0], 100);
  if (b != l->bat) { l->bat = b; listDirty = true; }
}
static void findBattery(Light *l) {
  if (!l->client || !l->client->isConnected()) return;
  String list;
  if (auto *all = l->client->getServices(false)) for (auto *x : *all) { list += x->getUUID().toString().c_str(); list += ' '; }
  NimBLERemoteService *bs = l->client->getService(UUID_BATSVC);
  l->batCh = bs ? bs->getCharacteristic(UUID_BATLVL) : nullptr;
  hlog("%s services: %s| battery level: %s\n", l->name.c_str(), list.c_str(), l->batCh ? "yes" : "not offered");
  readBattery(l);
}

static void connectNeewer(Light *l) {
  if (!bleConnect(l)) { if (!l->client) return; l->err = "Not reachable (off, out of range, or held by a phone app)"; return; }
  NimBLERemoteService *svc = l->client->getService(NEEWER_SVC);
  NimBLERemoteCharacteristic *ch = svc ? svc->getCharacteristic(NEEWER_CTL) : nullptr;
  if (!ch) { l->err = "Connected, but it doesn't have the Neewer control service"; l->client->disconnect(); return; }
  // Do what Neewer's own app does on connect: switch on the light's replies, then ask for its status.
  // Some Neewer firmware ignores commands until a controller has done this.
  if (NimBLERemoteCharacteristic *nt = svc->getCharacteristic(NEEWER_NTF)) {
    if (nt->canNotify()) {
      String nm = l->name;
      bool sub = nt->subscribe(true, [nm](NimBLERemoteCharacteristic *, uint8_t *d, size_t n, bool) {
        static uint8_t shown = 0;
        if (shown >= 20) return;
        shown++;
        char hex[3 * 12 + 1] = ""; for (size_t i = 0; i < n && i < 12; i++) sprintf(hex + 3 * i, "%02x ", d[i]);
        hlog("%s says: %s\n", nm.c_str(), hex);
      });
      if (!sub) hlog("%s: couldn't switch on its replies\n", l->name.c_str());
    }
  }
  { static const uint8_t ask[] = {0x78, 0x84, 0x00, 0xFC}; ch->writeValue(ask, sizeof ask, !ch->canWriteNoResponse()); }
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

// Always lead with power-on: a light put in standby from its own button ignores colour packets. While
// a level is being swept, once a second is enough; sending it every time halves how often a light can move.
static const uint32_t POWER_EVERY_MS = 1000;
// One step for one light: at most one packet, and never within WRITE_GAP_MS of the light's last one.
// The gap is per light, so the others aren't kept waiting. Returns true if it sent something.
static bool writeState(Light *l) {
  uint32_t now = millis();
  if ((int32_t)(now - l->nextAt) < 0) return false;
  if (l->kind == Kind::SmallRig) {
    LightState s; bool power;
    { Lock lk; if (!l->ctl || !l->dirty) return false; s = l->st; power = l->powerDirty || !s.on || now - l->powerAt > POWER_EVERY_MS; l->dirty = false; l->powerDirty = false; }
    const Bytes &pre = mesh::PREFIXES[l->prefix > 0 ? 1 : 0];
    bool ok = true;
    if (power) { ok = srSendAccess(l, l->elem, mesh::cat({pre, mesh::lqPower(s.on)}), false); l->powerAt = now; }
    if (ok && s.on) ok = srSendAccess(l, l->elem, mesh::cat({pre, s.hsi ? mesh::lqHsi(s.hue, s.sat, s.bri) : mesh::lqCct(s.cct, s.bri, (int)lround(s.gm / 5.0))}), false);
    if (!ok) { Lock lk; l->dirty = true; l->powerDirty = true; }
    l->nextAt = millis() + WRITE_GAP_MS;
    return true;
  }
  NimBLERemoteCharacteristic *ch;
  {
    Lock lk;
    ch = l->ctl;
    if (!ch) { l->out.clear(); return false; }
    if (l->out.empty()) {
      if (!l->dirty) return false;
      if (l->powerDirty || (l->st.on && now - l->powerAt > POWER_EVERY_MS)) { l->out = neewerPower(l->cfg, l->st.on); l->powerAt = now; }
      // Power first on its own; the newest colour and level are picked up when its turn comes.
      if (l->out.empty() || !l->st.on) l->dirty = false;
      if (l->out.empty() && l->st.on)
        l->out = (l->st.hsi && l->cfg.rgb) ? neewerHsi(l->cfg, l->st.bri, l->st.hue, l->st.sat) : neewerCct(l->cfg, l->st.bri, l->st.cct, l->st.gm);
      l->powerDirty = false;
    }
    if (l->out.empty()) return false;
  }
  Packet p = l->out.front(); l->out.erase(l->out.begin());
  if (!ch->writeValue(p.data(), p.size(), !ch->canWriteNoResponse())) { Lock lk; l->err = "Write failed"; l->dirty = true; l->powerDirty = true; l->out.clear(); }
  l->nextAt = millis() + WRITE_GAP_MS;
  return true;
}

// Identify: flash the light full / off three times, then put its own setting back.
static const uint32_t BLINK_MS = 380;
static void blinkStep(Light *l) {
  bool hi; int k;
  NimBLERemoteCharacteristic *ch;
  {
    Lock lk;
    if (!l->blink || (int32_t)(millis() - l->blinkAt) < 0) return;
    hi = (l->blink % 2) == 0; k = l->st.cct; ch = l->ctl;
    l->blink--; l->blinkAt = millis() + BLINK_MS;
    if (!l->blink) { l->dirty = true; l->powerDirty = true; }  // done: back to how it was
  }
  if (!ch) return;
  if (l->kind == Kind::SmallRig) {
    const Bytes &pre = mesh::PREFIXES[l->prefix > 0 ? 1 : 0];
    srSendAccess(l, l->elem, mesh::cat({pre, mesh::lqPower(true)}), false);
    srSendAccess(l, l->elem, mesh::cat({pre, mesh::lqCct(k, hi ? 100 : 0, 0)}), false);
    return;
  }
  std::vector<Packet> pkts = neewerPower(l->cfg, true);
  auto c = neewerCct(l->cfg, hi ? 100 : 0, k, 0);
  pkts.insert(pkts.end(), c.begin(), c.end());
  bool noRsp = ch->canWriteNoResponse();
  for (auto &p : pkts) { ch->writeValue(p.data(), p.size(), !noRsp); delay(WRITE_GAP_MS); }
}
static void identify(Light *l) { Lock lk; l->blink = 6; l->blinkAt = millis(); }

// Pass the dial's changes on: at once to a range extender that holds the light, and to the phones
// about eight times a second, so their pictures follow without crowding the Wi-Fi.
static void tellDialed() {
  for (size_t i = 0;; i++) {
    JsonDocument d;
    {
      Lock lk;
      if (i >= lights.size()) return;
      Light *l = lights[i];
      bool ext = l->via.length() && !l->ctl;
      if (!l->tell || (!ext && millis() - l->toldAt < 120)) continue;
      l->tell = false; l->toldAt = millis();
      d["id"] = l->id; d["t"] = "state"; stateToJson(l->st, d["state"].to<JsonObject>());
    }
    String s; serializeJson(d, s); ws.textAll(s);
  }
}

// Show the dial where its group is (see DialSide).
static void tellDial() {
  std::string none, all; std::vector<uint32_t> to;
  {
    Lock lk;
    if (dialCids.empty() || !dialSide.next(lights, dialLock, dialStep, dialRev, millis(), none, all)) return;
    to = dialCids;
  }
  for (auto id : to) { if (none.size()) ws.text(id, none.c_str()); ws.text(id, all.c_str()); }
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
        if (!l->ctl) l->out.clear();
        if (l->forgotten || !l->live || !l->ctl || (!l->dirty && !l->blink && l->out.empty())) continue;
        l->writing = true;
      }
      if (l->blink) blinkStep(l);  // a flash in progress: the light's own setting waits until it ends
      else if (writeState(l)) vTaskDelay(pdMS_TO_TICKS(2));  // a breath between lights: Bluetooth's buffers are few
      l->writing = false;
      any = true;
    }
    static uint32_t glideAt = 0;
    if (millis() - glideAt >= dialproto::GLIDE_MS) { glideAt = millis(); Lock lk; dialSide.run(lights, TURN_FADE, dialMatch); dialproto::glideAll(lights); }
    tellDialed();
    tellDial();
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
  // App files missing: fetch them now, no waiting for a newer build or a quiet spell.
  if (!studionet::appOk) { static uint32_t lastFix = 0; if (now > 15000 && (!lastFix || now - lastFix > 120000)) { lastFix = now; hlog("App files missing: downloading them again\n"); runUpdate(); } return; }
  if (!pendingVer.length() || now - lastUserCmd < 5UL * 60 * 1000) return;
  for (auto *l : lights) if (l->kind == Kind::SmallRig && (l->unprovisioned || !l->configured) && l->tries < 6 && !l->forgotten) return;  // pairing
  hlog("Installing update %s by itself\n", pendingVer.c_str());
  pendingVer = ""; runUpdate();
}
static void runUpdate() {
  if (WiFi.status() != WL_CONNECTED) { wsMsg("update", "The hub isn't on a Wi-Fi with internet. Add your van Wi-Fi first (Hub settings > Van Wi-Fi).", true); return; }
  // Already on the newest build: say so instead of flashing the same thing again.
  if (studionet::appOk) {
    String v = latestVersion();
    // Can't even read the version file: the Wi-Fi has no internet. Say so, touch nothing.
    if (!v.length()) { wsMsg("update", "No internet on " + WiFi.SSID() + ". Hub > Find Wi-Fi networks, pick one with internet, then Update hub.", true); return; }
    if (v == FW_VERSION) { hlog("Update: already on %s\n", FW_VERSION); wsMsg("update", "Already up to date (" + v + ").", true); return; }
  }
  hlog("Update: installing (heap %u, largest block %u)\n", ESP.getFreeHeap(), ESP.getMaxAllocHeap());
  wsMsg("update", "Updating. Lights pause for about a minute, then come back by themselves.");
  NimBLEDevice::getScan()->stop();
  for (auto *l : lights) l->live = false;
  // Free the Bluetooth links' memory: a secure download needs a big free block, and 8+ light
  // links left too little (7 Dec: "Update failed (app files)" with a 34 KB largest block).
  for (auto *l : lights) {
    while (l->writing) delay(2);
    Lock lk;
    if (l->client) { if (l->client->isConnected()) l->client->disconnect(); NimBLEDevice::deleteClient(l->client); l->client = nullptr; }
    l->ctl = nullptr; l->batCh = nullptr; l->live = false;
  }
  saveLights(); prefs.putUInt("seq", net.seq + 1); waitMs(600);
  // Letting go of the lights isn't enough: Bluetooth's own memory is reserved for 9 links whether or
  // not any is open, and a secure download needs more than what's left (7 Dec: largest free block
  // 34 KB even with every light switched off, "Update failed (app files)" every time). Bluetooth is
  // switched off for the download; the hub restarts afterwards whatever happens, which brings it back.
  NimBLEDevice::deinit(true);
  waitMs(300);
  hlog("Update: Bluetooth off for the download: heap %u, largest block %u\n", ESP.getFreeHeap(), ESP.getMaxAllocHeap());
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
  t_httpUpdate_return r = HTTP_UPDATE_FAILED;
  for (int a = 0; a < 3 && r == HTTP_UPDATE_FAILED; a++) {  // a dropped download is tried again before giving up
    if (a) { hlog("Update: app files try %d failed (%d %s), again\n", a, httpUpdate.getLastError(), httpUpdate.getLastErrorString().c_str()); client.stop(); waitMs(1500); }
    r = httpUpdate.updateSpiffs(client, String(OTA_BASE) + "littlefs.bin");
  }
  if (r == HTTP_UPDATE_FAILED) {
    LittleFS.begin(true); studionet::checkApp();
    hlog("Update failed (app files): %d %s (heap %u, largest %u)\n", httpUpdate.getLastError(), httpUpdate.getLastErrorString().c_str(), ESP.getFreeHeap(), ESP.getMaxAllocHeap());
    // A restart clears memory, and the lights come back by themselves; the next try then has room.
    wsMsg("update", "Update didn't download. The hub restarts and tries again by itself.", true); waitMs(800); ESP.restart();
  }
  LittleFS.begin(true); studionet::checkApp();
  wsMsg("update", "App updated. Now the hub itself…");
  phaseBase = 30; phaseSpan = 70;
  r = HTTP_UPDATE_FAILED;
  for (int a = 0; a < 3 && r == HTTP_UPDATE_FAILED; a++) {
    if (a) { hlog("Update: hub try %d failed (%d %s), again\n", a, httpUpdate.getLastError(), httpUpdate.getLastErrorString().c_str()); client.stop(); waitMs(1500); }
    r = httpUpdate.update(client, String(OTA_BASE) + "firmware.bin");
  }
  if (r == HTTP_UPDATE_OK) { wsMsg("update", "Done. The hub is restarting. Reopen the app in 20 seconds.", true); waitMs(800); ESP.restart(); }
  hlog("Update failed (hub): %d %s\n", httpUpdate.getLastError(), httpUpdate.getLastErrorString().c_str());
  wsMsg("update", r == HTTP_UPDATE_NO_UPDATES ? "Already up to date. Restarting." : "Update didn't finish. The hub restarts and tries again by itself.", true);
  waitMs(800); ESP.restart();  // Bluetooth is off for the download: a restart brings the lights back
}


// ---------- range extender ----------
// A second hub board, flashed with this same firmware, becomes a range extender by itself when it
// first starts within reach of a hub (see studionet::pickRole). It joins the main hub's StudioLights
// network, links to its WebSocket like a phone does, and mirrors the main hub's light list (names,
// Neewer setup, SmallRig mesh keys). Any light the main hub hasn't got (off, or out of its Bluetooth
// range) the extender picks up and drives; the main hub shows it as connected "via" the extender and
// passes every change on (the "state" messages it already sends to all phones). Whichever board
// reaches a light first holds it; when both do, the main hub wins. It follows the main hub's build:
// when the main hub runs a newer one, the extender hops onto the van Wi-Fi, updates, and comes back.
static WebSocketsClient hubLink;
static String mainVersion;
static uint32_t lastHubCmd = 0, lastReport = 0, extUpdTry = 0, lastExportAsk = 0, linkedAt = 0;
static const uint32_t EXT_GRACE_MS = 4000;  // a light must be free this long before the extender takes it

void extSend(const JsonDocument &d) { String s; serializeJson(d, s); hubLink.sendTXT(s); }
static void extAskExport() {
  if (!linked || millis() - lastExportAsk < 5000) return;
  lastExportAsk = millis(); hubLink.sendTXT("{\"t\":\"export\"}");
}
// Tell the main hub which lights this board holds: on any change, and every 2 s so it knows we're alive.
static void extReport(bool force) {
  if (!linked) return;
  bool changed = force;
  for (auto *l : lights) if ((l->live && l->ctl != nullptr) != l->repC) changed = true;
  if (!changed && millis() - lastReport < 2000) return;
  lastReport = millis();
  JsonDocument d; d["t"] = "extst";
  JsonArray a = d["lights"].to<JsonArray>();
  {
    Lock lk;
    for (auto *l : lights) {
      if (l->forgotten) continue;
      bool c = l->live && l->ctl; l->repC = c;
      JsonObject o = a.add<JsonObject>(); o["id"] = l->id; o["c"] = c;
      if (c && l->rssi) o["r"] = l->rssi;
    }
  }
  extSend(d);
}
static String jsonOf(JsonVariantConst v) { String s; serializeJson(v, s); return s; }
static void extSync(JsonArrayConst arr) {
  uint32_t now = millis();
  std::vector<String> seen;
  bool needExport = false;
  {
    Lock lk;
    for (JsonObjectConst o : arr) {
      String id = o["id"] | "";
      if (!id.length()) continue;
      seen.push_back(id);
      bool sr = String(o["kind"] | "") == "smallrig";
      String mac = o["mac"] | "";
      Light *l = findLight(id);
      if (!l) {
        l = addLight(sr ? Kind::SmallRig : Kind::Neewer, mac, o["at"] | 0, o["bleName"] | "");
        l->id = id; l->freeSince = now; l->lastTry = 0;
        hlog("Mirroring %s\n", (o["name"] | "light"));
      } else if (!l->ctl && mac.length() && !l->addr.equalsIgnoreCase(mac)) {
        l->addr = mac; l->addr.toLowerCase(); l->addrType = o["at"] | 0;
        if (l->kind == Kind::Neewer) parseMac(l->addr, l->cfg.mac);
        if (l->client) { NimBLEDevice::deleteClient(l->client); l->client = nullptr; }
      }
      l->name = o["name"] | l->name.c_str(); l->dial = o["dial"] | false;
      if (!sr && o["cfg"].is<JsonObjectConst>()) {
        JsonDocument before; cfgToJson(l->cfg, before.to<JsonObject>());
        cfgFromJson(l->cfg, o["cfg"]);
        JsonDocument after; cfgToJson(l->cfg, after.to<JsonObject>());
        if (jsonOf(before.as<JsonVariantConst>()) != jsonOf(after.as<JsonVariantConst>())) { l->dirty = true; l->powerDirty = true; }
      }
      if (o["state"].is<JsonObjectConst>()) {
        LightState b = l->st;
        stateFromJson(l->st, o["state"]);
        if (b.on != l->st.on) l->powerDirty = true;
        if (b.on != l->st.on || b.hsi != l->st.hsi || b.bri != l->st.bri || b.cct != l->st.cct || b.gm != l->st.gm || b.hue != l->st.hue || b.sat != l->st.sat) l->dirty = true;
      }
      bool c = o["connected"] | false;
      String via = o["via"] | "";
      bool elsewhere = c && via != hostName;
      if (l->elsewhere && !elsewhere) l->freeSince = now;
      l->elsewhere = elsewhere;
      if (sr && !l->unicast) needExport = true;
    }
    for (auto *l : lights) {
      bool keep = false;
      for (auto &id : seen) if (id == l->id) { keep = true; break; }
      if (!keep && !l->forgotten) { l->forgotten = true; hlog("Main hub forgot %s\n", l->name.c_str()); }
    }
  }
  if (needExport) extAskExport();
}
// SmallRig mesh keys from the main hub. This board talks to the lights from its own mesh address.
static void extMesh(JsonObjectConst mo) {
  if (!mo["netKey"].is<const char *>()) return;
  {
    MeshLock ml;
    net.netKey = mesh::unhex(mo["netKey"].as<std::string>()); net.appKey = mesh::unhex(mo["appKey"].as<std::string>());
    net.iv = mo["iv"] | 0;
    net.derive();
  }
  Lock lk;
  for (JsonPairConst kv : mo["nodes"].as<JsonObjectConst>()) {
    Light *l = findLight(kv.key().c_str());
    if (!l || l->kind != Kind::SmallRig) continue;
    JsonObjectConst n = kv.value();
    l->unicast = n["addr"] | 0; l->elems = n["elems"] | 1; l->elem = n["elem"] | 0;
    l->devKey = mesh::unhex(n["devKey"] | ""); l->configured = n["configured"] | false; l->prefix = n["prefix"] | -1;
    l->unprovisioned = false;
  }
  toNext = mo["next"] | 2; toSeq = mo["seq"] | 0; toMesh = true;
}
static void extOnMsg(const char *data, size_t len) {
  JsonDocument m;
  if (deserializeJson(m, data, len)) return;
  String t = m["t"] | "";
  if (t == "hello") {
    mainVersion = m["version"] | "";
    if (m["appass"].is<const char *>()) { String p = m["appass"].as<String>(); if (p != hubPass()) prefs.putString("hubpass", p); }
  } else if (t == "lights" && m["lights"].is<JsonArray>()) { extSync(m["lights"].as<JsonArrayConst>()); toLights = true; }
  else if (t == "scenes" && takeover && m["scenes"].is<JsonArray>()) {
    String out; serializeJson(m["scenes"], out);
    if (out.length() <= 12000) prefs.putBytes("scenes", out.c_str(), out.length());
    toScenes = true;
  }
  else if (t == "groups" && takeover && m["groups"].is<JsonArray>()) {
    m.remove("t"); String out; serializeJson(m, out);
    if (out.length() <= 12000) prefs.putBytes("groups", out.c_str(), out.length());
  }
  else if (t == "state") {
    lastHubCmd = millis();
    Lock lk;
    Light *l = findLight(m["id"] | "");
    if (!l) return;
    bool wasOn = l->st.on;
    stateFromJson(l->st, m["state"]);
    if (l->st.on != wasOn) l->powerDirty = true;
    l->dirty = true;
  } else if (t == "export" && m["mesh"].is<JsonObject>()) extMesh(m["mesh"].as<JsonObjectConst>());
  else if (t == "extcfg" && m["nets"].is<JsonArray>()) {
    std::vector<Net> nn;
    for (JsonObject o : m["nets"].as<JsonArray>()) nn.push_back({o["ssid"] | "", o["pass"] | "", o["hotspot"] | false});
    bool same = nn.size() == nets.size();
    for (size_t i = 0; same && i < nn.size(); i++) same = nn[i].ssid == nets[i].ssid && nn[i].pass == nets[i].pass && nn[i].hotspot == nets[i].hotspot;
    if (!same) { nets = nn; saveNets(); hlog("Got %u Wi-Fi network(s) from the main hub, for updates\n", (unsigned)nn.size()); }
  } else if (t == "scan") scanRequested = true;
}
static void extBegin() {
  uint8_t mac[6]; WiFi.macAddress(mac);
  { MeshLock ml; net.src = 0x7000 | (((mac[4] << 8) | mac[5]) & 0x0fff); }  // its own mesh address, clear of the lights'
  hubLink.onEvent([](WStype_t type, uint8_t *p, size_t len) {
    if (type == WStype_CONNECTED) {
      linked = true; linkedAt = millis();
      { Lock lk; for (auto *l : lights) l->freeSince = millis() + 6000; }  // a main hub that just started gets first go
      JsonDocument d; d["t"] = "ext"; d["name"] = hostName; d["version"] = FW_VERSION; extSend(d);
      lastExportAsk = 0; extAskExport();
      hlog("Linked to the main hub\n");
    } else if (type == WStype_DISCONNECTED) {
      if (linked) hlog("Lost the main hub; holding the lights we have\n");
      linked = false;
    } else if (type == WStype_TEXT) extOnMsg((const char *)p, len);
  });
  hubLink.begin("192.168.4.1", 80, "/ws");
  hubLink.setReconnectInterval(3000);
}
// Takeover: once the old main hub has sent everything, save it all as this board's own and restart as the main hub.
static void extTakeover() {
  if (!takeover || !linked || millis() - linkedAt < 8000) return;
  bool keys = true;
  { Lock lk; for (auto *l : lights) if (!l->forgotten && l->kind == Kind::SmallRig && (!l->unicast || l->devKey.empty())) keys = false; }
  // No saved Wi-Fi on the old hub: go on without it after a minute.
  if (!(toMesh && toLights && keys && (!nets.empty() || millis() - linkedAt > 60000))) {
    if (millis() - toLog > 5000) { toLog = millis(); hlog("Takeover: waiting (mesh %d, lights %d, keys %d, Wi-Fi %u)\n", toMesh, toLights, keys, (unsigned)nets.size()); if (!toMesh || !keys) { lastExportAsk = 0; extAskExport(); } }
    return;
  }
  hubLink.disconnect(); linked = false;
  {
    MeshLock ml;
    net.src = 0x0001; net.next = toNext;
    saveNet();
    // Lights ignore numbers that go backwards: start well past anything the old hub used.
    uint32_t seq = toSeq + 4096; if (seq < 0x200000) seq = 0x200000;
    prefs.putUInt("seq", seq);
  }
  unsigned n = 0; { Lock lk; for (auto *l : lights) if (!l->forgotten) { n++; l->ctl = nullptr; } }
  isExt = false; saveLights(); isExt = true;
  if (prefs.isKey("hubpass")) prefs.putString("appass", prefs.getString("hubpass", ""));
  studionet::prefs.putString("role", "main"); prefs.remove("takeover");
  hlog("Takeover done: %u lights, %u Wi-Fi network(s), scenes %s. Restarting as the main hub\n", n, (unsigned)nets.size(), toScenes ? "copied" : "none");
  delay(500); ESP.restart();
}
// Follow the main hub's build, once nobody has touched the lights for 2 minutes.
static void extUpdate() {
  uint32_t now = millis();
  if (takeover || !linked || !mainVersion.length() || mainVersion == FW_VERSION || mainVersion == "dev" || mainVersion == "check" || String(FW_VERSION) == "dev") return;
  if (now < 60000 || now - lastHubCmd < 120000 || (extUpdTry && now - extUpdTry < 30UL * 60 * 1000)) return;
  extUpdTry = now;
  hlog("Main hub runs %s, this extender %s: updating\n", mainVersion.c_str(), FW_VERSION);
  hubLink.disconnect(); linked = false;
  if (joinVan()) runUpdate();  // restarts when it worked
  else hlog("No van Wi-Fi in reach for the update. Trying again in 30 min\n");
  joinHubAp();
}
// Lights the main hub reports as held elsewhere: let go, so one board drives each light.
static void extLetGo() {
  for (auto *l : lights)
    if (l->elsewhere && l->ctl && l->client && l->client->isConnected()) {
      hlog("%s: the main hub has it, letting go\n", l->name.c_str());
      l->live = false; while (l->writing) delay(2);
      l->client->disconnect();
    }
}
static bool extMayTry(Light *l) {
  if (takeover || !linked || l->elsewhere || (int32_t)(millis() - l->freeSince) < (int32_t)EXT_GRACE_MS) return false;
  if (l->kind == Kind::SmallRig) return l->unicast && l->configured && !l->unprovisioned && !l->devKey.empty();  // pairing is the main hub's job
  return true;
}

// ---------- main ----------
void setup() {
  Serial.begin(115200);
  delay(200);
  mtx = xSemaphoreCreateMutex();
  meshMtx = xSemaphoreCreateRecursiveMutex();
  rxq = xQueueCreate(32, sizeof(Rx));
  studionet::begin("studiolights", true);
  isExt = studionet::extMode;
  takeover = isExt && prefs.getBool("takeover", false);
  NimBLEDevice::init("StudioLightsHub");
  NimBLEDevice::setPower(ESP_PWR_LVL_P9);
  loadNet();
  loadLights();
  ws.onEvent(onWsEvent);
  studionet::server.on("/log", HTTP_GET, [](AsyncWebServerRequest *r) { r->send(200, "text/plain", logText()); });
  dialLock = prefs.getBool("diallock", false); dialStep = clampi(prefs.getInt("dialstep", 1), 1, 20); dialFloor = prefs.getBool("dialfloor", true); dialRev = prefs.getBool("dialrev", false);
  if (!isExt) loadGroups();
  studionet::start();
  if (!isExt && dialUdp.listen(dialproto::PORT)) dialUdp.onPacket([](AsyncUDPPacket &p) {
    JsonDocument m;
    if (p.length() < 1400 && !deserializeJson(m, (const char *)p.data(), p.length()) && String(m["t"] | "") == "dim") handleDim(m.as<JsonObjectConst>());
  });
  if (isExt) extBegin();
  startScan();
  xTaskCreatePinnedToCore(writerTask, "writer", 8192, nullptr, 2, nullptr, 1);
  hlog(isExt ? "Studio Lights range extender %s (%s)\n" : "Studio Lights hub %s\n", FW_VERSION, hostName.c_str());
  // Why the last restart happened, kept across restarts: a weak power supply shows up as "power dip".
  {
    esp_reset_reason_t rr = esp_reset_reason();
    const char *why = rr == ESP_RST_BROWNOUT ? "power dip" : rr == ESP_RST_PANIC ? "crash" : rr == ESP_RST_POWERON ? "power on" :
                      rr == ESP_RST_SW ? "restart" : (rr == ESP_RST_INT_WDT || rr == ESP_RST_TASK_WDT || rr == ESP_RST_WDT) ? "stuck (watchdog)" : "other";
    uint32_t dips = prefs.getUInt("dips", 0) + (rr == ESP_RST_BROWNOUT), crashes = prefs.getUInt("crashes", 0) + (rr == ESP_RST_PANIC || rr == ESP_RST_INT_WDT || rr == ESP_RST_TASK_WDT || rr == ESP_RST_WDT);
    if (rr == ESP_RST_BROWNOUT) prefs.putUInt("dips", dips);
    if (rr == ESP_RST_PANIC || rr == ESP_RST_INT_WDT || rr == ESP_RST_TASK_WDT || rr == ESP_RST_WDT) prefs.putUInt("crashes", crashes);
    hlog("Started after: %s (power dips so far %u, crashes %u, Wi-Fi restarts %u)\n", why, dips, crashes, prefs.getUInt("wifirst", 0));
    if (lastWordsMagic == 0x57A7105 && rr == ESP_RST_SW) { lastWords[sizeof(lastWords) - 1] = 0; hlog("Before the restart:\n%s\n", lastWords); }
    lastWordsMagic = 0;
  }
#if CONFIG_IDF_TARGET_ESP32S3
  // The S3 draws its biggest current spikes when Wi-Fi transmits at full power; a little less keeps
  // it running on a weaker USB supply. The external antenna makes up the range.
  WiFi.setTxPower(WIFI_POWER_15dBm);
#endif
  // Why joining the van Wi-Fi fails, kept across power-offs so it can be read later on another
  // power source (reason codes: 2 auth expired, 15 4-way handshake timeout, 201 not found, 202 auth failed...).
  // After each failed try the next one transmits softer: 15, 11, then 8.5 dBm, in case the supply sags.
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) {
    static uint32_t fails = 0; static const wifi_power_t steps[] = {WIFI_POWER_15dBm, WIFI_POWER_11dBm, WIFI_POWER_8_5dBm};
    uint8_t r = info.wifi_sta_disconnected.reason;
    fails++;
    if (fails <= 40) { prefs.putUInt("jfails", prefs.getUInt("jfails", 0) + 1); prefs.putUChar("jreason", r); }
    hlog("Van Wi-Fi try failed (reason %u, %u this start)\n", r, fails);
#if CONFIG_IDF_TARGET_ESP32S3
    WiFi.setTxPower(steps[fails % 3]);
#endif
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  hlog("Van Wi-Fi failures so far %u, last reason %u\n", prefs.getUInt("jfails", 0), prefs.getUChar("jreason", 0));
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
    if (line == "takeover") {  // copy everything from the old main hub, then become the main hub
      studionet::prefs.putString("role", "ext"); prefs.putBool("takeover", true); hlog("Takeover: linking to the old hub. Restarting\n"); delay(300); ESP.restart();
    }
    if (line == "role main" || line == "role ext") {  // make this board the main hub, or an extender
      studionet::prefs.putString("role", line.substring(5)); hlog("Role %s. Restarting\n", line.substring(5).c_str()); delay(300); ESP.restart();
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
  if (takeoverAt && (int32_t)(millis() - takeoverAt) > 0) ESP.restart();
  if (isExt) { hubLink.loop(); extLetGo(); extReport(false); extUpdate(); extTakeover(); }
  else autoUpdate();
  // Look for lights during a background listen: stop it and do the full scan now.
  if (scanRequested && scanning && bgScan) { NimBLEDevice::getScan()->stop(); scanning = false; }
  // A missing light just advertised: stop the listen and connect it straight away.
  if (heardLost && scanning && bgScan) { NimBLEDevice::getScan()->stop(); scanning = false; }
  heardLost = false;
  if (scanRequested) { scanRequested = false; if (!scanning) { foreign.clear(); pairedNew = false; userScan = true; } startScan(); }
  scanReport();

  bool anyLost = false;
  // Lights that just advertised, or were just found, go first: they're the ones that will answer.
  size_t first = 0;
  { Lock lk; for (size_t i = 0; i < lights.size(); i++) if (!lights[i]->ctl && !lights[i]->forgotten && (lights[i]->heard || lights[i]->fresh)) { first = i; break; } }
  for (size_t j = 0; j < lights.size(); j++) {
    Light *l;
    { Lock lk; if (j >= lights.size()) break; l = lights[(first + j) % lights.size()]; }
    if (l->forgotten) continue;
    if (l->ctl && l->client && !l->client->isConnected()) {
      Lock lk; l->ctl = nullptr; l->batCh = nullptr; l->batTried = false; l->live = false; l->rssi = 0; l->err = "Reconnecting…"; l->lostAt = millis(); l->tries = 0; listDirty = true;
      hlog("Lost %s\n", l->name.c_str());
    }
    // Held by a range extender: it drives the light, this hub passes changes on.
    if (!isExt && l->via.length() && millis() - l->viaSeen > 12000) { Lock lk; l->via = ""; listDirty = true; }
    if (!isExt && l->via.length() && !l->ctl) continue;
    if (isExt && !l->ctl && !extMayTry(l)) continue;
    if (!l->ctl) anyLost = true;
    bool settingUp = !isExt && l->kind == Kind::SmallRig && (l->unprovisioned || !l->configured) && l->tries < 6;
    // A light that's been away for a few tries is only tried when it's heard advertising (or every
    // 30 s as a fallback): a switched-off light never holds up new lights or the others.
    bool away = !settingUp && !l->fresh && l->tries >= 3 && !l->heard && millis() - l->lastTry < 60000;
    if (!l->ctl && !away && !scanning && (settingUp || !studionet::hotspotBusy()) && (l->heard || millis() - l->lastTry > (settingUp ? 4000 : retryWait(l)))) {
      l->lastTry = millis(); l->tries++; l->heard = false;
      hlog("Connecting %s…\n", l->name.c_str());
      if (!isExt && dialMatch && l->dial) { Lock lk; int v = dialproto::matchLevel(lights, l, true); if (v >= 0 && l->glide < 0 && l->st.bri != v) { l->st.bri = v; l->tell = true; } }
      if (l->kind == Kind::SmallRig) connectSmallRig(l); else connectNeewer(l);
      listDirty = true;
      if (l->ctl) {
        l->tries = 0; hlog("Connected %s\n", l->name.c_str()); if (isExt) extReport(true);
        if (l->fresh && !isExt) {  // new light: flash it, and tell the app which one just joined
          l->fresh = false; identify(l);
          JsonDocument d; d["t"] = "joined"; d["id"] = l->id; d["name"] = l->name;
          String out; serializeJson(d, out); ws.textAll(out);
        }
      } else if (l->tries >= 3) l->fresh = false;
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
  // Battery probing (findBattery / readBattery) is switched off since build 41: Bluetooth traffic of
  // its own alongside the writer task is a risk to connections, and no light has shown a Battery
  // Service yet. Connecting is exactly as it was before build 36.
  (void)findBattery; (void)readBattery;
  // A light that's been away a while may have come back at a new address: look around now and then.
  // and listen for away lights every few seconds (short, light scans), so they come back as soon as they're on.
  if (anyLost && !scanning && !studionet::hotspotBusy() && millis() - lastScan > 3000) startScan(true);

  if (saveDirty && (int32_t)(millis() - saveAt) > 0) { saveDirty = false; saveLights(); }
  if (scanReady) { scanReady = false; ws.textAll(scanJson); }
  static uint32_t lastHello = 0;  // keeps the hub's Wi-Fi signal fresh in the app
  if (millis() - lastHello > 15000) { lastHello = millis(); if (ws.count()) ws.textAll(helloJson()); }
  if (apRestartAt && (int32_t)(millis() - apRestartAt) > 0) { apRestartAt = 0; startAp(); hlog("Hotspot restarted with the new password" "\n"); }
  if (joining.length()) {
    if (WiFi.status() == WL_CONNECTED && WiFi.SSID() == joining) { joining = ""; ws.textAll(helloJson()); }
    else if (millis() - joinStart > 20000) { joinFailed = joining; joining = ""; ws.textAll(helloJson()); }
  }
  // Lost the saved Wi-Fi for 3 minutes: restart. A restart has always brought it back, and the
  // hotspot alone isn't enough (the app is opened over the van Wi-Fi).
  // Only after it was on since this start: away from the van it never was, so it never restarts there.
  static uint32_t offSince = 0; static bool wasOn = false;
  if (!isExt && !nets.empty() && (wasOn || WiFi.status() == WL_CONNECTED)) {
    if (WiFi.status() == WL_CONNECTED) { offSince = 0; wasOn = true; }
    else if (!offSince) offSince = millis() | 1;
    else if (millis() - offSince > 180000 && !(studionet::dialUsed && millis() - studionet::dialUsed < 600000)) {  // never in the middle of a take
      hlog("Off the Wi-Fi for 3 min (heap %u): restarting\n", ESP.getFreeHeap());
      prefs.putUInt("wifirst", prefs.getUInt("wifirst", 0) + 1);
      saveLights(); keepLastWords(); delay(300); ESP.restart();
    }
  }
  static wl_status_t lastWifi = WL_IDLE_STATUS;
  if (WiFi.status() != lastWifi) { lastWifi = WiFi.status(); ws.textAll(helloJson()); if (lastWifi == WL_CONNECTED) hlog("On %s as %s (signal %d dBm)\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str(), WiFi.RSSI()); else hlog("Off the Wi-Fi (status %d)\n", (int)lastWifi); }
  delay(2);
}
