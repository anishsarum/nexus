# Nexus handoff — NEXUS-25

## Resume here

- Repo: `C:/Apps/Projects/nexus`; primary checkout is clean on `main` (`4b9cdee` at last check).
- Active implementation: `C:/Apps/Projects/nexus/.worktrees/next-open`, branch `feature/next-open-paper-orders`. Changes are local and uncommitted. Read `docs/next-open-paper-orders.md` in that worktree for setup and policy. This handoff is local; don't stage it with the feature by accident.
- Plane: NEXUS-25 **In Progress** (delayed next-open AAPL paper orders); NEXUS-18 **Cancelled as superseded**, not verified. NEXUS-23 is the required subsequent RabbitMQ work, not a gate for this ticket. No new services, subscriptions, or product decisions are needed to finish the narrow pilot.

## Built and verified

- Express accepts authenticated AAPL buy/sell intents tied to the displayed future session. Mongo stores pending orders and an isolated paper account; settlement updates the order and account atomically. React shows pending and terminal outcomes, plus market-open, observation, and recording times. The inline runner uses a versioned settlement job interface that a future RabbitMQ adapter can implement. No brokerage orders are sent.
- Last full check: **62 backend tests passed**, including synthetic settlement, bad/missing data, split mismatch, and duplicate delivery. Frontend typecheck/build passed. Compose backend/frontend startup passed. A read-only authenticated Alpaca probe found one eligible Nasdaq official-open record on each of three sample dates, including an early-close day.
- Live pending-only smoke on `http://localhost:3031` (`nexus-next-open-smoke`, running at last check): selected the 2026-12-31 session, accepted a buy for two AAPL shares, and returned `202` on same-ID retry. Exactly one pending order; cash unchanged, no holdings. Smoke uses `{}` for reviewed basis, so **it cannot demonstrate a fill**.

## What remains to close NEXUS-25

1. Independently verify AAPL's share basis for a future target session. Prepare the session-specific reviewed-basis JSON described in the runbook. Don't guess a basis from a missing split record. If there isn't enough evidence, keep settlement disabled and report why.
2. **User launch needed:** ask the user to run `scripts/start-next-open.ps1` from their own terminal with their existing Alpaca env file and `-ReviewedBasisFile`. This starts the separate fill-capable pilot project; the smoke project may need stopping or a different UI port. The harness blocked the credentialed launch; don't read or print keys or try another route around that block. Validate using the running app, not the private file.
3. Before the target open and its acceptance cutoff, queue one small AAPL paper buy in the disposable pilot. After the delayed opening observation arrives, verify one fill, correct debit (`priceCents × quantity`) and holdings, ordered market/observation/recording timestamps, and no duplicate fill on retry. Save redacted evidence, not keys or proprietary raw payloads. Do not backdate an order, seed the live pilot with fixtures, or count a historic probe as a real fill.
4. Recheck the branch, run tests/typecheck/build, open a feature PR against `main`, and record the evidence/PR in Plane. Keep NEXUS-25 open until the fill is verified and the PR merges. No merge or data reset without appropriate authorization.

## Other work — leave alone

- Theme cleanup is [PR #6](https://github.com/anishsarum/nexus/pull/6). Local application typecheck/build passed. Pi-lens has six cached React typing errors on unchanged dashboard/portfolio files in the theme worktree; active checks were inconclusive, but the explicit application-project `tsc` passed. Don't change app code merely to silence the badge.
- `.worktrees/feed-spike` and `.worktrees/pixi-windows` contain separate local work. Don't mix them into the next-open PR. Stash `2c33f98` still exists because deletion was blocked; unrelated material was not pushed.
