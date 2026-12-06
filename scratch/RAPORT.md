# PR-18 krok 1: bieg próbny five-hour-guard na macOS i Windows

STAN: gotowe (06.12 18:54-19:3x UTC+01; wypycha prowadzący)
Drzewo: `/root/omc-upstream/wt-pr18`, gałąź `five-hour-guard-macos` od origin/dev `8eece40bf88a58ff7ac95e2001e0aaf929c76f96`.
Poprzedni bieg (17:09-17:15): 429 dostawcy (`PR18k1-a-err.txt`), drzewo czyste, żadnej pracy nie zostawił. Ten bieg zaczyna od zera; zrobionej pracy nie powtarzam, bo jej nie ma.

## Zostało
- [x] odczyt planu i zasad (1.5, 5.3, 5.4, 6, PR-18, PR-18b; STAN.md; kontrakt GLM)
- [x] lokalny bieg 3 plików testów na Linuksie, wynik liczbami (sekcja 2)
- [x] zadanie CI w `.github/workflows/ci.yml` (sekcja 3)
- [x] `scratch/kontrolne.sh` (sekcja 4)
- [x] `scratch/PR-OPIS.md` (sekcja 5)
- [x] próba mutacji: co najmniej 5, każda daje czerwony test, wynik liczbami (sekcja 6)
- [x] commity: wip po krokach, na końcu jeden commit ostateczny na gałęzi zadania (sekcja 7)

## 1. Odczyty (źródła)
- Plan `/root/inne/.gjc/_session-01a24b03-1a07-70be-9dab-ca3e350c0318/plans/ralplan/01a24b03-1a07-70be-9dab-ca3e350c0318/pending-approval.md` w całości w zakresach: 1.5 (w. 62-80), 5.3 (w. 322-330), 5.4 (w. 331-353), PR-18 (w. 791-813), PR-18b (w. 815-823), 6 (w. 860-892). Wynik odczytów: brak (krok 1 to bieg próbny, tak mówi zadanie).
- `STAN.md` w. 41-66 (rozstrzygnięcia prowadzącego, wiążą nad planem): PR18k1 w kolejce zapisu, wypycha prowadzący; limit równoległości zai 4 (pomiar 17:00-17:45); kontynuacje R05/R17/PR18k1 od 17:5x; R05 zrobione o 17:23. Rozstrzygnięć dotyczących samego PR-18 brak.
- `/root/inne/AGENTS.md` w. 35-45 (kontrakt GLM): wip commit po każdym kroku, commit ostateczny na końcu; stały blok kryteriów (kolejność plików, 5 mutacji, skrypt polecenia kontrolnego); scalanie po SHA.
- Drzewo: HEAD `8eece40bf` = origin/dev (zadanie mówi: gałąź od origin/dev 8eece40bf; zgodne). Plan był pisany wobec `2f4fe117b`; pliki tego zadania (`.github/workflows/ci.yml` w. 1-20 `on:` z `workflow_dispatch`, zadanie `test-precompact-restore` w. 226-261) sprawdziłem od nowa na `8eece40bf` — zgadzają się.

## 2. Lokalny bieg testów (Linux)
Polecenie: `ciezkie /var/tmp/gjc-start/odbior/klatka npm run test:run -- tests/tools/five-hour-guard.test.ts tests/tools/five-hour-guard-settings.test.ts tests/tools/python3-in-ci.test.ts`, przed nim `env -u TYPESAFE_API_KEY TMPDIR=/var/tmp/gjc-start/plan-omc/odbior/tmp /usr/bin/timeout ...`; node v20.19.2, node_modules z repo (270 wpisów).
Wynik (06.12 18:58-19:09, 695 s): **pliki testów 2 zielone, 1 pominięty (3); testy 415 zielonych, 2 pominięte, 0 czerwonych (417 łącznie)**. 2 pominięte to dwa `it.skipIf(!process.env.CI)` (`tests/tools/five-hour-guard.test.ts:354` i `tests/tools/python3-in-ci.test.ts:7`, test dostępności python3 na CI) — lokalnie bez `CI` w środowisku pomijane, na CI biegną; `HAS_PYTHON3` lokalnie prawda, więc sekcje `describe.skipIf(!HAS_PYTHON3)` biegną. 0 testów czerwonych na Linuksie przed poprawkami.
`git status --porcelain` po biegu: tylko moje pliki z zakresu (`scratch/`, `.github/workflows/ci.yml`); testy niczego w drzewie nie zostawiły (katalog tymczasowy z TMPDIR).

## 3. Zadanie CI w `.github/workflows/ci.yml`
Dodane zadanie `test-five-hour-guard` (po `test-precompact-restore`, przed `build`), wzorowane na nim wiersz po wierszu: checkout (`persist-credentials: false`), setup-node 20 z `cache: 'npm'`, `npm ci`, bez `npm run build` (testy importują tylko vitest/node i `tests/tools/five-hour-guard-support.ts`; builda nie wymagają — sprawdzone po importach trzech plików testowych), potem krok testów z `continue-on-error: true` tylko na nim (pełna lista padających na obu platformach), `strategy.fail-fast: false`, macierz `os: [macos-latest, windows-2022]`. `if:` jak w sąsiednich zadaniach. `workflow_dispatch` jest już w `on:` (w. 10), niczego w nagłówku nie zmieniałem.
Kontrola: `js-yaml` parsuje plik, zadanie ma 4 kroki, ostatni to vitest z trzema ścieżkami i `continue-on-error: true`. Komentarz w YAML po angielsku, bez identyfikatorów planu.

## 4. `scratch/kontrolne.sh`
Napisany (`scratch/kontrolne.sh`, `sh -n` czysty): najpierw polecenie pakietu (bieg 3 plików testów przez `npm run test:run --`, bez poprawek prowadzącego do tego pakietu w STAN.md), potem blok K z 5.4 kroki 1-9 (krok 10 pominęty zgodnie z zadaniem, bo PR-02 nie jest scalony). SHA bazy i głowy liczy skrypt z argumentu albo `origin/dev` i `HEAD`. Uruchamia go prowadzący przy przyjęciu (kontrakt GLM punkt 7); ja lokalnie biegałem tylko szybkie bramki: `generate:inventory:verify`, `check-no-committed-build-artifacts`, `plugin:shipping:verify`, `prompt-ssot:check` (sekcja 7). tsc, lint, build i pełny `test:run` lokalnie niebiegane (długie); zmiana nie dotyka kodu TS, a całość uruchomi kontrolne.sh.

## 5. `scratch/PR-OPIS.md`
Napisany po angielsku: co dodaje, dlaczego (dziś 1 z 3 systemów), stan biegu próbnego z liczbami z mianownikiem (415 zielonych i 2 pominięte z 417 lokalnie na Linuksie), odnośnik do otwartych PR #5222/#5224/#5227: sprawdziłem `gh pr diff --name-only` (06.12 19:1x) — żaden nie dotyka `.github/workflows/ci.yml` ani `tests/tools/five-hour-guard*`, więc opis odnotowuje brak pokrycia zamiast odniesienia; bez gołych @nazwa i bez identyfikatorów planu.

## 6. Próba mutacji
Próba: 5 mutacji w kodzie narzędzia (`tools/five-hour-guard/*.py`), każda jednorazowa, po biegu przywracana `git checkout --` (poza zakresem zapisu tylko na czas biegu; po każdej `git status --porcelain` czysty). Każda daje czerwony test:

| Nr | Plik i zmiana | Bieg | Wynik (rc) |
|---|---|---|---|
| M1 | `five-hour-guard-settings.py:136`: `A.python` → `'python3'` w poleceniu hooka z `command()` | pełny `five-hour-guard-settings.test.ts` | **14 czerwonych, 39 zielonych (53)**, rc 1 |
| M2 | `five-hour-guard-settings.py:233`: domyślny tryb `0o600` → `0o644` w `write_private` | `…settings.test.ts -t mode` | **1 czerwony, 3 zielone, 49 pominiętych (53)**, rc 1 (`expected 420 to be 384`, w. 326) |
| M3 | `five-hour-guard.py:1712`: publikowany dokument pauzy `'paused': True` → `False` | `…five-hour-guard.test.ts -t 'a pause whose run ended between the publication and the THRESHOLD line'` | **1 czerwony, 362 pominięte (363)**, rc 1 (`expected false to be true`, w. 574) |
| M4 | `five-hour-guard-hook.py:308`: `if not holds(…)` → `if holds(…)` (warunek trzymania odwrócony) | `…five-hour-guard.test.ts -t 'a pause file without the published version'` | **1 czerwony, 362 pominięte (363)**, rc 1 (`version 2 holds: expected false to be true`, w. 6207) |
| M5 | `five-hour-guard.py:2441`: `any_active()` bez klauzuli `model_weekly` | `…five-hour-guard.test.ts -t 'model buckets'` | **11 czerwonych, 81 zielonych, 271 pominiętych (363)**, rc 1 |

Wycofana próba (zapisana dla uczciwości): najpierw mutacja `five-hour-guard.py:861` `split(os.pathsep)` → `split(';')` (pierwszy split PATH) z biegiem `-t 'a launcher given by its bare name'` dała **1 zielony (363)**, bo test ma drugą gałąź akceptacji przez `given_path` z settings (drugi split na tej samej linii został); mutację wycofałem i zastąpiłem M3.

Niezależność od kolejności i katalogów spoza własnego temp: support (`five-hour-guard-support.ts:16-21`) robi `mkdtempSync(join(tmpdir(), 'five-hour-guard-'))`, czyli katalog z TMPDIR biegu; te 3 pliki biegałem raz wspólnie (sekcja 2) i osobno (M1-M5), wyniki spójne. „Każda zmiana zachowania ma test padający na 8eece40bf": diff nie zmienia zachowania produktu (tylko `ci.yml` i `scratch/`), więc przypięcie demonstruje próba mutacji powyżej.

Zakres zapisu dotrzymany: `.github/workflows/ci.yml` + `scratch/` (RAPORT.md, kontrolne.sh, PR-OPIS.md); pliki do commita po ścieżkach, katalogiem nigdy. Szybkie bramki uruchomione lokalnie (06.12 19:2x, wszystkie rc 0): `npm run generate:inventory:verify` (baseline current, nodes=9073), `node scripts/ci/check-no-committed-build-artifacts.mjs --base 8eece40bf… --head HEAD` (przeszło), `npm run plugin:shipping:verify` (1352 artifacts), `npm run prompt-ssot:check` (5 projections fresh).
Commity: praca na gałęzi roboczej `pr18k1-wip` z wip commitów po krokach (w. RAPORT/kontrolne/PR-OPIS/mutacje/bramki), potem `git restore --source=pr18k1-wip --staged --worktree` na `five-hour-guard-macos` i jeden commit ostateczny (bez reset, amend, rebase, push; gałąź robocza skasowana po przeniesieniu). SHA commita ostatecznego podaje odpowiedź końcowa. Wiadomości commitów po angielsku, bez identyfikatorów planu i podpisów AI.
Niebiegane lokalnie z bloku K: `npx tsc --noEmit`, `npm run lint`, `npm run build`, pełny `npm run test:run` (długie; uruchomi prowadzący przez kontrolne.sh; zmiana nie dotyka kodu TS, a YAML sprawdzony parserem).

## 8. Koszt
Wykonawca nie ma wglądu w rejestr zużycia dostawcy (bez klucza, bez rekordu bramki), więc koszt punktowy tej sesji: **niezmierzony** (liczy go prowadzący z rekordu kolejki zai). Zmierzone czasy ścienne: bieg 1 (17:09-17:15) przerwany 429 po ok. 6 min; ten bieg 18:54-19:3x, ok. 35 min, w tym bieg testów 695 s i biegi mutacji ok. 9 min łącznie.
