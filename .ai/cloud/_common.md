## Common rules for every Ruch Miejski cloud task (read this first)

- You are the IMPLEMENTER of one task. Read `AGENTS.md` first — its conventions bind you.
- Setup: `npm ci`. Node 24. No database, no Docker, nothing else to start.
- Branch: `git checkout -b cloud/<task>` from `main` (the task names it). Commit your work there, staged by
  path, and push that branch. Never touch `main`. If your session gives you a different branch name, use it
  and say its exact name in the report.
- Stay inside the files your task lists. If the job genuinely needs a change elsewhere, keep it minimal and
  explain it in the report. Do not touch `package.json` / `package-lock.json` — every dependency you need is
  already installed (Leaflet 1.9.4 with `@types/leaflet`).
- Keep the public signatures the task names: other tasks run in parallel against them.
- Network: the sandbox may block OpenStreetMap servers (tiles, Overpass, Nominatim). Do not depend on them to
  verify; use `fixtures/` and the built-in scenario "Gdynia — Śródmieście (OSM)" (it loads from the fixture).
- If the task is silent on a decision that changes what the player sees, pick the simplest reading, write
  it down under "Decisions I made" in the report — do not stall.
- Checks before you push (paste the real output tails in the report): `npm run typecheck`, `npm run build`,
  `npm run sim:check -- 300`. If a browser is available (`npx playwright` with Chromium), run `npm run dev`
  and take screenshots of what you built; say plainly if you could not.
- Final message (the report): branch name and commit hash; files changed; each acceptance criterion and
  what satisfies it; decisions you made; check outputs; anything you could not verify.
