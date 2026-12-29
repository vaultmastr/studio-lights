#!/bin/sh
# Builds and tests the dial firmware: build.sh <version> <output folder>. Needs platformio and esptool.
# studio-lights-dial.bin is the whole thing for a new board (written at 0x0); the app-only one goes at 0x10000.
set -e
cd "$(dirname "$0")"
PLATFORMIO_BUILD_FLAGS="-DFW_VERSION=\\\"$1\\\"" pio run -e dial
g++ -std=c++17 -Isrc -I../common/DialProto -I.pio/libdeps/dial/ArduinoJson/src test/native.cpp -o /tmp/dialtest && /tmp/dialtest
b=.pio/build/dial; app0=~/.platformio/packages/framework-arduinoespressif32/tools/partitions/boot_app0.bin
mkdir -p "$2"
python3 -m esptool --chip esp32s3 merge_bin -o "$2/studio-lights-dial.bin" 0x0 $b/bootloader.bin 0x8000 $b/partitions.bin 0xe000 $app0 0x10000 $b/firmware.bin
cp $b/firmware.bin "$2/studio-lights-dial-app-only.bin"
echo "$1" > "$2/version.txt"
(cd "$2" && ls -l && sha256sum *.bin)
