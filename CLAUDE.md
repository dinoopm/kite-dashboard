# Working rules for this repo

## The standing rule: validate before you add

This dashboard reached ~42k lines, 101 routes and 38 pages with 5 test files. Every
indicator, score and alert asserts something about the future; almost none of them
were ever checked. That imbalance — not missing features — is the thing that makes
the app untrustworthy.

**Do not add a new signal, score, filter or alert until the existing ones have a
track record.** A new feature makes the app look more capable while making it
harder to tell which parts work. If asked for a new signal, say this, then build it
*with* its registry entry and scorecard wiring in the same change.

Concretely, before merging anything that makes a claim about future prices:

1. It is registered in `backend/signals/registry.js` with what makes it fire and
   how much history it needs.
2. It is recorded to `signal_emissions` by `backend/signals/record.js`.
3. It renders a `<SignalScore signal="..." />` badge next to itself in the UI.

If a signal cannot be scored yet, it goes in `BLOCKED_SIGNALS` with the reason
attached, so it shows as visibly unvalidated instead of quietly unvalidated.

## How validation is wired

- `backend/signalScoring.js` — pure forward-return arithmetic. Median alongside
  mean, excess over a benchmark as the headline, unresolved windows counted rather
  than scored as flat. No fetching, fully tested.
- `backend/signals/marketSeries.js` — the shared trading calendar, per-symbol
  closes and benchmark. Both scorers use it so they cannot measure different
  windows.
- `backend/signals/scorecard.js` → `GET /api/signals/scorecard` — every registry
  signal, scored, split by `source`.
- `backend/signals/universeBaseline.js` — the zero-skill line for Indian stock
  signals: per session, the median liquid NSE EQ stock's excess over NIFTY 50
  at 5/10/22 sessions (record.js's turnover floor, read causally), written by
  `dailyJobs` to `backend/data/universe-baseline/series.json` incrementally.
  It is re-derivable from bhavcopy, so not backed up. The signal scorecard keeps
  "vs NIFTY 50" as each badge's number but colours and noise-tests the
  per-firing difference from this, because over a short history "vs NIFTY 50"
  mostly measures which regime a signal fired in.
- `backend/picks/scorecard.js` → `GET /api/stock-picks/scorecard` — the published
  picks specifically.
- `backend/rrg/scorecard.js` → `GET /api/rrg/scorecard` — RRG quadrant entries
  for the US sector ETFs against SPY, on weekly bars. Reconstructed (2017→) and
  recorded (weekly, by `dailyJobs`) are scored separately. `rrg/series.js` is
  the only RRG arithmetic — both RRG routes call it — and `rrg/universe.js` the
  only US sector list (a frontend test holds the US Indices page to it).
- `backend/dataHealth.js` → `GET /api/data-health` — which price tables have holes.
- `frontend/src/pages/TrackRecord.jsx` (`/track-record`) — every registry claim in
  one list, merged from the three scorecards and sorted by how much is known.
  It measures nothing itself; a row's state is read off its scorer's `headline`.
- `frontend/src/lib/signalStanding.js` — what a record lets the UI do. A filter
  wrapped in `<ScoredFilter>` disappears once its signal measurably lagged, or
  is still noise after 20 independent windows (not firings). Before that it is
  "unproven": shown plainly, with no glow and no "conviction" wording. Labels on
  unscored rules describe a position and never tell the reader what to do
  (`honestClaims.test.js` holds the VIX page and the sector tables to it).
- `backend/systemStatus.js` → `GET /api/system-status`, page `/status`, and a
  banner on every page when anything is in state `fail`. Jobs and scorecards
  report through `backend/healthLog.js` (files in `backend/data/health/`, so
  the gateway and every worker can write without a migration). Any new daily
  job or scorecard should call `noteOutcome` and be listed in `JOBS` /
  `SCORECARDS`, or its failures are silent again. Warnings never raise the
  banner — an alarm that is always on is one nobody reads. US ETF holdings
  record each fetch per source and fund (`holdings-<source>`, written by
  `etfHoldings.js`; a new source goes in its `HOLDINGS_SOURCES`). A source
  fails only when two or more funds come back empty since it last worked;
  one fund is a warning. Fetches are lazy, so only a success clears a fail.
- `backend/alerts.js` — after each gateway pass, a check that newly enters
  `fail` sends a macOS notification (and a POST to `NOTIFY_WEBHOOK_URL` if set);
  one reminder a day while it stays broken; one message on recovery.
- `backend/backup/backup.js` — nightly copies of every table that cannot be
  re-fetched, to `backups/` (git-ignored). Market tables from the gateway;
  personal tables (the `PRIVATE_TABLES` in `auth/database.js`) from each
  signed-in session into `backups/users/<account>/`, because the database layer
  will not serve them to anything else. `node backup/verify.js [table]` checks
  every file against the database and prints a restore dry run. A new table
  holding data that cannot be re-fetched belongs in its `TABLES` list.

### rule versions

A rule version is a fingerprint, and results under different versions are never
added together. It must cover the detection logic and nothing else:
`signals/ruleVersions.js` fingerprints `registry.js` only ABOVE the
`BLOCKED_SIGNALS` array. It used to hash the whole file, so adding an unrelated
blocked entry gave all ten price detectors a new version with 30 days of history
— three times in one week in November 2026. Keep descriptions, labels and
blocked/recorded entries below that line, and never fingerprint a whole file
that also holds other things.

### recorded vs reconstructed

Never pool them. `recorded` rows were written the day the signal fired, before the
outcome existed. `reconstructed` rows were recomputed later from stored OHLC —
faithful, because bhavcopy is not revised and the detectors are causal, but a
weaker standard. Mixing them launders weak evidence into strong.

`picks/backtest.js` is weaker still: it re-runs the ranking engine over past dates
using *today's* surveillance list and revised feeds, so it flatters. Where it and
`picks/scorecard.js` disagree, the scorecard is the honest number.

## Rules for the numbers themselves

- **Signals fire on transitions, not states.** "SuperTrend is bullish" is true for
  forty days; recording it forty times turns one call into forty rows and makes `n`
  look like evidence.
- **Don't count one fact several times.** A composite that checks price against
  seven moving averages is not seven confirmations — `UsInstrument`'s bias score
  scored 100% bullish off a single observation until it was reworked to average
  factor *families*.
- **Horizons are counted in bars, so the calendar must be right.** `nse_bhavcopy`
  has silently dropped traded sessions; always build calendars via
  `marketSeries.mergeCalendars` and report the gaps.
- **Refuse to speak on a small sample.** Below ~20 resolved firings, say "too few
  to judge". A 70% hit rate on seven samples is noise, and rendering it in green is
  how a dashboard talks someone into a bad habit.
- **Excess over a benchmark, not raw return.** In a rising market raw return
  flatters everything.

## Data facts worth knowing

- Supabase DDL cannot run from the JS client. Migrations print SQL for the Supabase
  editor and then verify reachability — follow that pattern
  (`migrate_signal_emissions.js` is the most recent example). `READONLY_DB_URL`
  cannot create tables either.
- `nse_bhavcopy` starts 2026-04-02. VCP's Minervini gate needs a 200-day SMA, so it
  cannot be validated until roughly a year of bhavcopy exists.
- Daily recording runs on a timer in `backend/dailyJobs.js`, with "is it done?"
  answered by querying the database. It used to fire lazily off a page view with a
  flag set before the write succeeded, which is why `stock_pick_snapshots` is
  missing 2026-07-16 and 07-17. Those days cannot be recovered — a snapshot
  reconstructed after the fact is not the same evidence.
- GitHub's own `schedule:` for the Market Data Sync workflow drifted to 11–21 h
  late by December 2026, often past the next session's open, when the snapshot
  and live-analysis steps must refuse. It was removed; Supabase pg_cron starts it
  (`migrate_market_sync_dispatch.js`; the gateway's `dispatch` job reads
  pg_cron's run log, so an expired token goes red that evening). The gateway
  also fetches bhavcopy and the 52-week file itself (`runArchiveSync` in
  `dailyJobs.js`), so a snapshot never waits on GitHub while the laptop is awake.
- NSE trading holidays exist in one place, `marketHolidays.js`: NSE's own list,
  fetched daily by the gateway (`holidays` job) for the app-wide holiday
  banner and nothing else. Never let a recorder, scorer or `dataHealth` read
  it — they are built to work from what the data says, so a stale or wrong
  list can cost a banner but never a recording.
- A gap nobody can ever fix is declared in `ACKNOWLEDGED_GAPS` (`dataHealth.js`)
  with its cause, so the integrity banner stops nagging about it and stays
  credible for gaps that *are* actionable. Declaring one is a claim that the cause
  is known and the data is unrecoverable, never a way to quiet an inconvenient
  number — undeclared dates still raise the banner, and the declared ones keep
  showing up as a caveat on the scorecard whose `n` they shorten.

## Style

Match the surrounding code: dense explanatory comments that say *why*, plain
functions over abstractions, deterministic maths with the LLM only ever narrating
already-computed output. Never let an AI brief choose or reorder picks.
