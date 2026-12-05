# SmallRig RC 60B: ESP32 Wi-Fi retrofit

## What we know about the light

From the published reviews (Newsshooter Dec 2023, Dustin Abbott Feb 2024, Fstoppers Sep 2024). Nobody has published a teardown, so the internals below are a plan to confirm with a meter once it's open.

- Bi-colour COB, 2700 to 6500 K in 100 K steps, intensity in 1 % steps, 60 W rated. No G/M tint.
- Power: **USB-C PD only (up to 20 V / 3 A)** plus a built-in, non-removable 3400 mAh Li-ion pack. There is no mains inside this light, so the whole job is low voltage. The only mains is in whatever USB-C charger you use.
- Controls on the back: power switch, **two knobs that also push** (INT/FX and CCT/FRQ), a MODE button, an ECO button (2 s hold), small screen. Fstoppers says the knobs "rotate freely without haptic feedback", which almost certainly means incremental rotary encoders (not potentiometers). That is the best case for us.
- Fan on top, constant speed, thermal derating at 62 to 65 °C handled by the stock MCU.
- No Bluetooth, no app, no DMX (the SmallGoGo app explicitly does not support it).

## Recommended approach: "electronic thumb" on the stock controls

Keep the stock MCU, LED drivers, battery management and thermal protection exactly as they are. Add an ESP32 that "turns the knobs and presses the buttons" electrically, wired in parallel with the real ones, so the physical controls still work.

Why this one:
- Nothing in the power path changes, so the thermal derating, battery protection and screen keep working and stay accurate.
- Fully reversible: 8 or so thin wires to existing pads.
- The light behaves the same in the app and on the knobs.

The catch is that encoders are relative, so the ESP32 has to know where the light currently is. The firmware handles that two ways:
1. **Homing**: to set an absolute value it can first drive the knob past the minimum (e.g. 110 steps down for intensity), then step up to the target. Takes about 1 s at a safe pulse rate.
2. **Tracking**: the ESP32 also listens on the same encoder lines, so when you turn the real knob it counts the steps and keeps its idea of the state in sync. Homing is only needed at power-up.

### Parts

| Part | Why |
|---|---|
| ESP32-C3 SuperMini (or any ESP32-S3 mini) | Small enough to fit beside the fan, Wi-Fi + BLE |
| 74LVC07A (hex open-drain buffer), or 7x 2N7002 / BSS138 | Pulls the encoder and button lines low without ever driving them high. Safe whether the stock MCU runs at 3.3 V or 5 V |
| Mini buck, 4.5 to 24 V in, 3.3 V out, 500 mA (e.g. MP1584 module, or a TPS62160 board) | Power for the ESP32, from the switched supply after the power switch |
| 2x 10k/20k divider per sense line *only if* the encoder pull-ups are 5 V | Lets the ESP32 read the lines |
| 30 AWG Kynar wire, Kapton tape, a dab of hot glue | Wiring and strain relief |

### Step 1: open it up and identify

Photograph both sides of the control board before touching anything, and send me the photos. I want to see:

1. **The MCU**: part number on the biggest chip on the control board (likely a GD32, STM32, CW32, HC32 or N76E003 class part).
2. **The two encoders**: each has 5 pins (A, B, C/common on one side; 2 switch pins on the other).
3. **Test pads**: anything labelled TX/RX/SWDIO/SWCLK/VCC/GND. A factory UART is worth checking first: some lights accept commands on it, which would be an even cleaner hookup.
4. **The LED driver section**: two inductors and two current sense resistors near the COB connector (one channel per warm/cool), and what feeds their DIM/PWM pins.

### Step 2: measure (light on, on USB-C, no COB load needed)

| Measure | Expect | Tells us |
|---|---|---|
| Encoder A and B to GND, knob at rest | 3.3 V or 5 V (pulled up) or 0 V on a detent | Pull-up voltage and idle state |
| Encoder common to GND | 0 V | Common goes to GND, lines are active-low |
| Encoder push switch, both pins | one at GND, one pulled up | Active-low button |
| MODE / ECO buttons | same as above | Active-low buttons |
| Supply rail after the power switch | battery pack voltage, ~7 to 8.4 V if 2S, or PD voltage | Where the buck goes |
| Scope on A/B while turning one detent (if you have one) | two pulses offset 90° | Confirms quadrature, gives detent pulse width |

If the encoders turn out to be pulled up to the MCU's 3.3 V and active-low (by far the most common), everything in the parts list works as-is.

### Step 3: wiring

```
   switched supply (after power switch) -> 3.3 V buck -> ESP32-C3 SuperMini 3V3 / GND

   ESP32 pin        74LVC07 (10k pull-up to 3.3 V on each input)     light
   GPIO0  -------->  in1 / out1  --------------------------------->  INT encoder A
   GPIO1  -------->  in2 / out2  --------------------------------->  INT encoder B
   GPIO3  -------->  in3 / out3  --------------------------------->  INT knob push
   GPIO4  -------->  in4 / out4  --------------------------------->  CCT encoder A
   GPIO5  -------->  in5 / out5  --------------------------------->  CCT encoder B
   GPIO6  -------->  in6 / out6  --------------------------------->  CCT knob push
   GPIO7  -------->  2N7002 gate (drain to MODE button, source GND)   MODE button

   GPIO10 <---------------------------------------------------------  INT encoder A (sense)
   GPIO20 <---------------------------------------------------------  INT encoder B (sense)
   GPIO21 <---------------------------------------------------------  CCT encoder A (sense)
   GPIO2  <---------------------------------------------------------  CCT encoder B (sense)
   GND    ----------------------------------------------------------  light GND / encoder common
```
**MOSFET option (the Amazon AU parts list):** skip the 74LVC07 and use one 2N7000 per output line instead: gate to the ESP32 pin, drain to the light's line, source to GND, and a 10k from gate to GND so it stays off while the ESP32 boots. Set `DRIVE_ACTIVE_HIGH true` in `config.h` (it is the default). With the 74LVC07, set it `false`. Use one method for all 7 lines, MODE included.

Sense lines go direct if the light's pull-ups are 3.3 V, through a 10k/20k divider if 5 V (two 10k in series makes the 20k). Avoid GPIO8 and GPIO9 on the C3 (boot strapping). The 74LVC07 runs from the ESP32's 3.3 V.

One requirement for wiring in parallel: at rest, on a detent, the encoder's A and B contacts must be **open** (lines read high). That is true of most 20-detent encoders. The node checks this at boot and prints a warning on the serial monitor if not.

All pin numbers are set in `firmware/rc60b-node/src/config.h`, so wire to whatever is convenient and update that file.

### Step 4: flash and calibrate

1. Flash `firmware/rc60b-node` (see its README). First boot opens a Wi-Fi setup hotspot.
2. Open `http://rc60b-1.local/calibrate` and press "Step test". It sends 10 intensity steps up. If the screen moves 10 %, the pulse timing is right. If it moves 20 % or more, the stock firmware has knob acceleration: raise `STEP_GAP_MS` in `config.h` until one pulse is one step.
3. Press "Home". The light goes to 0 % / 2700 K and the node now knows its state. Check that pushing the CCT knob past 6500 K stops there rather than wrapping to 2700 K. If it wraps, set `ENDS_CLAMP false` and use "Sync" (type in what the screen shows) instead of Home.
4. The app's power switch sets intensity to 0 and back, since the real power switch is a physical switch. If the light's minimum is 1 % rather than off, that's as dark as it goes.

From then on it appears in the main app as a normal light with brightness and CCT.

## Fallback: take over the LED drivers directly

If the encoders turn out to be something awkward (resistive, or read by an analog ladder), the plan B is to cut the two traces from the MCU to the warm and cool driver DIM/PWM pins and feed them from the ESP32 instead. That gives smooth absolute control, but bypasses the stock MCU's thermal derating and battery-runtime logic, so the firmware would have to re-implement a temperature cutback with an NTC on the heatsink. Only worth doing if plan A fails.

## Power-on

The ESP32 runs from the switched supply, so the light's own power switch still turns everything off and there's no standby drain on the battery. The firmware re-homes about 2 s after boot.
