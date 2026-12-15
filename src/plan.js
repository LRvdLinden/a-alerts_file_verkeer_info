// The planning feed of the NDW (works and events, ~15 MB gzip, ~200 MB of XML): read as a stream, situation by
// situation, keeping only the ones in the region, so the free 512 MB instance never holds the whole file.
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { inRegio, leesSituatie, planCompact } from "./ndw.js";

export const PLAN_URL = "https://opendata.ndw.nu/planningsfeed_wegwerkzaamheden_en_evenementen.xml.gz";
const EIND = "</sit:situation>";

/**
 * Situations of a gzip stream (Node Readable) in the region → Map(id → situation). With nl = { gebied, kaart, now }:
 * every situation in the country also goes into nl.kaart in its compact form (planCompact), never as XML.
 */
export async function leesPlanStream(gz, gebied, nl = null) {
  const kaart = new Map();
  let buf = "";
  const unzip = gz.pipe(zlib.createGunzip());
  unzip.setEncoding("utf8");
  for await (const stuk of unzip) {
    buf += stuk;
    let e;
    while ((e = buf.indexOf(EIND)) >= 0) {
      const deel = buf.slice(0, e);
      buf = buf.slice(e + EIND.length);
      const s = deel.lastIndexOf("<sit:situation ");
      if (s < 0) continue;
      const sitXml = deel.slice(s);
      const id = (sitXml.match(/^<sit:situation\b[^>]*\bid="([^"]+)"/) || [])[1];
      if (!id) continue;
      const regio = inRegio(sitXml, gebied);
      if (!regio && !(nl && inRegio(sitXml, nl.gebied))) continue;
      const body = sitXml.slice(sitXml.indexOf(">") + 1);
      const sit = leesSituatie(body, id);
      if (regio) kaart.set(id, sit);
      // The id as a fresh string: a slice would keep the whole read buffer (megabytes) alive for every entry.
      if (nl) { try { nl.kaart.set(Buffer.from(id).toString(), planCompact(sit, nl.gebied, nl.now, regio)); } catch (e) { nl.fout = String(e.message || e); } }
    }
    if (buf.length > 4_000_000) buf = buf.slice(-2_000_000); // never a runaway buffer
  }
  return kaart;
}

/** Fetches and reads the planning feed (ETag: unchanged → null). */
export async function haalPlan(gebied, etag, ua, nlGebied = null) {
  const res = await fetch(PLAN_URL, { headers: { ...ua, ...(etag ? { "if-none-match": etag } : {}) }, signal: AbortSignal.timeout(120_000) });
  if (res.status === 304) return null;
  if (!res.ok) throw new Error(`planning HTTP ${res.status}`);
  const nl = nlGebied ? { gebied: nlGebied, kaart: new Map(), now: Date.now(), fout: null } : null;
  const kaart = await leesPlanStream(Readable.fromWeb(res.body), gebied, nl);
  return { kaart, etag: res.headers.get("etag"), nl: nl?.kaart || null };
}
