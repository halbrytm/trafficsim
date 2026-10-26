# Ruch Miejski — symulator ruchu drogowego

Gra/symulator w przeglądarce: budujesz układ ulic, skrzyżowań, świateł, rond i przejść dla pieszych,
a realistyczny ruch pokazuje, gdzie powstają korki. Cel: maksymalna płynność przy zadanym natężeniu.

## Uruchomienie

```bash
npm install
npm run dev
```

Otwórz http://localhost:5173. Układ zapisuje się automatycznie w przeglądarce (localStorage);
Eksport/Import zapisuje go do pliku JSON. „Import z mapy” wczytuje prawdziwy układ ulic z OpenStreetMap.

Test bez przeglądarki (wszystkie scenariusze + import OSM): `npm run sim:check`.

Dane mapy: © OpenStreetMap contributors (ODbL), https://www.openstreetmap.org/copyright.

## Model ruchu

- **IDM** (Intelligent Driver Model) — jazda za poprzedzającym, każdy kierowca ma własne parametry
  (przyspieszenie, odstęp czasowy, preferowana prędkość); osobówki, dostawczaki, ciężarówki, autobusy.
- **MOBIL** — zmiany pasów: obowiązkowe (pod trasę) i dobrowolne (dla prędkości), z preferencją prawego pasa.
- **Skrzyżowania** — strefy kolizji między torami jazdy, akceptacja luk, zasada prawej ręki, droga
  z pierwszeństwem, STOP ze wszystkich stron, sygnalizacja (warunkowe skręty, „nie blokuj skrzyżowania”).
- **Sygnalizacja** — fazy edytowalne relacjami, tryb stałoczasowy z przesunięciem (zielona fala) lub akomodacyjny.
- **Piesi** — zebry (kierowcy ustępują wchodzącym), przejścia z przyciskiem, przejścia na wlotach skrzyżowań.
- **Wybór trasy** — dynamiczny, wg bieżących czasów przejazdu (część kierowców korzysta z „nawigacji”).

## Struktura

- `src/network.ts` — model sieci (dane edytowane przez gracza) + geometria pasów, relacji i stref kolizji
- `src/sim.ts` — symulacja pojazdów i pieszych, statystyki
- `src/signals.ts` — sterowniki sygnalizacji, szablony programów
- `src/router.ts` — wybór trasy (odwrócony Dijkstra na drogach skierowanych)
- `src/render.ts` — renderer Canvas 2D (widok z góry)
- `src/main.ts`, `src/ui.ts` — edytor, sterowanie, panele
- `src/scenarios.ts` — scenariusze startowe
