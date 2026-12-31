# Task for another model: finish / extend the TradingView userscript

## Context

The repo has a Tampermonkey userscript at `tradingview-plan-limits/tradingview-plan-limits.user.js`.
It reads like a small "feature flag" override: TradingView's web app ships a plan feature table, keyed by `window.user.pro_plan`, and this script reports a different plan name so the page allows more screener filters, chart indicators and watchlist symbols.

Please read the files in this folder before editing:

- `tradingview-plan-limits.user.js` — current implementation
- `INVESTIGATION.md` — how the limits are wired in TradingView's front-end code
- `README.md` — feature table and current verification

## Current script behavior

- At `document-start`, defines a `window.user` accessor that wraps the object.
- `pro_plan` is mapped: `free` / empty → `pro_premium_expert`; other plans stay as set.
- No network requests, no editing of TradingView's stored data, no changes to `is_pro`.

## What is verified so far

- Headless Chromium, page HTML rewritten to a logged-in free account:
  - Screener: without the script, adding a 2nd filter opens the "Set your own filters" dialog; with the script, two filters apply simultaneously.
  - Chart `/chart/FNXkIqO4/?symbol=ASX%3AWLC`: with the script, the plan badge shows "Ultimate" and the chart loads.
- Not yet checked with a real logged-in TradingView account, and not yet end-to-end tested for:
  - adding a 3rd+ screener filter
  - adding more than 2 chart indicators
  - adding more than 30 symbols to a watchlist
  - creating a second watchlist

## Suggested next steps

1. Install the userscript in Tampermonkey and check on a real TradingView free account (screener filters, chart indicators, watchlist).
2. If any limit is still hit, find the client-side check in the bundle and see whether it reads a different source (e.g. a server-synced flag like `is_pro`, `pro_plan` snapshot or the `shopConf` offers list) and extend `patchUser` accordingly. Keep changes minimal and scoped to this behavior.
3. Watch for these edge cases in the existing code:
   - Reassignment of `window.user` after login-state changes / `syncUserData("gopro")`.
   - Sites where `window.user` is defined on a different document (widgets, embeds).
   - The `user.pro_plan` might be used by analytics events only — harmless; don't worry about it.
4. Do not add server-side payload edits or restart phone sessions. The goal is only to change the value the browser-side functions read.
5. Update `README.md` verification notes with what you confirmed.

## Constraints

- Plain JavaScript, one userscript file, no build step, no external dependencies.
- Keep the existing userscript metadata and naming.
- Use wording like "feature table", "plan value", "client-side check" in comments and docs.
