# Cracking the SmallRig RC 60C (Bluetooth)

There is no public write-up of the SmallRig BLE protocol (their app is **SmallGoGo**). That is normal for small vendors and it is usually an afternoon's work, because these lights almost always use a plain "write bytes to one characteristic" scheme like Neewer does. Two routes, do whichever is easier. Route A is the most reliable.

## Route A: Android Bluetooth HCI snoop log (best)

You need an Android phone with SmallGoGo installed.

1. Settings > About phone > tap **Build number** 7 times to unlock Developer options.
2. Developer options > enable **Enable Bluetooth HCI snoop log** (on some phones pick "Enabled", not "Filtered"). Toggle Bluetooth off and on.
3. Open SmallGoGo, connect to the light, then do these actions **slowly, one at a time, with ~3 s gaps**, and write down the order:
   - Power off, power on
   - Brightness 0 %, 10 %, 50 %, 100 %
   - CCT minimum, 4000 K, 5600 K, maximum
   - If it is RGB: hue 0, 120, 240, saturation 0 and 100
4. Grab the log: `adb bugreport bug.zip` and look inside for `btsnoop_hci.log` (path varies, often `FS/data/misc/bluetooth/logs/`).
5. Open it in **Wireshark**, filter: `btatt.opcode == 0x52 || btatt.opcode == 0x12` (Write Command / Write Request).
6. Every action shows up as one write. Copy the handle and the hex values into a table next to your notes. The pattern (header byte, command byte, length, values, checksum) normally jumps out after 3 or 4 rows.

Send me the `.log` file or the table and I'll add a SmallRig driver to the app.

## Route B: use the app's own BLE explorer (no Android needed)

The web app has a **Raw BLE** tool (Settings > Raw BLE explorer). In Chrome:

1. Connect to the SmallRig light with it. It lists every service and characteristic, with properties (write / notify).
2. Subscribe to any `notify` characteristic: the light often reports its state, which tells you the value encoding for free when you turn the knobs on the light itself.
3. Try writing guesses to the writable characteristic. A lot of Chinese light vendors share firmware SDKs, so try the Neewer format first (`78 87 02 <bri> <temp> <sum>`), then the common `55 AA ...` / `A5 ...` headers.

## Route C: decompile the app

`jadx` on the SmallGoGo APK (from APKMirror or pulled from the phone with `adb shell pm path` + `adb pull`). Search the decompiled sources for `writeCharacteristic`, `UUID.fromString` and `byte[]`. The command builder class gives the whole protocol at once.

## What I need back

- Light model (back label), BLE advertised name (shows in the explorer)
- Service and characteristic UUIDs
- The write table from Route A
