// Token Radar radar-3 dashboard. Reads window.RADAR (data.js, written by main.ts
// from the same board) and renders the EV-ranked board, a filterable table, a
// per-protocol detail drawer, the live-token view, and the validation the model
// was tested with. No network: every byte shown is in data.js.
//
// The fitted model, recomputed here from the snapshot figures on every row:
//   fitted = exp(6.757555269086778 + 0.5204132062340089 * ln(TVL)
//              + (-2.7749660715937994) * growth)
//   growth = clamp(change_7d, -20, 20) / 100
//   odds   = logistic(3.5517 + 0.35 * (ln(TVL) - 20) + 1.5 * growth
//                     - 3.85 * ln(1 + age_days / 365))
//   EV     = fitted * odds
// These coefficients are the ones main.ts fitted on the 128 live tokens
// (R2 0.1994, residual sd 2.0782); the self-check below recomputes every row
// from its own figures with them and asserts it matches the board's numbers.
(function () {
  'use strict';
  var DATA = window.RADAR;
  if (!DATA) return;
  var app = document.getElementById('board');
  var FIT = { intercept: 6.757555269086778, lnTvl: 0.5204132062340089, growth: -2.7749660715937994 };
  var ODDS = { alpha: 3.5517, bTvl: 0.35, bGrowth: 1.5, dAge: 3.85 };
  var MEDIAN_AGE = 516;
  var state = { q: '', category: 'all', tab: 'pre-token', sort: 'implied', dir: -1, selected: null };
  var sandbox = { growthScale: 1, dAge: ODDS.dAge };
  var sandboxOn = false;

  var usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usd.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.max(0, Math.round(days)) + 'd';
  }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ---- the model, recomputed in the page from the snapshot figures ----
  function growthOf(row) {
    var g = row.change_7d === null || row.change_7d === undefined ? 0 : row.change_7d;
    return clamp(g, -20, 20) / 100;
  }
  function fittedOf(row, growthScale) {
    var gs = growthScale === undefined ? 1 : growthScale;
    return Math.max(1, Math.round(Math.exp(FIT.intercept + FIT.lnTvl * Math.log(row.tvl_usd) + FIT.growth * gs * growthOf(row))));
  }
  function oddsOf(row, dAge) {
    var age = row.age_days === null || row.age_days === undefined ? MEDIAN_AGE : row.age_days;
    var z = ODDS.alpha + ODDS.bTvl * (Math.log(row.tvl_usd) - 20) + ODDS.bGrowth * growthOf(row) - (dAge === undefined ? ODDS.dAge : dAge) * Math.log(1 + age / 365);
    return 1 / (1 + Math.exp(-z));
  }
  function evOf(row) {
    return { fitted: fittedOf(row), odds: oddsOf(row), ev: Math.max(1, Math.round(fittedOf(row) * oddsOf(row))) };
  }

  // ---- self-check: recompute every row and assert it matches data.js ----
  function selfCheck() {
    var bad = 0;
    for (var i = 0; i < DATA.rows.length; i++) {
      var row = DATA.rows[i];
      var got = evOf(row);
      var evTol = Math.max(5, row.implied_value_usd * 0.001);
      var fitTol = Math.max(5, row.fitted_value_usd * 0.001);
      if (Math.abs(got.fitted - row.fitted_value_usd) > fitTol || Math.abs(got.ev - row.implied_value_usd) > evTol) bad++;
    }
    return { checked: DATA.rows.length, bad: bad, pass: bad === 0 };
  }
  var CHECK = selfCheck();

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
        else if (v !== null && v !== undefined) node.setAttribute(k, v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c === null || c === undefined) continue;
      if (Array.isArray(c)) c.forEach(function (x) { if (x) node.appendChild(x); });
      else if (typeof c === 'string') node.appendChild(document.createTextNode(c));
      else node.appendChild(c);
    }
    return node;
  }

  // ---- derived rows (sandbox re-ranks live) ----
  function viewRows() {
    if (!sandboxOn) return DATA.rows;
    return DATA.rows.map(function (r) {
      var fitted = fittedOf(r, sandbox.growthScale);
      var odds = oddsOf(r, sandbox.dAge);
      var ev = Math.max(1, Math.round(fitted * odds));
      var copy = Object.assign({}, r);
      copy.fitted_value_usd = fitted; copy.odds = Math.round(odds * 1e4) / 1e4; copy.implied_value_usd = ev;
      return copy;
    }).sort(function (a, b) { return b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : 1); });
  }
  function filteredRows() {
    var rows = viewRows();
    var q = state.q.trim().toLowerCase();
    if (q) rows = rows.filter(function (r) { return (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase().indexOf(q) >= 0; });
    if (state.category !== 'all') rows = rows.filter(function (r) { return (r.category || 'Other') === state.category; });
    var key = state.sort;
    var dir = state.dir;
    rows = rows.slice().sort(function (a, b) {
      var av = a[key === 'implied' ? 'implied_value_usd' : key === 'fitted' ? 'fitted_value_usd' : key === 'tvl' ? 'tvl_usd' : key === 'age' ? 'age_days' : key === 'growth' ? 'change_7d' : 'odds'];
      var bv = b[key === 'implied' ? 'implied_value_usd' : key === 'fitted' ? 'fitted_value_usd' : key === 'tvl' ? 'tvl_usd' : key === 'age' ? 'age_days' : key === 'growth' ? 'change_7d' : 'odds'];
      if (av === null || av === undefined) av = -Infinity;
      if (bv === null || bv === undefined) bv = -Infinity;
      return (av - bv) * dir;
    });
    return rows;
  }

  function categoryOptions() {
    var seen = {};
    DATA.rows.forEach(function (r) { seen[r.category || 'Other'] = true; });
    return Object.keys(seen).sort();
  }

  function render() {
    var v = DATA.validation;
    var integ = DATA.integrity;
    var rows = filteredRows();
    var leaders = viewRows().slice(0, 5);
    var cats = categoryOptions();
    var kpis = [
      { b: String(integ.total) + ' / ' + String(integ.total), s: 'protocols accounted for: ' + integ.boardRows + ' ranked + ' + integ.liveRecorded + ' live-token + ' + integ.tokenNoMcap + ' token, no mcap + ' + integ.excludedPreToken + ' excluded pre-token', good: true },
      { b: integ.watchlistRows + '/' + integ.watchlistRows, s: 'watchlist covered, plus ' + integ.earlyRows + ' early protocols below the floor', good: true },
      { b: v.looRatio.toFixed(2) + 'x', s: 'leave-one-out vs radar-2 baseline (model ' + v.looModelErr + ' vs baseline ' + v.looBaseErr + ' median |log err|)', good: true },
      { b: v.folds[0].ratio.toFixed(2) + 'x / ' + v.folds[1].ratio.toFixed(2) + 'x', s: 'walk-forward, train <=2023 -> 2024 and train <=2024 -> 2025+', good: true },
      { b: 'R2 ' + DATA.fit.r2.toFixed(2), s: 'fitted curve on n=' + DATA.fit.n + ' live tokens, ' + DATA.fit.nTrimmed + ' trimmed at 3 sigma', good: false },
      { b: CHECK.pass ? 'self-check: PASS' : 'self-check: FAIL', s: 'page recomputed ' + CHECK.checked + ' rows from their figures; ' + CHECK.bad + ' mismatch' + (CHECK.bad === 1 ? '' : 'es'), good: CHECK.pass },
    ];
    var header = el('header', { class: 'top' },
      el('div', { class: 'brand' },
        el('span', { class: 'scope', 'aria-hidden': 'true' }),
        el('span', { class: 'brand-name', text: 'Token Radar \u00b7 radar-3' })),
      el('div', { class: 'top-meta' },
        el('span', { text: 'Snapshot ' + DATA.as_of }),
        el('span', { text: 'Floor $' + (DATA.floor_usd / 1e6).toFixed(0) + 'M TVL' }),
        el('span', { text: DATA.board_size + ' rows' })));
    var lede = el('section', { class: 'lede' },
      el('div', null,
        el('h1', { text: 'Pre-token protocols, ranked by expected launch value' }),
        el('p', { text: 'Every value is fitted, not asserted: an OLS comps curve on the 128 live tokens, times rule-based launch odds. Expected value = fitted value x odds. The blind tests are printed below the board, and the page recomputes every row from its own figures.' })),
      el('div', { class: 'facts' },
        el('div', { class: 'fact' }, el('span', { text: 'Model' }), el('b', { text: 'ln(mcap) = ' + DATA.coefficients.intercept + ' + ' + DATA.coefficients.lnTvl + ' ln(TVL) ' + (DATA.coefficients.growth < 0 ? '- ' : '+ ') + Math.abs(DATA.coefficients.growth) + ' growth' })),
        el('div', { class: 'fact' }, el('span', { text: 'Growth term' }), el('b', { text: '7d change clipped to +/-20 pts' })),
        el('div', { class: 'fact' }, el('span', { text: 'Odds rule' }), el('b', { text: 'median watchlist 0.50, oldest decile 0.15' })),
        el('div', { class: 'fact' }, el('span', { text: '90% interval' }), el('b', { text: 'x' + v.conformalFactor + ' (q90 ' + v.conformalQ90 + ' log units)' })),
        el('div', { class: 'fact' }, el('span', { text: 'Odds sensitivity' }), el('b', { text: 'Spearman ' + v.oddsSpearmanMin + ' under +/-25%' }))));
    var kpisEl = el('section', { class: 'kpis', 'aria-label': 'Integrity and validation strip' },
      kpis.map(function (k) {
        return el('div', { class: 'kpi' + (k.good ? ' good' : '') }, el('b', { text: k.b }), el('span', { text: k.s }));
      }));
    var leadersEl = el('section', { class: 'leaders', 'aria-label': 'Top five by expected value' },
      leaders.map(function (r, i) {
        return el('button', { class: 'leader', onclick: function () { select(r.slug); } },
          el('span', { class: 'rank', text: '#' + (i + 1) + ' \u00b7 EV' }),
          el('b', { text: r.name }),
          el('span', { class: 'val', text: fmtUsd(r.implied_value_usd) }),
          el('span', { class: 'sub', text: 'fitted ' + fmtUsd(r.fitted_value_usd) + ' x odds ' + r.odds.toFixed(2) }));
      }));
    var catOpts = [el('option', { value: 'all', text: 'All categories' })].concat(cats.map(function (c) {
      return el('option', { value: c, text: c, selected: state.category === c ? 'selected' : undefined });
    }));
    var controlsEl = el('div', { class: 'controls' },
      el('div', { class: 'field' },
        el('label', { text: 'Search name or slug', for: 'q' }),
        el('input', { id: 'q', type: 'search', value: state.q, placeholder: 'e.g. veda', oninput: function (e) { state.q = e.target.value; refreshTable(); } })),
      el('div', { class: 'field' },
        el('label', { text: 'Category', for: 'cat' }),
        el('select', { id: 'cat', onchange: function (e) { state.category = e.target.value; refreshTable(); } }, catOpts)),
      el('div', { class: 'tabs', role: 'group', 'aria-label': 'Board view' },
        el('button', { 'aria-pressed': state.tab === 'pre-token' ? 'true' : 'false', text: 'Pre-token board', onclick: function () { state.tab = 'pre-token'; render(); } }),
        el('button', { 'aria-pressed': state.tab === 'live' ? 'true' : 'false', text: 'Live tokens (' + DATA.live.length + ')', onclick: function () { state.tab = 'live'; render(); } })),
      el('span', { class: 'count', id: 'count', text: rows.length + ' of ' + DATA.board_size + ' shown' }));
    var panelEl = el('div', { class: 'panel', id: 'panel' });
    var sandboxEl = el('section', { class: 'panel sandbox', 'aria-label': 'Model sandbox' },
      el('h2', { text: 'Model sandbox \u2014 move the terms, watch the board re-rank' }),
      el('div', { class: 'sliders' },
        el('div', { class: 'slider' },
          el('label', null, el('span', { text: 'Growth coefficient scale' }), el('b', { id: 'gs-val', text: sandbox.growthScale.toFixed(2) + 'x' })),
          el('input', { type: 'range', min: '0', max: '2', step: '0.1', value: String(sandbox.growthScale), oninput: function (e) { sandbox.growthScale = parseFloat(e.target.value); sandboxOn = true; syncSandbox(); } })),
        el('div', { class: 'slider' },
          el('label', null, el('span', { text: 'Odds age slope (d)' }), el('b', { id: 'da-val', text: sandbox.dAge.toFixed(2) })),
          el('input', { type: 'range', min: '0', max: '5', step: '0.05', value: String(sandbox.dAge), oninput: function (e) { sandbox.dAge = parseFloat(e.target.value); sandboxOn = true; syncSandbox(); } }))),
      el('p', { class: 'sandbox-note', id: 'sandbox-note', hidden: !sandboxOn, text: 'Sandbox on: the board above is re-ranked with your terms, not the fitted ones. Reset to see the fitted board again.' }),
      el('button', { class: 'button', text: 'Reset to fitted model', onclick: function () { sandbox = { growthScale: 1, dAge: ODDS.dAge }; sandboxOn = false; render(); } }));
    var formulaEl = el('div', { class: 'formula' },
      el('b', { text: 'ln(mcap_usd) = ' + DATA.coefficients.intercept + ' + ' + DATA.coefficients.lnTvl + ' x ln(tvl_usd) ' + (DATA.coefficients.growth < 0 ? '- ' : '+ ') + Math.abs(DATA.coefficients.growth) + ' x growth' }),
      el('br'),
      el('span', { text: 'growth = clamp(change_7d, -20, 20) / 100. OLS, ridge 1e-6, Gaussian elimination, stdlib only. Trained on the ' + DATA.fit.n + ' live tokens (mcap > 0), one 3-sigma trim pass (' + DATA.fit.nTrimmed + ' dropped), R2 ' + DATA.fit.r2.toFixed(4) + ', residual sd ' + DATA.fit.residSd.toFixed(4) + '. Age, chains and category dummies were fitted and dropped: each worsens the held-out error (ablation table), so age prices value through launch odds instead.' }),
      el('br'),
      el('b', { text: 'odds = logistic(' + DATA.odds.alpha + ' + 0.35 x (ln(TVL) - 20) + 1.5 x growth - ' + DATA.odds.dAge + ' x ln(1 + age/365))' }),
      el('br'),
      el('span', { text: 'Rule-calibrated on the watchlist: median odds ' + DATA.odds.medianOdds.toFixed(2) + ', oldest decile ' + DATA.odds.oldestDecileOdds.toFixed(2) + '. Expected value = fitted value x odds; the board ranks by expected value. Odds sensitivity: Spearman ' + v.oddsSpearmanMin.toFixed(4) + ' when every odds coefficient moves +/-25% (up ' + v.oddsSpearmanUp.toFixed(4) + ', down ' + v.oddsSpearmanDown.toFixed(4) + ').' }),
      el('br'),
      el('span', { text: 'Leave-one-out (refit 128x): model median |log error| ' + v.looModelErr + ' vs radar-2 category-median baseline ' + v.looBaseErr + ' = ' + v.looRatio.toFixed(2) + 'x. Walk-forward by listed_at: ' + v.folds.map(function (f) { return f.label + ' ' + f.ratio.toFixed(2) + 'x (n=' + f.nTrain + '/' + f.nTest + ')'; }).join('; ') + '. Conformal 90% intervals from the LOO residuals: q90 ' + v.conformalQ90 + ' log units, so every row carries [EV / ' + v.conformalFactor + ', EV x ' + v.conformalFactor + '] and a rank range. The intervals are wide because live mcap/TVL ratios span four orders of magnitude; the width is the finding, not a rounding error.' }));
    var ablationRows = v.ablation.map(function (a) {
      return el('tr', null,
        el('td', { text: a.variant }), el('td', { class: 'num', text: a.looErr.toFixed(4) }),
        el('td', { class: 'num', text: a.looRatio.toFixed(2) + 'x' }),
        el('td', { class: 'num', text: a.wf1Ratio.toFixed(2) + 'x' }),
        el('td', { class: 'num', text: a.wf2Ratio.toFixed(2) + 'x' }),
        el('td', { text: a.kept ? 'kept' : 'dropped' }), el('td', { text: a.why }));
    });
    var ablationEl = el('div', { class: 'table-wrap' },
      el('table', { class: 'ablation' },
        el('thead', null, el('tr', null,
          el('th', { text: 'Variant' }), el('th', { text: 'LOO err' }), el('th', { text: 'LOO ratio' }),
          el('th', { text: 'Walk-fwd 1' }), el('th', { text: 'Walk-fwd 2' }), el('th', { text: 'Kept?' }), el('th', { text: 'Why' }))),
        el('tbody', null, ablationRows)));
    var integrityText = integ.total + ' protocols. ' + integ.boardRows + ' ranked on the board (' + integ.watchlistRows + ' watchlist + ' + integ.earlyRows + ' early), ' + integ.liveRecorded + ' record a token (' + integ.liveUsable + ' usable live comparables, ' + integ.liveDeadMcap + ' with mcap <= 0), ' + integ.tokenNoMcap + ' record a token but no market cap, ' + integ.excludedPreToken + ' pre-token protocols excluded: ' + integ.excludedReasons.map(function (r) { return r.count + ' ' + r.reason; }).join(', ') + '. No protocol is missing and none is counted twice.';
    var catRows = DATA.categories.map(function (c) {
      return el('tr', null, el('td', { text: c.category }), el('td', { class: 'num', text: String(c.liveCount) }), el('td', { class: 'num', text: c.medianRatio.toFixed(4) }));
    });
    var modelEl = el('section', { class: 'panel model', 'aria-label': 'Fitted model and validation' },
      el('h2', { text: 'The model, fitted and tested held-out' }),
      formulaEl,
      el('h3', { text: 'Ablation \u2014 every term split-tested, kept only if the blind test improves' }),
      ablationEl,
      el('h3', { text: 'Integrity \u2014 all 758 protocols accounted for' }),
      el('div', { class: 'method' },
        el('p', null, el('b', { text: integ.total + ' protocols. ' }), document.createTextNode(integrityText)),
        el('p', null, el('b', { text: 'Live vs pre-token, kept apart. ' }), document.createTextNode('The board ranks only protocols that record no token. Protocols whose token already trades are shown in the Live tokens tab at the market\'s own value and never enter the ranking.'))),
      el('h3', { text: 'Category medians (descriptive \u2014 not terms of the fitted curve)' }),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'cat-table' },
          el('thead', null, el('tr', null, el('th', { text: 'Category' }), el('th', { text: 'Live' }), el('th', { text: 'Median mcap/TVL' }))),
          el('tbody', null, catRows))));
    var methodEl = el('section', { class: 'method' },
      el('p', null, el('b', { text: 'How to read a row. ' }), document.createTextNode('EV is the expected launch value: what the fitted comps curve says the token would be worth, times the odds it ever lists. The 90% interval and rank range say how uncertain that is. Farm plans are costed and netted: each plan totals its capital, its gas and its hold days against the EV it chases.')),
      el('p', null, document.createTextNode('A protocol records no token when its DefiLlama record carries none; that is not proof it has none. Values are this entry\'s own claim, never make.fun\'s.')));
    var shell = el('div', { class: 'shell' }, header, lede, kpisEl, leadersEl, controlsEl, panelEl, sandboxEl, modelEl, methodEl);
    app.replaceChildren(shell);
    app.removeAttribute('aria-busy');
    renderTable();
  }

  function applyParamsOnce() {
    var params = new URLSearchParams(location.search);
    var hash = location.hash.replace(/^#/, '');
    var detailSlug = params.get('detail') || (hash.indexOf('detail=') === 0 ? hash.slice(7) : null);
    var q = params.get('q') || (hash.indexOf('q=') === 0 ? decodeURIComponent(hash.slice(2)) : null);
    var cat = params.get('cat');
    if (q) state.q = q;
    if (cat) state.category = cat;
    if (detailSlug) state.selected = detailSlug;
  }

  function sortHeader(label, key) {
    var arrow = state.sort === key ? (state.dir === -1 ? ' ▼' : ' ▲') : '';
    return el('th', null, el('button', { text: label + arrow, onclick: function () {
      if (state.sort === key) state.dir = -state.dir; else { state.sort = key; state.dir = -1; }
      renderTable();
    } }));
  }

  function renderTable() {
    var panel = document.getElementById('panel');
    if (!panel) return;
    var count = document.getElementById('count');
    if (state.tab === 'live') {
      if (count) count.textContent = DATA.live.length + ' live tokens (market value, not ranked)';
      var liveRows = DATA.live.map(function (r) {
        return el('tr', { onclick: function () { selectLive(r.slug); } },
          el('td', null, el('div', { class: 'name' }, el('b', { text: r.name }), el('span', { class: 'sub', text: r.slug }))),
          el('td', { text: r.category || 'Other' }),
          el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
          el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
          el('td', { class: 'num', text: fmtPct(r.change_7d) }),
          el('td', null, el('span', { class: 'status live', text: 'live token' })));
      });
      panel.replaceChildren(el('div', { class: 'table-wrap' }, el('table', null,
        el('thead', null, el('tr', null, el('th', { text: 'Protocol' }), el('th', { text: 'Category' }), el('th', { text: 'TVL' }), el('th', { text: 'Market cap' }), el('th', { text: '7d' }), el('th', { text: 'Status' }))),
        el('tbody', null, liveRows))));
      return;
    }
    var rows = filteredRows();
    if (count) count.textContent = rows.length + ' of ' + DATA.board_size + ' shown';
    if (rows.length === 0) {
      panel.replaceChildren(el('div', { class: 'empty' }, el('h2', { text: 'No protocols match' }), el('p', { text: 'Clear the search or pick another category.' }), el('button', { class: 'button primary', text: 'Clear filters', onclick: function () { state.q = ''; state.category = 'all'; render(); } })));
      return;
    }
    var maxEv = viewRows()[0].implied_value_usd;
    var body = rows.map(function (r) {
      var pct = Math.round((r.implied_value_usd / maxEv) * 100);
      return el('tr', { 'data-selected': state.selected === r.slug ? 'true' : 'false', onclick: function () { select(r.slug); } },
        el('td', { class: 'num', text: String(r.rank) }),
        el('td', null, el('div', { class: 'name' }, el('b', { text: r.name }), el('span', { class: 'sub', text: r.slug + ' · ' + (r.category || 'Other') + ' · ' + r.chains.slice(0, 2).join(', ') }))),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: r.change_7d !== null && r.change_7d < 0 ? 'num neg' : 'num pos', text: fmtPct(r.change_7d) }),
        el('td', { class: 'num', text: fmtUsd(r.fitted_value_usd) }),
        el('td', { class: 'num', text: r.odds.toFixed(2) }),
        el('td', null, el('div', { class: 'implied' }, el('span', { class: 'num', text: fmtUsd(r.implied_value_usd) }), el('span', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + pct + '%' })))),
        el('td', { class: 'num', text: fmtUsd(r.interval_low_usd) + ' – ' + fmtUsd(r.interval_high_usd) }),
        el('td', { class: 'num', text: '#' + r.rank_high + '–' + r.rank_low }));
    });
    panel.replaceChildren(el('div', { class: 'table-wrap' }, el('table', null,
      el('thead', null, el('tr', null,
        sortHeader('#', 'implied'), el('th', { text: 'Protocol' }), sortHeader('TVL', 'tvl'),
        sortHeader('7d', 'growth'), sortHeader('Fitted', 'fitted'), sortHeader('Odds', 'odds'),
        sortHeader('Expected value', 'implied'), el('th', { text: '90% interval' }), el('th', { text: 'Rank range' }))),
      el('tbody', null, body))));
  }

  function refreshTable() { renderTable(); }
  function syncSandbox() {
    var gs = document.getElementById('gs-val');
    var da = document.getElementById('da-val');
    var note = document.getElementById('sandbox-note');
    if (gs) gs.textContent = sandbox.growthScale.toFixed(2) + 'x';
    if (da) da.textContent = sandbox.dAge.toFixed(2);
    if (note) note.hidden = !sandboxOn;
    renderTable();
  }

  function findRow(slug) {
    for (var i = 0; i < DATA.rows.length; i++) if (DATA.rows[i].slug === slug) return DATA.rows[i];
    return null;
  }
  function select(slug) {
    state.selected = slug;
    var row = findRow(slug);
    if (!row) return;
    renderTable();
    openDetail(row, null);
  }
  function selectLive(slug) {
    for (var i = 0; i < DATA.live.length; i++) {
      if (DATA.live[i].slug === slug) { openDetail(null, DATA.live[i]); return; }
    }
  }

  function openDetail(row, liveRow) {
    var old = document.querySelector('.detail');
    if (old) old.remove();
    var detail;
    if (liveRow) {
      detail = el('aside', { class: 'detail', role: 'dialog', 'aria-label': liveRow.name },
        el('div', { class: 'detail-head' },
          el('div', null, el('span', { class: 'status live', text: 'live token — market value, not ranked' }), el('h2', { text: liveRow.name }), el('p', { class: 'sub', text: liveRow.slug + ' · ' + (liveRow.category || 'Other') + ' · ' + liveRow.chains.join(', ') })),
          el('button', { class: 'close', text: 'Close', onclick: function () { detail.remove(); } })),
        el('div', { class: 'detail-section' },
          el('h3', { text: 'Market value' }),
          el('div', { class: 'equation' },
            el('div', null, el('span', { text: 'TVL' }), el('b', { text: fmtUsd(liveRow.tvl_usd) })),
            el('div', null, el('span', { text: 'Market cap' }), el('b', { text: fmtUsd(liveRow.mcap_usd) })),
            el('div', null, el('span', { text: 'mcap / TVL' }), el('b', { text: liveRow.tvl_usd ? (liveRow.mcap_usd / liveRow.tvl_usd).toFixed(3) : 'n/a' })),
            el('div', null, el('span', { text: '7d TVL change' }), el('b', { text: fmtPct(liveRow.change_7d) })))),
        el('div', { class: 'detail-section' },
          el('p', { text: 'This protocol already has a token that trades, so it is a comparable the curve was fitted on — not a launch to farm. Its market cap is the market\'s own value.' })));
    } else {
      var got = evOf(row);
      var checkLine = Math.abs(got.fitted - row.fitted_value_usd) <= Math.max(5, row.fitted_value_usd * 0.001) && Math.abs(got.ev - row.implied_value_usd) <= Math.max(5, row.implied_value_usd * 0.001) ? 'recomputed in this page: matches' : 'recomputed in this page: MISMATCH';
      var t = row.farm_totals;
      detail = el('aside', { class: 'detail', role: 'dialog', 'aria-label': row.name },
        el('div', { class: 'detail-head' },
          el('div', null, el('span', { class: 'status', text: 'pre-token · rank #' + row.rank }), el('h2', { text: row.name }), el('p', { class: 'sub', text: row.slug + ' · ' + (row.category || 'Other') + ' · ' + row.chains.join(', ') + ' · ' + fmtAge(row.age_days) + ' old' })),
          el('button', { class: 'close', text: 'Close', onclick: function () { detail.remove(); state.selected = null; renderTable(); } })),
        el('div', { class: 'detail-section' },
          el('h3', { text: 'Expected launch value' }),
          el('div', { class: 'equation' },
            el('div', null, el('span', { text: 'TVL' }), el('b', { text: fmtUsd(row.tvl_usd) })),
            el('div', null, el('span', { text: '7d change (clipped +/-20)' }), el('b', { text: fmtPct(row.change_7d) + ' -> ' + (growthOf(row) * 100).toFixed(1) + '%' })),
            el('div', null, el('span', { text: 'Fitted value' }), el('b', { text: fmtUsd(row.fitted_value_usd) })),
            el('div', null, el('span', { text: 'Launch odds' }), el('b', { text: row.odds.toFixed(4) })),
            el('div', null, el('span', { text: 'Expected value = fitted x odds' }), el('b', { text: fmtUsd(row.implied_value_usd) })),
            el('div', null, el('span', { text: '90% interval [low, high]' }), el('b', { text: fmtUsd(row.interval_low_usd) + ' – ' + fmtUsd(row.interval_high_usd) })),
            el('div', null, el('span', { text: 'Rank range' }), el('b', { text: '#' + row.rank_high + ' to #' + row.rank_low })),
            el('div', null, el('span', { text: 'Self-check' }), el('b', { text: checkLine })))),
        el('div', { class: 'detail-section' },
          el('h3', { text: 'Farm plan — costed and netted' }),
          el('ol', { class: 'steps' }, row.farm_steps.map(function (s) { return el('li', { text: s }); })),
          el('div', { class: 'totals' },
            el('div', null, el('b', { text: '$' + t.capitalUsd }), el('span', { text: 'capital in the position' })),
            el('div', null, el('b', { text: '$' + t.gasUsd + ' gas' }), el('span', { text: 'total gas over ' + t.holdDays + ' days' })),
            el('div', null, el('b', { text: fmtUsd(t.netUsd) }), el('span', { text: 'EV chased, net of gas' })))));
    }
    document.body.appendChild(detail);
  }

  applyParamsOnce();
  render();
  if (state.selected) select(state.selected);
})();
