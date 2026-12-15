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
| `GET /weg` | Zelfde token: het snelwegbeeld van heel Nederland (hectometerpalen, matrixborden, tekstborden, file per rijbaan), zie hieronder. ETag/304 en gzip |
| `GET /drip/<id>.png` | Zelfde token: het beeld van een tekstbord (DRIP), zoals het NDW het levert |
| `GET /verkeer?landelijk=1` | Zelfde token: heel Nederland uit het actuele beeld van de NDW plus de files uit meetlussen in heel Nederland; elk item heeft `regio: true/false`. `gepland`, `flitsers` en `reistijden` in dit antwoord blijven die van de regio. Uit met `LANDELIJK=0` |
| `GET /verkeer/nl` | Zelfde token: `gepland` (werk en afsluitingen die in de komende 7 dagen beginnen) en `flitsers` van heel Nederland, elk met `regio`. ETag/304 en gzip; verandert hooguit eens per 10 minuten |
| `GET /reistijden?nl=1` · `?lat=&lon=&km=` (km 1–150) · `?bbox=west,zuid,oost,noord` | Zelfde token: reistijden op aanvraag per gebied (alle snelwegen; per weg en rijbaan, gesplitst waar wegvakken ontbreken), velden als `reistijden` in `/verkeer`. Afgerond per ~1 km en een minuut bewaard |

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


## Snelwegbeeld (`/weg`, sinds 14-12-2026, A-Alerts 2.1.0)

Voor de kaart bij een melding op of naast een snelweg: wat er op de matrixborden en tekstborden staat, waar file staat
per rijbaan en de hectometerpalen eromheen. Heel Nederland in één antwoord; api.a-alerts.nl haalt het elke minuut op
(cron `verkeer`) en geeft per gebied alleen het stukje (`GET /v1/verkeer/weg?lat=&lon=&r=` of `?bbox=`, met token).

| Veld | Bron en werking |
|---|---|
| `matrix` | `Matrixsignaalinformatie.xml.gz` (NDW, elke minuut als hij veranderd is): per rijstrook weg, rijbaan, rijstrook, km en beeld. Eén bord per portaal (zelfde weg en rijbaan, km binnen 40 m), alleen als er iets op staat. Beeld per rijstrook: `snelheid` (`waarde`, `rood` = rode ring), `kruis`, `pijl` (`links`/`rechts`), `einde`, `open`, `leeg`. Positie en rijrichting uit `ndw_msi_shapefiles_latest.zip` (1× per dag, positie en koers van elk bord, gelezen zonder GIS-bibliotheek); zonder positie uit de hectometerpalen. `zijde` Re/Li uit de rijbaan (R/L); bij een parallel- of verbindingsbaan (letter, ook in `rijbaan`) de zijde van de dichtstbijzijnde paal met dezelfde rijrichting |
| `tekstborden` | `dynamische_route_informatie_paneel.xml.gz` (DATEX II v3, ~720 panelen): positie, koers (`richting`), `regels` en, als het paneel iets toont, het beeld (`afbeelding` = korte hash; het PNG via `/drip/<id>.png`). Lege beelden (egaal, of op hoogstens 40 pixels na, zoals een los puntje) en lege panelen vallen weg. Let op: de meeste panelen sturen alleen een beeld, geen tekstregels. Weg, zijde en km van de dichtstbijzijnde paal (binnen 120 m, rijrichting moet kloppen) |
| `file` | Uit de snelheden per meetlus die de dienst al leest (alle meetpunten op de hoofdrijbanen van Nederland, weg/zijde/km uit het id: `…0011hrr0855ra` = A1 Re km 85,5). Alleen A-wegen. Twee of meer meetpunten achter elkaar onder 50 km/u; per meetpunt `stilstaand` (< 25 km/u) of `langzaam` (< 50 km/u); aaneengesloten stukken van hetzelfde niveau worden één lijn langs de hectometerpalen van die zijde, in de rijrichting, met gemiddelde `snelheid` en `lengte` (km) |
| `palen` | `data/hectopunten.json`: alle hectometerpalen van de rijkswegen per zijde (NWB Wegen van Rijkswaterstaat via PDOK, gemaakt met `node tools/maak_hectopunten.mjs`). Alleen palen op x,0 en x,5 km, beide zijden, en alleen rond iets actiefs: 1,5 km om een matrixbord, 1 km om een tekstbord met tekst, de file plus 0,5 km. `richting` = rijrichting van die zijde (Re naar oplopende hectometers, Li naar aflopende) |

Controle met echte data (14-12-2026): rijrichting van de borden volgens de shapefile en volgens de palen kwam overeen bij
799 van de 803 portalen; bij alle 814 paalparen ligt Re rechts van zijn rijrichting en rijdt Li de andere kant op.
`/health` toont `weg` (aantallen), `wegFout`, `meetpuntenNL` en `msiPosities`. Geheugen: de ronde kost zo'n 2 s en
het proces blijft rond 250–300 MB.

## Heel Nederland (landelijke toestellen, sinds 15-12-2026)
Alles wat de regio heeft, is ook voor heel Nederland beschikbaar; de uitvoer van de regio blijft precies gelijk (getest
naast de oude versie). De planningsfeed wordt in één leesbeurt voor de regio (volledig) en voor heel Nederland (alleen
details en het geplande item per situatie, ~17 MB) gelezen. Files uit meetlussen: alle meetpunten met VILD-locatie
(~6.800), elk genoemd naar de eigen plek. Reistijden: alle ~5.500 wegvakken van de snelwegen elke minuut uit hetzelfde
bestand; het optellen per gebied gebeurt pas op aanvraag. Flitsers: een aparte Overpass-vraag voor heel Nederland
(~2.300) twee keer per dag; de flitsers overleven een herstart van de werkthread. Meting lokaal: piek 343 MB (was
336 MB), CPU ~+15%; de planningsronde duurt ~6 s in plaats van ~3 s. `/health` toont de aantallen onder `nl`.
