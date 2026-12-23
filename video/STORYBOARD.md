# Fibber — demo video storyboard

Six frames, ~85 s, 1920×1080, mic voiceover **+ burned-in captions.
Frames are rendered in [`board.html`](board.html) (scroll; append `?raw=1`
for pixel-true 1:1 output when snapshotting).

> **Status: final recording** — 89.40 s, 9 audio cues, QC exit 0 (recorded 2026-12-16).
> Filmed against the then-live build: **threshold 70, original scorer build,
> 56 server / 30 contract tests, 24 h budget window**. The live repo has
> since moved on (Dec 17: self-resetting full-demo arc + 5-minute demo
> window; Dec 23: **hybrid scorer** with persistent per-recipient seen
> memory + bounded 64-timestamp ring, **threshold 50**, **165 server / 33
> contract tests** — see README / DEPLOYMENT.md). The video's on-screen
> numbers were true when filmed; the live demo and docs are the current
> build. Pre-flight notes below are kept as recorded and are not live
> instructions.

---

## Hook (one line)

> **A research agent buys its own API calls. One payment passes. One is stopped
> by the contract — before anything is signed.**

Closing title card (the memorable line): *Agents shouldn't hold keys. They
should hold permissions.*

---

## Retention arc → frames

| # | Beat | Time | On screen | Mic line (≈) | Burned caption |
| - | ---- | ---- | --------- | ------------ | -------------- |
| 1 | Hook / scenario | 0:00–0:10 | Title type on abyss + the four identity chips (wallet / agent / merchant / token) | "This is Fibber. A research agent needs an API call — so it pays from a wallet it can never open. No key. Just a contract." | `Agents shouldn't hold keys. They should hold permissions.` |
| 2 | Problem | 0:10–0:22 | Original flat art: one secret key `S…` → "one prompt" → everything the key reaches, gone. Rose accents, no product yet | "Today, giving an agent spending power means handing over a secret key. One injected prompt, one mistake — and everything that key can reach is gone. No policy, no veto, no record." | `The usual way: one key. No limits. No veto.` |
| 3 | Solution — allowed | 0:22–0:40 | The **real console**: policy panel, then cursor hits **Run agent payment** → gate pill → **PAID** receipt with tx `374232c1…` link | "So here's the other way. The owner writes the policy once, on-chain: budget, allowed token, allowed recipients, a risk threshold. The agent proposes 0.01 USDC to its allowlisted provider. The contract checks all of it, approves, and settles — that's a real testnet transaction." | `ALLOWED → policy ✓ budget ✓ allowlists ✓ scorer ✓ → PAID` |
| 4 | **Payoff — blocked** | 0:40–0:58 | Verdict instrument: score counts to **80**, threshold marker at **70**, S2/S3/S4 lit → **REFUSED · NO FUNDS MOVED**, `contract error #2` | "Watch the next attempt. The scorer reads on-chain state: this payment eats most of the remaining budget, and it's the third this window. Score 80 — over the threshold of 70. The wallet refuses inside `__check_auth`. Nothing signed, nothing broadcast, no fees. Contract error two." | `BLOCKED → score 80 ≥ 70 → REFUSED · NO FUNDS MOVED` |
| 5 | Trust | 0:58–1:12 | Bento stat cards: `NO VERDICT → fail-closed (#1)` · **11** refusal codes · **56/56** server · **30/30** contract · deterministic · testnet only | "And if the scorer itself disappears? The wallet fails closed — no verdict, no payments. Eleven refusal paths, every one tested. Fifty-six server tests, thirty contract tests. Deterministic: same inputs, same score, every time. Testnet only." | `Fail-closed. Deterministic. 56/56 + 30/30 tests.` |
| 6 | CTA | 0:125 s total → 1:12–1:25 | Command types itself out + repo URL + closing title line | "One command to run it yourself. Clone, install, start — the whole loop, on your machine. Fibber, on Stellar testnet." | `git clone https://github.com/RaphaelC4/Fibber fibber · cd fibber/server && npm install && npm start` |

**Take B for frame 4** (if you want the *unapproved recipient* guardrail
instead of / alongside the score veto): point `STELLAR_RECIPIENT` in
`server/.env` at any `G…` that is not the allowlisted merchant, restart, click →
`recipient not allowlisted: the policy does not permit the agent to pay this
recipient (contract error #9)`. Restore the env line afterwards. This gives the
"unexpected spending" half of the owner's framing literally.

---

## Direction — from two measured reference studies

Two launch films were fetched, framed (24-frame contact sheets), scene-counted
and sound-measured. **The studies themselves (names, breakdowns, frames) live in
the motion library outside this repo** — only the measurements we build from are
recorded here:

| | Study A (dark, product-first) | Study B (bright, problem-first) |
| --- | --- | --- |
| Opens on | the real product mid-task — a query typing itself in | a pile of real customer complaints, product later |
| Cuts | **0 hard cuts in 28.7 s** (2 soft ≈ 0.7 per 10 s) | **1 hard cut in 32 s** (≈ 0.3 per 10 s) |
| Sound | one low bed; accents only on actions — impacts on the submit, whooshes on the 2 transitions | a whoosh per section change, chimes on completions, **last 2.5 s quiet** under the end card |
| Payoff | a document fills itself in, section by section | wordmark + URL in near-silence |

**Rules taken from those numbers:**

1. **Open on a hero move, not a fade-in.** Frame 1 starts with the wallet
   address strip *decoding* into place (anticipation → fast → overshoot →
   settle), then the title lands. Nothing fades up from black.
2. **The cursor drives the UI.** Every click in frames 3–4 comes from a visible
   cursor action landing on a downbeat — a button never changes state by itself.
3. **Sound marks moves, not cuts.** There are barely any cuts: each section
   change gets exactly one whoosh/swell, the press gets a real key sound, the
   refusal gets one low hit — then *real silence* for "nothing signed…".
4. **Pacing budget:** ≈ 0.8 cuts per 10 s (both refs sit under 1); every text
   line holds ≥ 0.8 s after landing; one action on screen at a time; receipts,
   pills and rows build **one at a time**, never as a block.
5. **Frame contrast alternates** type-heavy ↔ UI-heavy, dark ↔ rose, so each
   beat resets attention. Type is the product's own system sans with aggressive
   negative tracking; colour is the product's own abyss + yellow — nothing
   decorative that isn't already in the console. The **verdict instrument**
   (score numeral + gauge) is the recurring spine, and the yellow CTA + LED
   pill recur as the two objects that mean "the gate is live".

### Hero move + sound cue, per beat

| # | Hero move (first thing you see) | Sound cue (lands on the exact frame) |
| - | ------------------------------- | ------------------------------------ |
| 1 | Address strip decodes into place → title lines land with overshoot → chips stagger up | decode ticks under the strip; one soft hit as the title lands |
| 2 | B-roll keyboard macro (darkened) → `S…` glyph punches in → the three protections strike through one by one | key-clack under the glyph; a tick per ✗; low swell as the rose wash pushes in |
| 3 | Cursor travels to the yellow CTA → press → gate pills tick in sequence → receipt slides up, hash types in | real mouse-click on the press; three light ticks for the pills; soft chime as PAID lands |
| 4 | Score counts 0 → 80, gauge fills to the 70 marker, then **holds** | count ticks; one low hit as the threshold is crossed; **music fully out** for "nothing signed, nothing broadcast, no fees" |
| 5 | Stat cards flip up 3×2, numerals count as they land | a light tick per card; music lifts back in |
| 6 | Command types at reading speed, caret blinks twice, brand dot pulses | typing under the command → hold → fade |

---

## B-roll (beats 1–2 only)

Two clips — dark, technical, **no faces, no people-at-laptops** (that is the
generic look this film is avoiding). Stored outside the repo with licence
receipts:

| File (in `motion-library/b-roll/`) | Use | Licence |
| ---------------------------------- | --- | ------- |
| `keyboard-1080p.mp4` — 9.9 s, 1920×1080, audio stripped | beat 1 underlay: backlit keyboard macro in a dark room | Pexels License — "Close Up Video of a Computer Keyboard" by Farhan Sayeed, https://www.pexels.com/video/close-up-video-of-a-computer-keyboard-5003647/ |
| `cables-1080p.mp4` — 23.5 s, 1920×1080, audio stripped | beat 2 texture: blue-lit switch, green link LEDs | Pexels License — "Blue Colored Cables" by Dima Krivoy, https://www.pexels.com/video/blue-colored-cables-1085656/ |

**Grading:** run both **dark and desaturated** (≈ −1.5 to −2 stops exposure,
≈ 50 % saturation) *under* the type — they are texture, never full-bright
subject. On screen ≤ 6 s each. If a clip ever competes with the console for
attention, cut it: the film is the product, not the stock.

---

## Capture kit

### Pre-flight (5 min, before recording)
```sh
cd fibber/server
npm test && npm run typecheck        # must be green: 56/56, tsc 0
npm start                            # port 8787
```
1. Open `http://localhost:8787`, hard-refresh, confirm: gate pill **gate active**,
   score **80**, meter **80% warn**, 4 accounts, 6 policy rows.
2. Budget state check — the demo arc restarts automatically once payments age
   out of the 24 h window. Expected recording state: `spent_in_window = 400000`
   → the **next click vetoes #2 at score 80** — that is the payoff take, so
   record T2/T4/T3 **first, under the demo policy**. Only the PAID takes
   (T1/T6) need the widened budget, and it is applied + restored inside that
   step (order matters — see the gate note under the Takes table):
   ```sh
   npm run admin -- set-policy ../scripts/policy-wide.json   # budget 10 M units — S2/S4 cannot fire
   # ...record T1 (and T6)...
   npm run admin -- set-policy ../scripts/policy-demo.json   # ALWAYS restore (verified: set → read → restore)
   ```
   Restored state must end as: budget 500000 · window 86400 · threshold 70 ·
   policy = `scripts/policy-demo.json` (this is what judges will find).
3. Terminal window visible next to the browser for the agent-log shots.
4. Recorder: OBS (or Win+Alt+R), 1920×1080, 30 or 60 fps, system audio off,
   mic on, -12 dB peaks. Two files: `screen.mp4` + `voice.wav`.

### Takes (record in this order — the order is load-bearing)

**Gate note (from the contract's `__check_auth`):** pause → token/recipient
allowlists → **budget (#7)** → **risk gate (#1 / #2)** → spend recorded *last*.
So: refusals never consume budget (repeat clicks are safe); once a PAID take
has pushed `spent` to the budget, later clicks report **#7 before ever reaching
the scorer** — which is why the refusal takes come first; the recipient gate
runs *before* budget, so T3 works in any state.

| Take | Frame | State needed | Action to record |
| ---- | ----- | ------------ | ---------------- |
| **T2** | 4 | demo policy · `spent 400000` (the pre-flight state) | click → **REFUSED · NO FUNDS MOVED**, `contract error #2`, score 80 — the payoff. **Record this first** |
| **T4** | 5 | demo policy · `spent 400000` (budget still passes: 400000+100000 ≤ 500000, so the click reaches the risk gate) | scorer pause: `stellar contract invoke --id CAQDU6NRFEWHXDBL6QUE3UAMV4UQCL2LZT6DFYVEQ622L27QCT5ZSVQW --network testnet --source-account owner -- pause` (verified `is_paused` false→true→false) → click → `risk scorer unavailable` → error #1 → same command with `unpause`. **Not** `npm run admin -- pause` — that pauses the *wallet* (#10) |
| T3 | 4b (optional) | any state — recipient gate runs before budget | Take B above: `STELLAR_RECIPIENT` swap → `contract error #9`. Restore the env line afterwards. **Verified live:** swap → charge returned the exact `#9` string with `spent` still 400000 → restore |
| **T1** | 3 | **`set-policy ../scripts/policy-wide.json` first** | click **Run agent payment** → wait for **PAID** → click the tx link → explorer shows the transaction |
| T6 | 3 | **still widened — before the restore** | terminal `npm run agent` printing the same PAID loop, for a cutaway |
| restore | — | — | `npm run admin -- set-policy ../scripts/policy-demo.json` → confirm `GET /api/state` reads budget 500000 / threshold 70 |
| T5 | 2, 6 | — | no recording needed — pure type frames, built in `board.html` |

State note: the T1/T6 payments land in the same 24 h window, so after the
restore `spent = 500000` and the next click reports #7 until the window rolls —
`scripts/DEPLOYMENT.md` documents this; within 24 h the arc restarts from
click 1 with no on-chain reset.

### Post
- Burn captions from the table above (they're also printed inside each frame,
  so they're always legible even muted — DoraHacks players often mute).
- [x] Drop the two graded B-roll clips under frames 1–2 per the B-roll section
  (≤ 6 s each, darkened — texture only). **Done:** ripomatic-trimmed windows
  keyboard 0.00–5.80 s, cables 11.00–16.80 s, graded ≈ −1.5 stops / 50 %
  saturation, alpha-blended at 45 % inside `assemble.py` (BROLL).
- Keep total ≤ 90 s.
- Upload → paste the URL into `SUBMISSION.md` → `DEMO_URL`.

### Audio — voiceover + captions + music bed (all three)

Three layers, three jobs, no competition: **VO** carries the argument,
**captions** survive mute, **music** carries pacing.

**Music brief:** a light *pulsing / ambient* bed, technical not melodic —
precision-console feel, never stock-pop. It must not make the demo read as
marketing fluff (code quality is 20% of the rubric).

**Sources (licence-safe only — the submission is public and a Content-Id
claim can get the video muted or blocked):**
- YouTube Audio Library (filter → "Cinematic"/"Ambient", check the licence note)
- Pixabay Music
- Uppbeat (free tier, keep the licence receipt)

**Mix recipe:**

| Layer | Level | Notes |
| ----- | ----- | ----- |
| Voiceover | peak **-12 dB**, sits on top | always intelligible |
| Music | **12–18 dB under the VO** | ducked further while narrating |
| Music lift | only in holds | the score-hold at frame 4, the closing command at frame 6 |
| **Silence** | **music out entirely** during the refusal read-out | "nothing signed, nothing broadcast, no fees" lands bare — that's the film's peak |

**Hard rule:** if the music ever fights the VO for attention, cut the music,
never the VO. Captions stay burned in regardless — they're the mute-proof
layer and they're already typeset into every frame.

### Honesty guardrails (check before publishing)
- [ ] Every PAID/REFUSED shown is a real testnet tx or a real contract refusal.
- [ ] Never says "AI" for the scorer — it's rule-based and deterministic.
- [ ] Never claims a real API vendor was paid; the recipient is the
      allowlisted testnet merchant.
- [ ] Testnet disclaimer visible (it's in the notice bar of every console shot).
- [ ] No real funds, no mainnet, no wallet seed shown on screen — frame 2's
      `S…` is stylised art, never a real seed.
- [ ] Music licence receipt saved (YouTube Audio Library / Pixabay / Uppbeat) —
      the video is a public submission.
- [ ] B-roll licence receipts saved (the two Pexels page URLs in the B-roll
      section) — free for commercial use, no attribution required, keep proof.

---

## Done when
Owner picks a frame order from `board.html` → takes recorded → VO + captions
cut → ≤ 90 s export → URL pasted into `SUBMISSION.md`.
