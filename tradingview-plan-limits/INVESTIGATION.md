# TradingView 客户端套餐限制调查笔记

记录时间：2026-12-31。目的：弄清楚 TradingView 免费账号在 screener / chart / watchlist 上的限制在哪里实现，以及一个 userscript 能做什么。

## 结论（先读这个）

TradingView 把每个套餐的功能上限写在前端 JS 里的一个表里，按 `window.user.pro_plan` 查表：

```js
// bundle 76108.96431fc13c3ecead851b.js
free: {
  INDICATORS_ON_CHART: { limit: 2 },
  WATCHLIST_SYMBOLS: { limit: 30 },
  SCREENER_SIMULTANEOUS_FILTERS: { limit: 1 },
  MULTIPLE_CHARTS: { limit: 1 },
  CHART_STORAGE: { limit: 1 },
  DRAWINGS_ON_CHART: { limit: 30 },
  STUDY_ON_STUDY: { limit: 800, child_limit: 1 },
  HISTORICAL_BARS: { limit: 5 },
  SERVER_SIDE_ALERTS: { overall_limit: 50, limit: 3 },
  ...
},
pro: { ... limit: 99999 / 1000 / 5 ... },
pro_realtime: { extends: "pro", INDICATORS_ON_CHART: 10, ... },
pro_premium: { extends: "pro_realtime", INDICATORS_ON_CHART: 25, ... },
pro_expert: { extends: "pro_premium", INDICATORS_ON_CHART: 30, ... },
pro_premium_expert: { extends: "pro_expert", INDICATORS_ON_CHART: 50, MULTIPLE_CHARTS: 16, STUDY_ON_STUDY.child_limit: 49, SERVER_SIDE_ALERTS: 4000, ... },
```

前端查表函数（同一个 module，导出 `getConfig` / `enabled` / `getProductFeaturesConfig`）：

```js
// 0x86528 module
function S(e){ const t = e ?? getUser(); let s = t?.pro_plan || "free"; ... return s; }
function R(feature, plan) {
  let i = T(plan || S());          // 按 extends 链合并
  return i && i[feature] || null;
}
```

所以所有用 `getConfig(feature)` 或 `enabled(feature)` 的检查都只看 `window.user.pro_plan`。

## 三个页面的具体触发点

### 1. Screener：限制 filter 数量

文件 `24266.e4054ad167338043d91f.js`：

```js
// selector
D = userProPlanSelector -> getConfig(SCREENER_SIMULTANEOUS_FILTERS, plan).limit
N = D && activeFilters.length >= D      // isFiltersLimitReachedSelector
```

4 个入口都会先判断 `isFiltersLimitReached`，命中就 `openPaywall(PAYWALL_SCREENER_SIMULTANEOUS_FILTERS)` 并 `return`：

- `x`：Add filter
- `w`：Edit filter（换到新字段）
- `E`：Add filter preset
- `P`：Filter 搜索对话框点击条目

`PAYWALL_SCREENER_SIMULTANEOUS_FILTERS` → chunk `paywall-screener-simultaneous-filters`，弹窗文案：
标题 "Set your own filters"，副标题 "Set exact filters to fine-tune your results. Only available with our upgraded plans."，显示 Current plan 1 / Recommended ∞。

服务端 `POST https://scanner.tradingview.com/america/scan` 不限制 filter 数量（2 个 / 4 个 filter 都 200）。

### 2. Chart：指标数量 + 其他 pro features

文件 `76108.96431fc13c3ecead851b.js`：

```js
// module 514703 给 chart-api 设置 entitlements
const l = {
  isFeatureEnabled: e => enabled(e),                    // 读 getConfig(e) 是否存在
  featureLimit: e => getConfig(e)["limit"] || ["child_limit"]
};
setChartApiEntitlements(l);
```

`canCreateStudy` 在 `76108` 的 `23910` 附近：

```js
const c = _.featureLimit(ChartApiProductFeature.IndicatorsOnChart);
return o || this._isNonCountedStudy(i) ||
       (_.isFeatureEnabled(IndicatorsOnChart) && !(this.getStudyCounter(e) >= c))
  ? { success: true }
  : { success: false, reason: "general", limitValue: c };
```

`45551.de8bcbad6bfe6d6cb60e.js` 里 `45551` 的 `1355432` 附近是 add study 流程，canCreateStudy 失败调用 `ur()` → `PAYWALL_STUDY_LIMIT`（界面上是升级提示弹窗）。

其他 chart 上的 `runOrGoPro`（读同一个 plan 表 / enabled）：
- `MULTIPLE_WATCHLISTS`（12098 watchlist context menu `PAYWALL_MULTIPLE_WATCH_LISTS`）
- `MULTIPLE_CHARTS`（45551 `_planChartsLimit`）
- `DRAWINGS_ON_CHART`（45551 `1097739`）
- `STUDY_ON_STUDY`（45551 `777319`，child_limit）
- `CUSTOM_INTERVALS` / `CUSTOM_SECONDS_INTERVALS`（12098 `321587`）
- `VOLUME_FOOTPRINT` / `VOLUME_FOOTPRINT_REGIONAL`（45551 `1088783`）
- `FUTURES_ADJUSTMENTS`（45551 `1355293`）
- `INTRADAY_EXCHANGE`（63508 `87999`）
- `FUNDAMENTALS_FORECAST`、`FUNDAMENTALS_ON_CHART`

### 3. Watchlist：符号数量 & 多 watchlist

- `WATCHLIST_SYMBOLS`：free `{limit: 30}`，pro `{limit: 1000}`，高级套餐继承 pro 的 1000
- `MULTIPLE_WATCHLISTS`：free 没有键（即禁用），pro `{}`（存在即启用）
- 查表逻辑同上，`runOrGoPro` → `featureCheck` → `enabled(e)` → `getConfig(e)` 是否存在且未 `disable_on_trial`

## 方案

一个 userscript 在 `document-start` 阶段拦截 `window.user`，把 `pro_plan` 汇报为 `pro_premium_expert`（表里最高档）：

- `free` / 空 → `pro_premium_expert`
- 其他值原样保留（不降低任何付费用户）

实现要点：

- 页面通过 `var user = {...}` 声明，再通过 `window.user = {...}` 在登录状态变化时重新赋值，所以用 `Object.defineProperty(window, "user", { get, set })` 拦截；setter 里再给 user 对象定义 `pro_plan` 和 `is_pro` 的 getter/setter，保证后续 `updateUser({pro_plan: ...})` 也不会把值改回 `free`。
- 同时把免费账号的 `is_pro` 报为 `true`：部分前端检查直接读 `is_pro` 而不查 plan 表，例如 watchlist 第 31 个 symbol 起的价格/涨跌/成交量列、Screener Pro 列、财务历史列和 ETF 持仓。

## 验证（headless Chromium，Playwright）

用 Playwright 的 `page.route` 把页面 HTML 里的 `var user = {"username":"Guest",...}` 替换成 `{"username":"tester","pro_plan":"free","is_pro":false}`、`var is_authenticated = false` 替换成 `true`，模拟已登录免费账号：

| 场景 | 没有脚本 | 有脚本 |
|---|---|---|
| screener 加第 2 个 filter（Vol>1M 后再加 Rel vol） | 弹出 "Set your own filters" | 两个 filter 同时生效（8444 → 227 只股票） |
| screener 第 1 个 filter | 正常 | 正常 |
| chart 页 `/chart/FNXkIqO4/?symbol=ASX%3AWLC` | `pro_plan: free` | `pro_plan: pro_premium_expert`，左下角等级显示 Ultimate，K 线正常加载 |

没验证到的：

- 真实登录态的 server 返回值（我模拟的是页面 SSR 的 `window.user`；实际登录后页面可能有 `syncUserData("gopro")` 把真实 plan 写回 `window.user`，脚本的 setter 会把 free 再转成 `pro_premium_expert`，逻辑已覆盖）
- 加超过 2 个指标、超过 30 个 watchlist symbol 的完整 UI 流程（只验证了上限值来源和 chart 页面加载）
- 保存 screen / 警报等服务端配额（服务端可能另有检查）

## 抓取/分析用到的命令

```bash
# 抓页面和 bundle
curl -sL -A "Mozilla/5.0" https://www.tradingview.com/chart/FNXkIqO4/ -o chart.html
grep -oE 'src="https://static\.tradingview\.com/static/bundles/[^"]+\.js"' chart.html
# runtime 里有 chunk id → name 和 id → hash 的映射，按 hash 拼 URL：
# https://static.tradingview.com/static/bundles/<chunk-name>.<hash>.js
```

## 一句话给其他模型的任务说明

写一个 userscript（`@run-at document-start`），在 `window.user` 上定义一个全局 getter/setter，把 `pro_plan` 从 `free` 改为 `pro_premium_expert`，并把免费账号的 `is_pro` 报为 `true`；不发起任何网络请求，匹配 `*://*.tradingview.com/*`。
