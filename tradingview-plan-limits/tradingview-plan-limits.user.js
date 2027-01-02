// ==UserScript==
// @name         TradingView Plan Limits Plus
// @namespace    https://greasyfork.org/users/323093
// @version      0.2.0
// @description  Allows a free TradingView account to use the plan limits configured in the page's plan table: more screener filters, more chart indicators, larger watchlists and more.
// @author       B-Y-F
// @match        *://tradingview.com/*
// @match        *://*.tradingview.com/*
// @grant        none
// @run-at       document-start
// @license      MIT
// ==/UserScript==

(function () {
  "use strict";

  // TradingView's front end reads a plan table shipped with the page to decide
  // how many screener filters, chart indicators, watchlist symbols, charts,
  // drawings, alerts and so on the current user may use. The table is looked up
  // with the plan name from `window.user.pro_plan`:
  //
  //   free                 : 2 indicators, 30 watchlist symbols, 1 screener filter, ...
  //   pro / pro_realtime   : 5 / 10 indicators, 1000 watchlist symbols, unlimited filters
  //   pro_premium          : 25 indicators, 8 charts, 24 child studies
  //   pro_expert           : 30 indicators, 10 charts, 29 child studies
  //   pro_premium_expert   : 50 indicators, 16 charts, 49 child studies, 4000 alerts
  //
  // The page uses this value (and in a few places `user.is_pro` directly) to
  // choose which UI limits to apply. Server-side data entitlements (e.g. paid
  // study packages) are separate. Reporting the highest plan name gives the
  // page the highest limits the client table has.
  const PRIVILEGED_PLAN = "pro_premium_expert";

  function normalizePlan(plan) {
    return !plan || plan === "free" ? PRIVILEGED_PLAN : plan;
  }

  let currentUser = null;

  function patchUser(user) {
    if (!user || typeof user !== "object") return user;
    try {
      let rawPlan = user.pro_plan;
      let rawIsPro = Boolean(user.is_pro);
      Object.defineProperty(user, "pro_plan", {
        configurable: true,
        enumerable: true,
        get() {
          return normalizePlan(rawPlan);
        },
        set(value) {
          rawPlan = value;
        },
      });

      // Some front-end checks read `is_pro` directly instead of looking up the
      // plan table (for example, watchlist quote columns after 30 symbols and
      // screener Pro columns). Keep it consistent with the privileged plan.
      Object.defineProperty(user, "is_pro", {
        configurable: true,
        enumerable: true,
        get() {
          return rawIsPro || normalizePlan(rawPlan) === PRIVILEGED_PLAN;
        },
        set(value) {
          rawIsPro = Boolean(value);
        },
      });
    } catch (e) {
      if (normalizePlan(user.pro_plan) !== user.pro_plan) {
        user.pro_plan = PRIVILEGED_PLAN;
        user.is_pro = true;
      }
    }
    return user;
  }

  // The page declares `var user = {...}` and later reassigns `window.user` after
  // login-state changes. A global accessor intercepts both paths.
  Object.defineProperty(window, "user", {
    configurable: true,
    enumerable: true,
    get() {
      return currentUser;
    },
    set(value) {
      currentUser = patchUser(value);
    },
  });
})();
