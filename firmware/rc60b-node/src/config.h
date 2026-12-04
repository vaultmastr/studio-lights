// RC60B node configuration. Change the pins to match how you wired it.
// Pin numbers are for an ESP32-C3 SuperMini. Avoid GPIO8/9 (boot strapping, onboard LED/button).
#pragma once

// ---- outputs: ESP32 -> 74LVC07 or 2N7000s -> light's control lines ---------------------------
// 74LVC07 buffer: set DRIVE_ACTIVE_HIGH false. LOW on the pin pulls the line to GND.
//   Put a 10k pull-up to 3.3V on each buffer INPUT so nothing gets pulled while the ESP32 boots.
// One 2N7000 per line (gate = ESP32 pin, drain = light's line, source = GND): set it true.
//   HIGH on the pin pulls the line to GND. Put a 10k pull-DOWN from each gate to GND.
// Don't mix the two: all 7 lines, MODE included, use the same method.
#define DRIVE_ACTIVE_HIGH true
#define PIN_INT_A    0   // intensity knob, encoder A
#define PIN_INT_B    1   // intensity knob, encoder B
#define PIN_INT_SW   3   // intensity knob push
#define PIN_CCT_A    4   // CCT knob, encoder A
#define PIN_CCT_B    5   // CCT knob, encoder B
#define PIN_CCT_SW   6   // CCT knob push
#define PIN_MODE     7   // MODE button

// ---- sense inputs: the same encoder lines, read back so manual knob turns stay in sync ------
// Direct if the light's pull-ups are 3.3 V. Use a 10k/20k divider per line if they are 5 V.
// Set to -1 to disable tracking (then press Home after you touch the knobs).
#define SENSE_INT_A  10
#define SENSE_INT_B  20
#define SENSE_CCT_A  21
#define SENSE_CCT_B  2

// ---- timing / encoder shape -----------------------------------------------------------------
#define STEP_GAP_MS     3   // time per quadrature phase. Raise (5, 8, 12) if steps get lost or doubled.
#define DETENT_PHASES   4   // quadrature transitions per detent: 4 on most encoders, 2 on some.
#define INVERT_INT      false  // flip if "up" turns intensity down
#define INVERT_CCT      false  // flip if "up" makes it warmer

// ---- light model ----------------------------------------------------------------------------
#define INT_MIN 0
#define INT_MAX 100
#define INT_STEP 1        // % per detent
#define CCT_MIN 2700
#define CCT_MAX 6500
#define CCT_STEP 100      // K per detent

// If the stock firmware stops at the ends (expected), the node can home itself by overshooting.
// If it WRAPS AROUND (6500 -> 2700), set this to false and use "Sync" on the calibrate page instead.
#define ENDS_CLAMP true
#define HOME_ON_BOOT true
#define BOOT_SETTLE_MS 2500   // wait for the light's own MCU to boot before homing
