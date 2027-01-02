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

The script sets `window.user.pro_plan` to `pro_premium_expert` (or the highest plan name present in the table) and reports `window.user.is_pro` as `true` for free accounts, so all client-side checks in TradingView's screener, chart and watchlist code see the top-tier limits.

It does not change the account on the server, and it does not touch data entitlements (paid study packages, exchange data, etc.) that the server enforces on its own.

## Install

1. Install Tampermonkey or Violentmonkey.
2. Add `tradingview-plan-limits.user.js`.
3. Reload TradingView. `/screener/`, `/chart/` and watchlists use the higher limits.

## Verified

Tested in headless Chromium with a simulated logged-in free account (page HTML rewritten to `user: {pro_plan: "free"}` and `is_authenticated = true`):

- **Screener** (`/screener/`): without the script, adding a 2nd filter opens the "Set your own filters" dialog; with the script, both filters apply (`Vol > 1M` + `Rel vol > 2`, 8444 → 227 symbols).
- **Chart** (`/chart/FNXkIqO4/?symbol=ASX%3AWLC`): with the script the plan badge becomes "Ultimate" and the chart loads normally.
- The script overrides `pro_plan` and `is_pro`; everything else in `window.user` stays as the server rendered it.
- Code inspection shows `is_pro` is also checked directly by some client code, including watchlist quote columns after the first 30 symbols, screener Pro/intraday columns, financial history columns, ETF holdings, and some Copilot visibility checks. The script reports it as true for free accounts as well; the resulting UI behavior still needs a real-account check.

## Notes

- Watchlist sample limit enforcement lives in the watchlist dialog that loads on demand; the combined plan value also lets its `MULTIPLE_WATCHLISTS` gate pass, and 1000-symbol capacity comes from the same table.
- Some limits are also checked server-side (e.g. saving more screens or alerts than the plan allows); those are not affected.

## Server-side study limit (volume profile / volume footprint / SVP chart style)

Tested with the script active on a simulated logged-in free account (headless Chromium):

- The client-side paywall is bypassed: the "Visible range volume profile" indicator no longer shows the "See key price levels" upgrade dialog, and the "Session volume profile" chart style no longer shows the SVP upgrade dialog. The client sends the study create request over the chart WebSocket (`create_study` for `VbPVisible@tv-volumebyprice-200!`, `VbPSessions@tv-volumebyprice-200!`, `VWAPAA@tv-basicstudies-295`, `RSI`, etc.).
- The server replies `study_error` with `{"ctx":{"code":"study_limit_exceeded"},"error":"The maximum number of studies per chart has been reached for current subscription"}`. This happens for the first user study in a brand-new chart session, on both `data.tradingview.com` and `prodata.tradingview.com`, even after removing the default studies (Volume/Dividends/Splits/Earnings/BarSetContinuousRollDates) via `remove_study`.
- So the server counts studies per chart session against the account's real subscription (from the session cookie / auth token), independent of `window.user.pro_plan` and `window.user.is_pro`.
- Tried client-side WS response spoofing (turning `study_error` into `study_loading` + empty `du` + `study_completed`): the study appears in the legend but with no data (∅ values), and SVP chart style renders a blank chart. Not a usable bypass.

Conclusion: for studies/indicators (including volume profile, volume footprint, TPO, SVP chart style) the limit is enforced server-side and cannot be bypassed by a client-side userscript. Only the client-side paywalls / limits that read `window.user.pro_plan` or `window.user.is_pro` (screener filters, watchlist, chart layout, drawings, alerts UI, etc.) are affected by this script.
