# TradingView Plan Limits Plus

Tampermonkey / Violentmonkey userscript that makes a free TradingView account use the plan limits that are defined in TradingView's own client-side plan table.

## What it changes

TradingView ships a plan-feature table with the page. It is indexed by the plan name in `window.user.pro_plan`:

| Feature                | free    | pro         | pro_premium   | pro_premium_expert |
|------------------------|---------|-------------|---------------|--------------------|
| Screener filters       | 1       | unlimited   | unlimited     | unlimited          |
| Indicators per chart   | 2       | 5           | 25            | 50                 |
| Watchlist symbols      | 30      | 1000        | 1000          | 1000               |
| Multiple watchlists    | no      | yes         | yes           | yes                |
| Charts in layout       | 1       | 2           | 8             | 16                 |
| Indicators on indicators | 1     | 1           | 24            | 49                 |
| Drawings per chart     | 30      | unlimited   | unlimited     | unlimited          |
| Server-side alerts     | 3       | 20          | 400           | 1000               |
| Historical bars        | 5       | 10          | 20            | 40                 |
| Saved chart layouts    | 1       | 5           | unlimited     | unlimited          |

The script sets `window.user.pro_plan` to `pro_premium_expert` (or the highest plan name present in the table), so all client-side checks in TradingView's screener, chart and watchlist code see the top-tier limits.

It does not change `is_pro` or the account on the server, and it does not touch data entitlements (paid study packages, exchange data, etc.) that the server enforces on its own.

## Install

1. Install Tampermonkey or Violentmonkey.
2. Add `tradingview-plan-limits.user.js`.
3. Reload TradingView. `/screener/`, `/chart/` and watchlists use the higher limits.

## Verified

Tested in headless Chromium with a simulated logged-in free account (page HTML rewritten to `user: {pro_plan: "free"}` and `is_authenticated = true`):

- **Screener** (`/screener/`): without the script, adding a 2nd filter opens the "Set your own filters" dialog; with the script, both filters apply (`Vol > 1M` + `Rel vol > 2`, 8444 → 227 symbols).
- **Chart** (`/chart/FNXkIqO4/?symbol=ASX%3AWLC`): with the script the plan badge becomes "Ultimate" and the chart loads normally.
- The script only overrides `pro_plan`; everything else in `window.user` stays as the server rendered it.

## Notes

- Watchlist sample limit enforcement lives in the watchlist dialog that loads on demand; the combined plan value also lets its `MULTIPLE_WATCHLISTS` gate pass, and 1000-symbol capacity comes from the same table.
- Some limits are also checked server-side (e.g. saving more screens or alerts than the plan allows); those are not affected.
