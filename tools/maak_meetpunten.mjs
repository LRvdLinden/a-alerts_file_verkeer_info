// Builds data/meetpunten.json: for every Rijkswaterstaat loop site on a main carriageway its ALERT-C location and
// direction, taken from the old DATEX II v2.3 site table (measurement_current). The new v3 site table has only
// coordinates, so the road names and stretches ("A1 richting Deventer, tussen ...") come from this table.
// Run once while the v2.3 file still exists (until 9 February 2027):  node tools/maak_meetpunten.mjs [measurement_current.xml.gz]
import fs from "node:fs";
import zlib from "node:zlib";

const bron = process.argv[2];
const gz = bron ? fs.readFileSync(bron) : Buffer.from(await (await fetch("https://opendata.ndw.nu/measurement_current.xml.gz")).arrayBuffer());
const xml = zlib.gunzipSync(gz).toString("utf8");
const uit = {};
for (const rec of xml.split("<measurementSiteRecord ").slice(1)) {
  const id = /^id="([^"]+)"/.exec(rec)?.[1];
  if (!id || !/^RWS01_MONIBAS_\d{4}hr[lr]\d{4}/.test(id)) continue;
  if (!/<carriageway>mainCarriageway</.test(rec)) continue;
  const loc = Number(/<alertCMethod4PrimaryPointLocation><alertCLocation><specificLocation>(\d+)/.exec(rec)?.[1]);
  const richting = /<alertCDirectionCoded>(\w+)</.exec(rec)?.[1];
  if (!loc || !richting) continue;
  uit[id] = [loc, richting === "positive" ? 1 : 0];
}
fs.writeFileSync(new URL("../data/meetpunten.json", import.meta.url), JSON.stringify({ gemaakt: new Date().toISOString().slice(0, 10), bron: "measurement_current (DATEX II v2.3)", meetpunten: uit }));
console.log(Object.keys(uit).length, "meetpunten");
