// All of the Netherlands for devices with nationwide access: the region's own output must stay exactly as it was.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { parseActueelBeeld, gepland, geplandLandelijk, planCompact, leesSituatie } from "../src/ndw.js";
import { leesPlanStream } from "../src/plan.js";
import { bepaalFiles } from "../src/files.js";
import { reistijdenGebied, bepaalReistijden } from "../src/reistijden.js";

const GEBIED = { noord: 52.33, zuid: 52.05, oost: 6.15, west: 5.75 };
const NL = { noord: 53.7, zuid: 50.7, oost: 7.3, west: 3.3 };
const NU = Date.parse("2026-11-10T12:00:00Z");
const sit = (id, lat, lon, start) => `<sit:situation id="${id}" version="1"><sit:situationRecord xsi:type="sit:RoadOrCarriagewayOrLaneManagement" id="${id}_1" version="1">
  <sit:validity><com:validityTimeSpecification><com:overallStartTime>${start}</com:overallStartTime><com:overallEndTime>2026-11-13T16:00:00Z</com:overallEndTime></com:validityTimeSpecification></sit:validity>
  <sit:locationReference><loc:gmlLineString><loc:posList>${lat} ${lon} ${lat + 0.001} ${lon + 0.002}</loc:posList></loc:gmlLineString></sit:locationReference>
  <sit:roadOrCarriagewayOrLaneManagementType>carriagewayClosures</sit:roadOrCarriagewayOrLaneManagementType></sit:situationRecord></sit:situation>`;
const feed = `<d2:payload>${sit("R1", 52.21, 5.96, "2026-11-12T06:00:00Z")}${sit("U1", 51.9, 4.4, "2026-11-12T07:00:00Z")}${sit("U2", 53.2, 6.5, "2026-12-30T07:00:00Z")}</d2:payload>`;

test("planning: the region map stays the same, the national one is compact and has the rest", async () => {
  const gz = () => Readable.from([zlib.gzipSync(feed)]);
  const alleen = await leesPlanStream(gz(), GEBIED);
  const nl = { gebied: NL, kaart: new Map(), now: NU };
  const met = await leesPlanStream(gz(), GEBIED, nl);
  assert.deepEqual([...met.keys()], [...alleen.keys()]);
  assert.deepEqual(gepland(met, GEBIED, NU), gepland(alleen, GEBIED, NU));
  assert.deepEqual([...nl.kaart.keys()], ["R1", "U1", "U2"]);
  assert.ok(!("records" in nl.kaart.get("U1")) && nl.kaart.get("U1").det);
  assert.equal(nl.kaart.get("R1").regio, true);
  assert.equal(nl.kaart.get("U1").regio, false);
  const g = geplandLandelijk(nl.kaart, NU);
  assert.deepEqual(g.map((i) => i.id), ["R1", "U1"]); // U2 starts after 7 days
  // The compact entry gives the same details as the full situation.
  const vol = leesSituatie(sit("U1", 51.9, 4.4, "2026-11-12T07:00:00Z").replace(/^<sit:situation[^>]*>/, ""), "U1");
  assert.deepEqual(planCompact(vol, NL, NU).item, g[1]);
});

test("national current picture: a compact planning entry is read like a situation", () => {
  const xml = zlib.gunzipSync(fs.readFileSync(new URL("./fixtures/actueel_beeld.xml.gz", import.meta.url))).toString();
  const nu = Date.parse("2026-11-10T10:35:00Z");
  assert.deepEqual(parseActueelBeeld(xml, GEBIED, nu, { get: () => undefined }), parseActueelBeeld(xml, GEBIED, nu, null));
});

test("jams: the national list names every jam after its own spot", () => {
  const sites = new Map();
  for (let i = 0; i < 6; i++) sites.set(`s${i}`, { id: `s${i}`, lat: 52 + i * 0.01, lon: 5, loc: "1", richting: "positive", weg: "A1", naar: i < 3 ? "Hier" : "Ver", vanaf: "Begin", km: 10 + i });
  const snel = new Map([["s0", 20], ["s1", 20], ["s2", 30]]);
  const regio = bepaalFiles(sites, snel, NU);
  const nl = bepaalFiles(sites, snel, NU, new Map(), { doorgaand: false });
  assert.equal(regio.length, 1); assert.equal(nl.length, 1);
  assert.equal(regio[0].richting, "Ver");
  assert.equal(nl[0].richting, "Hier");
});

test("travel times per area: pieces per road and side, split where stretches are missing", () => {
  const st = (id, km, la) => ({ id, k: "001hrr", km, lengte: 1000, variant: "ra0", van: [la, 5], tot: [la + 0.009, 5] });
  const nl = new Map([["a", st("A", 85.0, 52.0)], ["b", st("B", 86.0, 52.009)], ["c", st("C", 95.0, 52.1)]]);
  const tijden = new Map([["A", 60], ["B", 60], ["C", 120]]);
  const alles = reistijdenGebied(nl, tijden, null, "2026-11-10T12:00:00Z");
  const klein = reistijdenGebied(nl, tijden, ([la]) => la < 52.05, "2026-11-10T12:00:00Z");
  assert.equal(alles.length, 2); // A+B touch, C is on its own
  assert.equal(klein.length, 1);
  assert.equal(klein[0].weg, "A1");
  assert.equal(klein[0].lengte_km, 2);
  assert.equal(klein[0].minuten, 2);
  assert.deepEqual(bepaalReistijden([], tijden), []);
});
