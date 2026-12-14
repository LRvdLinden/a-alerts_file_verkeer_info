import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { parseMsi, parseDrip, positie, wegFiles, bouwWeg, siteSleutel, pngLeeg } from "../src/weg.js";

const ev = (id, road, cw, lane, km, display) =>
  `<event><ts_event>2026-12-14T18:00:00Z</ts_event><ts_state>2026-12-14T18:00:00Z</ts_state><sign_id><uuid>${id}</uuid></sign_id><lanelocation><road>${road}</road><carriageway>${cw}</carriageway><lane>${lane}</lane><km>${km}</km></lanelocation></event>` +
  `<event><ts_event>2026-12-14T19:01:00Z</ts_event><ts_state>2026-12-14T19:01:00Z</ts_state><sign_id><uuid>${id}</uuid></sign_id><display>${display}</display></event>`;

test("matrix signs: one per gantry, images per lane, empty gantries left out", () => {
  const xml = ev("a", "A1", "R", 1, "85.0", '<speedlimit flashing="false" red_ring="true">70</speedlimit>') +
    ev("b", "A1", "R", 2, "85.0", '<lane_closed_ahead flashing="true"><merge_left/></lane_closed_ahead>') +
    ev("c", "A1", "R", 3, "85.01", '<lane_closed flashing="false"/>') +
    ev("d", "A1", "L", 1, "85.0", '<blank flashing="false"/>') +
    ev("e", "A1", "L", 2, "85.0", '<blank flashing="false"/>');
  const m = parseMsi(xml);
  assert.equal(m.length, 1);
  const b = m[0];
  assert.equal(b.weg, "A1"); assert.equal(b.zijde, "Re");
  assert.deepEqual(b.rijstroken, [{ nr: 1, beeld: "snelheid", waarde: 70, rood: true }, { nr: 2, beeld: "pijl", pijl: "links" }, { nr: 3, beeld: "kruis" }]);
  // On the A1 near Apeldoorn, Re drives east (towards Deventer).
  assert.ok(b.lat > 52.1 && b.lat < 52.25 && b.lon > 5.9 && b.lon < 6.1, `${b.lat},${b.lon}`);
  assert.ok(b.richting > 45 && b.richting < 135, String(b.richting));
});

test("hectometre posts: Re lies to the right of its direction of travel, Li drives the other way", () => {
  const re = positie("A1", "Re", 85), li = positie("A1", "Li", 85);
  assert.ok(re && li);
  assert.ok(Math.abs(((re.richting - li.richting + 540) % 360) - 180) > 150);
  // Re to the right of eastbound traffic = south of the Li carriageway here.
  assert.ok(re.lat < li.lat);
});

test("jams per carriageway: standing and slow pieces with a line in driving direction", () => {
  const sites = new Map(), snel = new Map();
  for (let km = 80; km <= 86; km += 0.5) {
    const id = `RWS01_MONIBAS_0011hrr${String(Math.round(km * 10)).padStart(4, "0")}ra`;
    sites.set(id, siteSleutel(id));
    snel.set(id, km >= 81 && km < 83 ? 12 : km >= 83 && km <= 84 ? 40 : 100);
  }
  const f = wegFiles(sites, snel);
  assert.deepEqual(f.map((x) => x.niveau), ["stilstaand", "langzaam"]);
  assert.equal(f[0].snelheid, 12);
  assert.ok(f[0].lijn.length > 5 && f[0].lijn[0][1] < f[0].lijn.at(-1)[1]); // eastwards
  const w = bouwWeg({ files: f }).data;
  assert.ok(w.palen.some((p) => p.km === 82.5 && p.zijde === "Re") && w.palen.some((p) => p.km === 82.5 && p.zijde === "Li"));
  assert.ok(w.palen.every((p) => (p.km * 10) % 5 === 0));
  assert.ok(!("van" in w.file[0]));
});

test("DRIP: text lines, empty panels left out", () => {
  const png = (w, h, fill) => { // a tiny greyscale PNG
    const crcT = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
    const crc = (b) => { let c = -1; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
    const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
    const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 0;
    const raw = Buffer.concat(Array.from({ length: h }, (_, y) => Buffer.from([0, ...Array.from({ length: w }, (_, x) => fill(x, y))])));
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  };
  assert.equal(pngLeeg(png(8, 4, () => 0)), true);
  assert.equal(pngLeeg(png(8, 4, (x, y) => (x === 3 && y === 2 ? 255 : 0))), true); // one stray dot: still empty
  assert.equal(pngLeeg(png(64, 8, (x, y) => (x % 2 && y > 2 ? 255 : 0))), false);
  const ctl = (id) => `<vms:vmsController id="NDW02_${id}" version="6"><vms:description><com:values><com:value lang="nl">A1-Re-85,0</com:value></com:values></vms:description><loc:pointByCoordinates><loc:bearing>80</loc:bearing><loc:pointCoordinates><loc:latitude>52.2</loc:latitude><loc:longitude>5.95</loc:longitude></loc:pointCoordinates></loc:pointByCoordinates></vms:vmsController>`;
  const st = (id, regels, img) => `<vms:vmsControllerStatus><vms:vmsControllerReference targetClass="vms:VmsController" id="NDW02_${id}" version="6"/><vms:workingStatus>working</vms:workingStatus>` +
    regels.map((r) => `<vms:textLine><vms:textLine><vms:textLine>${r}</vms:textLine></vms:textLine></vms:textLine>`).join("") + (img ? `<vms:imageData>${img.toString("base64")}</vms:imageData>` : "") + `</vms:vmsControllerStatus>`;
  const xml = ctl("aaaaaaaa-1") + ctl("bbbbbbbb-2") + ctl("cccccccc-3") +
    st("aaaaaaaa-1", ["ONGEVAL", "", "FILE 3 KM"]) + st("bbbbbbbb-2", [""], png(8, 4, () => 0)) + st("cccccccc-3", [], png(64, 8, (x) => (x * 4) % 256));
  const d = parseDrip(xml);
  assert.deepEqual(d.map((x) => x.id), ["aaaaaaaa-1", "cccccccc-3"]);
  assert.deepEqual(d[0].regels, ["ONGEVAL", "FILE 3 KM"]);
  const w = bouwWeg({ drips: d });
  assert.equal(w.data.tekstborden[1].afbeelding.length, 10);
  assert.ok(w.beelden.get("cccccccc-3").png.length > 20);
});
