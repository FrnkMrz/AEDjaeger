# AEDjaeger

Sammlung von Informationen, Links und Ideen für eine sehr einfache mobile App, mit der Menschen Defibrillatoren (AEDs) in OpenStreetMap erfassen und bestehende Einträge verbessern können.

**Stand:** 25. Dezember 2026 · **Version:** 26.12.1 · **Adresse:** [aedjaeger.de](https://aedjaeger.de) · **Hilfe:** [aedjaeger.de/help/](https://aedjaeger.de/help/) · **Lizenz:** MIT · **Sprache:** Deutsch

Der maßgebliche Projekt- und Abnahmestatus mit der aktuellen Reihenfolge offener Aufgaben steht in [Entscheidungen und nächste Schritte](docs/offene-fragen.md).

Vorbild ist [Hydrantenjäger](https://hydrantenjaeger.de), insbesondere die einfache Bedienung unterwegs. Die App läuft als kleiner Pilot auf Cloudflare; Vorschau und lokale Entwicklung bleiben verfügbar. Der Produktname lautet in allen Sprachen **AEDjaeger**.

## Einstieg

- [Recherche und kommentierte Linksammlung](docs/recherche.md)
- [Produktkonzept: Foto, Sichtbestätigung und OSM-Abgleich](docs/konzept.md)
- [Architektur, Bedienung, Hosting und Schwachstellen](docs/architektur.md)
- [Umsetzungsplan für den programmierenden AI-Agenten](docs/umsetzungsplan.md)
- [Gamification-Konzept: das AED-Signalnetz](docs/gamification.md)
- [OSM-Datenmodell und technische Grundlagen](docs/osm.md)
- [Anknüpfung an Hydrantenjäger](docs/hydrantenjaeger.md)
- [Offene Fragen und nächste Schritte](docs/offene-fragen.md)
- [Pilot-Abnahme: Handytest, Live-Check, OSM-Dev-Test und Release](docs/pilot-abnahme.md)
- [Übergabe für neuen Chat oder Coding-Agenten](docs/uebergabe.md)

## Festgelegte Produktrichtung

**Foto machen → Sichtbarkeit von AED oder Gehäuse selbst bestätigen → regionale AED-Daten prüfen → vorhandenen AED bestätigen oder neuen Eintrag vorbereiten.**

Absolute Einfachheit ist das oberste Ziel. Die Person bestätigt selbst, dass AED oder Gehäuse im Foto zu sehen ist; die App unterstützt danach bei Standortsuche und Zuordnung. Nur notwendige offene Fragen werden gestellt; vorhandene Einträge müssen nicht erst vervollständigt werden. Details stehen im [Produktkonzept](docs/konzept.md).

## Technische Richtung

PWA mit kleinem Serverdienst; Code auf GitHub, gemeinsames Hosting von Oberfläche und API auf Cloudflare Workers mit Static Assets unter `https://aedjaeger.de`. Das Foto samt EXIF bleibt auf dem Gerät. Nur wenn der Betreiber die optionale Fotoprüfung für ein Konto freigibt, sendet die App das Foto nach ausdrücklichem Tippen verkleinert und ohne EXIF/GPS an OpenAI; Standort und Konto gehen nicht mit. Für die Umgebungssuche im echten OpenStreetMap fragt der Server frisch die öffentliche OSM-API (`/api/0.6/map.json`, weltweit) ab; in DACH dient das OpenFireMap-PMTiles-Archiv als lesender Rückfall (und als Quelle im Testserver-Modus). Overpass ist kein Laufzeitbestandteil. Details stehen in [OSM-Datenzugriff](docs/osm.md), [Echtes OpenStreetMap](docs/produktion-osm.md) und [Architektur](docs/architektur.md).

## Sprachen und Gamification

Die erste Version soll Deutsch, Englisch, Polnisch, Japanisch, Französisch und Spanisch unterstützen. Im Pilot bleibt Gamification vollständig unsichtbar; intern werden nur erfolgreiche Vor-Ort-Prüfungen gezählt. Teilen und öffentliche Fortschrittsanzeigen kommen frühestens nach dem Pilot als separate Entscheidung infrage. Details und Grenzen: [Gamification-Konzept](docs/gamification.md).

## Erste Erkenntnisse

Hydrantenjäger besitzt bereits einen AED-Erfassungsablauf. Das ist ein konkreter Ausgangspunkt für eine vereinfachte, eigenständige Oberfläche. OpenAEDMap und MapComplete sind wichtige Vergleichsangebote. Das vom Projektinitiator verlinkte Forschungsprojekt AEDHunter liefert Anregungen für spielerisches Entdecken und wiederholte Ortsbesuche. Quellen und Grenzen dieser Aussagen stehen in den verlinkten Dokumenten.

## Sammlung weiterführen

Neue Quellen mit URL, Abrufdatum, kurzer Einordnung und offenen Fragen ergänzen. Belegte Funktionen, eigene Vorschläge und noch ungeprüfte Annahmen unterscheiden. Entscheidungen erst dann als beschlossen kennzeichnen, wenn sie tatsächlich getroffen wurden.

Das Repository ist öffentlich und steht unter der [MIT-Lizenz](LICENSE). Der Produktname steht auf **AEDjaeger** fest.

## Lokale Entwicklung und Tests

Voraussetzung: Node.js und npm. Unterstützt werden Node.js `^22.19.0 || ^24.0.0 || >=26.0.0`, wie in `package.json` eingetragen. Mit `npm install` und `npm run dev` lässt sich die Oberfläche lokal starten. `npm run format:check`, `npm run lint`, `npm test` und `npm run build` prüfen Formatierung, Lint, Fachlogik, Typen und PWA-Build; `npm run worker:check` und `npm run test:worker-http` prüfen den Cloudflare Worker. Für die mobile Browserprüfung einmalig `npx playwright install chromium` ausführen, danach `npm run test:e2e`. Der lesende Live-Check des AED-Archivs startet mit `npm run check:live-search` (optional `-- --lat 49.4456 --lon 11.0825`) und läuft zusätzlich täglich in GitHub Actions. Normale Tests schreiben niemals ins echte OpenStreetMap. Details: [Pilot-Abnahme](docs/pilot-abnahme.md) und [Betriebshandbuch](docs/betrieb.md).
