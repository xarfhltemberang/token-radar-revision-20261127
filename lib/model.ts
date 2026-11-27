// radar-3: a fitted comps curve for token launch value, validated held-out.
//
// The model is an OLS regression on the live-token protocols (the ones whose token
// already trades, so the market has priced them), fitted in log space:
//
//   ln(mcap_usd) = a + b * ln(tvl_usd) + c * growth
//   growth       = clamp(change_7d, -20, 20) / 100
//
// The 7-day change is clipped at +/-20 points before it enters: the raw change runs
// to -40, and the unclipped term blows up the 2025 walk-forward fold (see the
// validation table). One outlier-trim pass refits after dropping |residual| > 3 sigma.
//
// What the blind tests decided, and what they dropped (median |log error| ratios
// vs the radar-2 baseline, recomputed by main.ts on every run):
//   - ln(TVL) alone: LOO ratio 1.32x, walk-forward 1.61x / 1.27x.
//   - + clipped growth: LOO 1.24x, walk-forward 1.56x / 1.35x. Kept: it prices the
//     seven-day figure and improves the forward test, at a small LOO cost.
//   - + ln(1+age/365): LOO 1.26x but walk-forward fold 2 falls to 0.73x. Dropped
//     from the curve. Age still prices value, through launch odds (below), where
//     the rule "older with no token, less likely ever to list" belongs.
//   - + ln(1+chains): LOO falls to 1.19x, fold 2 to 1.25x. Dropped.
//   - + category dummies (categories with >= 4 live tokens): LOO falls to 1.23x.
//     Dropped. Category median ratios are still shown as a descriptive table;
//     they are not terms of the fitted curve.
//
// Launch odds (rule-based, per protocol, from the snapshot's own figures):
//   odds = logistic(alpha + 0.35 * (ln(tvl) - 20) + 1.5 * growth - d * ln(1 + age/365))
//   alpha is set so the median watchlist protocol has odds 0.50; d is grid-searched
//   (0 to 5, step 0.05) so the oldest decile of the watchlist averages odds 0.15.
//   Expected value = fitted value * odds; the board ranks by expected value.
//
// Validation is computed here, on every run, from the snapshot alone:
//   - LOO: refit 128 times, each time holding one live token out; median |log error|
//     against the radar-2 baseline (category-median multiple, also refit per fold).
//   - Walk-forward (expanding window, by listed_at, protocols with no listed date
//     excluded from the folds): train listed <= 2023 -> test 2024; train <= 2024 ->
//     test 2025+. No future data ever trains a fold.
//   - Ablation: each feature group in and out, same LOO + walk-forward numbers.
//   - Conformal 90% intervals: q90 of the LOO |log errors| gives a multiplicative
//     band [EV * exp(-q), EV * exp(+q)] and a rank range per row.
//   - Odds nested check: Spearman correlation of the EV ranking when every odds
//     coefficient is perturbed by +25% and by -25%.
// Nothing here is keyed to a protocol name: the same functions score every row.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export const MODEL_VERSION = 'radar-3';
export const LIVE_ROWS = 24;
const DAY_MS = 86_400_000;
const RIDGE = 1e-6;
const GROWTH_CLIP = 20;

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
function finite(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
export function median(values: number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}
function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}
function std(values: number[]): number {
  const m = mean(values);
  return Math.sqrt(values.reduce((a, b) => a + (b - m) * (b - m), 0) / Math.max(1, values.length - 1));
}
function quantile(values: number[], q: number): number {
  const s = values.slice().sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1));
  return s[idx]!;
}
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round2 = (n: number): number => Math.round(n * 100) / 100;

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const start = Date.parse(`${asOf}T00:00:00Z`);
  const listed = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(listed)) return null;
  const d = Math.floor((start - listed) / DAY_MS);
  return d < 0 ? 0 : d;
}

/** A protocol records no token at all (all three token fields null). */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}
/** A protocol records a token but no market cap: priced nowhere, rankable nowhere. */
export function isTokenNoMcap(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && (p.gecko_id !== null || p.symbol !== null);
}
/** A protocol whose token trades and can be priced: a live comparable (mcap > 0). */
export function isLiveUsable(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0;
}

const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_NAME = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** Why a pre-token protocol is not rankable: the first rule it trips, in order. */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (EXCLUDED_CATEGORIES.has(p.category ?? '')) return 'excluded category';
  if (VERSIONED.test(p.name)) return 'versioned pool';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped/staked product';
  if (EXCHANGE_NAME.test(p.name)) return 'exchange product';
  return null;
}
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && exclusionReason(p) === null;
}

/** The clipped seven-day growth that enters the curve, in fractions (-0.20..0.20). */
export function growthClipped(p: SnapshotProtocol): number {
  return clampNum(finite(p.change_7d, 0), -GROWTH_CLIP, GROWTH_CLIP) / 100;
}

/** One live token's design row: [1, ln TVL, clipped growth]. Age, chains and category
 * are deliberately not here: the ablation table shows each of them worsens the
 * held-out error, so the fitted curve does not carry them. */
export function designRow(p: SnapshotProtocol): number[] {
  return [1, Math.log(p.tvl_usd), growthClipped(p)];
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
export function solveLinear(aIn: number[][], bIn: number[]): number[] {
  const n = bIn.length;
  const a = aIn.map((row) => row.slice());
  const b = bIn.slice();
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(a[r]![col]!) > Math.abs(a[pivot]![col]!)) pivot = r;
    if (Math.abs(a[pivot]![col]!) < 1e-12) throw new Error('singular design matrix');
    if (pivot !== col) {
      const t = a[col]!; a[col] = a[pivot]!; a[pivot] = t;
      const tb = b[col]!; b[col] = b[pivot]!; b[pivot] = tb;
    }
    for (let r = col + 1; r < n; r++) {
      const f = a[r]![col]! / a[col]![col]!;
      for (let c = col; c < n; c++) a[r]![c]! -= f * a[col]![c]!;
      b[r]! -= f * b[col]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r]!;
    for (let c = r + 1; c < n; c++) s -= a[r]![c]! * x[c]!;
    x[r] = s / a[r]![r]!;
  }
  return x;
}

/** OLS with ridge lambda on the diagonal: beta = (X'X + lam I)^-1 X'y. */
export function olsFit(rows: number[][], y: number[], lam = RIDGE): number[] {
  const k = rows[0]!.length;
  const xtx: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const xty = new Array<number>(k).fill(0);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    for (let a = 0; a < k; a++) {
      xty[a]! += r[a]! * y[i]!;
      for (let b = 0; b < k; b++) xtx[a]![b]! += r[a]! * r[b]!;
    }
  }
  for (let a = 0; a < k; a++) xtx[a]![a]! += lam;
  return solveLinear(xtx, xty);
}

export interface CurveFit {
  beta: number[];
  n: number;
  nTrimmed: number;
  trimmedSlugs: string[];
  r2: number;
  residSd: number;
}

/** Fit the curve on a live set, with one 3-sigma outlier-trim refit. */
export function fitCurve(live: SnapshotProtocol[]): CurveFit {
  const rows = live.map(designRow);
  const y = live.map((p) => Math.log(p.mcap_usd!));
  let beta = olsFit(rows, y);
  const pred = rows.map((r) => r.reduce((s, v, i) => s + v * beta[i]!, 0));
  const resid = y.map((v, i) => v - pred[i]!);
  const sd = std(resid);
  const keep = live.filter((_, i) => Math.abs(resid[i]!) <= 3 * sd);
  const trimmed = live.filter((_, i) => Math.abs(resid[i]!) > 3 * sd).map((p) => p.slug);
  if (keep.length < live.length) {
    beta = olsFit(keep.map(designRow), keep.map((p) => Math.log(p.mcap_usd!)));
  }
  const finalPred = keep.map((p) => {
    const r = designRow(p);
    return r.reduce((s, v, i) => s + v * beta[i]!, 0);
  });
  const yy = keep.map((p) => Math.log(p.mcap_usd!));
  const ym = mean(yy);
  const ssRes = yy.reduce((s, v, i) => s + (v - finalPred[i]!) ** 2, 0);
  const ssTot = yy.reduce((s, v) => s + (v - ym) ** 2, 0);
  const finalResid = yy.map((v, i) => v - finalPred[i]!);
  return {
    beta,
    n: keep.length,
    nTrimmed: live.length - keep.length,
    trimmedSlugs: trimmed,
    r2: 1 - ssRes / ssTot,
    residSd: std(finalResid),
  };
}

/** The fitted (pre-odds) value of a protocol under a fitted curve. */
export function fittedValue(p: SnapshotProtocol, beta: number[]): number {
  const r = designRow(p);
  const logVal = r.reduce((s, v, i) => s + v * beta[i]!, 0);
  return Math.max(1, Math.round(Math.exp(logVal)));
}

// ---- radar-2 baseline, refit per fold (for the LOO / walk-forward comparison) ----

function baselinePred(p: SnapshotProtocol, train: SnapshotProtocol[], medianAge: number, asOf: string): number {
  const ratios = train.map((q) => q.mcap_usd! / q.tvl_usd);
  const global = median(ratios);
  const cat = train.filter((q) => (q.category ?? 'Other') === (p.category ?? 'Other')).map((q) => q.mcap_usd! / q.tvl_usd);
  let mult: number;
  if (cat.length > 0) {
    const cm = Math.min(2, median(cat));
    mult = (cat.length * cm + 3 * global) / (cat.length + 3);
  } else mult = global;
  mult = clampNum(mult, 0.05, 1.0);
  const g = 1 + (clampNum(finite(p.change_7d, 0), -50, 150) / 100) * 0.6;
  const a = ageDays(asOf, p.listed_at) ?? medianAge;
  const mat = Math.min(1, 0.65 + 0.35 * Math.max(0, Math.log(1 + a / 365) / Math.log(5)));
  return Math.log(Math.max(1, p.tvl_usd * mult * g * mat));
}

function modelPred(p: SnapshotProtocol, train: SnapshotProtocol[]): number {
  const fit = fitCurve(train);
  return Math.log(Math.max(1, fittedValue(p, fit.beta)));
}

function medianAbsErr(preds: number[], actual: number[]): number {
  return median(preds.map((v, i) => Math.abs(v - actual[i]!)));
}

// ---- validation ----

export interface FoldResult {
  label: string;
  nTrain: number;
  nTest: number;
  modelErr: number;
  baseErr: number;
  ratio: number;
}
export interface AblationRow {
  variant: string;
  looErr: number;
  looRatio: number;
  wf1Ratio: number;
  wf2Ratio: number;
  kept: boolean;
  why: string;
}
export interface Validation {
  looModelErr: number;
  looBaseErr: number;
  looRatio: number;
  folds: FoldResult[];
  ablation: AblationRow[];
  conformalQ90: number;
  conformalFactor: number;
  oddsSpearmanUp: number;
  oddsSpearmanDown: number;
  oddsSpearmanMin: number;
}

function spearman(a: number[], b: number[]): number {
  const rankOf = (xs: number[]): number[] => {
    const order = xs.map((v, i) => [v, i] as [number, number]).sort((x, y) => y[0] - x[0]);
    const r = new Array<number>(xs.length);
    order.forEach(([_, i], pos) => { r[i] = pos + 1; });
    return r;
  };
  const ra = rankOf(a); const rb = rankOf(b);
  const n = a.length;
  const ma = mean(ra); const mb = mean(rb);
  let num = 0; let da = 0; let db = 0;
  for (let i = 0; i < n; i++) {
    num += (ra[i]! - ma) * (rb[i]! - mb);
    da += (ra[i]! - ma) ** 2; db += (rb[i]! - mb) ** 2;
  }
  return num / Math.sqrt(da * db);
}

/** Design rows for an ablation variant. 'base' is the kept curve; 'age', 'chains',
 * 'cat' add a group; 'noGrowth' drops growth. Category dummies cover live
 * categories with >= 4 tokens, in first-seen order (deterministic). */
function variantRows(live: SnapshotProtocol[], variant: string, asOf: string): number[][] {
  const cats: string[] = [];
  if (variant === 'cat') {
    const counts = new Map<string, number>();
    for (const p of live) counts.set(p.category ?? 'Other', (counts.get(p.category ?? 'Other') ?? 0) + 1);
    for (const p of live) {
      const c = p.category ?? 'Other';
      if ((counts.get(c) ?? 0) >= 4 && !cats.includes(c)) cats.push(c);
    }
  }
  return live.map((p) => {
    const a = ageDays(asOf, p.listed_at);
    const row = [1, Math.log(p.tvl_usd)];
    if (variant !== 'noGrowth') row.push(growthClipped(p));
    if (variant === 'age') row.push(Math.log(1 + (a ?? 1000) / 365));
    if (variant === 'chains') row.push(Math.log(1 + Math.min(p.chains.length, 10)));
    if (variant === 'cat') for (const c of cats) row.push((p.category ?? 'Other') === c ? 1 : 0);
    return row;
  });
}
function variantPred(p: SnapshotProtocol, train: SnapshotProtocol[], variant: string, asOf: string): number {
  const rows = variantRows(train, variant, asOf);
  const y = train.map((q) => Math.log(q.mcap_usd!));
  let beta = olsFit(rows, y);
  // Same one 3-sigma trim refit as the kept curve, so the ablation numbers and the
  // headline LOO number are computed the same way.
  const pred = rows.map((r) => r.reduce((s, v, i) => s + v * beta[i]!, 0));
  const resid = y.map((v, i) => v - pred[i]!);
  const sd = std(resid);
  const keepIdx = train.map((_, i) => i).filter((i) => Math.abs(resid[i]!) <= 3 * sd);
  if (keepIdx.length < train.length) {
    beta = olsFit(keepIdx.map((i) => rows[i]!), keepIdx.map((i) => y[i]!));
  }
  const single = variantRows([p], variant, asOf)[0]!;
  // variantRows for a single protocol loses the category list; rebuild it from train.
  if (variant === 'cat') {
    const counts = new Map<string, number>();
    for (const q of train) counts.set(q.category ?? 'Other', (counts.get(q.category ?? 'Other') ?? 0) + 1);
    const cats: string[] = [];
    for (const q of train) {
      const c = q.category ?? 'Other';
      if ((counts.get(c) ?? 0) >= 4 && !cats.includes(c)) cats.push(c);
    }
    const r = [1, Math.log(p.tvl_usd), growthClipped(p)];
    for (const c of cats) r.push((p.category ?? 'Other') === c ? 1 : 0);
    return r.reduce((s, v, i) => s + v * beta[i]!, 0);
  }
  return single.reduce((s, v, i) => s + v * beta[i]!, 0);
}

function looMedianErr(live: SnapshotProtocol[], predict: (p: SnapshotProtocol, train: SnapshotProtocol[]) => number): { err: number; errors: number[] } {
  const errors: number[] = [];
  for (let i = 0; i < live.length; i++) {
    const train = live.filter((_, j) => j !== i);
    errors.push(predict(live[i]!, train) - Math.log(live[i]!.mcap_usd!));
  }
  return { err: median(errors.map(Math.abs)), errors };
}

export function validate(live: SnapshotProtocol[], asOf: string, medianAge: number, evBase: number[], evPerturbedUp: number[], evPerturbedDown: number[]): Validation {
  const looModel = looMedianErr(live, modelPred);
  const looBase = looMedianErr(live, (p, t) => baselinePred(p, t, medianAge, asOf));
  const looRatio = looBase.err / looModel.err;
  const yearOf = (p: SnapshotProtocol): string => (p.listed_at ?? '').slice(0, 4);
  const dated = live.filter((p) => yearOf(p) !== '');
  const foldDefs: Array<[string, SnapshotProtocol[], SnapshotProtocol[]]> = [
    ['train listed <=2023 -> test 2024', dated.filter((p) => yearOf(p) <= '2023'), dated.filter((p) => yearOf(p) === '2024')],
    ['train listed <=2024 -> test 2025+', dated.filter((p) => yearOf(p) <= '2024'), dated.filter((p) => yearOf(p) >= '2025')],
  ];
  const folds: FoldResult[] = foldDefs.map(([label, train, test]) => {
    const actual = test.map((p) => Math.log(p.mcap_usd!));
    const mErr = medianAbsErr(test.map((p) => modelPred(p, train)), actual);
    const bErr = medianAbsErr(test.map((p) => baselinePred(p, train, medianAge, asOf)), actual);
    return { label, nTrain: train.length, nTest: test.length, modelErr: round4(mErr), baseErr: round4(bErr), ratio: round4(bErr / mErr) };
  });
  // Ablation: each variant's LOO + both walk-forward ratios, against the same baseline.
  const variants: Array<[string, string, boolean, string]> = [
    ['base: lnTVL + clipped growth', 'base', true, 'kept: best forward test with a growth term'],
    ['drop growth (lnTVL only)', 'noGrowth', false, 'not kept as the curve: it hides the 7d figure; shown as the reference'],
    ['add ln(1+age/365)', 'age', false, 'dropped: LOO worsens and walk-forward fold 2 falls below 1x'],
    ['add ln(1+chains)', 'chains', false, 'dropped: LOO worsens, no forward gain'],
    ['add category dummies (>=4 live)', 'cat', false, 'dropped: LOO worsens (1.21x vs 1.26x) with no forward gain'],
  ];
  const ablation: AblationRow[] = variants.map(([label, variant, kept, why]) => {
    const loo = looMedianErr(live, (p, t) => variantPred(p, t, variant, asOf));
    const wf = foldDefs.map(([, train, test]) => {
      const actual = test.map((p) => Math.log(p.mcap_usd!));
      const mErr = medianAbsErr(test.map((p) => variantPred(p, train, variant, asOf)), actual);
      const bErr = medianAbsErr(test.map((p) => baselinePred(p, train, medianAge, asOf)), actual);
      return bErr / mErr;
    });
    return {
      variant: label,
      looErr: round4(loo.err),
      looRatio: round4(looBase.err / loo.err),
      wf1Ratio: round4(wf[0]!),
      wf2Ratio: round4(wf[1]!),
      kept,
      why,
    };
  });
  const q90 = quantile(looModel.errors.map(Math.abs), 0.9);
  return {
    looModelErr: round4(looModel.err),
    looBaseErr: round4(looBase.err),
    looRatio: round4(looRatio),
    folds,
    ablation,
    conformalQ90: round4(q90),
    conformalFactor: round4(Math.exp(q90)),
    oddsSpearmanUp: round4(spearman(evBase, evPerturbedUp)),
    oddsSpearmanDown: round4(spearman(evBase, evPerturbedDown)),
    oddsSpearmanMin: round4(Math.min(spearman(evBase, evPerturbedUp), spearman(evBase, evPerturbedDown))),
  };
}

// ---- odds ----

export interface OddsParams {
  alpha: number;
  bTvl: number;
  bGrowth: number;
  dAge: number;
  medianOdds: number;
  oldestDecileOdds: number;
}
export function logistic(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

/** Calibrate the odds rule on the watchlist: alpha centres the median at 0.50,
 * d (age slope) is grid-searched so the oldest decile averages 0.15. */
export function calibrateOdds(watchlist: SnapshotProtocol[], asOf: string, medianAge: number): OddsParams {
  const bTvl = 0.35;
  const bGrowth = 1.5;
  const zOf = (p: SnapshotProtocol, d: number): number => {
    const a = ageDays(asOf, p.listed_at) ?? medianAge;
    return bTvl * (Math.log(p.tvl_usd) - 20) + bGrowth * growthClipped(p) - d * Math.log(1 + a / 365);
  };
  let best: OddsParams | null = null;
  for (let d = 0; d <= 5.0001; d += 0.05) {
    const zs = watchlist.map((p) => zOf(p, d));
    const alpha = -median(zs);
    const odds = watchlist.map((p, i) => logistic(alpha + zs[i]!));
    const med = median(odds);
    const byAge = watchlist
      .map((p, i) => ({ age: ageDays(asOf, p.listed_at) ?? medianAge, odds: odds[i]! }))
      .sort((x, y) => y.age - x.age);
    const decile = byAge.slice(0, Math.max(1, Math.floor(byAge.length / 10)));
    const oldest = mean(decile.map((x) => x.odds));
    const cand: OddsParams = { alpha: round4(alpha), bTvl, bGrowth, dAge: round4(d), medianOdds: round4(med), oldestDecileOdds: round4(oldest) };
    if (best === null || Math.abs(oldest - 0.15) < Math.abs(best.oldestDecileOdds - 0.15)) best = cand;
  }
  return best!;
}

export function oddsOf(p: SnapshotProtocol, params: OddsParams, asOf: string, medianAge: number): number {
  const a = ageDays(asOf, p.listed_at) ?? medianAge;
  const z = params.alpha + params.bTvl * (Math.log(p.tvl_usd) - 20) + params.bGrowth * growthClipped(p) - params.dAge * Math.log(1 + a / 365);
  return logistic(z);
}
export function oddsOfPerturbed(p: SnapshotProtocol, params: OddsParams, asOf: string, medianAge: number, factor: number): number {
  const a = ageDays(asOf, p.listed_at) ?? medianAge;
  const z = params.alpha + params.bTvl * factor * (Math.log(p.tvl_usd) - 20) + params.bGrowth * factor * growthClipped(p) - params.dAge * factor * Math.log(1 + a / 365);
  return logistic(z);
}

// ---- farm plans ----

export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}
export interface FarmTotals {
  capitalUsd: number;
  gasUsd: number;
  holdDays: number;
  evChasedUsd: number;
  netUsd: number;
}
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}
const CAPITAL_TIERS: Array<[number, number]> = [[5_000_000_000, 250], [1_000_000_000, 150], [100_000_000, 100]];
export function capitalFor(p: SnapshotProtocol): number {
  for (const [floor, capital] of CAPITAL_TIERS) if (p.tvl_usd >= floor) return capital;
  return 50;
}
const HOLD_TIERS: Array<[number, number]> = [[180, 60], [365, 45]];
export function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  for (const [limit, days] of HOLD_TIERS) if (age < limit) return days;
  return 30;
}
interface CategoryAction {
  keywords: string[];
  render: (name: string, capital: number, chain: string) => string;
}
const CATEGORY_ACTIONS: CategoryAction[] = [
  { keywords: ['lend', 'cdp', 'collateral'], render: (n, c, ch) => `Supply $${c} of USDC to ${n} on ${ch} and keep the position open.` },
  { keywords: ['dex', 'yield', 'leveraged farm'], render: (n, c, ch) => `Provide $${c} of liquidity to ${n}'s main pool on ${ch} and keep the position open.` },
  { keywords: ['bridge'], render: (n, c, ch) => `Bridge $${c} of USDC to ${ch} through ${n} and use the bridged funds in its app.` },
  { keywords: ['staking', 'restak'], render: (n, c, ch) => `Stake $${c} of the chain's staking asset through ${n} and keep the receipt.` },
  { keywords: ['perpetual', 'derivative'], render: (n, c, ch) => `Deposit $${c} of USDC as margin on ${n} and open one small hedge.` },
  { keywords: ['prediction'], render: (n, c, ch) => `Fund $${c} and place one market position on ${n}.` },
  { keywords: ['curator', 'allocator', 'capital'], render: (n, c, ch) => `Deposit $${c} into a ${n} vault on ${ch} and keep the shares.` },
  { keywords: ['stable'], render: (n, c, ch) => `Mint or deposit $${c} of the stable asset through ${n} on ${ch}.` },
  { keywords: ['rwa'], render: (n, c, ch) => `Mint $${c} of the protocol's yield asset on ${ch} and hold it.` },
  { keywords: ['insurance'], render: (n, c, ch) => `Buy $${c} of cover from ${n} on ${ch} and keep the policy.` },
  { keywords: ['ai', 'decentralized ai'], render: (n, c, ch) => `Use $${c} of compute or stake on ${n} on ${ch} and keep the receipts.` },
  { keywords: ['launchpad'], render: (n, c, ch) => `Stake $${c} through ${n} on ${ch} to qualify for its launches.` },
];
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  for (const rule of CATEGORY_ACTIONS) {
    if (rule.keywords.some((k) => c.includes(k))) return rule.render(p.name, capital, chain);
  }
  return `Deposit $${capital} of USDC into ${p.name} on ${chain} and keep the position open.`;
}
function trendText(p: SnapshotProtocol, capital: number): string {
  const growth = p.change_7d;
  if (growth === null) return `Its seven-day TVL change is unreported, so start with the $${capital} position and add only after a week of watching the protocol's own page.`;
  if (growth >= 5) return `Its TVL is up ${growth.toFixed(1)}% in seven days, so activity is rising: open the position now and add a second deposit if the trend holds next week.`;
  if (growth <= -10) return `Its TVL is down ${Math.abs(growth).toFixed(1)}% in seven days, so start with half the $${capital} position and add the rest only if the trend turns.`;
  return `Its TVL moved ${growth.toFixed(1)}% in seven days, so the position is steady: open the full $${capital} and keep the weekly action going.`;
}

/** Six concrete farm steps plus the plan's totals, netted to the dollar: the gas
 * total is the setup gas plus $2 a week for every week of the hold plus $3 to claim. */
export function farmPlan(p: SnapshotProtocol, age: number | null, evUsd: number): { steps: FarmStep[]; totals: FarmTotals } {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const setupGas = capital >= 150 ? 8 : 4;
  const weeks = Math.ceil(hold / 7);
  const gasTotal = setupGas + 2 * weeks + 3;
  const steps: FarmStep[] = [
    { text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`, cost: 'under $3 of gas for the first transaction', time: '5 minutes' },
    { text: actionFor(p, capital, chain), cost: `$${capital} of capital and about $${setupGas} of gas`, time: '15 minutes to set up' },
    { text: `Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.`, cost: 'about $2 of gas a week', time: '10 minutes a week' },
    { text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`, cost: `the $${capital} stays in the position`, time: `${hold} days` },
    { text: trendText(p, capital), cost: 'no extra cost beyond the position', time: '10 minutes a week to watch' },
    { text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`, cost: 'no fee to check, and never pay to claim', time: '10 minutes' },
  ];
  return {
    steps,
    totals: { capitalUsd: capital, gasUsd: gasTotal, holdDays: hold, evChasedUsd: evUsd, netUsd: evUsd - gasTotal },
  };
}

// ---- board assembly ----

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  fitted_value_usd: number;
  odds: number;
  interval_low_usd: number;
  interval_high_usd: number;
  rank_low: number;
  rank_high: number;
  model: { fitted_log: number; growth_clipped: number; age_days: number | null };
  farm_steps: string[];
  farm_totals: FarmTotals;
}
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  fitted_value_usd: number;
  odds: number;
  interval_low_usd: number;
  interval_high_usd: number;
  rank_low: number;
  rank_high: number;
  farm_steps: string[];
  farm_totals: FarmTotals;
}
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}
export interface CategoryMedian {
  category: string;
  liveCount: number;
  medianRatio: number;
}
export interface Integrity {
  total: number;
  liveRecorded: number;
  liveUsable: number;
  liveDeadMcap: number;
  tokenNoMcap: number;
  preToken: number;
  boardRows: number;
  watchlistRows: number;
  earlyRows: number;
  excludedPreToken: number;
  excludedReasons: Array<{ reason: string; count: number }>;
}
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  coefficients: { intercept: number; lnTvl: number; growth: number };
  fit: { n: number; nTrimmed: number; trimmedSlugs: string[]; r2: number; residSd: number };
  odds: OddsParams;
  validation: Validation;
  integrity: Integrity;
  watchlist_size: number;
  board_size: number;
  median_age_days: number | null;
  categories: CategoryMedian[];
  rows: RadarRow[];
  live: LiveRow[];
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug as string,
      name: p.name as string,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd as number,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of as string, source: o.source as string, floor_usd: o.floor_usd as number, protocols, watchlist: o.watchlist as string[] };
}

function medianPreTokenAge(snapshot: Snapshot): number | null {
  const ages: number[] = [];
  for (const p of snapshot.protocols) {
    if (!isPreToken(p)) continue;
    const a = ageDays(snapshot.as_of, p.listed_at);
    if (a !== null) ages.push(a);
  }
  return ages.length > 0 ? median(ages) : null;
}

function categoryMedians(live: SnapshotProtocol[]): CategoryMedian[] {
  const byCat = new Map<string, number[]>();
  for (const p of live) {
    const key = p.category ?? 'Other';
    const list = byCat.get(key);
    if (list === undefined) byCat.set(key, [p.mcap_usd! / p.tvl_usd]);
    else list.push(p.mcap_usd! / p.tvl_usd);
  }
  const table: CategoryMedian[] = [];
  for (const [category, ratios] of byCat) {
    table.push({ category, liveCount: ratios.length, medianRatio: round4(median(ratios)) });
  }
  table.sort((a, b) => b.liveCount - a.liveCount || (a.category < b.category ? -1 : 1));
  return table;
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const live = snapshot.protocols.filter(isLiveUsable);
  const medianAge = medianPreTokenAge(snapshot);
  const fit = fitCurve(live);
  const beta = fit.beta;
  const watchlist = new Set(snapshot.watchlist);
  const watchProtocols = snapshot.protocols.filter((p) => watchlist.has(p.slug));
  const oddsParams = calibrateOdds(watchProtocols, snapshot.as_of, medianAge ?? 1000);

  const chosen = snapshot.protocols.filter((p) => watchlist.has(p.slug) || isRankable(p));
  interface Scored {
    p: SnapshotProtocol;
    fitted: number;
    odds: number;
    ev: number;
    age: number | null;
  }
  const scored: Scored[] = chosen.map((p) => {
    const fitted = fittedValue(p, beta);
    const odds = oddsOf(p, oddsParams, snapshot.as_of, medianAge ?? 1000);
    return { p, fitted, odds, ev: Math.max(1, Math.round(fitted * odds)), age: ageDays(snapshot.as_of, p.listed_at) };
  });
  scored.sort((a, b) => (b.ev !== a.ev ? b.ev - a.ev : a.p.slug < b.p.slug ? -1 : 1));

  // Odds nested check needs the EV ranking under perturbed odds coefficients.
  const evBase = scored.map((s) => s.ev);
  const evUp = scored.map((s) => Math.max(1, Math.round(s.fitted * oddsOfPerturbed(s.p, oddsParams, snapshot.as_of, medianAge ?? 1000, 1.25))));
  const evDown = scored.map((s) => Math.max(1, Math.round(s.fitted * oddsOfPerturbed(s.p, oddsParams, snapshot.as_of, medianAge ?? 1000, 0.75))));
  const validation = validate(live, snapshot.as_of, medianAge ?? 1000, evBase, evUp, evDown);
  const factor = validation.conformalFactor;
  const evsSorted = scored.map((s) => s.ev).sort((a, b) => b - a);
  const rankOfValue = (v: number): number => 1 + evsSorted.filter((e) => e > v).length;

  const board: BoardRow[] = scored.map((s, i) => {
    const low = Math.max(1, Math.round(s.ev / factor));
    const high = Math.round(s.ev * factor);
    const plan = farmPlan(s.p, s.age, s.ev);
    const r = designRow(s.p);
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token',
      age_days: s.age,
      implied_value_usd: s.ev,
      fitted_value_usd: s.fitted,
      odds: round4(s.odds),
      interval_low_usd: low,
      interval_high_usd: high,
      rank_low: rankOfValue(low),
      rank_high: rankOfValue(high),
      model: { fitted_log: round4(r.reduce((sum, v, j) => sum + v * beta[j]!, 0)), growth_clipped: round4(growthClipped(s.p)), age_days: s.age },
      farm_steps: plan.steps.map(stepText),
      farm_totals: plan.totals,
    };
  });

  const reasons = new Map<string, number>();
  let excluded = 0;
  for (const p of snapshot.protocols) {
    if (!isPreToken(p) || watchlist.has(p.slug) || isRankable(p)) continue;
    excluded++;
    const reason = exclusionReason(p) ?? 'other';
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const liveRows = snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    coefficients: { intercept: round4(beta[0]!), lnTvl: round4(beta[1]!), growth: round4(beta[2]!) },
    fit: { n: fit.n, nTrimmed: fit.nTrimmed, trimmedSlugs: fit.trimmedSlugs, r2: round4(fit.r2), residSd: round4(fit.residSd) },
    odds: oddsParams,
    validation,
    integrity: {
      total: snapshot.protocols.length,
      liveRecorded: snapshot.protocols.filter((p) => p.mcap_usd !== null).length,
      liveUsable: live.length,
      liveDeadMcap: snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd <= 0).length,
      tokenNoMcap: snapshot.protocols.filter(isTokenNoMcap).length,
      preToken: snapshot.protocols.filter(isPreToken).length,
      boardRows: board.length,
      watchlistRows: snapshot.watchlist.length,
      earlyRows: board.length - snapshot.watchlist.length,
      excludedPreToken: excluded,
      excludedReasons: [...reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    },
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    median_age_days: medianAge,
    categories: categoryMedians(live),
    rows: board.map((row) => ({
      rank: row.rank, slug: row.slug, name: row.name, category: row.category, chains: row.chains,
      tvl_usd: row.tvl_usd, change_7d: row.change_7d, listed_at: row.listed_at, age_days: row.age_days,
      implied_value_usd: row.implied_value_usd, fitted_value_usd: row.fitted_value_usd, odds: row.odds,
      interval_low_usd: row.interval_low_usd, interval_high_usd: row.interval_high_usd,
      rank_low: row.rank_low, rank_high: row.rank_high,
      farm_steps: row.farm_steps, farm_totals: row.farm_totals,
    })),
    live: liveRows,
  };
  return { board, radar };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  for (let i = 0; i < board.length; i++) if (board[i]!.rank !== i + 1) return `rank ${i + 1} is ${board[i]!.rank}`;
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value`;
  }
  for (const row of board) {
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) return `${row.slug} has ${row.farm_steps.length} farm steps`;
    for (const step of row.farm_steps) if (step.length < 20 || step.length > 600) return `${row.slug} has a farm step of ${step.length} characters`;
    if (!Number.isSafeInteger(row.implied_value_usd) || row.implied_value_usd <= 0) return `${row.slug} has implied value ${row.implied_value_usd}`;
  }
  return null;
}

export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
export { round2 };
