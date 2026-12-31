# RC 60B retrofit: parts to order (Melbourne, AUD)

Prices checked 29 Nov 2026. Core Electronics prices include GST. AliExpress and Amazon lines are search links (listings change daily), so pick a seller with good reviews and AU shipping.

## Per light

| Qty | Part | Where | ~AUD each |
|---|---|---|---|
| 1 (+1 spare) | ESP32-C3 SuperMini (USB-C, 22.5 x 18 mm) | [AliExpress](https://www.aliexpress.com/w/wholesale-esp32-c3-supermini.html) (about $3 to $5, 1 to 3 weeks) or [Amazon AU](https://www.amazon.com.au/s?k=ESP32-C3+SuperMini) (about $10 to $15, a few days) | $4 |
| 1 | 3.3 V buck, 4.5 to 36 V in, 500 mA: Pololu D24V5F3 | [Core Electronics](https://core-electronics.com.au/pololu-3-3v-500ma-step-down-voltage-regulator-d24v5f3.html) (in stock) | $15.05 |
| 1 | SN74LVC07A open-drain hex buffer, SOIC-14 | [DigiKey AU](https://www.digikey.com.au/en/products/detail/texas-instruments/SN74LVC07ADR/377390) or [AliExpress 10-pack](https://www.aliexpress.com/w/wholesale-SN74LVC07ADR.html) | $1 to $2 |
| 1 | 2N7000 N-channel MOSFET (for the MODE button, the 7th line) | [Core Electronics](https://core-electronics.com.au/n-channel-mosfet-2n7000.html) or [Jaycar ZT2400](https://jaycar.com.au/p/ZT2400) | $0.82 |
| 7 | 10k resistors (pull-ups on the buffer inputs so nothing fires while the ESP32 boots) | Any 10k pack, e.g. Jaycar 1/4 W packs | $0.15 |
| 1 | Fallback only: Hammond 1551 mini ABS box, 50 x 35 x 15 mm (black, CA1551FBK) | [Wiltronics](https://www.wiltronics.com.au/product/48578/hammond-1551-abs-mini-enclosure/) | ~$5 |

**Per light: about $22** (about $27 with the fallback box).

Cheaper buck option: MP1584 mini modules from [AliExpress](https://www.aliexpress.com/w/wholesale-mp1584-mini-buck.html), about $1 each. They have a trim pot that needs setting to 3.3 V before connecting the ESP32, and can drift. The Pololu is fixed 3.3 V and smaller, which is why it is the default. That swap brings a light down to about $8.

## One-off (covers all your lights)

| Qty | Part | Where | ~AUD |
|---|---|---|---|
| 1 | 30 AWG Kynar wire, 30 m reel | [Wiltronics](https://www.wiltronics.com.au/product/42390/kynar-wire-wrapping-wire/) | $18.95 |
| 1 | Kapton (polyimide) tape, 8 mm x 33 m | [Core Electronics](https://core-electronics.com.au/8mm-wide-polyimide-tape-33m-long.html) (ships 1 to 7 Dec) or Jaycar NM2890 | $12.35 |
| 1 | SOIC-14 breakout PCB, 6-pack (to mount the buffer and the pull-ups) | [Core Electronics ADA1210](https://core-electronics.com.au/smt-breakout-pcb-for-soic-14-or-tssop-14-6-pack.html) | $10.50 |

**One-off: about $42.**

## Only if the encoder lines measure 5 V (Step 2 of the retrofit doc)

4x 10k + 4x 20k resistors per light for the sense dividers. Cents each; grab a pack with the 10k ones.

## Fallback connector (only if it won't fit inside)

12-way 1.0 mm JST-SH pre-crimped pigtails, male and female pair, from [AliExpress](https://www.aliexpress.com/w/wholesale-jst-sh-1.0-12pin-pigtail.html), about $3 a pair.

## Totals

| Lights | Approx total |
|---|---|
| 2 | $86 |
| 4 | $130 |
| 6 | $174 |

Fastest single cart: Core Electronics (Pololu, 2N7000, Kapton, SOIC breakouts), plus Wiltronics for the wire and box, plus DigiKey or AliExpress for the buffer chip and the SuperMinis.

---

# Amazon AU only version (29 Nov 2026)

Amazon doesn't sell the 74LVC07 buffer chip, so this version uses one 2N7000 MOSFET per line instead (7 per light). The firmware supports it: `DRIVE_ACTIVE_HIGH true` in `firmware/rc60b-node/src/config.h`. Wiring is in the retrofit doc, Step 3.

Prices are estimates: Amazon blocks automated page reads, so price and stock could not be checked live. All listings were found on amazon.com.au on 29 Nov.

| Part | Part number | Per light | Amazon AU (ASIN) | ~AUD |
|---|---|---|---|---|
| ESP32-C3 SuperMini, pins pre-soldered, 5-pack | ESP32-C3 SuperMini | 1 | [B0F12GFHXM](https://www.amazon.com.au/dp/B0F12GFHXM) (3-pack: [B0F12JS872](https://www.amazon.com.au/dp/B0F12JS872)) | $25 |
| Fixed 3.3 V buck, 4.75 to 23 V in, 5-pack (no trimming) | MP1584EN | 1 | [B0B779CGJQ](https://www.amazon.com.au/dp/B0B779CGJQ) | $15 |
| N-channel MOSFET, TO-92, 100-pack | 2N7000 | 7 | [B09Y5LSD9R](https://www.amazon.com.au/dp/B09Y5LSD9R) | $12 |
| 10k resistor, 1/4 W metal film, 100-pack | 10K 1% MF | 7 (gate pull-downs) | [B08QRJZ82J](https://www.amazon.com.au/dp/B08QRJZ82J) | $8 |
| 30 AWG wrap wire | 30AWG 0.25 mm | ~1 m | [B0DQ88219Z](https://www.amazon.com.au/dp/B0DQ88219Z) | $12 |
| Kapton tape, 10 mm x 33 m | Polyimide | a few cm | [B09B3V1J24](https://www.amazon.com.au/dp/B09B3V1J24) | $10 |
| Fallback only: ABS box 55x35x15 mm, 5-pack | | 1 | [B09NKP1Q6Z](https://www.amazon.com.au/dp/B09NKP1Q6Z) | $12 |

**Total about $82 without the boxes, about $94 with them.** That covers up to 5 lights, since every pack is 5 or more.
