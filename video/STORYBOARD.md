# Fibber — demo video storyboard

Six frames, ~85 s, 1920×1080, mic voiceover **+ burned-in captions.
Frames are rendered in [`board.html`](board.html) (scroll; append `?raw=1`
for pixel-true 1:1 output when snapshotting).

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
| 1 | Hook / scenario | 0:00–0:10 | Title type on abyss + the four identity chips (wallet / agent / merchant / token) | "This is Fibber. A research agent pays for its own API calls — but it never gets the wallet's key, because the wallet has no key. It's a contract." | `Agents shouldn't hold keys. They should hold permissions.` |
| 2 | Problem | 0:10–0:22 | Original flat art: one secret key `S…` → "one prompt" → everything the key reaches, gone. Rose accents, no product yet | "Today, giving an agent spending power means handing over a secret key. One injected prompt, one mistake — and everything that key can reach is gone. No policy, no veto, no record." | `The usual way: one key. No limits. No veto.` |
| 3 | Solution — allowed | 0:22–0:40 | The **real console**: policy panel, then cursor hits **Run agent payment** → gate pill → **PAID** receipt with tx `374232c1…` link | "So here's the other way. The owner writes the policy once, on-chain: budget, allowed token, allowed recipients, a risk threshold. The agent proposes 0.01 USDC to its allowlisted provider. The contract checks all of it, approves, and settles — that's a real testnet transaction." | `ALLOWED → policy ✓ budget ✓ allowlists ✓ scorer ✓ → PAID` |
| 4 | **Payoff — blocked** | 0:40–0:58 | Verdict instrument: score counts to **80**, threshold marker at **70**, S2/S3/S4 lit → **REFUSED · NO FUNDS MOVED**, `contract error #2` | "Watch the next attempt. The scorer reads on-chain state: this payment eats most of the remaining budget, and it's the third this window. Score 80 — over the threshold of 70. The wallet refuses inside `__check_auth`. Nothing signed, nothing broadcast, no fees. Contract error two." | `BLOCKED → score 80 ≥ 70 → REFUSED · NO FUNDS MOVED` |
| 5 | Trust | 0:58–1:12 | Bento stat cards: `NO VERDICT → fail-closed (#1)` · **11** refusal codes · **56/56** server · **30/30** contract · deterministic · testnet only | "And if the scorer itself disappears? The wallet fails closed — no verdict, no payments. Eleven refusal paths, every one tested. Fifty-six server tests, thirty contract tests. Deterministic: same inputs, same score, every time. Testnet only." | `Fail-closed. Deterministic. 56/56 + 30/30 tests.` |
| 6 | CTA | 0:125 s total → 1:12–1:25 | Command types itself out + repo URL + closing title line | "One command to run it yourself. Clone, install, start — the whole loop, on your machine. Fibber, on Stellar testnet." | `git clone <GITHUB_URL> · cd fibber/server && npm install && npm start` |

**Take B for frame 4** (if you want the *unapproved recipient* guardrail
instead of / alongside the score veto): point `STELLAR_RECIPIENT` in
`server/.env` at any `G…` that is not the allowlisted merchant, restart, click →
`recipient not allowlisted: the policy does not permit the agent to pay this
recipient (contract error #9)`. Restore the env line afterwards. This gives the
"unexpected spending" half of the owner's framing literally.

---

## Creative direction (one paragraph)

**Pacing:** slow and typographic through 1–2 (hold each title a full beat),
one real-time click on 3 so the mechanics are legible, a hard cut into 4 with
the score counting up and then a *hold* on the refusal — that pause is the
film's peak — rapid stat cards on 5, calm and static on 6 so the command is
readable. **Transitions:** one signature move repeated — the **verdict
instrument** (score numeral + gauge) slides/wipes between every frame, so the
gauge is the film's spine; everything else cuts hard. **Tropes:** the yellow
CTA button and the LED status pill recur as the two objects that mean "the
gate is live", and alternating frame contrast (type-heavy ↔ UI-heavy, dark ↔
rose) resets attention every beat. Type is the product's own system sans with
aggressive negative tracking; colour is the product's own abyss + yellow —
nothing decorative that isn't already in the console.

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
   out of the 24 h window. To get a clean **PAID** take immediately instead of
   waiting, temporarily widen the budget, then restore:
   ```sh
   npm run admin -- set-policy ../scripts/policy-wide.json   # if present; else raise daily_budget in a copy
   # ...record the PAID take...
   npm run admin -- set-policy ../scripts/policy-demo.json   # ALWAYS restore
   ```
   Restored state must end as: budget 500000 · window 86400 · threshold 70 ·
   policy = `scripts/policy-demo.json` (this is what judges will find).
3. Terminal window visible next to the browser for the agent-log shots.
4. Recorder: OBS (or Win+Alt+R), 1920×1080, 30 or 60 fps, system audio off,
   mic on, -12 dB peaks. Two files: `screen.mp4` + `voice.wav`.

### Takes (record in this order)
| Take | Frame | Action to record |
| ---- | ----- | ---------------- |
| T1 | 3 | Fresh console → click **Run agent payment** → wait for **PAID** → click the tx link → explorer shows the transaction |
| T2 | 4 | Next click → **REFUSED · NO FUNDS MOVED** with `contract error #2` (state note: with the restored demo policy the arc's next click vetoes — see `scripts/DEPLOYMENT.md`) |
| T3 | 4b (optional) | Take B above: `STELLAR_RECIPIENT` swap → `contract error #9` |
| T4 | 5 | `npm run admin -- pause` on the **scorer** → next click → `NO VERDICT` → error #1 → then `unpause` |
| T5 | 2, 6 | No recording needed — pure type frames, built in `board.html` |
| T6 | 3 | Terminal: `npm run agent` printing the same loop, for a cutaway |

### Post
- Burn captions from the table above (they're also printed inside each frame,
  so they're always legible even muted — DoraHacks players often mute).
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

---

## Done when
Owner picks a frame order from `board.html` → takes recorded → VO + captions
cut → ≤ 90 s export → URL pasted into `SUBMISSION.md`.
