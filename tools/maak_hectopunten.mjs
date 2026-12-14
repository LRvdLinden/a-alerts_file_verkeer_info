// Builds data/hectopunten.json: every hectometre post on the roads of Rijkswaterstaat (A and N roads with a number),
// per road and carriageway side (Re/Li), from the NWB (Nationaal Wegenbestand) at PDOK (open data, WFS):
// the road sections (wegvakken) of wegbeheerder R give road number, route letter (A/N), side (rpeCode) and type
// (bstCode HR = main carriageway); the hectopunten give the posts with their section id.
//   node tools/maak_hectopunten.mjs
// Output: { gemaakt, bron, wegen: { "A1|Re": [[hm, lat, lon], ...] } }, hm in hectometres (315 = km 31,5), sorted.
// Posts with a letter (ramps, parallel roads) are left out; a section without side (#, one carriageway) counts for both.
import fs from "node:fs";

const WFS = "https://service.pdok.nl/rws/nwbwegen/wfs/v1_0";
const UA = { "user-agent": "A-Alerts verkeer (+https://a-alerts.nl)" };
const PAGINA = 1000;

async function pagina(params, start) {
  const u = new URL(WFS);
  const q = { service: "WFS", version: "2.0.0", request: "GetFeature", outputFormat: "application/json", srsName: "EPSG:4326", count: PAGINA, startIndex: start, ...params };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  for (let poging = 0; ; poging++) {
    try {
      const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()).features || [];
    } catch (e) { if (poging > 4) throw e; await new Promise((z) => setTimeout(z, 2000 * (poging + 1))); }
  }
}
async function alles(params, label) {
  const uit = [];
  for (let start = 0; ; start += PAGINA) {
    const f = await pagina(params, start);
    uit.push(...f);
    process.stderr.write(`\r${label}: ${uit.length}`);
    if (!f.length) break; // a page can hold a few less than asked (the WFS drops some), so read on until one is empty
  }
  process.stderr.write("\n");
  return uit;
}

const FILTER = "<Filter><PropertyIsEqualTo><PropertyName>wegbehsrt</PropertyName><Literal>R</Literal></PropertyIsEqualTo></Filter>";
const vakken = await alles({ typeNames: "wegvakken", FILTER, propertyName: "wvkId,wegnummer,routeltr,rpeCode,bstCode,hectoLttr" }, "wegvakken");
const vak = new Map();
for (const f of vakken) {
  const p = f.properties;
  if (!p.wegnummer || p.bstCode !== "HR" || (p.hectoLttr && p.hectoLttr !== "#")) continue;
  const letter = /^[AN]$/.test(p.routeltr) ? p.routeltr : null;
  if (!letter) continue;
  vak.set(Math.round(p.wvkId), { weg: letter + Number(p.wegnummer), rpe: p.rpeCode });
}
console.error("hoofdrijbaanvakken", vak.size);
// The WFS stops at startIndex 50.000: read the posts in tiles of half a degree (a post on a border twice is harmless).
const punten = [];
for (let lon = 3.0; lon < 7.5; lon += 0.5) for (let lat = 50.5; lat < 53.8; lat += 0.5)
  punten.push(...await alles({ typeNames: "hectopunten", bbox: `${lon},${lat},${lon + 0.5},${lat + 0.5},urn:ogc:def:crs:OGC:1.3:CRS84` }, `hectopunten ${lon} ${lat}`));
const wegen = {};
const zet = (k, hm, lat, lon) => (wegen[k] ||= new Map()).set(hm, [hm, +lat.toFixed(6), +lon.toFixed(6)]);
for (const f of punten) {
  const p = f.properties, v = vak.get(Math.round(p.wvkId));
  if (!v || (p.hectoLttr && p.hectoLttr !== "#")) continue;
  const [lon, lat] = f.geometry.coordinates[0];
  const hm = Math.round(Number(p.hectomtrng));
  const zijde = p.zijde === "Re" || p.zijde === "Li" ? p.zijde : v.rpe === "R" ? "Re" : v.rpe === "L" ? "Li" : null;
  if (zijde) zet(`${v.weg}|${zijde}`, hm, lat, lon);
  else { zet(`${v.weg}|Re`, hm, lat, lon); zet(`${v.weg}|Li`, hm, lat, lon); }
}
const uit = {};
let n = 0;
for (const k of Object.keys(wegen).sort()) { uit[k] = [...wegen[k].values()].sort((a, b) => a[0] - b[0]); n += uit[k].length; }
fs.writeFileSync(new URL("../data/hectopunten.json", import.meta.url), JSON.stringify({ gemaakt: new Date().toISOString().slice(0, 10), bron: "NWB Wegen (Rijkswaterstaat) via PDOK, open data", wegen: uit }));
console.error("wegen", Object.keys(uit).length, "palen", n);
