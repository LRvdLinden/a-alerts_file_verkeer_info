// The work of the A-Alerts verkeer service, in its own thread (started and watched by server.js): reads the NDW open data every minute, keeps the traffic items of the region (closures, roadworks,
// accidents, breakdowns, traffic jams) and the fixed speed cameras from OpenStreetMap, and hands them to the A-Alerts
// server (Cloudflare Worker) on GET /verkeer with a token. The worker asks every minute, which also keeps this free
// Koyeb instance awake. Nothing is written anywhere: this service only reads open data.
import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { parseActueelBeeld, gepland, inGebied, inStrook, strookWeg } from "./ndw.js";
import { haalPlan } from "./plan.js";
import { leesSites, leesSnelhedenStream, bepaalFiles, SITES_URL, SPEED_URL } from "./files.js";
import { VILD_VERSIE } from "./vild.js";
import { leesTrajecten, leesReistijden, bepaalReistijden, RT_SITES_URL, RT_URL } from "./reistijden.js";
import { flitsersUitOverpass } from "./flitsers.js";
import { MSI_URL, MSI_POS_URL, DRIP_URL, leesMsiPosities, parseMsi, parseDrip, wegFiles, bouwWeg } from "./weg.js";

// Region: north, south, east, west (default: Apeldoorn with the A1, A50, the villages and Teuge).
const [noord, zuid, oost, west] = (process.env.GEBIED || "52.30,52.05,6.10,5.70").split(",").map(Number);
// Precise: the municipal border of Apeldoorn incl. Teuge (same as on the A-Alerts map), with a 1 km margin.
const POLY = JSON.parse(fs.readFileSync(new URL("../data/werkgebied.json", import.meta.url), "utf8")).gebied[0];
// Plus Teuge (gemeente Voorst, incl. the airport) and the Voorst part of Klarenbeek.
const EXTRA = [{ naam: "Teuge", lat: 52.244, lon: 6.046, km: 2.5 }, { naam: "Klarenbeek", lat: 52.177, lon: 6.073, km: 1.5 }];
// Jams on the A1 (Barneveld–Deventer) and the A50 (Arnhem–Hattemerbroek) also count outside the municipality.
const STROOK = { noord: 52.50, zuid: 51.96, west: 5.50, oost: 6.25, wegen: ["A1", "A50"] };
const GEBIED = { noord, zuid, oost, west, poly: POLY, marge: 1, extra: EXTRA, strook: STROOK };
const NDW = "https://opendata.ndw.nu/actueel_beeld.xml.gz";
// All of the Netherlands (the current NDW picture only; planning, jams from loop detectors and speed cameras stay regional).
// Off with LANDELIJK=0. Every item gets "regio": true when it lies in the region of A-Alerts (same rules as before).
const LANDELIJK = process.env.LANDELIJK !== "0";
const NL = { noord: 53.7, zuid: 50.7, oost: 7.3, west: 3.3 };
const UA = { "user-agent": "A-Alerts verkeer (+https://a-alerts.nl)" };

const staat = { landelijk: [], items: [], gepland: [], plan: new Map(), planEtag: null, planAt: 0, planFout: null, flitsers: [], ndwTijd: null, opgehaald: null, fout: null, etag: null, json: null, flitsersAt: 0, ndwEtag: null,
  sites: new Map(), sitesAt: 0, snelEtag: null, files: [], fileStart: new Map(), filesFout: null, duur: {},
  trajecten: [], trajectenAt: 0, rtEtag: null, reistijden: [], reistijdenFout: null,
  // Motorway picture (weg.js): all loop sites of the Netherlands, matrix signs, DRIP panels, jams per carriageway.
  sitesNL: new Map(), wegFiles: [], msiPos: new Map(), msiPosAt: 0, msiEtag: null, matrix: [], dripEtag: null, drips: [], wegEtag: null, wegFout: null, msiTijd: null };
const straatCache = new Map();

/** Street and town of a spot from the PDOK Locatieserver (open data of the government), cached. */
async function straatBij(lat, lon) {
  const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
  if (straatCache.has(key)) return straatCache.get(key);
  const url = `https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse?lat=${lat}&lon=${lon}&type=weg&rows=1&fl=straatnaam,woonplaatsnaam,afstand`;
  let r = null;
  try {
    const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const d = (await res.json())?.response?.docs?.[0];
      if (d && (d.afstand == null || d.afstand < 150)) r = { weg: d.straatnaam || null, plaats: d.woonplaatsnaam || null };
    }
  } catch { return null; } // not cached: try again next round
  straatCache.set(key, r);
  if (straatCache.size > 5000) straatCache.delete(straatCache.keys().next().value);
  return r;
}

function publiceer() {
  // Jams from the loop detectors, unless the NDW itself reports a jam on that road and direction.
  const ndwFile = new Set(staat.items.filter((v) => v.soort === "file" && v.weg).map((v) => `${v.weg}|${v.richting}`));
  // A jam from the loop detectors is dropped when Rijkswaterstaat already reports one on that road in that direction,
  // or one on the same road within 6 km (the two sources name the direction after different towns).
  const officieel = staat.items.filter((i) => i.soort === "file");
  const dichtbij = (f) => officieel.some((i) => i.weg === f.weg && Math.hypot((i.lat - f.lat) * 111, (i.lon - f.lon) * 68) < 6);
  const items = [...staat.items, ...staat.files.filter((f) => !ndwFile.has(`${f.weg}|${f.richting}`) && !dichtbij(f))];
  const body = { bijgewerkt: staat.ndwTijd, opgehaald: staat.opgehaald, gebied: { noord, zuid, oost, west }, items, gepland: staat.gepland, flitsers: staat.flitsers, reistijden: staat.reistijden };
  const json = JSON.stringify(body);
  const etag = `"${crypto.createHash("sha1").update(JSON.stringify([items, staat.gepland, staat.flitsers, staat.reistijden.map((r) => [r.id, r.minuten, r.vertraging_min])])).digest("base64url").slice(0, 16)}"`;
  staat.json = json; staat.etag = etag;
  // The national list: the region items (with "regio": true) plus everything else in the Netherlands from the NDW.
  let landelijk = null;
  if (LANDELIJK) {
    const ids = new Set(items.map((i) => i.id));
    const alle = [...items.map((i) => ({ ...i, regio: true })), ...staat.landelijk.filter((i) => !ids.has(i.id)).map((i) => ({ ...i, regio: false }))];
    const lj = JSON.stringify({ ...body, landelijk: true, items: alle });
    landelijk = { json: lj, etag: `"${crypto.createHash("sha1").update(lj).digest("base64url").slice(0, 16)}"` };
  }
  parentPort?.postMessage({ lijst: { json, etag, opgehaald: staat.opgehaald, landelijk } });
}

/** What /health shows, sent to the main thread after every round (and as a sign of life at its start). */
function meld(extra = {}) {
  parentPort?.postMessage({ gezond: { items: staat.items.length, landelijk: staat.landelijk.length, gepland: staat.gepland.length, planning: staat.plan.size, flitsers: staat.flitsers.length,
    opgehaald: staat.opgehaald, fout: staat.fout, planFout: staat.planFout, meetpunten: staat.sites.size, files: staat.files.length, filesFout: staat.filesFout,
    trajecten: staat.trajecten.length, weg: staat.wegTelling || null, wegFout: staat.wegFout, meetpuntenNL: staat.sitesNL.size, msiPosities: staat.msiPos.size, reistijden: staat.reistijden.map((r) => `${r.id} ${r.minuten} min (+${r.vertraging_min})`), reistijdenFout: staat.reistijdenFout,
    duur: staat.duur, rss: Math.round(process.memoryUsage().rss / 1e6), vild: VILD_VERSIE }, laatsteOk, ...extra });
}

/** Street and town for items without a road number (municipal roads): "Anklaarseweg", "Apeldoorn". */
async function straten(items, max = 15) {
  let nieuw = 0;
  for (const i of items) {
    const key = `${i.lat.toFixed(4)},${i.lon.toFixed(4)}`;
    if (!straatCache.has(key) && nieuw++ >= max) continue;
    const s = await straatBij(i.lat, i.lon);
    if (!s) continue;
    i.plaats = s.plaats;
    if (!i.kop) { i.weg = s.weg; i.kop = s.weg || null; }
  }
}

let bezig = false, bezigSinds = 0, laatsteOk = Date.now();
async function ronde() {
  if (bezig) return; // a slow round (first read of the planning feed) never overlaps the next one
  bezig = true; bezigSinds = Date.now();
  meld({ start: true });
  try { await rondeInner(); } finally { bezig = false; staat.duur.ronde = Date.now() - bezigSinds; meld(); }
}

// Watchdog inside this thread: a round that hangs for 6 minutes, or no fresh NDW data for 15 minutes, ends this thread
// (process.exit in a worker thread ends only the thread); server.js then starts a fresh one. A thread that is stuck so
// badly that this timer cannot run is ended by server.js itself.
setInterval(() => {
  if (bezig && Date.now() - bezigSinds > 6 * 60_000) { console.error("[watchdog] ronde hangt, werker stopt"); process.exit(1); }
  if (Date.now() - laatsteOk > 15 * 60_000) { console.error("[watchdog] 15 min geen NDW-data, werker stopt"); process.exit(1); }
}, 30_000).unref();
setInterval(() => { const m = process.memoryUsage(); console.log(`[geheugen] rss ${Math.round(m.rss / 1e6)} MB, heap ${Math.round(m.heapUsed / 1e6)} MB`); }, 30 * 60_000).unref();

// Jams: the v3 site table once a day (2 MB, 160 MB as text, streamed), the measured speeds every minute (about 1 MB).
async function filesRonde() {
  try {
    if (!staat.sites.size || Date.now() - staat.sitesAt > 24 * 3600_000) {
      const r = await fetch(SITES_URL, { headers: UA, signal: AbortSignal.timeout(120_000) });
      if (!r.ok) throw new Error(`meetpunten HTTP ${r.status}`);
      const nl = new Map();
      const sites = await leesSites(Readable.fromWeb(r.body), GEBIED, nl);
      if (sites.size) { staat.sites = sites; staat.sitesAt = Date.now(); }
      if (nl.size) staat.sitesNL = nl;
    }
    const res = await fetch(SPEED_URL, { headers: { ...UA, ...(staat.snelEtag ? { "if-none-match": staat.snelEtag } : {}) }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 304) return;
    if (!res.ok) throw new Error(`snelheden HTTP ${res.status}`);
    // All sites of the Netherlands (a superset of the region): the region jams below, the jams per carriageway for /weg.
    const snel = await leesSnelhedenStream(Readable.fromWeb(res.body), staat.sitesNL.size ? staat.sitesNL : staat.sites);
    try { staat.wegFiles = wegFiles(staat.sitesNL, snel); } catch (e) { console.error("[weg files]", e.message || e); }
    const files = bepaalFiles(staat.sites, snel, Date.now(), staat.fileStart);
    staat.fileStart = new Map(files.map((f) => [f.id, f.start]));
    staat.files = files;
    staat.snelEtag = res.headers.get("etag");
    staat.filesFout = null;
  } catch (e) { staat.filesFout = String(e.message || e); console.error("[files]", staat.filesFout); }
}

// Travel times on the A1 and A50: the stretches once a day (120 MB as text, streamed), the measured times every minute.
async function reistijdenRonde() {
  try {
    if (!staat.trajecten.length || Date.now() - staat.trajectenAt > 24 * 3600_000) {
      const r = await fetch(RT_SITES_URL, { headers: UA, signal: AbortSignal.timeout(180_000) });
      if (!r.ok) throw new Error(`trajecten HTTP ${r.status}`);
      const t = await leesTrajecten(Readable.fromWeb(r.body), GEBIED);
      if (t.length) { staat.trajecten = t; staat.trajectenAt = Date.now(); }
    }
    if (!staat.trajecten.length) return;
    const res = await fetch(RT_URL, { headers: { ...UA, ...(staat.rtEtag ? { "if-none-match": staat.rtEtag } : {}) }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 304) return;
    if (!res.ok) throw new Error(`reistijden HTTP ${res.status}`);
    const ids = new Set(staat.trajecten.flatMap((t) => t.stukken.map((s) => s.id)));
    const tijden = await leesReistijden(Readable.fromWeb(res.body), ids);
    staat.reistijden = bepaalReistijden(staat.trajecten, tijden);
    staat.rtEtag = res.headers.get("etag");
    staat.reistijdenFout = null;
  } catch (e) { staat.reistijdenFout = String(e.message || e); console.error("[reistijden]", staat.reistijdenFout); }
}

// Motorway picture: lane sign positions once a day (1 MB zip), the matrix signs (1 MB) and DRIP panels (0.5 MB) every
// minute when changed. Sent to the main thread as one JSON (GET /weg) plus the DRIP images (GET /drip/<id>.png).
async function wegRonde() {
  try {
    if (!staat.msiPos.size || Date.now() - staat.msiPosAt > 24 * 3600_000) {
      try {
        const r = await fetch(MSI_POS_URL, { headers: UA, signal: AbortSignal.timeout(60_000) });
        if (!r.ok) throw new Error(`MSI-posities HTTP ${r.status}`);
        const pos = leesMsiPosities(Buffer.from(await r.arrayBuffer()));
        if (pos.size) { staat.msiPos = pos; staat.msiEtag = null; }
        staat.msiPosAt = Date.now();
      } catch (e) { staat.msiPosAt = Date.now() - 23 * 3600_000; throw e; } // again in an hour
    }
    const haal = async (url, etag) => {
      const r = await fetch(url, { headers: { ...UA, ...(etag ? { "if-none-match": etag } : {}) }, signal: AbortSignal.timeout(30_000) });
      if (r.status === 304) return null;
      if (!r.ok) throw new Error(`${url.split("/").pop()} HTTP ${r.status}`);
      return { xml: zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString("utf8"), etag: r.headers.get("etag") };
    };
    const msi = await haal(MSI_URL, staat.msiEtag);
    if (msi) { staat.matrix = parseMsi(msi.xml, staat.msiPos); staat.msiEtag = msi.etag; staat.msiTijd = new Date().toISOString(); }
    let nieuweBeelden = false;
    const drip = await haal(DRIP_URL, staat.dripEtag);
    if (drip) { staat.drips = parseDrip(drip.xml); staat.dripEtag = drip.etag; nieuweBeelden = true; }
    const { data, beelden } = bouwWeg({ matrix: staat.matrix, drips: staat.drips, files: staat.wegFiles, bijgewerkt: staat.msiTijd || new Date().toISOString() });
    const inhoud = JSON.stringify([data.matrix, data.tekstborden, data.file]);
    const etag = `"${crypto.createHash("sha1").update(inhoud).digest("base64url").slice(0, 16)}"`;
    staat.wegFout = null;
    staat.wegTelling = { matrix: data.matrix.length, tekstborden: data.tekstborden.length, wegFile: data.file.length, palen: data.palen.length };
    if (etag === staat.wegEtag && !nieuweBeelden) return;
    staat.wegEtag = etag;
    parentPort?.postMessage({ weg: { json: JSON.stringify(data), etag }, ...(nieuweBeelden ? { beelden: [...beelden].map(([id, b]) => [id, b.hash, b.png]) } : {}) });
  } catch (e) { staat.wegFout = String(e.message || e); console.error("[weg]", staat.wegFout); }
}

async function rondeInner() {
  let planNieuw = false;
  const t0 = Date.now();
  await filesRonde();
  staat.duur.files = Date.now() - t0;
  const t1 = Date.now();
  await reistijdenRonde();
  staat.duur.reistijden = Date.now() - t1;
  const t2 = Date.now();
  await wegRonde();
  staat.duur.weg = Date.now() - t2;
  // Speed cameras: twice a day is plenty (they rarely change).
  // In the background: a slow Overpass server never holds up the traffic.
  if (Date.now() - staat.flitsersAt > 12 * 3600_000) {
    staat.flitsersAt = Date.now();
    flitsersUitOverpass(GEBIED).then((f) => { staat.flitsers = f.filter((x) => inGebied([x.lat, x.lon], GEBIED)); publiceer(); })
      .catch((e) => { console.error("[flitsers]", e.message || e); staat.flitsersAt = Date.now() - 11 * 3600_000; }); // retry in an hour
  }
  // Planning feed (cause, comments, time slots, and what is planned): every 10 minutes, as a stream.
  if (Date.now() - staat.planAt > 10 * 60_000) {
    try {
      const r = await haalPlan(GEBIED, staat.planEtag, UA);
      if (r) { staat.plan = r.kaart; staat.planEtag = r.etag; planNieuw = true; }
      staat.planAt = Date.now(); staat.planFout = null;
    } catch (e) { staat.planFout = String(e.message || e); staat.planAt = Date.now() - 7 * 60_000; console.error("[planning]", staat.planFout); }
  }
  try {
    const res = await fetch(NDW, { headers: { ...UA, ...(staat.ndwEtag ? { "if-none-match": staat.ndwEtag } : {}) }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 304 && !(planNieuw && staat.xml)) { staat.opgehaald = new Date().toISOString(); staat.fout = null; laatsteOk = Date.now(); publiceer(); return; }
    if (res.status !== 304 && !res.ok) throw new Error(`NDW HTTP ${res.status}`);
    // Unchanged NDW file but a new planning feed: read the kept file again with the new planning.
    const xml = res.status === 304 ? staat.xml : zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
    staat.xml = xml;
    const items = parseActueelBeeld(xml, GEBIED, Date.now(), staat.plan);
    // The rest of the Netherlands: same reading, without the region filter (no street lookups for these).
    if (LANDELIJK) { try { staat.landelijk = parseActueelBeeld(xml, NL, Date.now(), staat.plan); } catch (e) { console.error("[landelijk]", e.message || e); } }
    const komt = gepland(staat.plan, GEBIED);
    // Street names: at most 15 new lookups per round (the rest follows next minute).
    await straten(items, 15);
    await straten(komt, 10);
    staat.items = items;
    staat.gepland = komt;
    staat.ndwTijd = (xml.match(/<com:publicationTime>([^<]+)</) || [])[1] || null;
    if (res.status !== 304) staat.ndwEtag = res.headers.get("etag");
    staat.opgehaald = new Date().toISOString();
    staat.fout = null;
    laatsteOk = Date.now();
  } catch (e) {
    staat.fout = String(e.message || e);
    console.error("[ndw]", staat.fout);
  }
  publiceer();
}

await ronde();
setInterval(ronde, 60_000);
