# UI sources — Fibber demo video

Every UI piece in `board.html` is rebuilt from Fibber's own product UI. No
third-party UI is used, imitated, or included.

| # | What | Source | Licence | Date |
| - | ---- | ------ | ------- | ---- |
| 1 | Full console (identity strip, policy panel, meter, verdict instrument, gauge, chips, action band, PAID/REFUSED receipts, footer) | `server/static/index.html` (this repo) | same repo as the video | 2026-12-15 |
| 2 | Design tokens: abyss `#000710`, surface `#0b111b`, accent `#ffd60a`, status green/rose/amber, system sans + system mono, 12px card radius, hairline borders | `server/static/index.html` `:root` | same repo | 2026-12-15 |
| 3 | Real transaction hashes + explorer links | `README.md` demo-scenario table, `scripts/DEPLOYMENT.md` | same repo | as deployed |
| 4 | Contract error strings (#1, #2, #7, #9, #10) | `server/src/chain.ts` mapper (extracted from on-chain diagnostic events) | same repo | as deployed |
| 5 | Terminal commands (install / start / agent / admin) | `README.md` quickstart | same repo | 2026-12-15 |
| 6 | Live screen capture of the running console at `localhost:8787` | to be recorded during capture (see `STORYBOARD.md` → Capture kit) | own product | record day |

Notes:
- stellar.expert is linked in-frame as *evidence* (a URL/tx hash text), not
  scraped or re-skinned.
- Frame 2's "usual way" key/prompt-injection graphic is original flat art drawn
  for this board — it depicts no real product.
