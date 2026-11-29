# Studio Lights

One simple app for brightness, colour temperature and colour on Neewer lights and SmallRig RC60Bs. No scenes, no effects, no accounts.

## How it fits together

```
                      ┌──────────── Web app (web/) ────────────┐
                      │  same page, two ways to reach lights   │
                      └───────┬─────────────────────┬──────────┘
          Direct: Web Bluetooth (Chrome/Edge)        │ Wi-Fi: WebSocket /ws
                              │                      │
              ┌───────────────┘          ┌───────────┴────────────┐
              ▼                          ▼                        ▼
       Neewer lights (BLE)      ESP32 hub (firmware/hub)   RC60B node (firmware/rc60b-node)
                                holds BLE links to up to   ESP32 inside each RC60B, turns
                                9 Neewer lights            the knobs electrically
                                         │
                                         ▼
                                  Neewer lights (BLE)
```

- **No hardware**: open the app in Chrome or Edge (laptop or Android), press **+ Bluetooth light**, pick the light. Done.
- **With the hub**: the ESP32 serves the app itself at `http://studiolights.local/`, so any phone, iPad or laptop on the Wi-Fi can drive the lights, including iPhones (Safari has no Web Bluetooth).
- **RC60B**: each converted light runs the same Wi-Fi API as the hub, so it shows up as a normal card. Add it with **+ Wi-Fi hub** → `rc60b-1.local`.

The hub and nodes all speak one small JSON WebSocket API (documented at the top of `firmware/hub/src/main.cpp`), so adding another kind of light later (e.g. the SmallRig Bluetooth one) is a driver on the hub plus nothing in the app.

## Your lights

| Light | How it connects | Starting protocol | Status |
|---|---|---|---|
| Neewer TL21C | Bluetooth (direct or hub) | classic-short, 2500–8500 K, RGB | NeewerLite confirms this protocol |
| Neewer TL97C | Bluetooth (direct or hub) | classic-short, 2500–8500 K, RGB | Best guess, same family as TL21C |
| Neewer TL90C ×2 | Bluetooth (direct or hub) | classic-short, 2500–10000 K, RGB + G/M | Best guess, not in NeewerLite yet |
| SmallRig RC 60C | Bluetooth Mesh (direct, Chrome) | SmallGoGo "Lq" commands over Bluetooth Mesh, `web/smallrig.js` | Untested on the real light. Delete it from SmallGoGo first so it can be paired here |
| SmallRig RC 60B | Wi-Fi, ESP32 inside | encoder emulation | Needs the retrofit, see `docs/rc60b-retrofit.md` |

If a light doesn't respond, open ⚙ and press **Find protocol**: it blinks the light with each protocol and asks which one worked.

## Running the app

**On set with no signal (the default):** the ESP32 hub always runs its own Wi-Fi hotspot, **StudioLights** (password `studiolights`). Join it from any phone, iPhone included, and open `http://192.168.4.1/`. The app comes from the hub itself, so no internet is involved at any point. Converted RC60Bs join that hotspot on their own and sit at `192.168.4.51`, `.52` and so on.

**On a laptop or Android without the hub:** open the hosted https copy once in Chrome and install it (the install icon in the address bar, or "Add to Home screen"). After that it opens offline and talks Bluetooth straight to the Neewers.

| Where you open it | Direct Bluetooth | Hub and RC60Bs |
|---|---|---|
| `http://192.168.4.1/` on the hub's hotspot | no (browsers only allow Bluetooth on https pages) | yes |
| The hosted https copy, installed | yes | no (browsers block plain Wi-Fi devices from https pages) |
| `http://localhost:8000/` on your laptop (`cd web && python3 -m http.server 8000`) | yes | yes |

Light settings (⚙) let you rename a light and change its protocol and CCT range if the automatic guess is wrong.

## Neewer protocol notes

All packets start `0x78` and end with a checksum = sum of all previous bytes, low byte. Encoders live in `web/protocols.js` and `firmware/hub/src/neewer.h` (keep them in sync). They were checked byte-for-byte against captured packets published by NeewerLite.

| Profile | Power | White (CCT) | Colour (HSI) |
|---|---|---|---|
| classic | `78 81 01 01/02` | `78 87 05 BRI CCT GM 00 00` | `78 86 04 HUE_LO HUE_HI SAT BRI` |
| classic-short | same | `78 87 02 BRI CCT` | same |
| cct-only | same | `78 82 01 BRI` + `78 83 01 CCT` | n/a |
| infinity | `78 8D 08 MAC×6 81 01/02` | `78 90 0B MAC×6 87 BRI CCT GM 04` | `78 8F 0C MAC×6 86 HUE_LO HUE_HI SAT BRI 00` |

CCT is Kelvin/100 (e.g. `0x38` = 5600 K). GM is −50..+50 sent as 0..100. Infinity lights put their own Bluetooth MAC inside every command. Browsers can't read a device's MAC, so in direct mode you type it once into the light's settings (the hub reads it automatically, and the nRF Connect phone app shows it too).

## Flashing the firmware

Install PlatformIO (VS Code extension or `pip install platformio`), then:

```
cd firmware/hub          # or firmware/rc60b-node
pio run -t upload        # firmware
pio run -t uploadfs      # the web app, from ../../web
pio device monitor       # watch it boot
```

First boot opens a hotspot `studiolights-setup` (password `studiolights`). Join it, open `http://192.168.4.1/setup`, enter your Wi-Fi. Phone apps from Neewer must be closed: a light only accepts one Bluetooth connection at a time.

Hub board: any classic ESP32 dev board (ESP32-WROOM-32). RC60B node: ESP32-C3 SuperMini. Both projects pin library versions in `platformio.ini`.

## SmallRig notes

SmallGoGo lights are Bluetooth Mesh nodes. The app pairs the light into its own mesh network (keys are kept in this browser's storage), adds an app key, binds it to SmallRig's vendor model `0x100003F6` and sends Lq frames (`34` CCT, `33` HSI, `42` power). A light can only belong to one network, so remove it from SmallGoGo (or factory reset it) before adding it here. Protocol details come from the published notes in [poncho-dlv/klixa-lan-devices](https://github.com/poncho-dlv/klixa-lan-devices) (`devices/smallrig/docs/RM75_SPEC_DEV.md`). The crypto is checked against the Bluetooth Mesh and RFC 4493 test vectors.

## Docs

- `docs/rc60b-retrofit.md`: what's inside the RC60B (as far as is published), the wiring plan, calibration.
- `docs/smallrig-ble-sniffing.md`: how to capture the SmallRig Bluetooth light's protocol so it can be added.
