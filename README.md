# A-Alerts verkeer

Kleine service die elke minuut de open data van de NDW leest en het verkeer in de regio Apeldoorn klaarzet voor A-Alerts:

- **Afsluitingen en werk**: afgesloten wegen (ook van de gemeente), rijstroken dicht, werkzaamheden, pijlwagens.
- **Ongevallen en pech**: ongevallen, voertuigen met pech, stilstaande voertuigen, obstakels of lading op de weg.
- **Files met vertraging**: langzaam rijdend of stilstaand verkeer van Rijkswaterstaat, met lengte en vertraging.
- **Flitsers**: vaste flitsers en trajectcontroles uit OpenStreetMap. Mobiele controles staan in geen enkele open bron.

Per melding: wegnummer, richting en traject ("A1 richting Amersfoort, tussen afrit 22 Twello en afrit 18 Kootwijk"),
rijstroken open, tijdelijke maximumsnelheid, oorzaak ("Groot onderhoud A1", "Kabels / leidingen"), toelichting
("Weg dicht in beide richtingen"), hinder, tijdvakken (bijvoorbeeld 's nachts), omleiding en einde. Plus **Gepland**:
werkzaamheden en afsluitingen die in de komende 7 dagen beginnen.

Bronnen: [NDW open data](https://opendata.ndw.nu/) (`actueel_beeld.xml.gz` elke minuut, de planningsfeed
`planningsfeed_wegwerkzaamheden_en_evenementen.xml.gz` elke 10 minuten als stream, en de VILD-locatietabel in
`data/vild.json`, gemaakt met `tools/maak_vild.py`), straatnamen via de
[PDOK Locatieserver](https://www.pdok.nl/) en flitsers via OpenStreetMap (© OpenStreetMap-bijdragers, ODbL).
Geen gegevens van ANWB, Flitsmeister of andere apps.

## Hoe het werkt

1. De service haalt elke minuut `actueel_beeld.xml.gz` op (alleen als het bestand veranderd is), filtert op het gebied
   en maakt er een kleine lijst van (`src/ndw.js`).
2. De A-Alerts-server (Cloudflare Worker) vraagt elke minuut `GET /verkeer` op met het token. Daardoor blijft de gratis
   Koyeb-server ook wakker (die slaapt na een uur zonder verzoeken).
3. De app, de website en Homey lezen het verkeer bij de A-Alerts-server (`/v1/verkeer`), nooit hier.

| Pad | Wat |
|---|---|
| `GET /health` | Openbaar: aantal items, laatste ophaaltijd, fout |
| `GET /verkeer` | Met `Authorization: Bearer <VERKEER_TOKEN>`: de lijst van de regio (ETag, 304 als niets veranderd is) |
| `GET /verkeer?landelijk=1` | Zelfde token: heel Nederland uit het actuele beeld van de NDW; elk item heeft `regio: true/false`. Planning, files uit meetlussen en flitsers blijven regionaal. Uit met `LANDELIJK=0` |

## Koyeb (gratis), eenmalig

1. Maak een account op [koyeb.com](https://www.koyeb.com) en koppel GitHub (alleen deze repo).
2. **Create Service → GitHub →** `LRvdLinden/a-alerts_file_verkeer_info`, branch `main`.
3. Builder: **Dockerfile** (staat in de repo).
4. Instance: **Free**, regio **Frankfurt**.
5. Port: **8000**, protocol HTTP, health check `/health`.
6. Environment variable: `VERKEER_TOKEN` = een lange willekeurige tekst (als **Secret**). Geef hetzelfde token aan de
   A-Alerts-server als GitHub-secret `VERKEER_TOKEN`, met het adres van de service als `VERKEER_URL`
   (bijvoorbeeld `https://<naam>.koyeb.app`).
7. Optioneel `GEBIED` = `noord,zuid,oost,west` in graden (standaard `52.30,52.05,6.10,5.70`, een snelle eerste controle). Daarna telt de gemeentegrens van Apeldoorn incl. Teuge (`data/werkgebied.json`, dezelfde als op de kaart) met 1 km marge, plus Teuge (incl. vliegveld) en Klarenbeek.
8. Deploy. Controleer `https://<naam>.koyeb.app/health`.

## Ontwikkelen

```bash
npm test                 # parser en flitsers met een echt NDW-bestand uit test/fixtures
VERKEER_TOKEN=proef npm start
curl -H "Authorization: Bearer proef" localhost:8000/verkeer
```

De GitHub Action **Test** draait de tests en daarna de service één ronde tegen de live open data.


## /adsb (helikopters)

`GET /adsb?lat=&lon=&nm=` met hetzelfde Bearer-token: dezelfde vraag aan adsb.lol (ODbL) vanaf het adres van deze service, 10 seconden in de cache. De A-Alerts Worker gebruikt dit als adsb.lol de gedeelde Cloudflare-adressen weigert (HTTP 429).


## Files uit meetlussen

Het NDW meldt zelf bijna geen gewone files. Daarom berekent de service ze uit de open NDW-meetlussen: de meetpunten op de hoofdrijbanen in het gebied (`snelheden_en_intensiteiten_configuratie_meetlocaties`, DATEX II v3, 1× per dag) en elke minuut de gemeten snelheden (`snelheden_en_intensiteiten_meetgegevens`, gestreamd). De v3-meetpuntentabel heeft alleen coördinaten; weg, richting en traject komen uit `data/meetpunten.json` (ALERT-C-locatie per meetpunt, gemaakt met `tools/maak_meetpunten.mjs` uit de oude v2.3-tabel; een nieuw meetpunt leent die van het dichtstbijzijnde bekende meetpunt op dezelfde weg en rijbaan). De v2.3-bestanden `measurement_current` en `trafficspeed` stoppen op 9 februari 2027. Twee of meer meetpunten achter elkaar onder 50 km/u op dezelfde weg en rijrichting = file (onder 25 km/u: stilstaand verkeer), met lengte, vertraging t.o.v. 100 km/u (A) of 80 km/u (N), traject uit de VILD-tabel en de kop van de file als positie. Meldt het NDW zelf een file op die weg en richting, dan telt die. `/health` toont `meetpunten`, `files` en `filesFout`.

## Reistijden A1 en A50

Elke minuut de gemeten reistijd per wegvak van Rijkswaterstaat (`reistijden_meetgegevens`, DATEX II v3; wegvakken 1× per dag uit `reistijden_configuratie_meetlocaties`), opgeteld per weg en rijrichting door het werkgebied: `reistijden` in `/verkeer` met per richting `weg`, `richting`, `van`, `tot`, `lengte_km`, `minuten`, `normaal_minuten` (bij 100 km/u) en `vertraging_min`. `/health` toont `trajecten` en `reistijden`.

## Toezicht (sinds 14-11-2026)
`src/server.js` beantwoordt alleen HTTP en houdt toezicht; het ophalen en verwerken van de NDW-bestanden draait in een eigen thread (`src/werk.js`). Geeft die thread 5 minuten geen teken van leven, crasht hij of raakt zijn geheugen vol, dan wordt hij gestopt en opnieuw gestart. Het proces zelf stopt nooit meer, dus `/health` blijft antwoorden. `/health` toont `herstarts` en `laatsteHerstart` (wanneer en waarom).
