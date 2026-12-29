// Wi-Fi / hotspot / mDNS / web server shared by the hub and the RC60B node. No internet needed, ever.
//
// HUB (alwaysAp = true): always runs its own hotspot "StudioLights" (password "abcd1234", changeable) and
//   serves the app at http://192.168.4.1/ . Every phone on set joins that. If a studio Wi-Fi is
//   saved in /setup it ALSO joins that, so it's reachable at http://studiolights.local/ there too.
// RC60B NODE (alwaysAp = false): by default joins the hub's "StudioLights" hotspot and takes a
//   fixed address 192.168.4.5N (rc60b-1 -> .51, rc60b-2 -> .52). If no hotspot or saved Wi-Fi is
//   found in 20 s it opens "<name>-setup" so you can configure it at http://192.168.4.1/setup .
// Any address typed while on a hotspot lands on the app (captive DNS).
#pragma once
#include <Arduino.h>
#include <WiFi.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <LittleFS.h>
#include <ESPAsyncWebServer.h>
#include <DNSServer.h>
#include <vector>
#include <esp_wifi.h>
#include <esp_coexist.h>

namespace studionet {

inline Preferences prefs;
inline AsyncWebServer server(80);
inline AsyncWebSocket ws("/ws");
inline String hostName;
inline bool apMode = false;
inline DNSServer dns;
static const char *FIELD_SSID = "StudioLights";
static const char *FIELD_PASS = "abcd1234";  // default hotspot password (WPA2 needs 8+ characters)
// The hub's hotspot password can be changed in the app; "" means an open network.
inline String apPass() { return prefs.getString("appass", FIELD_PASS); }
inline void startAp() { String p = apPass(); WiFi.softAP(FIELD_SSID, p.length() ? p.c_str() : nullptr, 1, 0, 8); }  // 8: phones, laptop and range extenders
// A range extender (a second hub board) joins the main hub's StudioLights network with the main hub's password.
inline bool extMode = false;
inline String hubPass() { return prefs.getString("hubpass", FIELD_PASS); }

inline const char SETUP_HTML[] PROGMEM = R"HTML(<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1">
<title>Setup</title><style>body{font:16px system-ui;background:#111214;color:#eee;max-width:420px;margin:30px auto;padding:0 16px}
input,button{font:inherit;width:100%;padding:10px;margin:6px 0 14px;border-radius:8px;border:1px solid #333;background:#1b1c1f;color:#eee;box-sizing:border-box}
button{background:#ffb547;color:#1a1205;font-weight:600;border:0}small{color:#999}</style></head><body>
<h2>%HOST% setup</h2><form method=post action=/setup>
<label>Studio Wi-Fi name (optional)<input name=ssid value="%SSID%"></label>
<label>Wi-Fi password<input name=pass type=password placeholder="leave blank to keep current"></label>
<label>Device name (becomes NAME.local)<input name=host value="%HOST%" pattern="[a-z0-9-]+" required></label>
<button>Save and restart</button></form><small>%INFO%</small></body></html>)HTML";

inline String setupPage() {
  String s = FPSTR(SETUP_HTML);
  s.replace("%HOST%", hostName);
  s.replace("%SSID%", prefs.getString("ssid", ""));
  String info = WiFi.status() == WL_CONNECTED ? ("Joined " + WiFi.SSID() + " as " + WiFi.localIP().toString() + ". ") : String("");
  if (apMode) info += "Hotspot " + String(WiFi.softAPSSID()) + " is on at 192.168.4.1.";
  s.replace("%INFO%", info + " Leave the Wi-Fi name empty to use only the hotspot.");
  return s;
}

// Saved Wi-Fi networks; the hub joins the strongest one on air and keeps its own StudioLights network too. Stored as JSON in NVS.
struct Net { String ssid, pass; bool hotspot; };
inline std::vector<Net> nets;
inline void loadNets() {
  nets.clear();
  String raw = prefs.getString("nets", "");
  // "ssid\tpass\thotspot\n" per network; the old single network is migrated.
  int i = 0;
  while (i < (int)raw.length()) {
    int e = raw.indexOf('\n', i); if (e < 0) e = raw.length();
    String line = raw.substring(i, e); i = e + 1;
    int t1 = line.indexOf('\t'), t2 = line.indexOf('\t', t1 + 1);
    if (t1 < 1 || t2 < 0) continue;
    nets.push_back({line.substring(0, t1), line.substring(t1 + 1, t2), line.substring(t2 + 1) == "1"});
  }
  String old = prefs.getString("ssid", "");
  if (!raw.length() && old.length()) nets.push_back({old, prefs.getString("pass", ""), false});
}
inline void saveNets() {
  String raw;
  for (auto &n : nets) raw += n.ssid + "\t" + n.pass + "\t" + (n.hotspot ? "1" : "0") + "\n";
  prefs.putString("nets", raw); prefs.remove("ssid"); prefs.remove("pass");
}
inline void addNet(const String &ssid, const String &pass, bool hotspot) {
  String keep = pass;
  for (size_t i = 0; i < nets.size(); i++) if (nets[i].ssid == ssid) { if (!keep.length()) keep = nets[i].pass; nets.erase(nets.begin() + i); break; }
  Net n{ssid, keep, hotspot};
  nets.push_back(n);
  saveNets();
}
inline void removeNet(const String &ssid) {
  for (size_t i = 0; i < nets.size(); i++) if (nets[i].ssid == ssid) { nets.erase(nets.begin() + i); break; }
  saveNets();
}
inline String joinedSsid;
// iPhone Personal Hotspot hands out 172.20.10.x; the hub always takes .9 there, so it's
// at http://172.20.10.9 even when studiolights.local doesn't resolve on the hotspot.
inline void beginNet(const Net &n) {
  if (n.hotspot) WiFi.config(IPAddress(172, 20, 10, 9), IPAddress(172, 20, 10, 1), IPAddress(255, 255, 255, 240), IPAddress(172, 20, 10, 1));
  else WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE);
  WiFi.begin(n.ssid.c_str(), n.pass.c_str());
  joinedSsid = n.ssid;
  Serial.printf("Joining Wi-Fi '%s'%s\n", n.ssid.c_str(), n.hotspot ? " (phone hotspot, 172.20.10.9)" : "");
}
// Pick the strongest saved network on air from a scan result.
inline int pickNet(int found) {
  int best = -1, bestRssi = -1000;
  for (size_t k = 0; k < nets.size(); k++)
    for (int i = 0; i < found; i++) if (WiFi.SSID(i) == nets[k].ssid && WiFi.RSSI(i) > bestRssi) { best = (int)k; bestRssi = WiFi.RSSI(i); }
  return best;
}
// Networks around the hub, for the app's Wi-Fi list.
inline bool appScan = false, scanReady = false;
inline String scanJson;
inline void requestScan() { appScan = true; if (WiFi.scanComplete() != WIFI_SCAN_RUNNING) WiFi.scanNetworks(true); }
inline void buildScanJson(int found) {
  String j = "{\"t\":\"wifilist\",\"nets\":[";
  std::vector<String> seen;
  for (int i = 0; i < found; i++) {
    String ss = WiFi.SSID(i); if (!ss.length()) continue;
    bool dup = false; for (auto &x : seen) if (x == ss) dup = true;
    if (dup) continue; seen.push_back(ss);
    ss.replace("\\", "\\\\"); ss.replace("\"", "\\\"");
    if (seen.size() > 1) j += ",";
    j += "{\"ssid\":\"" + ss + "\",\"rssi\":" + String(WiFi.RSSI(i)) + ",\"lock\":" + (WiFi.encryptionType(i) == WIFI_AUTH_OPEN ? "false" : "true") + "}";
  }
  scanJson = j + "]}"; scanReady = true; appScan = false;
}
inline bool joinWifi(const String &ssid, const String &pass, int tries) {
  WiFi.begin(ssid.c_str(), pass.c_str());
  Serial.printf("Joining Wi-Fi '%s'", ssid.c_str());
  for (int i = 0; i < tries && WiFi.status() != WL_CONNECTED; i++) { delay(500); Serial.print('.'); }
  Serial.println(WiFi.status() == WL_CONNECTED ? " OK" : " not found");
  return WiFi.status() == WL_CONNECTED;
}
inline bool hubMode = false;
// A phone joining the hotspot needs the radio for a few seconds (WPA2 handshake + DHCP). Bluetooth
// connects and scans share that radio, and if they take it mid-handshake the iPhone says
// "incorrect password". So whenever a phone probes or associates, the hub keeps Bluetooth
// connects/scans off for 15 s (at most 40 s at a stretch, then a 20 s break so lights still reconnect).
inline volatile uint32_t quietStart = 0, quietEnd = 0;
inline void phoneKnocking(uint32_t ms = 4000) {
  uint32_t now = millis();
  if (quietEnd && (int32_t)(now - quietEnd) < 0) { /* in a window: extend, capped */ }
  else if (quietEnd && now - quietEnd < 6000) return;  // Bluetooth's turn
  else quietStart = now;
  uint32_t e = now + ms, cap = quietStart + 10000;
  quietEnd = ((int32_t)(e - cap) > 0 ? cap : e) | 1;
}
inline bool hotspotBusy() { return quietEnd && (int32_t)(millis() - quietEnd) < 0; }
// The van Wi-Fi is often still booting when the hub powers up with it, and can drop at any time.
// So the hub keeps looking for a saved network forever: every 10 s with nobody on its hotspot,
// every 30 s while a phone is on it (each look makes the radio hop channels for ~2 s).
inline uint32_t lastJoinTry = 0, joinBackoff = 10000;
inline volatile uint32_t apJoinUntil = 0;  // a phone is mid-way through joining the hotspot: don't hop channels now
// A dial box dims lights while filming: a look would freeze it for those ~2 s. So with a dial linked
// the hub looks every 2 min, and not until the dial has been left alone for 2 min.
inline volatile int dialLinks = 0;
inline volatile uint32_t dialUsed = 0;  // when it last changed a light
inline bool dialBusy() { return dialLinks > 0 && dialUsed && millis() - dialUsed < 120000; }
inline uint32_t lookEvery() { if (dialLinks > 0) return 120000; return WiFi.softAPgetStationNum() ? 30000 : 10000; }
inline bool staJoining = false;
// The hub's own hotspot (StudioLights) must never be disturbed. Every background Wi-Fi scan
// or failed join makes the radio hop channels, and an iPhone staJoining at that moment reports
// "incorrect password". So: no background scans or joins while a phone is on the hotspot,
// a join that fails is stopped after 12 s (no endless retrying), and retries back off.
inline void stopJoining() { staJoining = false; WiFi.disconnect(false); }
inline void startJoin(const Net &n) { lastJoinTry = millis(); staJoining = true; beginNet(n); }
inline void keepJoined() {
  if (!hubMode) return;
  bool on = WiFi.status() == WL_CONNECTED;
  if (staJoining && on) { staJoining = false; joinBackoff = lookEvery(); Serial.printf("On Wi-Fi '%s' at %s\n", joinedSsid.c_str(), WiFi.localIP().toString().c_str()); }
  if (staJoining && !on && millis() - lastJoinTry > 12000) {
    stopJoining(); joinBackoff = lookEvery();
    Serial.printf("Couldn't join '%s'. Hotspot stays on; next try in %us\n", joinedSsid.c_str(), (unsigned)(joinBackoff / 1000));
  }
  // Only hold off while a phone is in the middle of joining the hotspot. A phone already on it
  // must not stop the hub getting back onto the van Wi-Fi (e.g. after an update or power cut).
  bool phoneOnHotspot = apJoinUntil && (int32_t)(millis() - apJoinUntil) < 0;
  int sc = WiFi.scanComplete();
  if (sc >= 0) {
    if (appScan) buildScanJson(sc);
    int k = pickNet(sc); WiFi.scanDelete();
    if (k >= 0 && !on && !staJoining && !phoneOnHotspot) startJoin(nets[k]);
    return;
  }
  if (sc == WIFI_SCAN_RUNNING || nets.empty() || on || staJoining || phoneOnHotspot || dialBusy()) return;
  if (millis() - lastJoinTry > max<uint32_t>(joinBackoff, lookEvery())) { lastJoinTry = millis(); WiFi.scanNetworks(true); }
}
// Join one saved network now (just added in the app).
inline void joinNow(const String &ssid) {
  for (auto &n : nets) if (n.ssid == ssid) { WiFi.disconnect(false); delay(50); joinBackoff = 10000; startJoin(n); return; }
}
inline void reconnectNow() { lastJoinTry = 0; joinBackoff = 0; stopJoining(); }

// Range extender: lives on the main hub's StudioLights network (always on, main hub at 192.168.4.1).
inline uint32_t lastHubJoin = 0;
inline void joinHubAp() {
  lastHubJoin = millis();
  WiFi.disconnect(false); delay(50);
  WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE);
  String p = hubPass();
  WiFi.begin(FIELD_SSID, p.length() ? p.c_str() : nullptr);
  joinedSsid = FIELD_SSID;
}
inline void keepOnHub() {
  if (!extMode || WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastHubJoin > 15000) joinHubAp();
}
// Only for an update: hop onto the van Wi-Fi (shared by the main hub) to reach GitHub.
inline bool joinVan() {
  loadNets(); if (nets.empty()) return false;
  int found = WiFi.scanNetworks(false); int k = pickNet(found); WiFi.scanDelete();
  if (k < 0) return false;
  WiFi.disconnect(false); delay(100);
  beginNet(nets[k]);
  for (int i = 0; i < 30 && WiFi.status() != WL_CONNECTED; i++) delay(500);
  return WiFi.status() == WL_CONNECTED;
}
// A fresh board (no van Wi-Fi saved) that can hear another hub's StudioLights network becomes a range
// extender for it. Nothing to set up: flash it and power it near the lights the main hub can't reach.
inline void pickRole() {
  String role = prefs.getString("role", "");
  if (role == "ext") { extMode = true; return; }
  if (role == "main") return;
  if (prefs.getString("nets", "").length() || prefs.getString("ssid", "").length()) return;
  WiFi.mode(WIFI_STA);
  for (int tries = 0; tries < 2 && !extMode; tries++) {
    int n = WiFi.scanNetworks(false);
    for (int i = 0; i < n; i++) if (WiFi.SSID(i) == FIELD_SSID) extMode = true;
    WiFi.scanDelete();
  }
  if (extMode) { prefs.putString("role", "ext"); Serial.println("Another hub is here: this board is its range extender."); }
}

// The app's files live in the hub's file space. If they are ever missing (an update cut off by a
// power loss), the hub still serves this page, built into the firmware, so Wi-Fi can always be set
// up. Once the hub is online it downloads the app files again by itself.
inline bool appOk = true;
inline void checkApp() { appOk = LittleFS.exists("/index.html.gz") || LittleFS.exists("/index.html"); }
inline String esc(String v) { v.replace("&", "&amp;"); v.replace("<", "&lt;"); v.replace("\"", "&quot;"); return v; }
inline String rescuePage() {
  String saved; for (auto &n : nets) saved += "<option value=\"" + esc(n.ssid) + "\">";
  String first = nets.empty() ? String("") : nets[0].ssid;
  bool on = WiFi.status() == WL_CONNECTED;
  String s = F("<!doctype html><html><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Studio Lights hub</title>"
    "<style>body{font:17px system-ui;background:#07080C;color:#eee;max-width:440px;margin:0 auto;padding:24px 16px}"
    "input,button{font:inherit;width:100%;padding:12px;margin:6px 0 16px;border-radius:12px;border:1px solid #333;background:#16171c;color:#eee;box-sizing:border-box}"
    "button{background:#FFB547;color:#1a1205;font-weight:700;border:0}p{color:#aaa;line-height:1.4}</style></head><body><h2>Studio Lights hub</h2>");
  if (on) s += "<p>The hub is on <b>" + esc(WiFi.SSID()) + "</b> and is downloading the app again. This takes about a minute. Then reopen <b>studiolights.local</b>.</p>";
  else s += F("<p>The app needs fetching again from the internet. Put the hub on your van Wi-Fi and it does the rest by itself.</p>");
  s += "<form method=post action=/setup><label>Van Wi-Fi name<input name=ssid list=saved value=\"" + esc(first) + "\" required></label><datalist id=saved>" + saved + "</datalist>"
       "<label>Password<input name=pass type=password placeholder=\"" + String(nets.empty() ? "" : "leave blank to keep the saved one") + "\"></label><button>Join this Wi-Fi</button></form></body></html>";
  return s;
}
inline void begin(const char *defaultHost, bool alwaysAp) {
  prefs.begin("studionet", false);
  hostName = prefs.getString("host", defaultHost);
  if (alwaysAp) pickRole();
  if (extMode) {
    uint8_t mac[6]; WiFi.macAddress(mac);
    char h[40]; snprintf(h, sizeof h, "%s-ext-%02x%02x", defaultHost, mac[4], mac[5]);
    hostName = h;
    alwaysAp = false;
  }
  String ssid = prefs.getString("ssid", ""), pass = prefs.getString("pass", "");
  WiFi.setHostname(hostName.c_str());
  WiFi.persistent(false);

  if (extMode) {
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    joinHubAp();
    for (int i = 0; i < 24 && WiFi.status() != WL_CONNECTED; i++) delay(500);
    Serial.printf("Range extender %s: %s\n", hostName.c_str(), WiFi.status() == WL_CONNECTED ? "on the main hub's network" : "main hub not found yet, still looking");
  } else if (alwaysAp) {
    // Hub: hotspot first, studio Wi-Fi as an extra.
    WiFi.mode(WIFI_AP_STA);
    startAp();
    apMode = true;
    esp_coex_preference_set(ESP_COEX_PREFER_WIFI);  // Wi-Fi wins radio time over Bluetooth
    esp_wifi_set_event_mask(WIFI_EVENT_MASK_NONE);    // deliver probe requests so we see a phone coming
    WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) {
      // Only a phone that is close and about to join matters. On a set, every phone around probes
      // all the time: reacting to those held Bluetooth off most of the time and lights wouldn't join.
      // So: ignore probes once any phone is on the hotspot (that's the user), and far-away phones.
      if (WiFi.softAPgetStationNum() > 0) return;
      if (info.wifi_ap_probereqrecved.rssi < -60) return;
      phoneKnocking(3000);
    }, ARDUINO_EVENT_WIFI_AP_PROBEREQRECVED);
    WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t) { phoneKnocking(8000); apJoinUntil = (millis() + 8000) | 1; }, ARDUINO_EVENT_WIFI_AP_STACONNECTED);
    Serial.printf("Hotspot '%s' (password %s): http://192.168.4.1/\n", FIELD_SSID, apPass().length() ? apPass().c_str() : "none");
    hubMode = true;
    WiFi.setAutoReconnect(false);  // never let the radio retry on its own: it knocks phones off the hotspot
    loadNets();
    if (!nets.empty()) {
      int found = WiFi.scanNetworks(false);
      int k = pickNet(found); WiFi.scanDelete();
      if (k >= 0) {
        beginNet(nets[k]);
        for (int i = 0; i < 24 && WiFi.status() != WL_CONNECTED; i++) delay(500);
        if (WiFi.status() != WL_CONNECTED) { Serial.println("Saved Wi-Fi didn't answer. Hotspot stays on."); WiFi.disconnect(false); }
      }
      lastJoinTry = millis();
    }
  } else {
    WiFi.mode(WIFI_STA);
    bool ok = false;
    if (ssid.length()) ok = joinWifi(ssid, pass, 30);
    if (!ok) {
      // Field default: the hub's hotspot, at a fixed address so the app can find this node.
      int n = hostName.substring(hostName.lastIndexOf('-') + 1).toInt();
      WiFi.config(IPAddress(192, 168, 4, 50 + constrain(n, 1, 9)), IPAddress(192, 168, 4, 1), IPAddress(255, 255, 255, 0));
      ok = joinWifi(FIELD_SSID, FIELD_PASS, 30);
      if (ok) WiFi.setAutoReconnect(true);
    }
    if (!ok) {
      WiFi.mode(WIFI_AP);
      apMode = true;
      String ap = hostName + "-setup";
      WiFi.softAP(ap.c_str(), FIELD_PASS);
      Serial.printf("No Wi-Fi found. Setup hotspot '%s' (password %s): http://192.168.4.1/setup\n", ap.c_str(), FIELD_PASS);
    }
  }
  if (WiFi.status() == WL_CONNECTED) {
    // Not on the hub: with Bluetooth running, turning modem sleep off makes the ESP32 abort and reboot.
    if (!hubMode && !extMode) { WiFi.setSleep(false); WiFi.setAutoReconnect(true); }
    Serial.printf("On Wi-Fi: http://%s.local/  http://%s/\n", hostName.c_str(), WiFi.localIP().toString().c_str());
  }
  if (apMode) dns.start(53, "*", WiFi.softAPIP());
  if (MDNS.begin(hostName.c_str())) MDNS.addService("http", "tcp", 80);

  if (!LittleFS.begin(true)) Serial.println("LittleFS mount failed (did you run 'pio run -t uploadfs'?)");
  checkApp();
  if (!appOk) Serial.println("App files missing: serving the built-in Wi-Fi page until they are downloaded again.");

  DefaultHeaders::Instance().addHeader("Access-Control-Allow-Origin", "*");
  DefaultHeaders::Instance().addHeader("Access-Control-Allow-Private-Network", "true");

  // On the hub, Wi-Fi is set up in the app (Hub > Find Wi-Fi networks); old links land there.
  server.on("/setup", HTTP_GET, [](AsyncWebServerRequest *r) {
    if (hubMode) return r->redirect("/#hub");
    r->send(200, "text/html", setupPage());
  });
  server.on("/setup", HTTP_POST, [](AsyncWebServerRequest *r) {
    if (hubMode) {
      String ss = r->hasParam("ssid", true) ? r->getParam("ssid", true)->value() : "";
      if (ss.length()) addNet(ss, r->hasParam("pass", true) ? r->getParam("pass", true)->value() : "", r->hasParam("hotspot", true));
    } else {
      if (r->hasParam("ssid", true)) prefs.putString("ssid", r->getParam("ssid", true)->value());
      if (r->hasParam("pass", true) && r->getParam("pass", true)->value().length())
        prefs.putString("pass", r->getParam("pass", true)->value());
    }
    if (r->hasParam("host", true) && r->getParam("host", true)->value().length())
      prefs.putString("host", r->getParam("host", true)->value());
    r->send(200, "text/html", "<body style='font:16px system-ui;background:#111;color:#eee;padding:30px'>Saved. Restarting…</body>");
    delay(300);
    ESP.restart();
  });
  if (alwaysAp) {
    // Phones check for a captive portal when joining. While the hub is on the van Wi-Fi, answer like the
    // real internet so nothing pops up. While it isn't, the only reason to join its hotspot is to set
    // Wi-Fi up, so the phone's sign-in sheet opens the app straight on the Hub screen.
    static const char *APPLE_OK = "<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>";
    for (const char *p : {"/hotspot-detect.html", "/library/test/success.html", "/success.html"})
      server.on(p, HTTP_GET, [](AsyncWebServerRequest *r) { if (WiFi.status() != WL_CONNECTED) return r->redirect("http://192.168.4.1/?setup"); r->send(200, "text/html", APPLE_OK); });
    for (const char *p : {"/generate_204", "/gen_204"})
      server.on(p, HTTP_GET, [](AsyncWebServerRequest *r) { if (WiFi.status() != WL_CONNECTED) return r->redirect("http://192.168.4.1/?setup"); r->send(204); });
    server.on("/connecttest.txt", HTTP_GET, [](AsyncWebServerRequest *r) { r->send(200, "text/plain", "Microsoft Connect Test"); });
    server.on("/ncsi.txt", HTTP_GET, [](AsyncWebServerRequest *r) { r->send(200, "text/plain", "Microsoft NCSI"); });
  }
  server.addHandler(&ws);
  server.on("/", HTTP_GET, [](AsyncWebServerRequest *r) { r->send(200, "text/html", rescuePage()); }).setFilter([](AsyncWebServerRequest *) { return !appOk; });
  // no-cache: the phone checks for a newer app every time instead of showing an old copy after an update.
  server.serveStatic("/", LittleFS, "/").setDefaultFile("index.html").setCacheControl("no-cache");
  server.onNotFound([](AsyncWebServerRequest *r) {
    if (r->method() == HTTP_OPTIONS) return r->send(204);
    if (hubMode && !appOk) return r->send(200, "text/html", rescuePage());
    if (hubMode) return r->redirect("http://192.168.4.1/?setup");  // any other address typed on the hotspot opens the app
    if (apMode) return r->redirect("http://192.168.4.1/");  // node setup hotspot: any URL opens setup
    r->send(404, "text/plain", "Not found");
  });
}

inline void start() { server.begin(); }

inline void loop() {
  static uint32_t last = 0;
  if (apMode) dns.processNextRequest();
  keepJoined();
  keepOnHub();
  if (millis() - last > 1000) { last = millis(); ws.cleanupClients(); }
}

}  // namespace studionet
