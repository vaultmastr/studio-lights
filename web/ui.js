// Studio Lights screens, built from the Claude Design prototype (claude.ai/artifact/S2YqAyZAHcq5t1HSrb4N6d).
// Everything about lights goes through `svc` (app.js): Direct, Hub or Demo behind one interface.
import { svc } from './app.js';

const app = document.getElementById('app');
const BUILD = document.querySelector('meta[name="build"]')?.content || '';
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

/* ---------- screen state (what's on screen; light state lives in svc) ---------- */
const S = {
  page: /[?&]setup\b/.test(location.search) ? 'hub' : 'lights', /* opened from the hub's hotspot sign-in: straight to Wi-Fi setup */ sel: null, sheet: false, theme: store.get('sl.theme', 'dark'), follow: store.get('sl.follow', false),
  view: store.get('sl.view', 'grid'), reorder: false, ren: null, del: null, naming: false, edit: null, confirm: false, nameSaved: false, flash: false, pick: null, passEdit: false,
};
const TAGS = [['#FF5A5F', 'Red'], ['#FF9F1C', 'Orange'], ['#FFE14D', 'Yellow'], ['#3DDC84', 'Green'], ['#2EC4B6', 'Teal'], ['#4D9BFF', 'Blue'], ['#B07CFF', 'Purple'], ['#FF7AC6', 'Pink']];
const ROLES = svc.ROLES;
const persist = () => { store.set('sl.theme', S.theme); store.set('sl.follow', S.follow); store.set('sl.view', S.view); };

/* ---------- colour ---------- */
const STOPS = [[2700, [255, 169, 77]], [3200, [255, 192, 120]], [4300, [255, 221, 184]], [5600, [255, 244, 232]], [6500, [228, 237, 255]]];
function cctRgb(k) {
  if (k <= STOPS[0][0]) return STOPS[0][1];
  for (let i = 1; i < STOPS.length; i++) if (k <= STOPS[i][0]) { const a = STOPS[i - 1], b = STOPS[i], t = (k - a[0]) / (b[0] - a[0]); return a[1].map((v, j) => v + (b[1][j] - v) * t); }
  return STOPS[4][1];
}
function hslRgb(h, s, l) { const f = (n) => { const k = (n + h / 30) % 12, a = s * Math.min(l, 1 - l); return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); }; return [f(0), f(8), f(4)]; }
const rgbOf = (l) => (l.mode === 'white' ? cctRgb(l.cct) : hslRgb(l.hue, 1, 1 - l.sat / 200));
const css = (c, a) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a == null ? 1 : a})`;
const modeText = (l) => (l.mode === 'white' ? l.cct + 'K' : 'Hue ' + l.hue + '°');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const hexA = (h, a) => `rgba(${parseInt(h.slice(1, 3), 16)},${parseInt(h.slice(3, 5), 16)},${parseInt(h.slice(5, 7), 16)},${a})`;
const rssiBars = (r) => (!r ? 0 : r > -60 ? 3 : r > -72 ? 2 : 1);

let LS = [];
// All lights' shared colour setting (brightness stays the proportional master).
const MS = store.get('sl.mastercol', null) || { mode: 'white', cct: 5600, tint: 0, hue: 35, sat: 100 };
function M() {
  const live = LS.filter((l) => l.st.k === 'ok'), rgb = live.filter((l) => l.rgb);
  return { ...MS, rgb: rgb.length > 0, rgbAll: rgb.length === live.length, gm: live.some((l) => l.gm), cctMin: 2700, cctMax: 6500 };
}
function setAll(patch) {
  Object.assign(MS, patch); store.set('sl.mastercol', MS);
  for (const l of LS) {
    if (l.st.k !== 'ok') continue;
    if (MS.mode === 'colour') { if (l.rgb) svc.set(l.id, { mode: 'colour', hue: MS.hue, sat: MS.sat }); continue; }
    const p = { mode: 'white', cct: Math.max(l.cctMin || 2700, Math.min(l.cctMax || 6500, MS.cct)) };
    if (l.gm) p.tint = MS.tint;
    svc.set(l.id, p);
  }
}
const inMaster = () => S.page === 'master';
// The Group page: a few lights, one set of controls. It shows the first connected light's colour
// setting (one that does colour, if there is one); its brightness is the group's level.
const onGroup = () => S.page === 'group';
const GL = () => LS.filter((l) => l.grp);
function G() {
  const all = GL(), live = all.filter((l) => l.st.k === 'ok'), ls = live.length ? live : all, l = ls.find((x) => x.rgb) || ls[0] || {};
  return { mode: 'white', cct: 5600, tint: 0, hue: 35, sat: 100, cctMin: 2700, cctMax: 6500, ...l, gm: ls.some((x) => x.gm), rgb: ls.some((x) => x.rgb), rgbAll: ls.every((x) => x.rgb), on: ls.some((x) => x.on) };
}
function setGroup(patch) {
  const g = { ...G(), ...patch };
  for (const l of GL()) {
    if (g.mode === 'colour' && !l.rgb) continue;
    const p = g.mode === 'colour' ? { mode: 'colour', hue: g.hue, sat: g.sat } : { mode: 'white', cct: Math.max(l.cctMin, Math.min(l.cctMax, g.cct)), ...(l.gm ? { tint: g.tint } : {}) };
    svc.set(l.id, p); Object.assign(l, p);
  }
}
function groupTo(v) { svc.setGroupLevel(v); for (const x of svc.lights()) { const y = get(x.id); if (y) y.bri = x.bri; } }
const get = (id) => LS.find((l) => l.id === id) || null;
const cur = () => get(S.sel) || LS[0] || null;
const okCount = () => LS.filter((l) => l.st.k === 'ok').length;
function sigBars(n, h = 14) {
  if (n == null) return '';
  return `<i class="sig" role="img" aria-label="Signal ${n} of 3" style="height:${h}px"><i style="height:${Math.round(h / 3)}px"></i><i style="height:${Math.round((h * 2) / 3)}px;opacity:${n > 1 ? 1 : 0.25}"></i><i style="height:${h}px;opacity:${n > 2 ? 1 : 0.25}"></i></i>`;
}
const ban = (t, b, act, arg = '') => `<div class="ban" role="status"><p>${t}</p>${b ? `<button data-act="${act}" data-arg="${esc(arg)}">${b}</button>` : ''}</div>`;
function ctrlSeg() {
  const c = svc.ctrl;
  return `<nav class="seg glass cm" aria-label="Control mode"><button class="${c === 'direct' ? 'on' : ''}" data-act="ctrl" data-arg="direct" aria-pressed="${c === 'direct'}">Direct</button><button class="${c === 'hub' ? 'on' : ''}" data-act="ctrl" data-arg="hub" aria-pressed="${c === 'hub'}">Hub</button></nav>`;
}
const lap = () => window.innerWidth >= 900;

/* ---------- icons ---------- */
const svg = (d, s = 22) => `<svg aria-hidden="true" width="${s}" height="${s}" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const I = {
  plus: svg('<path d="M11 3v16M3 11h16"/>'), back: svg('<path d="M14 4l-7 7 7 7"/>'), chev: svg('<path d="M8 4l7 7-7 7"/>', 20),
  gear: svg('<path d="M3 6h9M17 6h2M3 16h2M10 16h9"/><circle cx="14.5" cy="6" r="2.5"/><circle cx="7.5" cy="16" r="2.5"/>'),
  lights: svg('<circle cx="11" cy="11" r="4"/><path d="M11 2v2.5M11 17.5V20M2 11h2.5M17.5 11H20M4.6 4.6l1.8 1.8M15.6 15.6l1.8 1.8M4.6 17.4l1.8-1.8M15.6 6.4l1.8-1.8"/>'),
  scenes: svg('<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="12" y="3" width="7" height="7" rx="2"/><rect x="3" y="12" width="7" height="7" rx="2"/><rect x="12" y="12" width="7" height="7" rx="2"/>'),
  wifi: svg('<path d="M2.5 8.5a13 13 0 0 1 17 0M5.5 12a8.5 8.5 0 0 1 11 0M8.5 15.5a4 4 0 0 1 5 0"/><circle cx="11" cy="18.5" r=".8" fill="currentColor"/>', 22),
  panel: svg('<rect x="2.5" y="5" width="17" height="12" rx="2"/><path d="M7 8.5v5M11 8.5v5M15 8.5v5"/>', 26),
  cube: svg('<rect x="5" y="3" width="12" height="16" rx="2"/><circle cx="11" cy="11" r="3"/>', 26),
  chip: svg('<rect x="6" y="6" width="10" height="10" rx="1.5"/><path d="M9 2.5V6M13 2.5V6M9 16v3.5M13 16v3.5M2.5 9H6M2.5 13H6M16 9h3.5M16 13h3.5"/>', 26),
  fx: svg('<path d="M12 2.5L5 12.5h5.5l-1 7 7-10h-5.5z"/>'),
  updown: svg('<path d="M7 9V3M4 6l3-3 3 3M15 13v6M12 16l3 3 3-3"/>'),
  up: svg('<path d="M4 14l7-7 7 7"/>'), down: svg('<path d="M4 8l7 7 7-7"/>'),
  group: svg('<circle cx="8.5" cy="8.5" r="5.3"/><circle cx="13.5" cy="13.5" r="5.3"/>'),
  left: svg('<path d="M14 4l-7 7 7 7"/>'), right: svg('<path d="M8 4l7 7-7 7"/>'),
  dial: svg('<circle cx="11" cy="11" r="7.8"/><path d="M11 7v4"/>', 26),
  list: svg('<path d="M3 5h16M3 11h16M3 17h16"/>'),
  plug: svg('<path d="M8 3v4M14 3v4M5.5 7h11v3a5.5 5.5 0 0 1-11 0zM11 15.5V19"/>', 16),
  lock: svg('<rect x="5" y="10" width="12" height="8" rx="2"/><path d="M8 10V7.5a3 3 0 0 1 6 0V10"/>', 18),
};

/* ---------- pieces ---------- */
const tog = (act, arg, on, label, big) => `<button class="tog${on ? ' on' : ''}${big ? ' big' : ''}" data-act="${act}" data-arg="${esc(arg)}" role="switch" aria-checked="${on}" aria-label="${esc(label)}"></button>`;
const COLOR = { ok: '--ok', connecting: '--accent', reconnecting: '--warn', held: '--warn', pick: '--warn', range: '--bad', away: '--text-muted', failed: '--bad', off: '--bad', offline: '--bad' };
function stat(l) {
  const k = l.st.k, ring = ['range', 'away', 'held', 'pick', 'failed', 'off', 'offline'].includes(k);
  return `<span class="st" style="color:var(${COLOR[k]})">${k === 'ok' ? '<i class="dot"></i>' : ring ? '<i class="dot" style="background:none;border:2px solid currentColor"></i>' : '<i class="spin"></i>'}${esc(l.st.label)}</span>`;
}
const fader = (key, cls, label, bg) => `<div class="fader ${cls}" data-f="${key}" data-p="${key}" tabindex="0" role="slider" aria-label="${label}"${bg ? ` data-bg="${bg}"` : ''}></div>`;
// Battery: glyph filled to the level. 20% or less is Low (red, with the word); "–" when the light doesn't report it.
const batG = (p) => `<svg aria-hidden="true" width="24" height="14" viewBox="0 0 24 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="1" y="1" width="19" height="12" rx="3"/><path d="M22.5 5v4" stroke-linecap="round"/>${p == null ? '' : `<rect x="3.5" y="3.5" width="${Math.max(1.5, (14 * p) / 100).toFixed(1)}" height="7" rx="1.2" fill="currentColor" stroke="none"/>`}</svg>`;
const isLow = (l) => l.bat != null && l.bat <= 20;
function bat(l, word = true) {
  if (l.pw === 'mains') return `<span class="bat na" aria-label="Mains power">${I.plug}USB-C</span>`;
  if (l.bat == null) return `<span class="bat na" aria-label="Battery not reported">${batG(null)}–</span>`;
  const c = isLow(l) ? ' low' : l.bat <= 35 ? ' mid' : '';
  return `<span class="bat${c}" aria-label="Battery ${l.bat}%">${batG(l.bat)}${l.bat}%${c === ' low' && word ? ' Low' : ''}</span>`;
}
// Every light's battery at a glance, lowest first; mains-powered last.
function strip() {
  const s = [...LS].sort((a, b) => (a.pw === 'mains') - (b.pw === 'mains') || (a.bat ?? 999) - (b.bat ?? 999));
  return `<div class="bstrip glass" role="list" aria-label="Battery levels, lowest first">${s.map((l) => {
    const v = l.pw === 'mains' ? `<span class="bat na" aria-label="Mains power">${I.plug}</span>` : l.bat == null ? '<span class="bat na" aria-label="Battery not reported">–</span>' : bat(l);
    return `<button class="bchip${isLow(l) ? ' low' : ''}" role="listitem" data-act="open" data-arg="${l.id}" aria-label="${esc(l.name)}"><span class="role" style="background:${l.tag}">${esc(l.role)}</span>${v}</button>`;
  }).join('')}</div>`;
}
// The tile takes the light's live colour (white warmth or colour hue); off or unreachable, a faint tag tint.
const tintOf = (l) => (l.st.k === 'ok' && l.on ? css(rgbOf(l), 0.32) : hexA(l.tag, 0.14));
// The swatch on a tile is also the Identify button: tap it and that light flashes (and the swatch with it).
const orbBtn = (l, on) => (l.st.k === 'ok' ? `<button class="orbb" data-act="flashOne" data-arg="${l.id}" aria-label="Flash ${esc(l.name)} to find it">${orbOf(l, on)}</button>` : orbOf(l, on));
const orbOf = (l, on) => `<span class="orb${on ? '' : ' dim'}${l.flashing ? ' flash' : ''}" style="background:${css(rgbOf(l))}${on ? ';box-shadow:0 0 14px ' + css(rgbOf(l), 0.75) : ''}"></span>`;
const togL = (l, live, on) => (live ? tog('toggle', l.id, on, l.name + ' on or off') : tog('toggle', l.id, false, l.name + ' on or off').replace('<button', '<button disabled'));
function tile(l, sel) {
  const live = l.st.k === 'ok', on = live && l.on, k = 'b_' + l.id;
  const top = `<div class="top">${orbBtn(l, on)}<span class="role" style="background:${l.tag}">${esc(l.role)}</span><span style="flex:1"></span>${togL(l, live, on)}</div>`
    + `<div class="row" style="align-items:flex-start;gap:var(--space-6)"><button class="nm" data-act="open" data-arg="${l.id}" aria-label="Open ${esc(l.name)}">${esc(l.name)}</button>${live ? `<b class="num pc" data-t="${k}"></b>` : ''}</div>`;
  const bot = live
    ? `<div class="meta">${bat(l)}<span class="rd">${modeText(l)}${l.ext ? ' · ext' : ''}</span></div>${fader(k, 'fill', 'Brightness of ' + esc(l.name))}`
    : `<div class="meta">${stat(l)}</div>${l.st.fix ? `<button class="fix${l.st.quiet ? ' q' : ''}" data-act="fix" data-arg="${l.id}">${esc(l.st.fix)}</button>` : ''}`;
  return `<div class="card glass${sel ? ' sel' : ''}" style="--tintc:${tintOf(l)};--tagb:${hexA(l.tag, 0.75)}">${top}${bot}</div>`;
}
function lrow(l, sel) {
  const live = l.st.k === 'ok', on = live && l.on, k = 'b_' + l.id;
  const ln2 = `<span class="role" style="background:${l.tag}">${esc(l.role)}</span>` + (live ? `<b data-t="${k}"></b>${modeText(l)}` : stat(l));
  return `<div class="lrow glass${sel ? ' sel' : ''}" style="--tintc:${tintOf(l)};--tagb:${hexA(l.tag, 0.75)}">${orbBtn(l, on)}<button class="mid" data-act="open" data-arg="${l.id}" aria-label="Open ${esc(l.name)}"><span class="nm">${esc(l.name)}</span><span class="ln2">${ln2}</span></button>`
    + (live ? bat(l) + togL(l, live, on) : l.st.fix ? `<button class="fix${l.st.quiet ? ' q' : ''}" data-act="fix" data-arg="${l.id}">${esc(l.st.fix)}</button>` : '') + '</div>';
}
function chips() {
  const sc = svc.scenes();
  if (S.naming) return '<div class="row" style="flex:none;height:var(--size-control)"><input class="field" id="sn" maxlength="18" placeholder="Scene name" aria-label="Scene name" enterkeyhint="done" style="flex:1;height:var(--size-control);font-size:17px"><button class="pri" style="min-height:var(--size-control)" data-act="sceneSave">Save</button><button class="sec" style="min-height:var(--size-control)" data-act="sceneCancel">Cancel</button></div>';
  if (S.edit != null && sc[S.edit]) return `<section class="panel glass" style="flex:none"><div class="row"><input class="field" id="se" maxlength="18" aria-label="Scene name" value="${esc(sc[S.edit].name)}" style="flex:1;height:var(--size-control);font-size:17px"><button class="sec" style="min-height:var(--size-control)" data-act="sceneDone">Done</button></div>`
    + '<div class="grid" style="grid-template-columns:repeat(3,1fr)"><button class="sec" style="min-height:var(--size-control);font-size:15px;padding:0 var(--space-6)" data-act="sceneRename">Rename</button><button class="sec" style="min-height:var(--size-control);font-size:15px;padding:0 var(--space-6)" data-act="sceneUpdate">Update</button><button class="dng" style="min-height:var(--size-control);font-size:15px" data-act="sceneDelete">Delete</button></div></section>';
  return `<div class="chips" aria-label="Scenes"><button class="chip add" data-act="sceneStart">${I.plus}Save scene</button>${sc.map((s, i) => { const live = s.name === svc.live; return `<button class="chip glass${live ? ' live' : ''}" data-scene="${i}" data-act="${live ? 'sceneOpen' : 'sceneGo'}" data-arg="${i}" aria-pressed="${live}">${live ? '<i class="dot"></i>' : ''}${esc(s.name)}</button>`; }).join('')}</div>`;
}
function banners() {
  let h = '';
  const n = svc.notice;
  if (n) h += `<div class="ban" role="status"><p>${esc(n.msg)}</p>${n.action ? `<button data-act="noticeAct">${esc(n.action.label)}</button>` : ''}<button data-act="noticeX" aria-label="Dismiss" style="background:none;color:inherit;padding:0 var(--space-6)">✕</button></div>`;
  const help = svc.switchHelp;
  if (help) h += ban(esc(help.text), esc(help.btn), 'helpAct');
  svc.banners().forEach((b, i) => { h += ban(esc(b.text), esc(b.btn), 'bannerAct', i); });
  return h;
}
function empty() {
  const hubMode = svc.ctrl === 'hub';
  return `<section class="panel glass" style="flex:1;justify-content:center;align-items:center;text-align:center;gap:var(--space-14);padding:var(--space-24)"><div style="font-size:24px;font-weight:700">No lights yet</div>`
    + `<p style="font-size:16px;line-height:22px;color:var(--text-muted)">${hubMode ? (svc.hub().present ? 'Switch your lights on, then let the hub look for them.' : 'Join the hub’s StudioLights Wi-Fi (abcd1234), then open 192.168.4.1.') : 'Switch a light on, then add it. Or try every screen with pretend lights.'}</p>`
    + `<button class="pri" style="align-self:stretch" data-act="${hubMode && svc.hub().present ? 'look' : 'addOpen'}">${hubMode && svc.hub().present ? 'Look for lights' : 'Add light'}</button><button class="sec" style="align-self:stretch" data-act="demo">Try the demo</button></section>`;
}
// One light in Reorder mode: who it is, and buttons to move it.
function mrow(l, i) {
  const n = LS.length;
  return `<div class="lrow glass" style="--tintc:${tintOf(l)};--tagb:${hexA(l.tag, 0.75)}">${orbOf(l, l.st.k === 'ok' && l.on)}<div class="mid"><span class="nm">${esc(l.name)}</span><span class="ln2"><span class="role" style="background:${l.tag}">${esc(l.role)}</span>${i + 1} of ${n}</span></div>`
    + `<button class="ctl mv" data-act="move" data-arg="${l.id}|-1" aria-label="Move ${esc(l.name)} up"${i === 0 ? ' disabled' : ''}>${I.up}</button><button class="ctl mv" data-act="move" data-arg="${l.id}|1" aria-label="Move ${esc(l.name)} down"${i === n - 1 ? ' disabled' : ''}>${I.down}</button></div>`;
}
// Edit mode, scenes: rename or delete each one, in place.
function sceneEdit() {
  const sc = svc.scenes();
  if (!sc.length) return '';
  return '<h2 class="lbl" style="padding:var(--space-6) var(--space-4) 0">Scenes</h2><div class="llist">' + sc.map((x, i) => {
    if (S.ren === i) return `<div class="lrow glass scrow"><input class="field" id="sr" maxlength="18" aria-label="Scene name" value="${esc(x.name)}" enterkeyhint="done" style="flex:1;min-width:0;height:var(--size-touch-min);font-size:17px"><button class="pri sm" data-act="scRenSave">Save</button></div>`;
    if (S.del === i) return `<div class="lrow glass scrow"><span class="nm" style="flex:1">Delete ${esc(x.name)}?</span><button class="sec sm" data-act="scKeep">Keep</button><button class="dng solid sm" data-act="scDelYes">Delete</button></div>`;
    return `<div class="lrow glass scrow"><span class="nm" style="flex:1">${esc(x.name)}</span><button class="sec sm" data-act="scRen" data-arg="${i}">Rename</button><button class="dng sm" data-act="scDel" data-arg="${i}">Delete</button></div>`;
  }).join('') + '</div>';
}
function vList(selId) {
  if (!LS.length) return banners() + empty();
  const grid = S.view !== 'list';
  const vseg = `<nav class="seg glass vseg" aria-label="Show lights as"><button class="${grid ? 'on' : ''}" data-act="view" data-arg="grid" aria-label="Grid" aria-pressed="${grid}">${I.scenes}</button><button class="${grid ? '' : 'on'}" data-act="view" data-arg="list" aria-label="List" aria-pressed="${!grid}">${I.list}</button></nav>`;
  const plain = !S.naming && S.edit == null;
  return banners() + '<div class="scroll bleed page lpage">' + strip()
    + `<section class="mrow glass"><button class="tx" data-act="openMaster" aria-label="All lights: colour and white for every light"><span class="lbl">Master</span><b>All<span class="mchip" data-bg="mswatch"></span>${I.chev}</b></button>`
    + `<div class="fader fill" data-f="master" data-p="master" tabindex="0" role="slider" aria-label="Master brightness"></div><span class="num" data-t="master"></span>${tog('toggleAll', '', svc.anyOn(), 'All lights on or off')}</section>`
    + (S.reorder ? `<div class="row scn"><span class="lbl" style="flex:1">Light order</span><button class="pri" style="min-height:var(--size-control)" data-act="reorder">Done</button></div>`
      + `<div class="llist">${LS.map((l, i) => mrow(l, i)).join('')}</div>` + sceneEdit() + '</div>'
      : chips() + `<div class="row tools"><span class="lbl" style="flex:1">${LS.length} light${LS.length === 1 ? '' : 's'}</span><button class="sec ed" data-act="reorder" aria-label="Edit light order and scenes">Edit</button>${vseg}</div>`)
    + (S.reorder ? '' : grid ? `<div class="lgrid">${LS.map((l) => tile(l, l.id === selId)).join('')}</div>` : `<div class="llist">${LS.map((l) => lrow(l, l.id === selId)).join('')}</div>`)
    + (S.reorder ? '' : '</div>');
}
const subLine = () => `${okCount()} of ${LS.length} connected${svc.demo ? ' · demo' : ''}`;
function vLights() {
  return `<header class="hdr"><div class="tt"><h1>Lights</h1><span class="sub">${subLine()}</span></div>${ctrlSeg()}`
    + `<button class="ib glass" data-act="addOpen" aria-label="Add light">${I.plus}</button></header>${vList(null)}`;
}
function vLight(withBack) {
  const l = cur();
  if (!l) return '';
  const k = l.st.k, ok = k === 'ok';
  const sub = (l.model ? `${esc(l.model)} · ${esc(l.brand)}` : esc(l.brand)) + (l.ext ? ' · via range extender' : '');
  let h = `<header class="hdr">${withBack ? `<button class="ib glass" data-act="nav" data-arg="lights" aria-label="Back to lights">${I.back}</button>` : ''}`
    + (withBack ? '' : `<span class="orb" data-bg="swatch" style="width:var(--size-control);height:var(--size-control);border-radius:var(--radius-lg);border-color:${l.tag};border-width:3px"></span>`)
    + `<div class="tt"><h1 class="wrap2" style="font-size:24px">${esc(l.name)}</h1><span class="row sub" style="align-items:center;gap:var(--space-6);white-space:nowrap"><span class="role" style="background:${l.tag}">${esc(l.role)}</span><span style="min-width:0;overflow:hidden;text-overflow:ellipsis">${sub}</span></span></div>`
    + `<button class="ib glass" data-act="nav" data-arg="lightset" aria-label="Light settings">${I.gear}</button>`
    + (ok ? tog('toggle', l.id, l.on, l.name + ' on or off', !withBack) : '') + '</header>';
  if (!ok && k !== 'held') {
    return h + (withBack ? '' : banners()) + `<section class="panel glass" style="flex:1;justify-content:center;align-items:center;text-align:center;gap:var(--space-16);padding:var(--space-24)"><div style="font-size:26px;font-weight:700">${esc(l.st.label)}</div><p style="font-size:17px;line-height:24px;color:var(--text-muted)">${esc(l.st.why || '')}</p>`
      + (l.st.progress != null ? `<div style="align-self:stretch;height:8px;border-radius:var(--radius-pill);background:var(--track);overflow:hidden"><i style="display:block;height:100%;width:${Math.round(l.st.progress * 100)}%;background:var(--accent)"></i></div>` : '')
      + (l.st.fix ? `<button class="pri" style="align-self:stretch" data-act="fix" data-arg="${l.id}">${esc(l.st.fix)}</button>` : '') + '</section>';
  }
  h += '<div class="scroll bleed" style="gap:inherit">';
  if (k === 'held') h += ban('Hub is holding this light – turn the hub off to control it directly', 'Use hub', 'ctrl', 'hub') + '<div class="col" style="flex:1 0 auto;opacity:.35;pointer-events:none" aria-hidden="true">';
  h += controls(l, `<span class="glass" style="height:54px;padding:0 var(--space-14);border-radius:var(--radius-xl);display:flex;flex-direction:column;justify-content:center;gap:var(--space-2)"><span class="lbl" style="font-size:11px">Control</span><b style="font-size:15px">${l.via === 'hub' ? 'Via hub' : 'Direct'}</b></span>`);
  return h + (k === 'held' ? '</div>' : '') + '</div>';
}
// The White / Colour controls, shared by one light and by All lights.
function controls(l, extra = '', bk = 'bri') {
  let h = `<div class="row" style="flex:none;align-items:center"><nav class="seg glass" style="flex:1" aria-label="Mode"><button class="${l.mode === 'white' ? 'on' : ''}" data-act="mode" data-arg="white">White</button><button class="${l.mode === 'colour' ? 'on' : ''}" data-act="mode" data-arg="colour"${l.rgb ? '' : ' disabled style="opacity:.4" aria-label="Colour (this light is white only)"'}>Colour</button></nav>${extra}</div>`;
  if (l.mode === 'white') {
    h += `<section class="panel glass fit" style="flex:1.5 0 auto"><div class="ph"><h2 class="lbl">Brightness</h2><span class="num bign" data-t="${bk}"></span></div>`
      + `<div class="row fr l">${fader(bk, 'fill', 'Brightness')}</div>`
      + `<div class="grid" style="grid-template-columns:repeat(4,1fr)">${[-10, -1, 1, 10].map((d) => `<button class="ctl stepb" data-act="step" data-arg="${d}">${d > 0 ? '+' : '−'}${Math.abs(d)}</button>`).join('')}</div></section>`
      + '<section class="panel glass fit" style="flex:1.3 0 auto"><div class="ph"><h2 class="lbl">Colour temperature</h2><span class="num" data-t="cct"></span></div>'
      + `<div class="row fr">${fader('cct', 'grad', 'Colour temperature')}</div>`
      + `<div class="grid" style="grid-template-columns:repeat(5,1fr);gap:var(--space-6)">${[2700, 3200, 4300, 5600, 6500].map((kv) => { const off = kv < l.cctMin || kv > l.cctMax; return `<button class="ctl preb${l.cct === kv ? ' on' : ''}"${off ? ' style="opacity:.35" disabled' : ''} data-act="preset" data-arg="${kv}">${kv}</button>`; }).join('')}</div></section>`;
    if (l.gm) h += '<section class="panel glass fit" style="flex:.9 0 auto"><div class="ph"><h2 class="lbl">Tint · green / magenta</h2><span class="num" data-t="tint"></span></div>'
      + `<div class="row fr"><button class="ctl" style="width:60px" data-act="tintStep" data-arg="-1" aria-label="More green">G</button>${fader('tint', 'grad tint', 'Green magenta tint')}<button class="ctl" style="width:60px" data-act="tintStep" data-arg="1" aria-label="More magenta">M</button></div></section>`;
  } else {
    h += '<section class="panel glass fit" style="flex:1.1 0 auto"><div class="ph" style="align-items:center"><h2 class="lbl">Hue</h2><span class="row" style="align-items:center;gap:var(--space-10)"><span data-bg="swatch" style="width:64px;height:32px;border-radius:var(--radius-sm);border:2px solid var(--line-strong)"></span><span class="num" data-t="hue"></span></span></div>'
      + `<div class="row fr l">${fader('hue', 'grad', 'Hue')}</div></section>`
      + `<section class="panel glass fit" style="flex:1.7 0 auto"><div class="ph"><h2 class="lbl">Saturation</h2><span class="num" data-t="sat"></span></div><div class="row fr">${fader('sat', 'grad', 'Saturation', 'satgrad')}</div>`
      + `<div class="ph"><h2 class="lbl">Brightness</h2><span class="num" data-t="${bk}"></span></div><div class="row fr">${fader(bk, 'fill', 'Brightness')}</div></section>`
      + '<section class="panel glass fit" style="flex:1.3 0 auto"><h2 class="lbl">Presets</h2><div class="grid" style="flex:1;grid-template-columns:repeat(3,1fr);grid-auto-rows:1fr">'
      + [['Red', 0], ['Amber', 35], ['Green', 120], ['Cyan', 180], ['Blue', 215], ['Magenta', 300]].map((p) => { const on = l.hue === p[1] && l.sat === 100; return `<button class="ctl" style="min-height:var(--size-control);font-size:14px;display:flex;align-items:center;gap:var(--space-6);padding:0 8px${on ? ';border:2px solid var(--selected)' : ''}" data-act="cpreset" data-arg="${p[1]}"><i style="width:26px;height:26px;flex:none;border-radius:var(--radius-sm);border:1px solid var(--line-strong);background:hsl(${p[1]},100%,50%)"></i>${p[0]}</button>`; }).join('') + '</div></section>';
  }
  return h;
}
// All lights: one White / Colour setting sent to every connected light at once.
function vMaster(withBack) {
  const m = M();
  const h = `<header class="hdr">${withBack ? `<button class="ib glass" data-act="nav" data-arg="lights" aria-label="Back to lights">${I.back}</button>` : `<span class="orb" data-bg="swatch" style="width:var(--size-control);height:var(--size-control);border-radius:var(--radius-lg);border-width:3px"></span>`}`
    + `<div class="tt"><h1 style="font-size:24px">All lights</h1><span class="sub">${okCount()} connected light${okCount() === 1 ? ' follows' : 's follow'} this</span></div>`
    + `${tog('toggleAll', '', svc.anyOn(), 'All lights on or off', !withBack)}</header>`;
  const note = m.mode === 'colour' && !m.rgbAll ? '<p class="sub" style="flex:none;padding:0 var(--space-4)">White-only lights keep their white setting.</p>' : '';
  return h + '<div class="scroll bleed" style="gap:inherit">' + controls(m, '', 'master') + note + '</div>';
}
// Groups, like the scene chips: tap one to switch to it, tap it again to rename, move or delete it.
function groupChips(g) {
  if (S.gedit && g.list.some((x) => x.id === S.gedit)) {
    const i = g.list.findIndex((x) => x.id === S.gedit), x = g.list[i];
    if (S.gdel) return `<section class="panel glass" style="flex:none"><p style="font-size:17px;line-height:22px;font-weight:700">Delete ${esc(x.name)}? The lights stay as they are.</p><div class="grid" style="grid-template-columns:1fr 1fr;gap:var(--space-10)"><button class="sec" data-act="gKeep">Keep</button><button class="dng solid" data-act="gDelYes">Delete</button></div></section>`;
    return `<section class="panel glass" style="flex:none"><div class="row"><input class="field" id="gn" maxlength="18" aria-label="Group name" value="${esc(x.name)}" enterkeyhint="done" style="flex:1;min-width:0;height:var(--size-control);font-size:17px"><button class="pri" style="min-height:var(--size-control)" data-act="gDone">Done</button></div>`
      + `<div class="grid" style="grid-template-columns:1fr 1fr 2fr"><button class="ctl" style="min-height:var(--size-control);display:flex;align-items:center;justify-content:center" data-act="gMove" data-arg="-1" aria-label="Move ${esc(x.name)} left"${i ? '' : ' disabled'}>${I.left}</button><button class="ctl" style="min-height:var(--size-control);display:flex;align-items:center;justify-content:center" data-act="gMove" data-arg="1" aria-label="Move ${esc(x.name)} right"${i < g.list.length - 1 ? '' : ' disabled'}>${I.right}</button><button class="dng" style="min-height:var(--size-control);font-size:15px" data-act="gDel">Delete</button></div></section>`;
  }
  return `<div class="chips" aria-label="Groups"><button class="chip add" data-act="gNew">${I.plus}New group</button>${g.list.map((x) => { const on = x.id === g.active; return `<button class="chip glass${on ? ' live' : ''}" data-act="${on ? 'gEdit' : 'gPick'}" data-arg="${esc(x.id)}" aria-pressed="${on}"${on ? ` aria-label="${esc(x.name)}, tap to rename, move or delete"` : ''}>${on ? '<i class="dot"></i>' : ''}${esc(x.name)}</button>`; }).join('')}</div>`;
}
function vGroup() {
  const g = svc.groups, gl = GL(), m = G(), d = svc.dial, n = gl.length, open = S.gpick || !n;
  let h = `<header class="hdr"><div class="tt"><h1>Group</h1><span class="sub">${d ? (d.on ? 'Dimmer connected' : 'Dimmer not connected') : 'One set of controls'}</span></div>${n ? tog('gToggle', '', m.on, 'Group on or off', true) : ''}</header>` + banners();
  if (!LS.length) return h + empty();
  if (!g.ready) return h + '<section class="panel glass" style="flex:none"><p style="font-size:17px;line-height:24px">Groups show here once the hub answers.</p></section>';
  h += '<div class="scroll bleed page lpage">' + groupChips(g)
    + `<section class="panel glass" style="flex:none"><div class="ph" style="align-items:center"><h2 class="lbl">Lights · ${n} of ${LS.length}</h2>${n ? `<button class="sec ed" data-act="gChange" aria-expanded="${open}">${open ? 'Done' : 'Change'}</button>` : ''}</div>`
    + (open ? `${n ? '' : '<p class="sub">Tap the lights to control together.</p>'}<div class="fxl">${LS.map((l) => `<button class="fxlc${l.grp ? ' on' : ''}" data-act="gLight" data-arg="${esc(l.id)}" aria-pressed="${l.grp}"><span class="role" style="background:${l.tag}">${esc(l.role)}</span>${esc(l.name)}</button>`).join('')}</div>`
      : `<div class="gls" role="list">${gl.map((l) => `<span class="bchip" role="listitem" aria-label="${esc(l.name)}"><span class="role" style="background:${l.tag}">${esc(l.role)}</span>${l.st.k === 'ok' ? `<b class="num" data-t="b_${l.id}"></b>` : stat(l)}</span>`).join('')}</div>`)
    + (n ? `<div class="row" style="flex:none;min-height:var(--size-touch-min);align-items:center;justify-content:space-between;gap:var(--space-12)"><span class="tx"><b style="font-size:16px;line-height:20px">Match all</b><span class="sub">${g.group.match ? 'Every light has the same brightness' : 'Lights keep their balance'}</span></span>${tog('gMatch', '', !!g.group.match, 'Match all: the same brightness for every light in the group')}</div>` : '') + '</section>';
  if (n) h += controls(m, '', 'grp') + (m.mode === 'colour' && !m.rgbAll ? '<p class="sub" style="flex:none;padding:0 var(--space-4)">White-only lights keep their white setting.</p>' : '');
  return h + '</div>';
}
function vLightSet() {
  const l = cur(); if (!l) return '';
  const k = l.st.k, f = svc.finding;
  return `<header class="hdr"><button class="ib glass" data-act="nav" data-arg="light" aria-label="Back to light">${I.back}</button><div class="tt"><h1 style="font-size:24px">Light settings</h1><span class="sub">${esc(l.name)}${l.model ? ' · ' + esc(l.model) : ''} · ${esc(l.brand)}</span></div></header><div class="scroll bleed" style="gap:var(--space-12)">`
    + `<section class="panel glass" style="flex:none"><label class="lbl" for="nm">Name</label><div class="row"><input class="field" id="nm" maxlength="20" value="${esc(l.name)}" enterkeyhint="done" style="flex:1"><button class="pri" data-act="saveName">${S.nameSaved ? 'Saved' : 'Save'}</button></div></section>`
    + `<section class="panel glass" style="flex:none"><h2 class="lbl">Role</h2><div class="grid" style="grid-template-columns:repeat(6,1fr);gap:var(--space-6)">${ROLES.map((r) => `<button class="pick${l.role === r ? ' on' : ''}" data-act="role" data-arg="${r}" aria-pressed="${l.role === r}">${r}</button>`).join('')}</div></section>`
    + `<section class="panel glass" style="flex:none"><h2 class="lbl">Tag colour</h2><div class="grid" style="grid-template-columns:repeat(8,1fr);gap:var(--space-6)">${TAGS.map((t) => `<button class="pick${l.tag === t[0] ? ' on' : ''}" style="background:${t[0]}" data-act="tag" data-arg="${t[0]}" aria-label="${t[1]}" aria-pressed="${l.tag === t[0]}"></button>`).join('')}</div></section>`
    + `<button class="sec" style="display:flex;align-items:center;justify-content:center;gap:var(--space-12)" data-act="identify"${k === 'ok' ? '' : ' disabled'}><span class="orb${S.flash ? ' flash' : ''}" style="width:28px;height:28px;border-radius:var(--radius-sm);background:${css(rgbOf(l))}"></span>${S.flash ? 'Flashing…' : 'Flash this light to find it'}</button>`
    + `<section class="panel glass" style="flex:1 0 auto;padding:var(--space-6) var(--space-16);gap:0"><div class="kv"><span>Status</span><b style="color:var(${COLOR[k]})">${esc(l.st.label)}</b></div><div class="kv"><span>Signal</span><b>${l.sig != null ? sigBars(l.sig, 16) : k === 'ok' ? '<span style="font-size:14px;color:var(--text-muted)">Not reported</span>' : '–'}</b></div><div class="kv"><span>Control</span><b>${l.via === 'hub' ? 'Via hub' : 'Direct'}</b></div><div class="kv"><span>Scenes</span><b>Used in ${l.scenes}</b></div></section>`
    + (l.neewer ? `<section class="panel glass" style="flex:none;gap:var(--space-10)">${f ? `<p style="font-size:17px;line-height:22px;font-weight:700">${esc(f.msg)}</p>${f.ask ? '<div class="grid" style="grid-template-columns:1fr 1fr;gap:var(--space-10)"><button class="sec" data-act="findNo">No</button><button class="pri" data-act="findYes">Yes, it blinked</button></div>' : ''}` : `<button class="sec" data-act="find"${k === 'ok' ? '' : ' disabled'}>Light doesn’t respond? Find its protocol</button>`}</section>` : '')
    + `<section class="panel glass" style="flex:none;gap:var(--space-12)">${S.confirm
      ? `<p style="font-size:17px;line-height:22px;font-weight:700">Forget ${esc(l.name)}? It comes out of every scene.</p><div class="grid" style="grid-template-columns:1fr 1fr;gap:var(--space-10)"><button class="sec" data-act="keepLight">Keep</button><button class="dng solid" data-act="forget">Forget</button></div>`
      : '<button class="dng" data-act="askForget">Forget light</button>'}</section></div>`;
}
const MODES = [['dark', 'Dark glass', 'Dim studio'], ['black', 'Black', 'Lowest glow'], ['light', 'Light glass', 'Bright room'], ['day', 'Daylight', 'Outdoors']];
const MINI = { dark: ['#15131c', 'rgba(255,255,255,.2)'], black: ['#000', 'rgba(255,255,255,.16)'], light: ['#dfe3ee', 'rgba(255,255,255,.85)'], day: ['#fff', '#dfe2e8'] };
function vDisplay() {
  return '<header class="hdr"><div class="tt"><h1>Display</h1><span class="sub">Pick a mode for the room you’re in</span></div></header><div class="scroll bleed page">'
    + '<section class="panel glass" style="flex:1;gap:var(--space-12)"><h2 class="lbl">Appearance</h2><div class="grid" style="flex:1;grid-template-columns:1fr 1fr;grid-auto-rows:1fr;gap:var(--space-10)">'
    + MODES.map((m) => { const on = S.theme === m[0], k = MINI[m[0]]; return `<button class="mode${on ? ' on' : ''}" data-act="theme" data-arg="${m[0]}" aria-pressed="${on}"><span class="mini" style="background:${k[0]}"><i style="background:${k[1]};border:1px solid var(--line-strong)"></i><i style="background:${k[1]};border:1px solid var(--line-strong)"></i><i style="background:var(--accent);flex:.5"></i></span>`
      + `<span class="row" style="align-items:center;justify-content:space-between"><span class="tx"><b style="font-size:16px;line-height:20px">${m[1]}</b><span class="sub">${m[2]}</span></span><i style="width:22px;height:22px;border-radius:var(--radius-pill);border:2px solid ${on ? 'var(--selected)' : 'var(--line-strong)'};background:${on ? 'var(--selected)' : 'none'}"></i></span></button>`; }).join('')
    + `</div><div class="row" style="flex:none;min-height:var(--size-fader);align-items:center;justify-content:space-between;gap:var(--space-12)"><span style="font-size:16px;font-weight:600">Switch with iPhone light / dark</span>${tog('follow', '', S.follow, 'Switch with iPhone light or dark')}</div>`
    + `<div class="row" style="flex:none;align-items:center;justify-content:space-between;gap:var(--space-12)"><span class="sub">Build ${esc(BUILD)}</span>${svc.demo ? '<button class="sec" style="min-height:var(--size-touch-min);font-size:15px" data-act="demoOff">Leave demo</button>' : '<button class="sec" style="min-height:var(--size-touch-min);font-size:15px" data-act="demo">Try the demo</button>'}</div></section></div>`;
}
function netRow(n, saved, hb) {
  const here = n === hb.wifi, info = svc.netInfo(n);
  return `<button class="net${here || S.pick === n ? ' on' : ''}" data-act="${saved ? 'netJoinSaved' : 'netPick'}" data-arg="${esc(n)}"><span>${esc(n)}</span>${here ? '<b style="font-size:13px;color:var(--ok)">Hub is here</b>' : hb.joining === n ? '<i class="spin"></i>' : ''}${info.lock ? I.lock : ''}${sigBars(rssiBars(info.rssi) || 1, 18)}</button>`;
}
// The dimmer's own page, opened from the Hub page. Which lights it controls is the Group page's choice.
const dimState = (d) => `<b style="font-size:14px;color:var(${d.on ? '--ok' : '--text-muted'})">${d.on ? 'Connected' : 'Not connected'}</b>`;
function dimmerRow() {
  const d = svc.dial;
  if (!d) return '';
  const g = svc.groups.group, n = GL().length;
  return `<button class="choice" style="flex:none" data-act="nav" data-arg="dimmer"><span class="ic">${I.dial}</span><span class="tx" style="flex:1"><b style="white-space:normal">Dimmer settings</b><span class="sub" style="font-size:14px;overflow-wrap:anywhere">${g && n ? `Controls ${esc(g.name)}` : 'No lights chosen'}</span></span>${dimState(d)}${I.chev}</button>`;
}
function vDimmer() {
  const d = svc.dial, g = svc.groups.group, n = GL().length;
  const h = `<header class="hdr"><button class="ib glass" data-act="nav" data-arg="hub" aria-label="Back to Hub">${I.back}</button><div class="tt"><h1 style="font-size:24px">Dimmer</h1><span class="sub">${!d ? 'Waiting for the hub' : d.on ? 'Connected' : 'Not connected'}</span></div></header>` + banners();
  if (!d) return h;
  const row = (t, sub, c) => `<div class="row" style="flex:none;min-height:var(--size-touch-min);align-items:center;justify-content:space-between;gap:var(--space-12)"><span class="tx" style="flex:1"><b style="font-size:16px;line-height:20px;white-space:normal;overflow-wrap:anywhere">${t}</b><span class="sub">${sub}</span></span>${c}</div>`;
  const pick = (act, arg, on, t, st = '') => `<button class="ctl preb${on ? ' on' : ''}"${st} data-act="${act}" data-arg="${arg}" aria-pressed="${on}">${t}</button>`;
  return h + '<div class="scroll bleed page">'
    + `<section class="panel glass" style="flex:none">${row(g && n ? `Controls ${esc(g.name)}` : 'No lights chosen', g && n ? `${n} light${n === 1 ? '' : 's'}` : 'Choose them on the Group page', `<button class="sec ed" data-act="nav" data-arg="group">${g && n ? 'Change' : 'Choose'}</button>`)}</section>`
    + `<section class="panel glass" style="flex:none"><h2 class="lbl">Turning clockwise</h2><div class="grid" style="flex:none;grid-template-columns:1fr 1fr;gap:var(--space-6)">${pick('dialRev', '0', !d.rev, 'Brighter')}${pick('dialRev', '1', d.rev, 'Dimmer')}</div></section>`
    + `<section class="panel glass" style="flex:none"><h2 class="lbl">Each click changes brightness by</h2><div class="grid" style="flex:none;grid-template-columns:repeat(5,1fr);gap:var(--space-6)">${[1, 2, 5, 10, 20].map((v) => pick('dialStep', v, (d.step || 1) === v, v + '%')).join('')}</div>`
    + row('Never turn down to 0', d.floor ? `Stops at ${d.step || 1}%, lights stay on` : 'Goes to 0%, lights go out', tog('dialFloor', '', !!d.floor, 'Turning the dimmer down stops at its lowest step instead of 0')) + '</section>'
    + `<section class="panel glass" style="flex:none">${row('Press to switch', d.lock ? 'Pressing the knob does nothing' : 'Pressing the knob turns the lights off and on', tog('dialPress', '', !d.lock, 'Pressing the dimmer switches its lights on and off'))}</section></div>`;
}
function vHub(noSeg) {
  const hb = svc.hub();
  let h = `<header class="hdr"><div class="tt"><h1>Hub</h1><span class="sub">ESP32 Hub${hb.version && hb.version !== 'demo' ? ' · ' + esc(hb.version) : ''}</span></div>${noSeg ? '' : ctrlSeg()}</header>`;
  if (!hb.present) {
    return h + banners() + `<section class="panel glass" style="flex:1;justify-content:center;gap:var(--space-14);padding:var(--space-20)"><div style="font-size:21px;font-weight:700">No hub here</div>`
      + '<p style="font-size:16px;line-height:23px;color:var(--text-muted)">The hub runs its own app. On your iPhone, open Settings > Wi-Fi and join <b>StudioLights</b> (password abcd1234), then open <b>192.168.4.1</b> in Safari. Pick your Wi-Fi there and the hub joins it; after that it’s at <b>studiolights.local</b> on that Wi-Fi.</p>'
      + '<p style="font-size:16px;line-height:23px;color:var(--text-muted)">Bluefy can’t talk to the hub (iPhone blocks it), so Direct is what runs here.</p></section>';
  }
  const others = hb.found ? hb.found.filter((n) => !hb.nets.includes(n)) : null;
  h += banners() + '<div class="scroll bleed page">'
    + `<section class="panel glass" style="flex:none;padding:var(--space-6) var(--space-16);gap:0"><div class="kv" style="flex:0 0 var(--size-swatch)"><span>Network</span><b style="color:var(${hb.ok ? '--ok' : '--bad'})">${hb.ok ? esc(hb.wifi || 'Only its own StudioLights') : 'Not reachable'}</b></div><div class="kv" style="flex:0 0 var(--size-swatch)"><span>Address</span><b class="num">${esc(hb.wifi ? 'studiolights.local · ' + hb.ip : hb.ip || '192.168.4.1')}</b></div><div class="kv" style="flex:0 0 var(--size-swatch)"><span>Signal</span><b>${hb.wifi ? sigBars(rssiBars(hb.rssi) || 1, 16) : '–'}</b></div>${(hb.exts || []).map((x, k) => `<div class="kv" style="flex:0 0 var(--size-swatch)"><span>Range extender${hb.exts.length > 1 ? ' ' + (k + 1) : ''}</span><b style="color:var(--ok)">Linked · ${x.lights} light${x.lights === 1 ? '' : 's'}</b></div>`).join('')}</section>`
    + `<div class="row" style="flex:none"><button class="sec" style="flex:1;font-size:16px" data-act="look"${hb.ok ? '' : ' disabled'}>${hb.look === 'busy' ? 'Looking…' : esc(hb.look || 'Look for lights')}</button>`
    + `<button class="sec upd" style="font-size:16px" data-act="update"${hb.ok || typeof hb.upd === 'number' ? '' : ' disabled'}><i id="updbar" style="width:${typeof hb.upd === 'number' ? hb.upd : 0}%"></i><span id="updtx">${hb.upd === 'done' ? 'Hub is up to date' : hb.upd === 'restarting' ? 'Restarting…' : typeof hb.upd === 'number' ? 'Updating ' + hb.upd + '%' : 'Update hub'}</span></button></div>`
    + dimmerRow()
    + `<section class="panel glass" style="flex:1 0 auto;gap:var(--space-8)"><h2 class="lbl">Wi‑Fi networks · saved</h2><div class="col" style="flex:none;gap:var(--space-8)">${hb.nets.map((n) => netRow(n, true, hb)).join('')}${hb.nets.length ? '' : '<p class="sub">None yet. Find your Wi‑Fi below.</p>'}`;
  if (hb.joinFailed) h += `<p style="font-size:15px;font-weight:700;color:var(--bad)">Couldn’t join ${esc(hb.joinFailed)}. Check the password and try again.</p>`;
  if (others) {
    h += `<h2 class="lbl" style="margin-top:var(--space-6)">Nearby</h2>${others.length ? '' : '<p class="sub">No other networks found.</p>'}`;
    others.forEach((n) => {
      h += netRow(n, false, hb);
      if (S.pick === n) { const lock = svc.netInfo(n).lock; h += `<div class="row" style="flex:none">${lock ? `<input class="field" id="pw" type="password" autocomplete="off" placeholder="Password" aria-label="Password for ${esc(n)}" enterkeyhint="go" style="flex:1">` : ''}<button class="pri"${lock ? '' : ' style="flex:1"'} data-act="netJoin">${hb.joining === n ? 'Joining…' : 'Join'}</button></div>`; }
    });
  }
  h += `<h2 class="lbl" style="margin-top:var(--space-10)">Hub’s own Wi‑Fi</h2>`
    + (S.passEdit
      ? `<div class="row" style="flex:none"><input class="field" id="ap" maxlength="63" value="${esc(hb.appass || '')}" placeholder="Blank = no password" autocapitalize="none" autocomplete="off" spellcheck="false" style="flex:1"><button class="pri" data-act="apSave">Save</button></div>`
      : `<button class="net" data-act="apEdit"><span>StudioLights</span><b style="font-size:15px;color:var(--text-muted)">${hb.appass === '' ? 'no password' : esc(hb.appass || 'abcd1234')}</b>${I.lock}</button>`)
    + (hb.sameBrowser ? `<button class="net" data-act="copySetup"${hb.canCopy ? '' : ' disabled'}><span>Back up to GitHub app</span><b style="font-size:15px;color:var(--text-muted)">Update and open</b></button>`
      : svc.ble ? '' : `<button class="net" data-act="copySetup"${hb.canCopy ? '' : ' disabled'}><span>Use in Bluefy</span><b style="font-size:15px;color:var(--text-muted)">Copy setup</b></button>`);
  return h + `</div><button class="sec" data-act="findNets"${hb.ok ? '' : ' disabled'}>${hb.scanning ? 'Scanning…' : 'Find Wi‑Fi networks'}</button></section></div>`;
}
function sheet() {
  const ch = (b, sub, ic, arg) => `<button class="choice" data-act="addPick" data-arg="${arg}"><span class="ic">${ic}</span><span class="tx" style="flex:1"><b>${b}</b><span class="sub" style="font-size:14px">${sub}</span></span>${I.chev}</button>`;
  const viaHub = svc.ctrl === 'hub' && !svc.demo;
  return '<div class="scrim" data-act="addClose"></div><section class="sheet glass" aria-label="Add light"><div style="align-self:center;width:var(--size-touch-min);height:5px;border-radius:var(--radius-pill);background:var(--text-muted);opacity:.6"></div>'
    + '<div class="tx" style="gap:var(--space-4);padding:var(--space-6) var(--space-2) var(--space-2)"><h1 style="font-size:26px;letter-spacing:-.02em">Add light</h1><p style="font-size:15px;color:var(--text-muted)">Power the light on, then pick its type.</p></div>'
    + ch('Neewer', viaHub ? 'The hub looks for Neewer lights nearby' : 'Scan for Neewer lights nearby', I.panel, 'neewer')
    + ch('SmallRig', viaHub ? 'The hub finds and pairs it' : 'Scan for SmallRig lights nearby', I.cube, 'smallrig')
    + ch('ESP32 Hub', 'Open the hub and look for its lights', I.chip, 'hub')
    + '<button class="sec" data-act="addClose">Cancel</button></section>';
}
// Effects: pick one, pick lights, set speed / brightness / colour, Start.
function vFx() {
  const f = svc.fx, e = f.list.find((x) => x.id === f.id) || f.list[0], live = LS.filter((l) => l.st.k === 'ok');
  const n = live.filter((l) => f.has(l.key)).length, run = f.running;
  let h = `<header class="hdr"><div class="tt"><h1>Effects</h1><span class="sub">${run ? `${esc((f.list.find((x) => x.id === f.running_id) || e).name)} on ${n} light${n === 1 ? '' : 's'}` : 'Pick one, then Start'}</span></div>`
    + (run ? '<button class="tb fxgo stop" data-act="fxStop">Stop</button>' : `<button class="tb fxgo" data-act="fxStart"${n ? '' : ' disabled'}>${I.fx}Start</button>`) + '</header>';
  h += '<div class="scroll bleed" style="gap:inherit">';
  h += `<div class="grid fxg">${f.list.map((x) => { const on = x.id === f.id; return `<button class="fxc glass${on ? ' on' : ''}" data-act="fxPick" data-arg="${x.id}" aria-pressed="${on}"><b>${run && f.running_id === x.id ? '<i class="dot" style="color:var(--ok)"></i>' : ''}${esc(x.name)}</b><span>${esc(x.hint)}</span></button>`; }).join('')}</div>`;
  h += `<section class="panel glass fit" style="flex:none"><div class="ph"><h2 class="lbl">Lights</h2><span class="sub">${n} of ${live.length}</span></div>`
    + (LS.length ? `<div class="fxl">${LS.map((l) => { const ok = l.st.k === 'ok', on = ok && f.has(l.key); return `<button class="fxlc${on ? ' on' : ''}" data-act="fxLight" data-arg="${esc(l.key)}" aria-pressed="${on}"${ok ? '' : ' disabled'}><span class="role" style="background:${l.tag}">${esc(l.role)}</span>${esc(l.name)}</button>`; }).join('')}</div>` : '<p class="sub">No lights yet.</p>') + '</section>';
  h += '<section class="panel glass fit" style="flex:none">'
    + `<div class="ph"><h2 class="lbl">Speed</h2><span class="num" data-t="fxs"></span></div><div class="row fr">${fader('fxs', 'fill', 'Effect speed')}</div>`
    + `<div class="ph"><h2 class="lbl">Brightness</h2><span class="num" data-t="fxb"></span></div><div class="row fr">${fader('fxb', 'fill', 'Effect brightness')}</div>`;
  if (e.colour) {
    const c = f.opts.useColour;
    h += `<nav class="seg glass" aria-label="Effect colour"><button class="${c ? '' : 'on'}" data-act="fxCol" data-arg="0">White</button><button class="${c ? 'on' : ''}" data-act="fxCol" data-arg="1">Colour</button></nav>`
      + (c ? `<div class="ph"><h2 class="lbl">Hue</h2><span class="num" data-t="fxh"></span></div><div class="row fr">${fader('fxh', 'grad', 'Effect hue')}</div>`
           : `<div class="ph"><h2 class="lbl">Colour temperature</h2><span class="num" data-t="fxk"></span></div><div class="row fr">${fader('fxk', 'grad', 'Effect colour temperature')}</div>`);
  }
  h += '</section><p class="sub" style="flex:none;padding:0 var(--space-4)">Keep this screen on while an effect runs. Stop puts every light back how it was.</p></div>';
  return h;
}
function tabs(cls) {
  const p = ['group', 'fx', 'hub', 'display'].includes(S.page) ? S.page : S.page === 'dimmer' ? 'hub' : 'lights';
  return `<nav class="seg glass ${cls}" aria-label="Sections">${[['lights', 'Lights', I.lights], ['group', 'Group', I.group], ['fx', 'FX', I.fx], ['hub', 'Hub', I.wifi], ['display', 'Display', I.scenes]].map((t) => `<button class="${p === t[0] ? 'on' : ''}" data-act="nav" data-arg="${t[0]}">${t[2]}${t[1]}</button>`).join('')}</nav>`;
}

/* ---------- live bindings: faders and readouts follow the light without a full redraw ---------- */
let F = {}, B = {}, TILEF = () => {};
function bind() {
  const L = () => (inMaster() ? M() : onGroup() ? G() : cur() || {});
  const put = (patch) => { if (inMaster()) return setAll(patch); if (onGroup()) return setGroup(patch); const l = cur(); if (!l) return; svc.set(l.id, patch); Object.assign(l, patch); };
  F = {
    master: { min: 0, max: 100, step: 1, get: () => svc.master, set: (v) => svc.setMaster(v) },
    grp: { min: 0, max: 100, step: 1, get: () => svc.groupLevel, set: groupTo },
    bri: { min: 0, max: 100, step: 1, get: () => L().bri, set: (v) => put({ bri: v }) },
    cct: { min: L().cctMin || 2700, max: L().cctMax || 6500, step: 100, get: () => L().cct, set: (v) => put({ cct: v }) },
    tint: { min: -10, max: 10, step: 1, get: () => L().tint, set: (v) => put({ tint: v }) },
    hue: { min: 0, max: 360, step: 1, get: () => L().hue, set: (v) => put({ hue: v }) },
    sat: { min: 0, max: 100, step: 1, get: () => L().sat, set: (v) => put({ sat: v }) },
  };
  TILEF = () => { for (const x of LS) {
    F['b_' + x.id] = { min: 0, max: 100, step: 1, get: () => (get(x.id) || x).bri, set: (v) => { svc.set(x.id, { bri: v }); const y = get(x.id); if (y) y.bri = v; } };
    B['b_' + x.id] = () => { const y = get(x.id) || x; return y.st.k === 'ok' && y.on ? y.bri + '%' : 'OFF'; };
  } };
  B = {
    master: () => svc.master + '%', grp: () => svc.groupLevel + '%', bri: () => L().bri + '%', cct: () => L().cct + 'K',
    tint: () => { const t = L().tint; return t === 0 ? '0' : t < 0 ? 'G' + -t : 'M' + t; }, hue: () => L().hue + '°', sat: () => L().sat + '%',
    swatch: () => css(rgbOf(L())), satgrad: () => `linear-gradient(90deg,#fff,hsl(${L().hue},100%,50%))`,
    mswatch: () => css(rgbOf(M())),
  };
  TILEF();
  const fo = svc.fx.opts, fset = (k) => (v) => { svc.fx.set(k, v); };
  F.fxs = { min: 0, max: 100, step: 1, get: () => fo.speed, set: fset('speed') };
  F.fxb = { min: 0, max: 100, step: 1, get: () => fo.bri, set: fset('bri') };
  F.fxh = { min: 0, max: 360, step: 1, get: () => fo.hue, set: fset('hue') };
  F.fxk = { min: 2700, max: 6500, step: 100, get: () => fo.cct, set: fset('cct') };
  B.fxs = () => fo.speed + '%'; B.fxb = () => fo.bri + '%'; B.fxh = () => fo.hue + '°'; B.fxk = () => fo.cct + 'K';
}
const GRAD = { fxh: 'linear-gradient(90deg,#f00,#ff0 17%,#0f0 33%,#0ff 50%,#00f 67%,#f0f 83%,#f00)', fxk: 'linear-gradient(90deg,var(--cct-2700),var(--cct-3200) 13%,var(--cct-4300) 42%,var(--cct-5600) 76%,var(--cct-6500))', cct: 'linear-gradient(90deg,var(--cct-2700),var(--cct-3200) 13%,var(--cct-4300) 42%,var(--cct-5600) 76%,var(--cct-6500))', tint: 'linear-gradient(90deg,var(--tint-green),var(--tint-neutral) 50%,var(--tint-magenta))', hue: 'linear-gradient(90deg,#f00,#ff0 17%,#0f0 33%,#0ff 50%,#00f 67%,#f0f 83%,#f00)' };
function sync() {
  app.querySelectorAll('[data-t]').forEach((e) => (e.textContent = B[e.dataset.t]()));
  app.querySelectorAll('[data-p]').forEach((e) => {
    const f = F[e.dataset.p], v = f.get();
    e.style.setProperty('--p', ((v - f.min) / (f.max - f.min)) * 100 + '%');
    e.setAttribute('aria-valuenow', v); e.setAttribute('aria-valuemin', f.min); e.setAttribute('aria-valuemax', f.max);
    if (GRAD[e.dataset.p]) e.style.background = GRAD[e.dataset.p];
  });
  app.querySelectorAll('[data-bg]').forEach((e) => (e.style.background = B[e.dataset.bg]()));
}
function patchKids(a, b) {
  const an = a.childNodes, bn = [...b.childNodes];
  bn.forEach((n, i) => { const o = an[i]; if (!o) a.appendChild(n); else patchNode(o, n); });
  while (a.childNodes.length > bn.length) a.removeChild(a.lastChild);
}
function patchNode(o, n) {
  if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName || (o.nodeType === 1 && o.id !== n.id)) { o.replaceWith(n); return; }
  if (o.nodeType !== 1) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue; return; }
  for (const { name } of [...o.attributes]) if (!n.hasAttribute(name)) o.removeAttribute(name);
  for (const { name, value } of [...n.attributes]) {
    if (name === 'value' && (o.tagName === 'INPUT' || o.tagName === 'TEXTAREA')) continue;  // what's typed stays
    if (o.getAttribute(name) !== value) o.setAttribute(name, value);
  }
  if (o.tagName === 'svg' ? o.innerHTML !== n.innerHTML : true) patchKids(o, n);
}
function render() {
  if (drag) { pending = true; return; }
  pending = false;
  LS = svc.lights();
  const isLap = lap();
  document.documentElement.setAttribute('data-theme', S.theme);
  document.body.className = 'sl-root' + (isLap ? ' lap' : '');
  // Safari paints its bars from html's colour and theme-color: keep both on the mode's bg-base.
  const base = getComputedStyle(document.documentElement).getPropertyValue('--bg-base').trim();
  document.documentElement.style.backgroundColor = base;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', base);
  if (!get(S.sel)) S.sel = LS[0] ? LS[0].id : null;
  if ((S.page === 'light' || S.page === 'lightset') && !cur()) S.page = 'lights';
  bind();
  const keep = {};
  ['nm', 'sn', 'se', 'sr', 'gn', 'pw', 'ap'].forEach((id) => { const el = document.getElementById(id); if (el) keep[id] = [el.value, document.activeElement === el]; });
  let h;
  if (isLap) {
    h = `<header class="hdr"><div class="tt"><h1>${svc.servedByHub ? 'Studio Lights' : `<img class="logo" src="logo-on-${S.theme === 'light' || S.theme === 'day' ? 'light' : 'dark'}.svg" alt="Studio Lights">`}</h1><span class="sub">${subLine()}${svc.live ? ' · ' + esc(svc.live) + ' is live' : ''}</span></div>${ctrlSeg()}${tabs('')}<button class="tb glass" data-act="addOpen" style="display:flex;align-items:center;gap:var(--space-8)">${I.plus}Add light</button></header><div class="split">`;
    if (S.page === 'fx' || onGroup()) h += `<div class="col">${onGroup() ? vGroup() : vFx()}</div><div class="col">${vList(null)}</div>`;
    else if (S.page === 'hub' || S.page === 'display' || S.page === 'dimmer') h += `<div class="col">${S.page === 'dimmer' ? vDimmer() : vHub(true)}</div><div class="col">${vDisplay()}</div>`;
    else h += `<div class="col">${vList(inMaster() ? null : S.sel)}</div><div class="col">${LS.length ? (inMaster() ? vMaster(false) : S.page === 'lightset' ? vLightSet() : vLight(false)) : ''}</div>`;
    h += '</div>';
  } else {
    const v = S.page === 'master' ? vMaster(true) : S.page === 'light' ? vLight(true) : S.page === 'lightset' ? vLightSet() : S.page === 'hub' ? vHub() : S.page === 'dimmer' ? vDimmer() : S.page === 'display' ? vDisplay() : S.page === 'fx' ? vFx() : onGroup() ? vGroup() : vLights();
    h = `<div class="col">${v}</div>${['lights', 'group', 'fx', 'hub', 'display'].includes(S.page) ? tabs('tabs four') : ''}`;
  }
  // Update the screen in place: only the bits that changed are touched, so scrolling, focus and the
  // keyboard stay exactly where they are. A new page starts fresh (and at the top).
  const html = h + (S.sheet ? sheet() : ''), view = S.page + (isLap ? ':lap' : '');
  if (app.dataset.view !== view) { app.innerHTML = html; app.dataset.view = view; }
  else { const t = document.createElement('div'); t.innerHTML = html; patchKids(app, t); }
  Object.keys(keep).forEach((id) => { const el = document.getElementById(id); if (el && (id === 'pw' || id === 'sn' || id === 'ap' || keep[id][1])) { el.value = keep[id][0]; if (keep[id][1]) el.focus(); } });
  sync();
}

/* ---------- actions ---------- */
const val = (id) => document.getElementById(id)?.value.trim() || '';
const A = {
  nav(p) { S.page = p; S.confirm = false; S.nameSaved = false; S.naming = false; S.edit = null; S.passEdit = false; S.gedit = null; S.gdel = false; S.gpick = false; if (p === 'light' || p === 'lightset' || p === 'dimmer') history.pushState({ p }, ''); },
  ctrl(m) { svc.setCtrl(m); },
  helpAct() { svc.switchHelp?.run(); },
  bannerAct(i) { svc.banners()[+i]?.run(); },
  noticeAct() { const n = svc.notice; svc.hideNotice(); n?.action?.run(); },
  noticeX() { svc.hideNotice(); },
  role(r) { svc.setRole(S.sel, r); },
  tag(t) { svc.setTag(S.sel, t); },
  open(id) { S.sel = id; S.confirm = false; if (!lap()) { S.page = 'light'; history.pushState({ p: 'light' }, ''); } else if (S.page !== 'lights' && S.page !== 'light' && S.page !== 'lightset') S.page = 'lights'; else S.page = 'light'; },
  toggle(id) { const l = get(id); if (l && l.st.k === 'ok') svc.set(id, { on: !l.on }); },
  toggleAll() { svc.allOnOff(); },
  step(d) { if (inMaster()) return svc.setMaster(Math.max(0, Math.min(100, svc.master + +d))); if (onGroup()) return groupTo(Math.max(0, Math.min(100, svc.groupLevel + +d))); const l = cur(); if (l) svc.set(l.id, { bri: Math.max(0, Math.min(100, l.bri + +d)) }); },
  preset(k) { if (inMaster()) return setAll({ mode: 'white', cct: +k }); if (onGroup()) return setGroup({ mode: 'white', cct: +k }); svc.set(S.sel, { cct: +k }); },
  tintStep(d) { if (inMaster()) return setAll({ tint: Math.max(-10, Math.min(10, MS.tint + +d)) }); if (onGroup()) return setGroup({ tint: Math.max(-10, Math.min(10, G().tint + +d)) }); const l = cur(); if (l) svc.set(l.id, { tint: Math.max(-10, Math.min(10, l.tint + +d)) }); },
  mode(m) { if (inMaster()) return setAll({ mode: m }); if (onGroup()) return setGroup({ mode: m }); svc.set(S.sel, { mode: m }); },
  cpreset(h) { if (inMaster()) return setAll({ mode: 'colour', hue: +h, sat: 100 }); if (onGroup()) return setGroup({ mode: 'colour', hue: +h, sat: 100 }); svc.set(S.sel, { mode: 'colour', hue: +h, sat: 100 }); },
  fxPick(id) { svc.fx.pick(id); },
  fxLight(k) { svc.fx.toggleLight(k); },
  gPick(id) { svc.pickGroup(id); S.gpick = false; },
  gNew() { svc.addGroup(); S.gpick = true; },
  gEdit(id) { S.gedit = id; S.gdel = false; },
  gDone() { const n = val('gn'); if (n) svc.renameGroup(S.gedit, n); S.gedit = null; },
  gMove(d) { svc.moveGroup(S.gedit, +d); },
  gDel() { S.gdel = true; }, gKeep() { S.gdel = false; },
  gDelYes() { svc.deleteGroup(S.gedit); S.gedit = null; S.gdel = false; },
  gChange() { S.gpick = !(S.gpick || !GL().length); },
  gLight(id) { if (!GL().length) S.gpick = true; svc.toggleGroupLight(id); },
  gMatch() { svc.setGroupMatch(!svc.groups.group?.match); },
  gToggle() { svc.groupOnOff(); },
  dialStep(v) { svc.setDialStep(+v); },
  dialRev(v) { svc.setDialRev(v === '1'); },
  dialFloor() { svc.setDialFloor(!svc.dial?.floor); },
  dialPress() { svc.setDialLock(!svc.dial?.lock); },
  fxCol(v) { svc.fx.set('useColour', v === '1'); },
  fxStart() { svc.fx.start(); }, fxStop() { svc.fx.stop(); },
  openMaster() { S.page = 'master'; if (!lap()) history.pushState({ p: 'master' }, ''); },
  addOpen() { S.sheet = true; }, addClose() { S.sheet = false; },
  addPick(b) { S.sheet = false; if (b === 'hub') { S.page = 'hub'; return; } S.page = 'lights'; svc.add(b); },
  fix(id) { svc.fix(id); },
  saveName() { const n = val('nm'); if (n) { svc.rename(S.sel, n); S.nameSaved = true; } },
  flashOne(id) { svc.flash(id); },
  async identify() { if (S.flash) return; S.flash = true; render(); await svc.flash(S.sel); S.flash = false; },
  find() { svc.findProtocol(S.sel); }, findYes() { svc.answerFind(true); }, findNo() { svc.answerFind(false); },
  askForget() { S.confirm = true; }, keepLight() { S.confirm = false; },
  forget() { svc.forget(S.sel); S.confirm = false; S.page = 'lights'; S.sel = null; },
  sceneGo(i) { svc.applyScene(+i); },
  sceneStart() { S.naming = true; S.edit = null; setTimeout(() => document.getElementById('sn')?.focus(), 0); },
  sceneCancel() { S.naming = false; },
  sceneSave() { const n = val('sn'); if (n) svc.saveScene(n); S.naming = false; },
  sceneDone() { S.edit = null; },
  sceneOpen(i) { S.edit = +i; S.naming = false; },  // tapping the live scene again: rename, update or delete it
  sceneRename() { svc.renameScene(S.edit, val('se')); S.edit = null; },
  sceneUpdate() { svc.updateScene(S.edit); S.edit = null; },
  sceneDelete() { svc.deleteScene(S.edit); S.edit = null; },
  theme(t) { S.theme = t; persist(); },
  view(v) { S.view = v === 'list' ? 'list' : 'grid'; persist(); },
  reorder() { S.reorder = !S.reorder; S.naming = false; S.edit = null; S.ren = null; S.del = null; },
  scRen(i) { S.ren = +i; S.del = null; setTimeout(() => document.getElementById('sr')?.focus(), 0); },
  scRenSave() { const n = val('sr'); if (n && S.ren != null) svc.renameScene(S.ren, n); S.ren = null; },
  scDel(i) { S.del = +i; S.ren = null; }, scKeep() { S.del = null; },
  scDelYes() { if (S.del != null) svc.deleteScene(S.del); S.del = null; },
  move(a) { const [id, d] = a.split('|'); svc.moveLight(id, +d); },
  follow() { S.follow = !S.follow; persist(); if (S.follow) applySystem(); },
  demo() { svc.startDemo(); S.page = 'lights'; }, demoOff() { svc.stopDemo(); },
  findNets() { S.pick = null; svc.findNets(); },
  netPick(n) { S.pick = S.pick === n ? null : n; setTimeout(() => { const e = document.getElementById('pw') || app.querySelector('[data-act="netJoin"]'); e?.scrollIntoView?.({ block: 'nearest' }); e?.focus?.(); }, 0); },
  netJoinSaved(n) { svc.useSaved(n); },
  netJoin() { const n = S.pick; if (!n) return; svc.join(n, val('pw')); S.pick = null; },
  look() { svc.look(); },
  update() { svc.update(); },
  apEdit() { S.passEdit = true; setTimeout(() => document.getElementById('ap')?.focus(), 0); },
  apSave() { svc.setApPass(document.getElementById('ap')?.value || ''); S.passEdit = false; },
  copySetup() { svc.copySetup(); },
};
const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
function applySystem() { if (!mq || !S.follow) return; const dark = mq.matches, isDark = S.theme === 'dark' || S.theme === 'black'; if (dark !== isDark) { S.theme = dark ? 'dark' : 'light'; persist(); } }
mq?.addEventListener?.('change', () => { applySystem(); render(); });

// Long-press a scene (right-click on a computer) to rename, update or delete it.
let lpT = null, lpFired = false, lpXY = null;
function lpOpen(i) { lpFired = true; S.edit = +i; S.naming = false; render(); }
app.addEventListener('pointerdown', (e) => { lpFired = false; const c = e.target.closest('[data-scene]'); if (!c) return; lpXY = [e.clientX, e.clientY]; clearTimeout(lpT); lpT = setTimeout(() => lpOpen(c.dataset.scene), 500); });
app.addEventListener('pointermove', (e) => { if (lpT && lpXY && (Math.abs(e.clientX - lpXY[0]) > 10 || Math.abs(e.clientY - lpXY[1]) > 10)) { clearTimeout(lpT); lpT = null; } });
['pointerup', 'pointercancel', 'pointerleave'].forEach((n) => app.addEventListener(n, () => { clearTimeout(lpT); lpT = null; }));
app.addEventListener('contextmenu', (e) => { const c = e.target.closest('[data-scene]'); if (c) { e.preventDefault(); clearTimeout(lpT); lpOpen(c.dataset.scene); } });
app.addEventListener('click', (e) => {
  if (lpFired) { lpFired = false; return; }
  const t = e.target.closest('[data-act]'); if (!t || !app.contains(t) || t.disabled) return;
  // Bluetooth pickers must open inside the tap itself, so actions run straight away.
  const r = A[t.dataset.act]?.(t.dataset.arg);
  render();
  if (r?.then) r.then(render);
});
app.addEventListener('keydown', (e) => {
  const enter = e.key === 'Enter';
  if (enter && e.target.id === 'sn') { A.sceneSave(); render(); }
  if (enter && e.target.id === 'nm') { A.saveName(); render(); }
  if (enter && e.target.id === 'se') { A.sceneRename(); render(); }
  if (enter && e.target.id === 'sr') { A.scRenSave(); render(); }
  if (enter && e.target.id === 'gn') { A.gDone(); render(); }
  if (enter && e.target.id === 'pw') { A.netJoin(); render(); }
  if (enter && e.target.id === 'ap') { A.apSave(); render(); }
  const f = e.target.closest?.('.fader'); if (!f) return;
  const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0; if (!d) return;
  e.preventDefault(); const k = F[f.dataset.f]; k.set(Math.max(k.min, Math.min(k.max, k.get() + d * k.step))); sync();
});
// The phone's back gesture leaves a light's screen instead of the app.
window.addEventListener('popstate', () => { if (S.page === 'lightset') S.page = 'light'; else if (S.page === 'dimmer') S.page = 'hub'; else if (S.page === 'light' || S.page === 'master') S.page = 'lights'; render(); });

/* ---------- fader dragging: drag or tap anywhere on the track ---------- */
let drag = null, pending = false;
function setFrom(e) {
  const r = drag.el.getBoundingClientRect(), k = F[drag.key], t = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  let v = k.min + t * (k.max - k.min); v = Math.round(v / k.step) * k.step;
  if (v !== k.get()) k.set(v);
  sync();
}
// A fader inside a list that scrolls lets an up/down swipe scroll the list (CSS touch-action:pan-y).
// It only takes the finger once the finger moves sideways; a plain tap still sets it.
let arm = null;
function grab(f, e) { drag = { el: f, key: f.dataset.f }; try { f.setPointerCapture(e.pointerId); } catch {} setFrom(e); }
app.addEventListener('pointerdown', (e) => {
  const f = e.target.closest('.fader'); if (!f) return;
  if (e.pointerType !== 'mouse' && f.closest('.scroll')) { arm = { el: f, x: e.clientX, y: e.clientY, id: e.pointerId }; return; }
  grab(f, e); e.preventDefault();
});
app.addEventListener('pointermove', (e) => {
  if (arm && e.pointerId === arm.id) {
    const dx = Math.abs(e.clientX - arm.x), dy = Math.abs(e.clientY - arm.y);
    if (dx > 6 && dx > dy) { const f = arm.el; arm = null; grab(f, e); } else if (dy > 6) arm = null;
    return;
  }
  if (drag) setFrom(e);
});
function end() { if (!drag) return; drag = null; pending = false; render(); }
app.addEventListener('pointerup', (e) => { if (arm && e.pointerId === arm.id) { const f = arm.el; arm = null; if (f.isConnected) grab(f, e); } end(); });
app.addEventListener('pointercancel', () => { arm = null; end(); });
// Safari and Bluefy resize the page as their bars slide in and out mid-scroll: only a width change needs a redraw.
let lastW = window.innerWidth;
window.addEventListener('resize', () => { if (window.innerWidth === lastW) return; lastW = window.innerWidth; render(); });

// The hub's Update button shows progress without redrawing everything each step.
// Never rebuild the screen under a field someone is typing in: that drops focus, resets the
// iPhone keyboard (numbers back to letters) and makes the page jump. Background updates wait
// until the field is left; taps still update the screen straight away.
const typing = () => { const a = document.activeElement; return !!a && app.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA'); };
// While a finger is down or the list is still moving, background updates wait (taps still render).
let touching = false, lastScroll = 0;
const busy = () => touching || Date.now() - lastScroll < 300;
app.addEventListener('touchstart', () => { touching = true; }, { passive: true, capture: true });
const lift = () => { touching = false; setTimeout(flush, 350); };
app.addEventListener('touchend', lift, { passive: true, capture: true });
app.addEventListener('touchcancel', lift, { passive: true, capture: true });
app.addEventListener('scroll', () => { lastScroll = Date.now(); setTimeout(flush, 350); }, { passive: true, capture: true });
function flush() { if (pending && !drag && !typing() && !busy()) render(); }
svc.onChange(() => { if (drag || typing() || busy()) pending = true; else render(); });
app.addEventListener('focusout', () => setTimeout(() => { if (pending && !drag && !typing()) render(); }, 400));
applySystem(); render();
window.SLUI = { S, render };
