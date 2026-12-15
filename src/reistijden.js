// Travel times on the A1 and A50 through the region (NDW open data, DATEX II v3 "reistijden"): Rijkswaterstaat measures
// the travel time per stretch of road between its loop detectors every minute. Summed per road and direction through
// the region this gives "A1 richting Deventer, Hoenderloo – Twello: 13 min (+4 min)". The delay is measured against
// free flow (100 km/h on motorways, 80 on other roads), so it is 0 when traffic flows normally.
import fs from "node:fs";
import zlib from "node:zlib";
import { beschrijf, puntNaam } from "./vild.js";
import { inGebied } from "./ndw.js";

export const RT_SITES_URL = "https://opendata.ndw.nu/reistijden_configuratie_meetlocaties.xml.gz";
export const RT_URL = "https://opendata.ndw.nu/reistijden_meetgegevens.xml.gz";
const WEGEN = ["001", "050"]; // A1, A50
const VRIJ = { A: 100, N: 80 };
const MP = JSON.parse(fs.readFileSync(new URL("../data/meetpunten.json", import.meta.url), "utf8")).meetpunten;
// The loop sites per road and side with their km, to borrow an ALERT-C location for a km on that road.
const LUSSEN = new Map();
for (const [id, v] of Object.entries(MP)) {
  const m = /^RWS01_MONIBAS_(\d{3})\d(hr[lr])(\d{4})/.exec(id);
  if (!m) continue;
  const k = m[1] + m[2];
  (LUSSEN.get(k) || LUSSEN.set(k, []).get(k)).push({ km: Number(m[3]) / 10, loc: v[0], richting: v[1] ? "positive" : "negative" });
}
function lusBij(k, km) {
  let best = null, d = 3;
  for (const l of LUSSEN.get(k) || []) if (Math.abs(l.km - km) < d) { best = l; d = Math.abs(l.km - km); }
  return best;
}

/** The stretches of road of the A1 and A50 in the region from the travel time site table (gzip stream, 120 MB as text). */
export async function leesTrajecten(gzStream, gebied, landelijk = null) {
  const stukken = new Map(); // "001hrr|78.8" -> stretch (one per km: the variant ending in "ra0")
  // landelijk (a Map): the stretches of every motorway in the Netherlands, same key, for travel times per area on request.
  const dec = new TextDecoder();
  let buf = "";
  const verwerk = (rec) => {
    const id = /^<roa:measurementSite id="([^"]+)"/.exec(rec)?.[1];
    const m = id && /^RWS01_MONIBAS_(\d{3})\d(hr[lr])(\d{4})(r[a-z]\d)$/.exec(id);
    if (!m || !(WEGEN.includes(m[1]) || landelijk)) return;
    if (!/<loc:carriageway>mainCarriageway</.test(rec)) return;
    const v = (rec.match(/<loc:posList>([^<]+)</g) || []).flatMap((x) => x.slice(13, -1).trim().split(/\s+/).map(Number));
    const punten = [];
    for (let i = 0; i + 1 < v.length; i += 2) punten.push([v[i], v[i + 1]]);
    if (!punten.length) return;
    const lengte = [...rec.matchAll(/<loc:lengthAffected>([^<]+)</g)].reduce((s, x) => s + Number(x[1]), 0);
    const k = m[1] + m[2], km = Number(m[3]) / 10, sleutel = `${k}|${km}`;
    if (landelijk) {
      const oud = landelijk.get(sleutel);
      // Fresh strings: a slice of the read buffer would keep megabytes alive per stretch.
      if (!oud || (m[4] === "ra0" && oud.variant !== "ra0")) landelijk.set(Buffer.from(sleutel).toString(), { id: Buffer.from(id).toString(), k: Buffer.from(k).toString(), km, lengte, variant: m[4] === "ra0" ? "ra0" : "", van: punten[0], tot: punten[punten.length - 1] });
    }
    if (!WEGEN.includes(m[1]) || !punten.some((p) => inGebied(p, gebied))) return;
    const oud = stukken.get(sleutel);
    if (oud && !(m[4] === "ra0" && oud.variant !== "ra0")) return;
    stukken.set(sleutel, { id, k, km, lengte, variant: m[4], van: punten[0], tot: punten[punten.length - 1] });
  };
  for await (const stuk of gzStream.pipe(zlib.createGunzip())) {
    buf += dec.decode(stuk, { stream: true });
    let e;
    while ((e = buf.indexOf("</roa:measurementSite>")) !== -1) {
      const s = buf.lastIndexOf("<roa:measurementSite id=", e);
      if (s !== -1) verwerk(buf.slice(s, e));
      buf = buf.slice(e + 22);
    }
    if (buf.length > 4_000_000) buf = buf.slice(-1_000_000);
  }
  // Per road and side: the stretches in driving direction, with road, direction and the first and last exit.
  const groepen = new Map();
  for (const s of stukken.values()) (groepen.get(s.k) || groepen.set(s.k, []).get(s.k)).push(s);
  const trajecten = [];
  for (const [k, lijst] of groepen) {
    lijst.sort((a, b) => a.km - b.km);
    const t = maakTraject(k, lijst, (b) => `${b.weg}-${k.slice(3)}`);
    if (t) trajecten.push(t);
  }
  return trajecten;
}

/** One road and side (k = "001hrr") from its stretches sorted by km: in driving direction, with road, direction and exits. */
function maakTraject(k, lijst, idVan) {
  const midden = lusBij(k, lijst[Math.floor(lijst.length / 2)].km);
  if (!midden) return null;
  const op = midden.richting === "positive"; // positive runs with the hectometre posts
  const rij = op ? lijst : [...lijst].reverse();
  const begin = lusBij(k, rij[0].km), eind = lusBij(k, rij[rij.length - 1].km);
  // Road and direction from the last stretch: "richting Deventer" names where the road goes after the region.
  const b = beschrijf({ primary: (eind || midden).loc, richting: midden.richting });
  if (!b?.weg) return null;
  const naam = (l) => (l ? puntNaam(l.loc) : null);
  return {
    id: idVan(b, rij), weg: b.weg, richting: b.richting || null, van: naam(begin), tot: naam(eind),
    vrij: VRIJ[b.weg[0]] || 80, stukken: rij.map((s) => ({ id: s.id, lengte: s.lengte })),
    lijn: [rij[0].van, ...rij.map((s) => s.tot)].map(([lat, lon]) => [lon, lat]),
  };
}

/**
 * Travel times per area on request (for devices with nationwide access): the stretches of every motorway with a point in
 * the area (binnen([lat, lon]) → bool; null = the whole country), per road and side, split where stretches are missing
 * (stretches that do not touch), each piece summed like the region. Same fields as the region's list.
 */
const afstandKm = ([la1, lo1], [la2, lo2]) => Math.hypot((la1 - la2) * 110.57, (lo1 - lo2) * 111.32 * Math.cos((la1 * Math.PI) / 180));

export function reistijdenGebied(landelijk, tijden, binnen = null, nu = new Date().toISOString()) {
  const groepen = new Map();
  for (const s of landelijk.values()) {
    if (binnen && !binnen(s.van) && !binnen(s.tot)) continue;
    (groepen.get(s.k) || groepen.set(s.k, []).get(s.k)).push(s);
  }
  const trajecten = [];
  for (const [k, lijst] of groepen) {
    lijst.sort((a, b) => a.km - b.km);
    let stuk = [];
    const sluit = () => {
      if (stuk.length) { const t = maakTraject(k, stuk, (b, rij) => `${b.weg}-${k.slice(3)}-${Math.round(rij[0].km)}`); if (t) trajecten.push(t); }
      stuk = [];
    };
    // Consecutive stretches touch (an end of one within 1.5 km of an end of the next); otherwise a stretch is missing.
    const raakt = (a, b) => Math.min(...[a.van, a.tot].flatMap((p) => [b.van, b.tot].map((q) => afstandKm(p, q)))) <= 1.5;
    for (const s of lijst) { if (stuk.length && !raakt(stuk[stuk.length - 1], s)) sluit(); stuk.push(s); }
    sluit();
  }
  return bepaalReistijden(trajecten, tijden, nu);
}

/** Travel time in seconds per stretch from the measured data (gzip, ~2 MB; 55 MB as text), only the stretches asked for. */
export async function leesReistijden(gzStream, ids) {
  const uit = new Map(), dec = new TextDecoder();
  let buf = "";
  const verwerk = (deel) => {
    const id = /measurementSiteReference[^>]*\bid="([^"]+)"/.exec(deel)?.[1];
    if (!id || !ids.has(id)) return;
    const t = Number(/<roa:travelTime[^>]*><roa:duration>([^<]+)</.exec(deel)?.[1]);
    if (t > 0) uit.set(id, t);
  };
  for await (const stuk of gzStream.pipe(zlib.createGunzip())) {
    buf += dec.decode(stuk, { stream: true });
    let e;
    while ((e = buf.indexOf("</roa:siteMeasurements>")) !== -1) {
      const s = buf.lastIndexOf("<roa:siteMeasurements>", e);
      if (s !== -1) verwerk(buf.slice(s, e));
      buf = buf.slice(e + 23);
    }
    if (buf.length > 2_000_000) buf = buf.slice(-500_000);
  }
  return uit;
}

/**
 * Per road and direction: the travel time now and at free flow, and the delay in whole minutes. A stretch without a
 * measurement counts as free flow. Fewer than half of the stretches measured: no travel time for that road.
 */
export function bepaalReistijden(trajecten, tijden, nu = new Date().toISOString()) {
  const uit = [];
  for (const t of trajecten) {
    let sec = 0, vrij = 0, gemeten = 0, meter = 0;
    for (const s of t.stukken) {
      const v = (s.lengte / 1000 / t.vrij) * 3600;
      const m = tijden.get(s.id);
      vrij += v; meter += s.lengte;
      if (m != null) { sec += m; gemeten++; } else sec += v;
    }
    if (gemeten < t.stukken.length / 2) continue;
    uit.push({
      id: t.id, weg: t.weg, richting: t.richting, van: t.van, tot: t.tot, lengte_km: Math.round(meter / 100) / 10,
      minuten: Math.max(1, Math.round(sec / 60)), normaal_minuten: Math.max(1, Math.round(vrij / 60)),
      vertraging_min: Math.max(0, Math.round((sec - vrij) / 60)), bijgewerkt: nu, lijn: t.lijn,
    });
  }
  return uit.sort((a, b) => a.weg.localeCompare(b.weg) || String(a.richting).localeCompare(String(b.richting)));
}
