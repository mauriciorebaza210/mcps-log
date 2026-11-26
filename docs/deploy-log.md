# Deploy log

Every deploy, newest first (CLAUDE.md section 8).

| Date | Branch | Commit | Target | GAS version | Deployment | What changed | Rollback target |
|---|---|---|---|---|---|---|---|
| 2026-11-25 | `feat/welcome-billing-note` | `385ef9d` | GAS only | 285 | pinned (`AS` in `js/lib/constants.js`) | Agreement-ready email: "Valid Until" shows "December 25, 2026" instead of the raw Date string. New `formatEmailDate_()` in `SalesHub.js`. Backup: `/tmp/gas-backup-20261125-1918`. gas-verify: 79/79, no regressions. | `clasp deploy -i <pinned id> -V 284` |
| 2026-11-25 | `feat/welcome-billing-note` | `c038293` | GAS only | 284 | pinned (`AS` in `js/lib/constants.js`) | Welcome email ("Welcome to the Mission family") gets a "How billing works" card: first month's QuickBooks invoice arrives on the first service day, which becomes the monthly due date. Shown only for Weekly Full Service / Bi-Weekly Maintenance. Backup: `/tmp/gas-backup-20261125-1908`. gas-verify: 79/79 routes, no regressions. | `clasp deploy -i <pinned id> -V 283` |
