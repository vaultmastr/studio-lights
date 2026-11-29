// Studio Lights: light protocol encoders.
// Shared logic, mirrored in firmware/hub/src/neewer.h. Keep the two in sync.
//
// Neewer protocol sources: NeewerLite (github.com/keefo/NeewerLite, Database/lights.json and
// NeewerLight.swift) and the RGB660 PRO reverse-engineering notes. All packets start with 0x78
// and end with a checksum byte = (sum of all previous bytes) & 0xFF.

export const NEEWER = {
  service: '69400001-b5a3-f393-e0a9-e50e24dcca99',
  control: '69400002-b5a3-f393-e0a9-e50e24dcca99', // write / write-without-response
  notify: '69400003-b5a3-f393-e0a9-e50e24dcca99',
};

// Profiles: which command family a light speaks.
//  classic       78 81 power, 78 87 CCT (5-byte payload incl. GM), 78 86 HSI. Most Neewer lights.
//  classic-short 78 87 with 2-byte payload. Very old firmware (early RGB660).
//  cct-only      78 82 brightness + 78 83 CCT. Some older bi-colour panels.
//  infinity      MAC-addressed: 78 8D power, 78 90 CCT+GM, 78 8F HSI. 2023+ "Infinity" lights
//                (SL90 Pro, newer SL90, HS60C, BH20C...). Needs the light's Bluetooth MAC.
export const PROFILES = ['classic', 'classic-short', 'cct-only', 'infinity'];

export function packet(bytes) {
  let sum = 0;
  for (const b of bytes) sum += b;
  return Uint8Array.from([...bytes, sum & 0xff]);
}

export function macBytes(mac) {
  const parts = String(mac || '').split(/[:\-]/).map((h) => parseInt(h, 16));
  if (parts.length !== 6 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return parts;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));

// cfg: { profile, cctMin, cctMax (Kelvin), gm (bool), mac }
// Each function returns an array of packets (Uint8Array) to write in order, or throws.
export const neewer = {
  power(cfg, on) {
    if (cfg.profile === 'infinity') {
      const mac = needMac(cfg);
      return [packet([0x78, 0x8d, 0x08, ...mac, 0x81, on ? 0x01 : 0x02])];
    }
    return [packet([0x78, 0x81, 0x01, on ? 0x01 : 0x02])];
  },

  cct(cfg, bri, kelvin, gm = 0) {
    const b = clamp(bri, 0, 100);
    const c = clamp(kelvin / 100, cfg.cctMin / 100, cfg.cctMax / 100);
    const g = clamp(gm, -50, 50) + 50;
    switch (cfg.profile) {
      case 'infinity': {
        const mac = needMac(cfg);
        // 78 90 0B <mac x6> 87 <bri> <cct> <gm+50> <dimming curve 04> <sum>
        return [packet([0x78, 0x90, 0x0b, ...mac, 0x87, b, c, g, 0x04])];
      }
      case 'classic-short':
        return [packet([0x78, 0x87, 0x02, b, c])];
      case 'cct-only':
        return [packet([0x78, 0x82, 0x01, b]), packet([0x78, 0x83, 0x01, c])];
      case 'classic':
      default:
        // 78 87 05 <bri> <cct> <gm+50, 0x32 = neutral> 00 00 <sum>
        return [packet([0x78, 0x87, 0x05, b, c, cfg.gm ? g : 0x32, 0x00, 0x00])];
    }
  },

  hsi(cfg, bri, hue, sat) {
    const b = clamp(bri, 0, 100);
    const h = clamp(hue, 0, 360);
    const s = clamp(sat, 0, 100);
    if (cfg.profile === 'infinity') {
      const mac = needMac(cfg);
      // 78 8F 0C <mac x6> 86 <hue lo> <hue hi> <sat> <bri> 00 <sum>
      return [packet([0x78, 0x8f, 0x0c, ...mac, 0x86, h & 0xff, h >> 8, s, b, 0x00])];
    }
    // 78 86 04 <hue lo> <hue hi> <sat> <bri> <sum>
    return [packet([0x78, 0x86, 0x04, h & 0xff, h >> 8, s, b])];
  },
};

function needMac(cfg) {
  const m = macBytes(cfg.mac);
  if (!m) throw new Error('This light uses the newer Neewer protocol and needs its Bluetooth MAC address (light settings).');
  return m;
}

// Starting guesses by advertised name. Every value can be changed in the light's settings.
// Ranges and profiles come from the NeewerLite light database.
const MODEL_TABLE = [
  // Luke's lights. TL21C is confirmed in NeewerLite to use the short CCT command (78 87 02).
  // TL97C and TL90C are not in NeewerLite yet: same generation as TL21C, so same starting guess.
  // If one doesn't respond, use "Find protocol" in the light's settings.
  { match: /TL97C/i, model: 'TL97C', profile: 'classic-short', rgb: true, gm: false, cctMin: 2500, cctMax: 8500 },
  { match: /TL21C/i, model: 'TL21C', profile: 'classic-short', rgb: true, gm: false, cctMin: 2500, cctMax: 8500 },
  { match: /TL90C/i, model: 'TL90C', profile: 'classic-short', rgb: true, gm: true, cctMin: 2500, cctMax: 10000 },
  { match: /SL90.?PRO/i, model: 'SL90 Pro', profile: 'infinity', rgb: true, gm: true, cctMin: 2500, cctMax: 10000 },
  { match: /^NW-(20240073|20200037)/i, model: 'SL90', profile: 'infinity', rgb: true, gm: true, cctMin: 2500, cctMax: 8500 },
  { match: /HS60C|^NW-20230042/i, model: 'HS60C', profile: 'infinity', rgb: true, gm: true, cctMin: 2500, cctMax: 10000 },
  { match: /BH20C|^NW-20240063/i, model: 'BH20C', profile: 'infinity', rgb: true, gm: true, cctMin: 2500, cctMax: 10000 },
  { match: /CB60.?RGB|^NW-20210012/i, model: 'CB60 RGB', profile: 'classic', rgb: true, gm: true, cctMin: 2700, cctMax: 6500 },
  { match: /CB60B|^NW-20220014/i, model: 'CB60B', profile: 'classic', rgb: false, gm: false, cctMin: 2700, cctMax: 6500 },
  { match: /RGB168/i, model: 'RGB168', profile: 'classic', rgb: true, gm: false, cctMin: 2500, cctMax: 8500 },
  { match: /SL(80|140)/i, model: 'SL80/SL140', profile: 'classic', rgb: true, gm: false, cctMin: 2500, cctMax: 8500 },
  { match: /TL60/i, model: 'TL60 RGB', profile: 'classic', rgb: true, gm: false, cctMin: 2500, cctMax: 10000 },
  { match: /GL1C/i, model: 'GL1C', profile: 'classic', rgb: false, gm: false, cctMin: 2900, cctMax: 7000 },
  { match: /SNL|GL1|NL-/i, model: 'Panel', profile: 'classic', rgb: false, gm: false, cctMin: 3200, cctMax: 5600 },
  { match: /RGB/i, model: 'RGB light', profile: 'classic', rgb: true, gm: false, cctMin: 3200, cctMax: 5600 },
];

// Presets for the model picker in light settings.
export const MODEL_PRESETS = MODEL_TABLE.map(({ match, ...m }) => m)
  .filter((m, i, a) => a.findIndex((x) => x.model === m.model) === i);

export function guessNeewer(name) {
  const hit = MODEL_TABLE.find((m) => m.match.test(name || ''));
  // Unknown names (e.g. "NW-2024xxxx&...") get TL-wand style defaults; pick the model in settings.
  const base = { model: 'Neewer light', profile: 'classic-short', rgb: true, gm: false, cctMin: 2500, cctMax: 8500 };
  const { match, ...rest } = hit || {};
  return { ...base, ...rest, mac: '' };
}

export const toHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join(' ');
export function fromHex(str) {
  const clean = String(str).replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
  if (clean.length % 2) throw new Error('Odd number of hex digits');
  return Uint8Array.from(clean.match(/../g) || [], (h) => parseInt(h, 16));
}
