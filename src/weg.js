// The motorway picture around an incident ("snelwegbeeld"): hectometre posts, matrix signs (MSI), text panels (DRIP)
// and traffic jams per carriageway, for GET /weg (fetched once a minute by api.a-alerts.nl, which filters per area).
// All open data of the NDW and Rijkswaterstaat:
//  - Matrixsignaalinformatie.xml.gz: per lane road, carriageway, lane, km and the image (speed, cross, arrow, …);
//  - ndw_msi_shapefiles_latest.zip: the position and bearing of every lane sign (read once a day, no GIS library);
//  - dynamische_route_informatie_paneel.xml.gz (DATEX II v3): the DRIP panels with position, bearing, text and image;
//  - the measured speeds per loop site (already read for the jams, see files.js);
//  - data/hectopunten.json: every hectometre post of the Rijkswaterstaat roads per side (NWB via PDOK,
//    tools/maak_hectopunten.mjs), for the posts, the side and direction of a sign and the line of a jam.
import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";

export const MSI_URL = "https://opendata.ndw.nu/Matrixsignaalinformatie.xml.gz";
export const MSI_POS_URL = "https://opendata.ndw.nu/ndw_msi_shapefiles_latest.zip";
export const DRIP_URL = "https://opendata.ndw.nu/dynamische_route_informatie_paneel.xml.gz";

const R = 6371000, rad = Math.PI / 180;
const afstand = (a, b, c, d) => { const x = (d - b) * rad * Math.cos(((a + c) / 2) * rad), y = (c - a) * rad; return Math.hypot(x, y) * R; };
const koers = (a, b, c, d) => { const y = Math.sin((d - b) * rad) * Math.cos(c * rad), x = Math.cos(a * rad) * Math.sin(c * rad) - Math.sin(a * rad) * Math.cos(c * rad) * Math.cos((d - b) * rad); return (Math.atan2(y, x) / rad + 360) % 360; };
const hoekVerschil = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
const r5 = (v) => Math.round(v * 1e5) / 1e5, r1 = (v) => Math.round(v * 10) / 10;

// ---------- Hectometre posts ----------
/** "A1|Re" → { hm: Int32Array, lat: Float64Array, lon: Float64Array, idx: Map(hm → i) } */
export function laadHectopunten(pad = new URL("../data/hectopunten.json", import.meta.url)) {
  const d = JSON.parse(fs.readFileSync(pad, "utf8")).wegen;
  const uit = new Map();
  for (const [k, lijst] of Object.entries(d)) {
    const n = lijst.length, hm = new Int32Array(n), lat = new Float64Array(n), lon = new Float64Array(n), idx = new Map();
    lijst.forEach(([h, la, lo], i) => { hm[i] = h; lat[i] = la; lon[i] = lo; idx.set(h, i); });
    uit.set(k, { hm, lat, lon, idx });
  }
  return uit;
}
let HP = null;
const hp = () => (HP ||= laadHectopunten());
export function zetHectopunten(h) { HP = h; }
/** Road letter for a bare number from a loop site id ("001" → A1, or N… when only that exists). */
function wegVanNummer(n) { const a = `A${n}`; if (hp().has(`${a}|Re`)) return a; const b = `N${n}`; return hp().has(`${b}|Re`) ? b : null; }

/** Direction of travel at post i of a side: Re drives towards rising hectometres, Li towards falling ones. */
function richtingBij(r, i, zijde) {
  const n = r.hm.length;
  let a = i > 0 && r.hm[i] - r.hm[i - 1] <= 2 ? i - 1 : i, b = i < n - 1 && r.hm[i + 1] - r.hm[i] <= 2 ? i + 1 : i;
  if (a === b) return null;
  if (afstand(r.lat[a], r.lon[a], r.lat[b], r.lon[b]) > 600) return null; // a jump in the numbering
  const k = koers(r.lat[a], r.lon[a], r.lat[b], r.lon[b]);
  return zijde === "Li" ? (k + 180) % 360 : k;
}
/** Position (and direction) at km on a road side, between the two nearest posts (at most 300 m apart). */
export function positie(weg, zijde, km) {
  const r = hp().get(`${weg}|${zijde}`);
  if (!r) return null;
  const h = km * 10, lo = Math.floor(h), hi = Math.ceil(h);
  const i = r.idx.get(lo), j = r.idx.get(hi);
  if (i == null && j == null) return null;
  if (i == null || j == null || i === j) { const k = i ?? j; return { lat: r.lat[k], lon: r.lon[k], richting: richtingBij(r, k, zijde) }; }
  if (afstand(r.lat[i], r.lon[i], r.lat[j], r.lon[j]) > 300) return { lat: r.lat[i], lon: r.lon[i], richting: richtingBij(r, i, zijde) };
  const f = h - lo;
  return { lat: r.lat[i] + (r.lat[j] - r.lat[i]) * f, lon: r.lon[i] + (r.lon[j] - r.lon[i]) * f, richting: richtingBij(r, i, zijde) };
}
/** The posts along a road side from km a to km b, as [lat, lon] (for the line of a jam). */
function lijnLangs(weg, zijde, a, b) {
  const r = hp().get(`${weg}|${zijde}`);
  if (!r) return [];
  const [van, tot] = a < b ? [a, b] : [b, a];
  const pts = [];
  const p0 = positie(weg, zijde, van); if (p0) pts.push([r5(p0.lat), r5(p0.lon)]);
  for (let h = Math.ceil(van * 10); h <= Math.floor(tot * 10); h++) { const i = r.idx.get(h); if (i != null) pts.push([r5(r.lat[i]), r5(r.lon[i])]); }
  const p1 = positie(weg, zijde, tot); if (p1) pts.push([r5(p1.lat), r5(p1.lon)]);
  // In driving direction: Re along rising km, Li along falling km.
  const uit = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
  return zijde === "Li" ? uit.reverse() : uit;
}
/** Nearest post of any Rijkswaterstaat road (both sides) within max metres: { weg, zijde, km, richting, d }. */
function dichtstePaal(lat, lon, max = 120, bearing = null) {
  let best = null;
  for (const [k, r] of hp()) {
    // quick reject on the bounding box of the road
    for (let i = 0; i < r.hm.length; i++) {
      const dla = Math.abs(r.lat[i] - lat); if (dla > 0.003) continue;
      const dlo = Math.abs(r.lon[i] - lon); if (dlo > 0.005) continue;
      const d = afstand(lat, lon, r.lat[i], r.lon[i]);
      if (d > max) continue;
      const [weg, zijde] = k.split("|");
      const richting = richtingBij(r, i, zijde);
      // With a bearing: the side whose direction of travel matches wins (penalty for the opposite side).
      const straf = bearing != null && richting != null && hoekVerschil(bearing, richting) > 90 ? 1000 : 0;
      if (!best || d + straf < best.score) best = { weg, zijde, km: r.hm[i] / 10, richting, d, score: d + straf };
    }
  }
  return best;
}

// ---------- MSI positions (shapefile in a zip, read without a GIS library) ----------
function unzip(buf) {
  const uit = new Map();
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error("zip: geen centrale map");
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16);
  for (let k = 0; k < n; k++) {
    const methode = buf.readUInt16LE(p + 10), grootte = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const naam = buf.toString("utf8", p + 46, p + 46 + nl);
    const lnl = buf.readUInt16LE(off + 26), lxl = buf.readUInt16LE(off + 28), start = off + 30 + lnl + lxl;
    const data = buf.subarray(start, start + grootte);
    uit.set(naam, methode === 8 ? zlib.inflateRawSync(data) : data);
    p += 46 + nl + xl + cl;
  }
  return uit;
}
function leesDbf(b) {
  const n = b.readUInt32LE(4), kop = b.readUInt16LE(8), rec = b.readUInt16LE(10), velden = [];
  for (let p = 32, off = 1; b[p] !== 0x0d; p += 32) { const naam = b.toString("latin1", p, p + 11).replace(/\0.*$/, ""), len = b[p + 16]; velden.push({ naam, off, len }); off += len; }
  const rijen = [];
  for (let i = 0; i < n; i++) { const s = kop + i * rec, r = {}; for (const v of velden) r[v.naam] = b.toString("latin1", s + v.off, s + v.off + v.len).trim(); rijen.push(r); }
  return rijen;
}
function leesShpPunten(b) {
  const pts = []; let p = 100;
  while (p + 12 <= b.length) { const len = b.readUInt32BE(p + 4) * 2, type = b.readInt32LE(p + 8); pts.push(type === 1 ? [b.readDoubleLE(p + 20), b.readDoubleLE(p + 12)] : null); p += 8 + len; }
  return pts;
}
/** uuid → [lat, lon, bearing] of every lane sign, from ndw_msi_shapefiles_latest.zip. */
export function leesMsiPosities(zipBuf) {
  const z = unzip(zipBuf);
  const naam = (ext) => [...z.keys()].find((k) => k.toLowerCase().endsWith(ext));
  const rijen = leesDbf(z.get(naam(".dbf"))), pts = leesShpPunten(z.get(naam(".shp")));
  const uit = new Map();
  rijen.forEach((r, i) => { const p = pts[i]; if (p && r.uuid) uit.set(r.uuid, [p[0], p[1], r.bearing === "" ? null : Number(r.bearing)]); });
  return uit;
}

// ---------- MSI ----------
function beeldVan(d) {
  if (!d || /<blank\b/.test(d)) return { beeld: "leeg" };
  let m;
  if ((m = /<speedlimit[^>]*?red_ring="(true|false)"[^>]*>(\d+)</.exec(d) || /<speedlimit[^>]*>(\d+)</.exec(d))) {
    return m.length === 3 ? { beeld: "snelheid", waarde: Number(m[2]), rood: m[1] === "true" } : { beeld: "snelheid", waarde: Number(m[1]), rood: false };
  }
  if (/<lane_closed_ahead\b/.test(d)) return { beeld: "pijl", pijl: /<merge_right\b/.test(d) ? "rechts" : "links" };
  if (/<lane_closed\b/.test(d)) return { beeld: "kruis" };
  if (/<restriction_end\b/.test(d)) return { beeld: "einde" };
  if (/<lane_open\b/.test(d)) return { beeld: "open" };
  return { beeld: "leeg" };
}
/**
 * The matrix signs that show something, one per gantry (all lanes of a carriageway at the same km), placed with the
 * position of the lane signs (else the hectometre posts), with side and direction of travel.
 */
export function parseMsi(xml, posities = new Map()) {
  const borden = new Map(); // uuid → lane
  for (const ev of xml.split("<event>").slice(1)) {
    const id = /<sign_id><uuid>([^<]+)</.exec(ev)?.[1];
    if (!id) continue;
    const b = borden.get(id) || borden.set(id, { id }).get(id);
    const loc = /<lanelocation><road>([^<]*)<\/road><carriageway>([^<]*)<\/carriageway><lane>(\d+)<\/lane><km>([^<]*)</.exec(ev);
    if (loc) Object.assign(b, { road: loc[1], cw: loc[2], lane: Number(loc[3]), km: Number(loc[4]) });
    const disp = /<display>([\s\S]*?)<\/display>|<display\/>/.exec(ev);
    if (disp) { b.beeld = beeldVan(disp[1] || ""); b.tijd = /<ts_state>([^<]+)</.exec(ev)?.[1] || null; }
  }
  // Gantries: same road and carriageway, km within 40 m.
  const groepen = new Map();
  for (const b of borden.values()) {
    if (!b.road || !b.beeld || !Number.isFinite(b.km)) continue;
    const k = `${b.road}|${b.cw}`;
    (groepen.get(k) || groepen.set(k, []).get(k)).push(b);
  }
  const uit = [];
  for (const lijst of groepen.values()) {
    lijst.sort((a, b) => a.km - b.km);
    let portaal = [];
    const sluit = () => { if (portaal.length) { const m = maakMatrix(portaal, posities); if (m) uit.push(m); } portaal = []; };
    for (const b of lijst) { if (portaal.length && b.km - portaal[0].km > 0.04) sluit(); portaal.push(b); }
    sluit();
  }
  return uit;
}
function maakMatrix(lanes, posities) {
  if (lanes.every((l) => l.beeld.beeld === "leeg")) return null;
  const s0 = lanes[0], weg = s0.road, km = Math.round((lanes.reduce((s, l) => s + l.km, 0) / lanes.length) * 1000) / 1000;
  let lat = 0, lon = 0, n = 0, bx = 0, by = 0, nb = 0;
  for (const l of lanes) {
    const p = posities.get(l.id);
    if (!p) continue;
    lat += p[0]; lon += p[1]; n++;
    if (p[2] != null && Number.isFinite(p[2])) { bx += Math.cos(p[2] * rad); by += Math.sin(p[2] * rad); nb++; }
  }
  let zijde = s0.cw === "R" ? "Re" : s0.cw === "L" ? "Li" : null, richting = nb ? (Math.atan2(by, bx) / rad + 360) % 360 : null;
  if (n) { lat /= n; lon /= n; }
  if (zijde) {
    const p = positie(weg, zijde, km);
    if (!n && p) { lat = p.lat; lon = p.lon; n = 1; }
    if (richting == null && p) richting = p.richting;
  } else if (n) {
    // A parallel or connecting carriageway (letter): the side of the nearest post whose direction matches.
    const d = dichtstePaal(lat, lon, 200, richting);
    if (d && d.weg === weg) { zijde = d.zijde; if (richting == null) richting = d.richting; }
  }
  if (!n) return null;
  const tijd = lanes.map((l) => l.tijd).filter(Boolean).sort().at(-1) || null;
  const m = { id: `${weg}-${s0.cw}-${km.toFixed(3)}`, weg, km, zijde: zijde || undefined, lat: r5(lat), lon: r5(lon), richting: richting == null ? undefined : r1(richting),
    rijstroken: lanes.map((l) => ({ nr: l.lane, ...l.beeld })).sort((a, b) => a.nr - b.nr), tijd: tijd || undefined };
  if (s0.cw !== "R" && s0.cw !== "L") m.rijbaan = s0.cw;
  return m;
}

// ---------- DRIP ----------
const ontsnap = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
/**
 * True when a PNG is (almost) one flat colour: an empty panel, or one with only a stray dot (some panels send that).
 * At most 40 pixels may differ from the first one. Decodes the rows (PNG filters), no image library.
 */
export function pngLeeg(buf, maxAnders = 40) {
  try {
    if (buf.readUInt32BE(12) !== 0x49484452) return false;
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), diepte = buf[24], kleur = buf[25];
    const kanalen = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[kleur] || 1;
    const bpp = Math.max(1, (kanalen * diepte) >> 3), lengte = Math.ceil((w * kanalen * diepte) / 8);
    const delen = []; let p = 8;
    while (p + 8 <= buf.length) { const len = buf.readUInt32BE(p), type = buf.toString("latin1", p + 4, p + 8); if (type === "IDAT") delen.push(buf.subarray(p + 8, p + 8 + len)); p += 12 + len; }
    const data = zlib.inflateSync(Buffer.concat(delen));
    let vorige = Buffer.alloc(lengte), eerste = null, anders = 0;
    for (let y = 0; y < h; y++) {
      const f = data[y * (lengte + 1)], rij = Buffer.from(data.subarray(y * (lengte + 1) + 1, (y + 1) * (lengte + 1)));
      for (let i = 0; i < lengte; i++) {
        const a = i >= bpp ? rij[i - bpp] : 0, b = vorige[i], c = i >= bpp ? vorige[i - bpp] : 0;
        let v = rij[i];
        if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
        else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        rij[i] = v & 255;
      }
      if (!eerste) eerste = Buffer.from(rij.subarray(0, bpp));
      for (let i = 0; i < lengte; i += bpp) {
        for (let k = 0; k < bpp; k++) if (rij[i + k] !== eerste[k]) { if (++anders > maxAnders) return false; break; }
      }
      vorige = rij;
    }
    return true;
  } catch { return false; }
}
/** The DRIP panels with position, bearing, text lines and image (PNG, only when it shows something). */
export function parseDrip(xml) {
  const plek = new Map();
  for (const c of xml.split("<vms:vmsController ").slice(1)) {
    const id = /^id="([^"]+)"/.exec(c)?.[1];
    const pos = /<loc:bearing>([^<]*)<\/loc:bearing><loc:pointCoordinates><loc:latitude>([^<]+)<\/loc:latitude><loc:longitude>([^<]+)</.exec(c);
    if (id && pos) plek.set(id, { bearing: pos[1] === "" ? null : Number(pos[1]), lat: Number(pos[2]), lon: Number(pos[3]), naam: ontsnap(/<com:value[^>]*>([^<]*)</.exec(c)?.[1] || "") });
  }
  const uit = [];
  for (const s of xml.split("<vms:vmsControllerStatus>").slice(1)) {
    const id = /<vms:vmsControllerReference[^>]*\bid="([^"]+)"/.exec(s)?.[1], p = id && plek.get(id);
    if (!p) continue;
    if (/<vms:workingStatus>(?!working)/.test(s)) continue;
    const regels = [...s.matchAll(/<vms:textLine><vms:textLine>([^<]*)<\/vms:textLine>/g)].map((m) => ontsnap(m[1])).filter((t) => t && t !== ".");
    const b64 = /<vms:imageData>([^<]+)</.exec(s)?.[1];
    let png = b64 ? Buffer.from(b64, "base64") : null;
    if (png && (png.length < 8 || pngLeeg(png))) png = null;
    if (!regels.length && !png) continue;
    const tijd = /<vms:timeLastSet>([^<]+)</.exec(s)?.[1] || /<vms:statusUpdateTime>([^<]+)</.exec(s)?.[1] || null;
    uit.push({ id: id.replace(/^NDW\d+_/, ""), lat: p.lat, lon: p.lon, bearing: p.bearing, naam: p.naam, regels, png, tijd });
  }
  return uit;
}

// ---------- Jams per carriageway from the loop sites ----------
const STIL = 25, LANGZAAM = 50;
/** Loop site id → { weg, zijde, km } ("RWS01_MONIBAS_0011hrr0855ra" = A1 Re km 85,5). */
export function siteSleutel(id) {
  const m = /^RWS01_MONIBAS_(\d{3})\d(hr[lr])(\d{4})/.exec(id);
  if (!m) return null;
  const weg = wegVanNummer(Number(m[1]));
  return weg ? { weg, zijde: m[2] === "hrr" ? "Re" : "Li", km: Number(m[3]) / 10 } : null;
}
/**
 * Slow and standing traffic as lines along the carriageway of its side. Only motorways (A). A run needs two or more
 * slow sites in a row (one missing site in between is allowed); every site covers half the way to its neighbours,
 * consecutive sites of the same level form one piece.
 */
export function wegFiles(sites, snel) {
  const groepen = new Map();
  for (const [id, s] of sites) {
    if (!s.weg?.startsWith("A")) continue;
    const v = snel.get(id);
    const k = `${s.weg}|${s.zijde}`;
    (groepen.get(k) || groepen.set(k, []).get(k)).push({ km: s.km, v });
  }
  const uit = [];
  for (const [k, lijst] of groepen) {
    const [weg, zijde] = k.split("|");
    // One value per km (several loops at the same km: the slowest).
    lijst.sort((a, b) => a.km - b.km);
    const pts = [];
    for (const p of lijst) { const l = pts.at(-1); if (l && Math.abs(l.km - p.km) < 0.05) { if (p.v != null && (l.v == null || p.v < l.v)) l.v = p.v; } else pts.push({ ...p }); }
    let run = [], gat = 0;
    const sluit = () => { if (run.filter((p) => p.v != null).length >= 2) uit.push(...stukken(weg, zijde, run)); run = []; gat = 0; };
    for (const p of pts) {
      if (p.v != null && p.v < LANGZAAM) { if (run.length && p.km - run.at(-1).km > 1.5) sluit(); run.push(p); gat = 0; }
      else if (p.v == null && run.length && gat === 0) gat = 1;
      else sluit();
    }
    sluit();
  }
  return uit;
}
function stukken(weg, zijde, run) {
  const r = run.filter((p) => p.v != null);
  const grens = r.map((p, i) => ({ ...p, van: i ? (r[i - 1].km + p.km) / 2 : p.km - 0.15, tot: i < r.length - 1 ? (p.km + r[i + 1].km) / 2 : p.km + 0.15, niveau: p.v < STIL ? "stilstaand" : "langzaam" }));
  const uit = [];
  let cur = null;
  const af = () => {
    if (!cur) return;
    const lengte = cur.tot - cur.van;
    const lijn = lijnLangs(weg, zijde, cur.van, cur.tot);
    if (lijn.length >= 2) uit.push({ weg, zijde, niveau: cur.niveau, snelheid: Math.round(cur.som / cur.n), lengte: r1(Math.max(0.1, lengte)), van: cur.van, tot: cur.tot, lijn });
    cur = null;
  };
  for (const p of grens) {
    if (cur && cur.niveau === p.niveau) { cur.tot = p.tot; cur.som += p.v; cur.n++; }
    else { af(); cur = { niveau: p.niveau, van: p.van, tot: p.tot, som: p.v, n: 1 }; }
  }
  af();
  return uit;
}

// ---------- Posts where something is going on ----------
function palenRond(set, weg, van, tot) {
  for (const zijde of ["Re", "Li"]) {
    const r = hp().get(`${weg}|${zijde}`);
    if (!r) continue;
    for (let h = Math.ceil((van * 10) / 5) * 5; h <= tot * 10; h += 5) {
      const i = r.idx.get(h);
      if (i == null) continue;
      const k = `${weg}|${zijde}|${h}`;
      if (set.has(k)) continue;
      const richting = richtingBij(r, i, zijde);
      set.set(k, { weg, km: h / 10, zijde, lat: r5(r.lat[i]), lon: r5(r.lon[i]), ...(richting == null ? {} : { richting: r1(richting) }) });
    }
  }
}

const paalCache = new Map(); // DRIP panels do not move: their nearest post once

/**
 * Everything together for GET /weg: { bijgewerkt, palen, matrix, tekstborden, file }; DRIP images separately
 * (id → { png, hash }). Posts only around what is active: 1.5 km around a sign, 1 km around a text panel with text,
 * the length of a jam plus 0.5 km.
 */
export function bouwWeg({ matrix = [], drips = [], files = [], bijgewerkt = null }) {
  const palen = new Map(), beelden = new Map();
  for (const m of matrix) if (m.zijde && /^[AN]\d/.test(m.weg)) palenRond(palen, m.weg, m.km - 1.5, m.km + 1.5);
  const tekstborden = [];
  for (const d of drips) {
    const ck = `${d.id}|${d.lat}|${d.lon}|${d.bearing}`;
    if (!paalCache.has(ck)) { paalCache.set(ck, dichtstePaal(d.lat, d.lon, 120, d.bearing)); if (paalCache.size > 3000) paalCache.delete(paalCache.keys().next().value); }
    const p = paalCache.get(ck);
    const t = { id: d.id, lat: r5(d.lat), lon: r5(d.lon), ...(d.bearing == null ? {} : { richting: d.bearing }), ...(p ? { weg: p.weg, zijde: p.zijde, km: p.km } : {}), regels: d.regels, ...(d.tijd ? { tijd: d.tijd } : {}) };
    if (d.png) { const hash = crypto.createHash("sha1").update(d.png).digest("hex").slice(0, 10); beelden.set(d.id, { png: d.png, hash }); t.afbeelding = hash; }
    tekstborden.push(t);
    if (p && d.regels.length) palenRond(palen, p.weg, p.km - 1, p.km + 1);
  }
  for (const f of files) palenRond(palen, f.weg, Math.min(f.van, f.tot) - 0.5, Math.max(f.van, f.tot) + 0.5);
  return {
    data: { bijgewerkt, palen: [...palen.values()], matrix, tekstborden, file: files.map(({ van, tot, ...f }) => f) },
    beelden,
  };
}
