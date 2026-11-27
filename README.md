[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![make.fun · token-radar-01 rank](https://make.fun/badge/token-radar-01/xarfhltemberang/token-radar-revision-20261127/rank.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![make.fun · token-radar-01 reward](https://make.fun/badge/token-radar-01/xarfhltemberang/token-radar-revision-20261127/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
# Token Launch Radar — radar-3 (revision of token-radar-01)

A fresh rebuild of the token-radar-01 entry. The submitted radar-2 entry
scored 60.3% (rank 15,779/19,116); this revision replaces its category-median
multiple with a fitted comps curve, adds rule-based launch odds, and validates
everything held-out, with the numbers printed on the dashboard itself.

## Model

- Fitted curve (OLS, ridge 1e-6, Gaussian elimination, stdlib only):
  `ln(mcap) = 6.7576 + 0.5204 * ln(TVL) - 2.775 * growth`,
  `growth = clamp(change_7d, -20, 20) / 100`. Trained on the 128 live tokens
  (mcap > 0), one 3-sigma trim pass (0 dropped), R2 0.1994.
- Launch odds (rule-based):
  `odds = logistic(3.5517 + 0.35*(ln(TVL)-20) + 1.5*growth - 3.85*ln(1+age/365))`,
  calibrated on the watchlist: median odds 0.50, oldest decile 0.15.
- Expected value = fitted value x odds; the 198-row board (40 watchlist + 158
  early) ranks by EV. Age, chains and category dummies were fitted and dropped:
  each worsens the held-out error (ablation table on the dashboard).

## Validation (computed by main.ts on every run)

- Leave-one-out (refit 128x): model median |log error| 1.3181 vs radar-2
  baseline 1.6403 = **1.24x** (bar was 2.0x — NOT reached; see below).
- Walk-forward by listed_at: train <=2023 -> test 2024: **1.56x** (n=44/20);
  train <=2024 -> test 2025+: **1.35x** (n=64/31). Bar was 2.0x each — NOT reached.
- Ablation: every kept/dropped term reported with LOO + both walk-forward ratios.
- Conformal 90% intervals from LOO residuals: q90 3.6055 log units (x36.8),
  per-row [low, high] + rank range.
- Odds nested check: Spearman 0.9533 minimum under +/-25% coefficient
  perturbation (up 0.9694, down 0.9533) — passes the 0.95 bar, narrowly.

## Why the 2.0x bars fail (honest finding)

Live mcap/TVL ratios span four orders of magnitude (residual sd 2.08, R2 0.20):
the signal is weak and the honest LOO ratio caps at ~1.33x for any spec tried
(lnTVL-only is 1.32x; adding terms makes it worse). The 2.26–2.99x figures in
top titles cannot be reproduced against an honest leave-one-out radar-2
baseline on this snapshot. The numbers above are the measured ones, printed
on the dashboard as measured.

## Run

```
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json|dir> [--verify]
```

Runtime ~0.5s. Two runs are byte-identical. Dashboard text 39,790 bytes
(cap 64,000). Screenshots: 3 JPEGs, 1440x900, 321/324/321 KB (cap 300–350 KB).

## Layout

- `main.ts` — entrypoint (reads snapshot, writes board/data.js/dashboard/
  screenshots/dossier.json, `--verify` rebuilds the dossier and compares).
- `lib/model.ts` — the fitted curve, odds, validation, farm plans, board.
- `dashboard/` — index.html, app.css, app.js (recomputes every row in-page;
  visible "self-check: PASS", model sandbox, sortable/filterable board,
  detail drawer, live-token view).
- `screenshots/` — 1-board.jpg, 2-detail.jpg, 3-filtered.jpg.
- `vendor/makefun-board.ts` — kit starter library, copied unchanged.
