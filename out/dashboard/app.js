(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const data = window.TOKENRADAR_DATA;
  if (!data || !Array.isArray(data.rows) || !data.rows.length) {
    $('radarRows').innerHTML = '<tr class="empty-row"><td colspan="11"><strong>Snapshot unavailable</strong>The local data.js file could not be read.</td></tr>';
    return;
  }

  const rows = data.rows;
  const summary = data.summary || {};
  const notes = data.model_notes || {};
  const BASE_BUDGET = Number(summary.default_budget_usd) || 5000;
  const WATCHLIST_FLOOR = Number(summary.floor_usd) || 50000000;
  const PHASES = ['Day 1', 'Week 1', 'Month 1'];
  const state = {
    query: '', category: '*', watchlistOnly: false, easiest: false,
    budget: BASE_BUDGET, sortKey: 'rank', direction: 1,
  };
  let visibleRows = [];
  let economics = new Map();

  const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const usd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const compactUSD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2 });
  const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  const money = (value, cents = true) => (cents ? usd2 : usd0).format(Number(value) || 0);
  const compact = value => compactUSD.format(Number(value) || 0);
  const sum = (items, key) => items.reduce((total, item) => total + (Number(typeof key === 'function' ? key(item) : item[key]) || 0), 0);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const tone = value => Number(value) > 0 ? 'positive' : Number(value) < 0 ? 'negative' : '';
  const categoryOf = row => row.category || 'Uncategorized';
  const formatOdds = value => `${(Number(value) * 100).toFixed(1)}%`;
  const formatChange = value => value === null || value === undefined ? '—' : `${value > 0 ? '+' : ''}${Number(value).toFixed(1)}%`;
  const formatAge = days => days === null || days === undefined ? 'Not reported' : days >= 365 ? `${(days / 365).toFixed(1)} years` : `${integer.format(days)} days`;
  const formatHours = hours => `${Number(hours).toFixed(2).replace(/0$/, '').replace(/\.00$/, '')} h`;

  function setText(id, value) {
    $(id).textContent = String(value);
  }

  function initializeSummary() {
    const covered = rows.filter(row => row.watchlist).length;
    const early = rows.length - covered;
    setText('heroDate', `${summary.as_of || 'Date unavailable'} · offline`);
    setText('summaryAsOf', summary.as_of || '—');
    setText('summaryFloor', compact(WATCHLIST_FLOOR));
    setText('summaryRows', integer.format(rows.length));
    setText('summaryEarly', `${integer.format(summary.early_rows ?? early)} early discoveries`);
    setText('summaryCoverage', `${covered} / ${summary.watchlist_protocols ?? covered}`);
    setText('valuationNote', notes.valuation || 'Implied values are model estimates derived from the sealed snapshot.');
    setText('oddsCaveat', notes.token_odds?.caveat || 'Token odds are a propensity proxy, not a launch promise.');
    setText('budgetModelNote', `${notes.budget || ''} ${notes.farming_ev || ''} In this view, visible rows share the entered budget pro-rata by implied value. Each row’s $5,000 economics scale by new gross allocation divided by baseline gross allocation; source rows are never mutated.`);
  }

  function buildCategories() {
    const counts = new Map();
    rows.forEach(row => counts.set(categoryOf(row), (counts.get(categoryOf(row)) || 0) + 1));
    const categories = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    $('categoryChips').innerHTML = [
      `<button type="button" class="category-chip active" data-category="*" aria-pressed="true">All protocols <span>${rows.length}</span></button>`,
      ...categories.map(([name, count]) => `<button type="button" class="category-chip" data-category="${esc(name)}" aria-pressed="false">${esc(name)} <span>${count}</span></button>`),
    ].join('');
  }

  function filterRows() {
    const query = state.query.trim().toLowerCase();
    return rows.filter(row => {
      if (state.watchlistOnly && !row.watchlist) return false;
      if (state.category !== '*' && categoryOf(row) !== state.category) return false;
      if (!query) return true;
      const haystack = [row.name, row.slug, categoryOf(row), ...(row.chains || [])].join(' ').toLowerCase();
      return haystack.includes(query);
    });
  }

  function allocateVisible(rowsToAllocate) {
    const allocations = new Map();
    const visibleValue = sum(rowsToAllocate, 'implied_value_usd');
    rowsToAllocate.forEach(row => {
      const gross = visibleValue ? state.budget * row.implied_value_usd / visibleValue : 0;
      const baselineGross = row.budget_gross_usd || row.budget_alloc_usd + row.estimated_fees_usd;
      const scale = baselineGross > 0 ? gross / baselineGross : state.budget / BASE_BUDGET;
      const gasRate = row.effort_hours > 0 ? row.estimated_fees_usd / row.effort_hours : 0;
      const fee = Math.max(0, row.effort_hours * gasRate * scale);
      const allocated = Math.max(0, gross - fee);
      const net = row.net_ev_usd * scale;
      const expected = Math.max(0, net + fee);
      allocations.set(row.slug, { gross, fee, allocated, expected, net, scale });
    });
    return allocations;
  }

  function sortedRows() {
    const sorted = [...visibleRows];
    if (state.easiest) {
      return sorted.sort((a, b) => b.ev_per_hour_usd - a.ev_per_hour_usd || a.rank - b.rank);
    }
    const key = state.sortKey;
    return sorted.sort((a, b) => {
      const read = row => {
        if (key === 'allocated' || key === 'expected' || key === 'net') return economics.get(row.slug)[key];
        if (key === 'steps') return row.farm_steps.length;
        return row[key];
      };
      const av = read(a), bv = read(b);
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      const compared = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
      return compared * state.direction || a.rank - b.rank;
    });
  }

  function updateSortHeaders() {
    const activeKey = state.easiest ? 'ev_per_hour_usd' : state.sortKey;
    const direction = state.easiest ? -1 : state.direction;
    document.querySelectorAll('#radarTable th[data-key]').forEach(header => {
      if (header.dataset.key === activeKey) header.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
      else header.removeAttribute('aria-sort');
    });
  }

  function protocolMeta(row) {
    const chains = row.chains || [];
    const chainText = chains.length ? `${chains.slice(0, 2).join(' / ')}${chains.length > 2 ? ` +${chains.length - 2}` : ''}` : 'No chain listed';
    return `${categoryOf(row)} · ${chainText}`;
  }

  function rowMarkup(row) {
    const item = economics.get(row.slug);
    const marker = row.watchlist ? 'watchlist' : 'early';
    const markerLabel = row.watchlist ? 'Floor watchlist' : 'Early discovery';
    return `<tr data-slug="${esc(row.slug)}" data-rank="${row.rank}">
      <td class="rank-cell"><span>#${row.rank}</span></td>
      <td class="protocol-cell"><button type="button" class="protocol-button" data-open="${esc(row.slug)}"><span class="row-marker ${marker}" title="${markerLabel}" aria-label="${markerLabel}"></span><span>${esc(row.name)}</span></button><span class="protocol-meta" title="${esc(protocolMeta(row))}">${esc(protocolMeta(row))}</span></td>
      <td class="numeric">${compact(row.tvl_usd)}</td>
      <td class="numeric"><span class="${tone(row.change_7d)}">${formatChange(row.change_7d)}</span></td>
      <td class="numeric value-cell">${compact(row.implied_value_usd)}</td>
      <td class="numeric">${formatOdds(row.token_odds)}</td>
      <td class="numeric budget-data">${money(item.allocated)}</td>
      <td class="numeric budget-data">${money(item.expected)}</td>
      <td class="numeric budget-data ev-cell"><span class="${tone(item.net)}">${money(item.net)}</span></td>
      <td class="numeric ev-cell"><span class="${tone(row.ev_per_hour_usd)}">${money(row.ev_per_hour_usd)}</span></td>
      <td class="numeric"><button type="button" class="plan-button" data-open="${esc(row.slug)}" aria-label="Open ${esc(row.name)} farm plan">${row.farm_steps.length} steps<span aria-hidden="true">→</span></button></td>
    </tr>`;
  }

  function renderTable() {
    const sorted = sortedRows();
    $('radarRows').innerHTML = sorted.length ? sorted.map(rowMarkup).join('') : '<tr class="empty-row"><td colspan="11"><strong>No protocols match this view</strong>Try another search or clear the filters.<br><button type="button" data-action="reset">Reset filters</button></td></tr>';
    setText('resultCount', `${visibleRows.length} / ${rows.length}`);
    setText('viewLabel', state.easiest ? 'Easiest first · sealed $5,000 net EV per hour' : `${visibleRows.length === rows.length ? 'Full board' : 'Filtered board'} · original model ranks preserved`);
    setText('tableFootnote', `${compact(sum(visibleRows, 'implied_value_usd'))} visible implied value · Select a row for its farm calendar`);
    updateSortHeaders();
  }

  function renderBudget() {
    const items = [...economics.values()];
    const gross = sum(items, 'gross'), fees = sum(items, 'fee');
    const allocated = sum(items, 'allocated'), expected = sum(items, 'expected');
    const net = sum(items, 'net');
    setText('budgetGross', money(gross));
    setText('budgetFees', money(fees));
    setText('budgetNet', money(net));
    $('budgetNet').className = tone(net);
    setText('budgetScope', `${visibleRows.length} visible ${visibleRows.length === 1 ? 'row' : 'rows'} · ${money(state.budget, false)} scenario`);
    setText('budgetDeployable', `Deployable ${money(allocated)} · Expected ${money(expected)}`);
    document.querySelectorAll('[data-budget]').forEach(button => button.classList.toggle('active', Number(button.dataset.budget) === state.budget));
  }

  function renderEasiest() {
    $('easiestLane').hidden = !state.easiest;
    if (!state.easiest) return;
    const easiest = [...visibleRows].sort((a, b) => b.ev_per_hour_usd - a.ev_per_hour_usd || a.rank - b.rank).slice(0, 8);
    $('easiestChips').innerHTML = easiest.length ? easiest.map(row => `<button type="button" class="win-chip" data-open="${esc(row.slug)}">${esc(row.name)} <span class="${tone(row.ev_per_hour_usd)}">${money(row.ev_per_hour_usd)}/hr</span></button>`).join('') : '<span class="small-count">No matching protocols</span>';
  }

  function updateCategoryChips() {
    document.querySelectorAll('.category-chip').forEach(button => {
      const active = button.dataset.category === state.category;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    setText('categoryCount', state.category === '*' ? 'All' : state.category);
  }

  function render() {
    visibleRows = filterRows();
    economics = allocateVisible(visibleRows);
    renderBudget();
    renderEasiest();
    renderTable();
    updateCategoryChips();
    setText('liveStatus', `${visibleRows.length} protocols shown. Budget scenario ${money(state.budget, false)}.`);
  }

  function curveMarkup(row) {
    const values = [row.value_low, row.implied_value_usd, row.value_high];
    const logs = values.map(value => Math.log(Math.max(1, value)));
    const low = Math.min(...logs), high = Math.max(...logs), span = high - low || 1;
    const xs = [44, 280, 516];
    const ys = logs.map(value => 116 - (value - low) / span * 76);
    const points = xs.map((x, index) => `${x},${ys[index].toFixed(1)}`).join(' ');
    const line = xs.map((x, index) => `${index ? 'L' : 'M'}${x},${ys[index].toFixed(1)}`).join(' ');
    const area = `${line} L516,132 L44,132 Z`;
    const labels = ['Low', 'Implied', 'High'];
    const labelMarkup = values.map((value, index) => `<text x="${xs[index]}" y="${Math.max(14, ys[index] - 12).toFixed(1)}" text-anchor="middle" class="curve-value">${esc(compact(value))}</text><text x="${xs[index]}" y="153" text-anchor="middle" class="curve-label">${labels[index]}</text>`).join('');
    const dots = xs.map((x, index) => `<circle cx="${x}" cy="${ys[index].toFixed(1)}" r="4" class="curve-point"></circle>`).join('');
    return `<svg viewBox="0 0 560 166" role="img" aria-label="${esc(`Value curve: low ${money(values[0], false)}, implied ${money(values[1], false)}, high ${money(values[2], false)}`)}"><title>Low, implied and high implied value on a logarithmic scale</title><line x1="30" y1="40" x2="530" y2="40" class="curve-grid"></line><line x1="30" y1="78" x2="530" y2="78" class="curve-grid"></line><line x1="30" y1="116" x2="530" y2="116" class="curve-grid"></line><path d="${area}" class="curve-area"></path><polyline points="${points}" class="curve-line"></polyline>${dots}${labelMarkup}</svg>`;
  }

  function statMarkup(label, value, className = '') {
    return `<div><dt>${esc(label)}</dt><dd class="${className}" title="${esc(value)}">${esc(value)}</dd></div>`;
  }

  function calendarMarkup(row) {
    return PHASES.map((phase, phaseIndex) => {
      const steps = row.farm_plan.map((step, index) => ({ ...step, index })).filter(step => step.phase === phase);
      if (!steps.length) return '';
      const stepsMarkup = steps.map(step => `<li class="phase-step"><p>${esc(step.action)}</p><div class="step-meta"><span>Step ${step.index + 1}</span><span>Cost ${money(step.cost_usd)}</span><span>${formatHours(step.hours)}</span></div><div class="step-condition"><strong>Done when</strong>${esc(step.condition)}</div></li>`).join('');
      return `<section class="phase-card"><header class="phase-header"><span class="phase-number">0${phaseIndex + 1}</span><h4>${phase}</h4><span>${steps.length} ${steps.length === 1 ? 'step' : 'steps'} · ${money(sum(steps, 'cost_usd'))} · ${formatHours(sum(steps, 'hours'))}</span></header><ol class="phase-steps">${stepsMarkup}</ol></section>`;
    }).join('');
  }

  function openDetail(slug) {
    const row = rows.find(item => item.slug === slug);
    if (!row) return;
    setText('detailRank', `#${row.rank} / ${rows.length}`);
    setText('detailName', row.name);
    setText('detailMeta', `${categoryOf(row)} · Tracked since ${row.listed_at || 'date not reported'} · ${formatHours(row.effort_hours)} estimated effort`);
    $('detailBadges').innerHTML = `<span class="detail-badge ${row.watchlist ? 'watchlist' : ''}">${row.watchlist ? 'Floor watchlist' : 'Early discovery'}</span><span class="detail-badge">Pre-token record</span>`;
    $('detailChains').innerHTML = (row.chains || []).map(chain => `<span>${esc(chain)}</span>`).join('') || '<span>No chain listed</span>';
    $('detailStats').innerHTML = [
      statMarkup('Total value locked', compact(row.tvl_usd)),
      statMarkup('7d TVL change', formatChange(row.change_7d), tone(row.change_7d)),
      statMarkup('Protocol age', `${formatAge(row.age_days)}${row.age_days !== null ? ` · ${integer.format(row.age_days)}d` : ''}`),
      statMarkup('Observed-token odds', formatOdds(row.token_odds)),
      statMarkup('Implied value', compact(row.implied_value_usd)),
      statMarkup('Implied value range', `${compact(row.value_low)} – ${compact(row.value_high)}`),
      statMarkup('Active-wallet assumption', integer.format(row.assumed_active_wallets)),
      statMarkup('$5k baseline net EV', money(row.net_ev_usd), tone(row.net_ev_usd)),
      statMarkup('$5k baseline EV / hour', `${money(row.ev_per_hour_usd)}/h`, tone(row.ev_per_hour_usd)),
    ].join('');
    $('valueCurve').innerHTML = curveMarkup(row);
    setText('curveSigma', `σ ${Number(row.curve_sigma).toFixed(2)} · ±1 residual`);
    setText('calendarTotal', `${row.farm_plan.length} steps · ${formatHours(row.effort_hours)}`);
    $('farmCalendar').innerHTML = calendarMarkup(row);
    setText('fullStepsTitle', `Full farm_steps checklist (${row.farm_steps.length})`);
    $('farmSteps').innerHTML = row.farm_steps.map(step => `<li>${esc(step)}</li>`).join('');
    $('detailDialog').querySelector('.detail-scroll').scrollTop = 0;
    if (!$('detailDialog').open) $('detailDialog').showModal();
    document.body.classList.add('modal-open');
  }

  function resetFilters() {
    state.query = '';
    state.category = '*';
    state.watchlistOnly = false;
    state.easiest = false;
    state.sortKey = 'rank';
    state.direction = 1;
    $('searchInput').value = '';
    $('watchlistToggle').checked = false;
    $('easiestToggle').checked = false;
    render();
  }

  $('searchInput').addEventListener('input', event => {
    state.query = event.target.value;
    render();
  });
  $('watchlistToggle').addEventListener('change', event => {
    state.watchlistOnly = event.target.checked;
    render();
  });
  $('easiestToggle').addEventListener('change', event => {
    state.easiest = event.target.checked;
    render();
  });
  $('categoryChips').addEventListener('click', event => {
    const button = event.target.closest('[data-category]');
    if (!button) return;
    state.category = button.dataset.category;
    render();
  });
  $('resetFilters').addEventListener('click', resetFilters);
  $('radarTable').addEventListener('click', event => {
    const open = event.target.closest('[data-open]');
    if (open) { openDetail(open.dataset.open); return; }
    if (event.target.closest('[data-action="reset"]')) { resetFilters(); return; }
    const button = event.target.closest('[data-sort]');
    if (!button) return;
    const key = button.dataset.sort;
    if (!state.easiest && state.sortKey === key) state.direction *= -1;
    else state.direction = key === 'rank' || key === 'name' ? 1 : -1;
    state.sortKey = key;
    state.easiest = false;
    $('easiestToggle').checked = false;
    render();
  });
  $('easiestChips').addEventListener('click', event => {
    const button = event.target.closest('[data-open]');
    if (button) openDetail(button.dataset.open);
  });
  $('budgetInput').addEventListener('input', event => {
    const value = Number(event.target.value);
    if (Number.isFinite(value) && value >= 100) {
      state.budget = value;
      render();
    }
  });
  $('budgetInput').addEventListener('change', event => {
    const value = Number(event.target.value);
    state.budget = Number.isFinite(value) ? Math.max(100, value) : BASE_BUDGET;
    event.target.value = String(state.budget);
    render();
  });
  document.querySelector('.budget-presets').addEventListener('click', event => {
    const button = event.target.closest('[data-budget]');
    if (!button) return;
    state.budget = Number(button.dataset.budget);
    $('budgetInput').value = String(state.budget);
    render();
  });
  $('closeDetail').addEventListener('click', () => $('detailDialog').close());
  $('detailDialog').addEventListener('click', event => {
    if (event.target === $('detailDialog')) $('detailDialog').close();
  });
  $('detailDialog').addEventListener('close', () => document.body.classList.remove('modal-open'));
  document.addEventListener('keydown', event => {
    if (event.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName) && !$('detailDialog').open) {
      event.preventDefault();
      $('searchInput').focus();
    }
  });

  initializeSummary();
  buildCategories();
  render();
})();
