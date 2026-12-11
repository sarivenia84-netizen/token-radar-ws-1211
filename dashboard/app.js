/* Signal Economy browser controller. Plain browser globals only; no modules or remote data. */
(() => {
  'use strict';

  // Keep this model section byte-for-byte equivalent in worker.js. Both live folding and
  // deterministic replay call foldEntry; neither path carries a separate accumulator.
  const BUDGET = 20;
  const SLOT_COUNT = 6;
  const EVENTS_PER_BATCH = 16;
  const BATCH_SCHEDULE = Object.freeze([1, 1, 2, 3, 5, 8]);
  const CANDIDATES = Object.freeze(['A', 'B', 'C', 'D', 'E']);
  const MODEL = Object.freeze({ minP: 0.55, minDynamicWeight: 0.24, minEdge: 0.018, maxAllocation: 3, maxFeePct: 0.04, bScale: 1.6, minReserve: 1.2 });
  const round = (value, places = 6) => Number(value.toFixed(places));
  const money = value => round(value, 2);
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a |= 0;
      a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function mixSeed(seed, slot) {
    let x = (seed >>> 0) ^ Math.imul(slot >>> 0, 0x9E3779B1);
    x ^= x >>> 16;
    x = Math.imul(x, 0x21F0AAAD);
    x ^= x >>> 15;
    x = Math.imul(x, 0x735A2D97);
    return (x ^ x >>> 15) >>> 0;
  }

  function initialState(slot, startBudget = BUDGET) {
    return {
      slot, startBudget, budget: startBudget, reserve: startBudget, committed: 0,
      recovered: 0, externalLoss: 0, spentOnRejected: 0,
      bExposure: 0, bCostBasis: 0, bFees: 0,
      weightA: 0.52, weightB: 0.24,
      active: Array(5).fill(null), attempts: Array(5).fill(0), winners: Array(5).fill(0),
      evaluations: Array(5).fill(null), results: Array(5).fill(null),
      processed: 0, settled: 0, rejected: 0,
      flags: { exhausted: false, bLocked: false, bTried: false, attemptCExhausted: false },
    };
  }

  function cloneState(state) {
    return {
      ...state,
      active: state.active.map(position => position ? { ...position } : null),
      attempts: [...state.attempts], winners: [...state.winners],
      evaluations: state.evaluations.map(entry => entry ? { ...entry } : null),
      results: state.results.map(entry => entry ? { ...entry } : null),
      flags: { ...state.flags },
    };
  }

  /** The sole state transition used by live folding and by every replay/seek path. */
  function foldEntry(previous, entry) {
    const state = cloneState(previous);
    if (Number.isFinite(entry.weightA)) state.weightA = entry.weightA;
    if (Number.isFinite(entry.weightB)) state.weightB = entry.weightB;
    const index = Number.isInteger(entry.candidate) ? entry.candidate : CANDIDATES.indexOf(entry.candidate);

    if (entry.type === 'open') {
      if (index < 0 || index > 4 || state.active[index]) throw new Error('Invalid or duplicate candidate open');
      const allocation = money(entry.stake + entry.fee);
      if (entry.stake <= 0 || allocation > MODEL.maxAllocation + 0.001 || allocation > state.reserve + 0.001) throw new Error('Open violates allocation or reserve');
      state.attempts[index] += 1;
      state.processed += 1;
      state.committed = money(state.committed + allocation);
      state.reserve = money(state.reserve - allocation);
      state.active[index] = {
        id: entry.id, candidate: index, stake: entry.stake, fee: entry.fee,
        p: entry.p, feePct: entry.feePct, sizingFactor: entry.sizingFactor,
        weight: entry.weight, openedAt: entry.seq,
      };
      state.evaluations[index] = { ...entry };
    } else if (entry.type === 'reject') {
      if (index < 0 || index > 4) throw new Error('Invalid rejected candidate');
      const fee = money(entry.fee || 0);
      state.attempts[index] += 1;
      state.processed += 1;
      state.rejected += 1;
      state.spentOnRejected = money(state.spentOnRejected + fee);
      state.externalLoss = money(state.externalLoss + fee);
      state.budget = money(state.budget - fee);
      state.reserve = money(state.reserve - fee);
      state.evaluations[index] = { ...entry };
    } else if (entry.type === 'settle') {
      const position = state.active[index];
      if (!position || position.id !== entry.id || entry.refund !== false) throw new Error('Invalid settlement or unsupported refund');
      const allocation = money(position.stake + position.fee);
      state.active[index] = null;
      state.settled += 1;
      state.committed = money(state.committed - allocation);
      state.budget = money(state.budget - allocation);
      state.recovered = money(state.recovered + position.stake);
      state.externalLoss = money(state.externalLoss + position.fee);
      if (entry.won) state.winners[index] += 1;
      state.results[index] = { ...entry, stake: position.stake, fee: position.fee };
      // Deliberately no reserve credit: recovered stake and any payout never re-enter sizing.
    } else if (entry.type === 'b') {
      if (!['open', 'increase', 'reduce', 'close'].includes(entry.action)) throw new Error('Invalid B action');
      if (state.flags.bLocked) throw new Error('B is locked');
      state.flags.bTried = true;
      state.bExposure = money(Math.max(0, state.bExposure + entry.bDelta));
      state.bCostBasis = money(state.bCostBasis + (entry.bDelta >= 0 ? entry.notional : -entry.notional) + entry.fee);
      state.bFees = money(state.bFees + entry.fee);
      if (entry.action === 'close') {
        state.bExposure = 0;
        state.flags.bLocked = true;
      }
    } else {
      throw new Error(`Unknown entry type: ${entry.type}`);
    }

    state.flags.exhausted = state.reserve < MODEL.minReserve - 0.001;
    state.flags.attemptCExhausted = state.attempts[2] >= 2;
    state.reserve = money(state.budget - state.committed);
    return state;
  }

  function replaySlot(slot, entries, cursor = entries.length) {
    let state = initialState(slot);
    for (let i = 0; i < cursor; i += 1) state = foldEntry(state, entries[i]);
    return state;
  }

  function totalPnl(state) {
    return money(state.recovered - state.externalLoss - state.bCostBasis - state.startBudget);
  }

  function totalScore(state) {
    return round(totalPnl(state) / BUDGET * 100, 2);
  }

  function dynamicWeights(rng) {
    const delta = (rng() - 0.5) * 0.12;
    return {
      weightA: round(clamp(0.52 + delta, 0.38, 0.66)),
      weightB: round(clamp(0.24 - delta * 0.65, 0.16, 0.32)),
    };
  }

  function makeEvaluation(candidate, rng, state, weights, outcomes) {
    const index = CANDIDATES.indexOf(candidate);
    const pBase = [0.49, 0.52, 0.50, 0.51, 0.48][index];
    const p = round(pBase + rng() * [0.27, 0.30, 0.31, 0.30, 0.32][index]);
    const market = round(clamp(0.51 + (rng() - 0.5) * 0.16, 0.42, 0.59));
    const edge = round(p - market);
    const feePct = round(0.006 + rng() * 0.047);
    const weight = candidate === 'A' ? weights.weightA : candidate === 'B' ? weights.weightB : [0, 0, 0.15, 0.11, 0.08][index];
    const sizingFactor = round(clamp(0.72 + Math.max(0, edge) * 4 + Math.max(0, p - MODEL.minP) * 2, 0.55, 2.2));
    const raw = round(BUDGET * weight * sizingFactor);
    const feeBeforeCap = raw * feePct;
    const cap = Math.min(MODEL.maxAllocation, raw, state.reserve);
    let stake = Math.floor(Math.max(0, cap / (1 + feePct)) * 100) / 100;
    let fee = money(stake * feePct);
    while (stake > 0 && money(stake + fee) > cap + 0.000001) {
      stake = money(stake - 0.01);
      fee = money(stake * feePct);
    }
    const rejectedFee = money(0.01 + rng() * 0.04);
    let reason = '';
    let skipped = false;
    if (candidate === 'A' && p < MODEL.minP) { reason = `A skipped: model p ${p.toFixed(3)} is below 0.55`; skipped = true; }
    else if (p < MODEL.minP) reason = `Model p ${p.toFixed(3)} is below 0.55`;
    else if (candidate === 'B' && weight < MODEL.minDynamicWeight) reason = `Dynamic B weight ${weight.toFixed(3)} is below 0.24`;
    else if (edge < MODEL.minEdge) reason = `Edge ${edge.toFixed(3)} is below 0.018`;
    else if (feePct > MODEL.maxFeePct) reason = `Fee ${(feePct * 100).toFixed(2)}% exceeds 4.00%`;
    else if (raw < 1) reason = `Raw allocation $${raw.toFixed(2)} is below $1.00`;
    else if (state.reserve < MODEL.minReserve) { reason = `Reserve $${state.reserve.toFixed(2)} is below the $1.20 clamp`; skipped = true; }
    else if (state.reserve - stake - fee < MODEL.minReserve) { reason = `Allocation would breach the $1.20 reserve clamp`; skipped = true; }

    const finalSize = reason ? 0 : money(stake + fee);
    const reserveAfter = reason ? money(state.reserve - rejectedFee) : money(state.reserve - stake - fee);
    const diagnostic = `Candidate ${candidate}: p=${p.toFixed(3)}, market=${market.toFixed(3)}, edge=${edge.toFixed(3)}, weight=${weight.toFixed(3)}, sizing=${sizingFactor.toFixed(3)}, raw=$${raw.toFixed(2)}, fee=${(feePct * 100).toFixed(2)}%. final=$${finalSize.toFixed(2)}; rejected=${reason || 'none'}; reserveAfter=$${reserveAfter.toFixed(2)}.`;
    const base = {
      candidate, p, market, edge, feePct, sizingFactor, weight, raw,
      diagnostic, ...weights,
    };
    if (reason) return { ...base, type: 'reject', reason, skipped, fee: rejectedFee, stake: 0, finalSize, reserveAfter };
    return {
      ...base, type: 'open', id: `${state.slot}-${candidate}-${state.attempts[index] + 1}`,
      stake, fee, finalSize, reserveAfter,
      won: outcomes[index], feeBeforeCap: money(feeBeforeCap),
    };
  }

  function createSlotEntries(seed, slot) {
    const rng = mulberry32(mixSeed(seed, slot));
    const outcomes = CANDIDATES.map(() => rng() >= 0.47);
    const entries = [];
    let state = initialState(slot);
    const emit = entry => {
      const complete = { ...entry, slot, seq: entries.length + 1 };
      state = foldEntry(state, complete);
      entries.push(complete);
    };
    const weights = () => dynamicWeights(rng);
    const bEvent = (action, w) => {
      const fee = money(0.015 + rng() * 0.035);
      if (action === 'open' || action === 'increase') {
        const notional = money((action === 'open' ? 0.75 + rng() * 0.8 : 0.3 + rng() * 0.65) * MODEL.bScale);
        emit({ type: 'b', action, notional, bDelta: notional, fee, ...w });
      } else {
        const base = action === 'close' ? state.bExposure : money(state.bExposure * (0.35 + rng() * 0.2));
        const priceFactor = 0.92 + rng() * 0.19;
        emit({ type: 'b', action, notional: money(base * priceFactor), bDelta: money(-base), fee, priceFactor: round(priceFactor), ...w });
      }
    };

    bEvent('open', weights());
    for (const candidate of CANDIDATES) {
      emit(makeEvaluation(candidate, rng, state, weights(), outcomes));
      if (candidate === 'B') bEvent('increase', weights());
      if (candidate === 'D' && state.bExposure > 0.5) bEvent('reduce', weights());
    }
    if (state.evaluations[2] && state.evaluations[2].type === 'reject') emit(makeEvaluation('C', rng, state, weights(), outcomes));
    if (state.evaluations[0] && state.evaluations[0].type === 'reject') emit(makeEvaluation('A', rng, state, weights(), outcomes));

    const openPositions = state.active.filter(Boolean);
    for (const position of openPositions) {
      const candidate = CANDIDATES[position.candidate];
      emit({ type: 'settle', candidate, id: position.id, won: outcomes[position.candidate], refund: false, ...weights() });
    }
    if (state.bExposure > 0) bEvent('close', weights());

    // A post-settlement attempt proves that recovered stake did not replenish reserve.
    const candidate = state.reserve < 4 || state.attempts[2] >= 2 ? 'A' : 'C';
    emit(makeEvaluation(candidate, rng, state, weights(), outcomes));
    return entries;
  }

  /** Infinite-looking six-slot finite sample; each slot is independent and reproducible. */
  function* sampleStream(seed, startSlot) {
    for (let offset = 0; offset < SLOT_COUNT; offset += 1) {
      const slot = startSlot + offset;
      yield* createSlotEntries(seed, slot);
    }
  }

  const $ = id => document.getElementById(id);
  const ui = {
    startSlot: $('startSlot'), seed: $('seedInput'), start: $('startButton'), pause: $('pauseButton'),
    resume: $('resumeButton'), step: $('stepButton'), reset: $('resetButton'), replay: $('replayToggle'),
    slot: $('slotSelect'), slider: $('replaySlider'), rebuild: $('rebuildButton'), liveStatus: $('liveStatus'),
  };
  const app = {
    worker: null, seed: 34731475, startSlot: 12, slots: [], data: new Map(),
    liveStates: new Map(), currentSlot: null, viewSlot: null, viewState: initialState(12),
    running: false, completed: false, replay: false, cursor: 0, batchNumber: 0, rawCount: 0,
  };

  function fmtMoney(value, signed = false) {
    const number = Number(value) || 0;
    const sign = number < 0 ? '−' : signed && number > 0 ? '+' : '';
    return `${sign}$${Math.abs(number).toFixed(2)}`;
  }

  function setText(id, value) {
    const node = $(id);
    if (node) node.textContent = String(value);
  }

  function setTone(node, value) {
    node.classList.toggle('positive', value > 0);
    node.classList.toggle('negative', value < 0);
  }

  function announce(message) {
    ui.liveStatus.textContent = message;
  }

  function auditState(state) {
    const activeCommitted = money(state.active.reduce((sum, position) => sum + (position ? position.stake + position.fee : 0), 0));
    if (Math.abs(state.budget - state.committed - state.reserve) > 0.011) throw new Error('Budget invariant failed');
    if (Math.abs(activeCommitted - state.committed) > 0.011) throw new Error('Committed exposure invariant failed');
    if (state.reserve < -0.001 || state.recovered < 0 || state.externalLoss < 0) throw new Error('Negative ledger value');
    return true;
  }

  function stateFingerprint(state) {
    return JSON.stringify(state);
  }

  function entriesFor(slot) {
    return app.data.get(Number(slot))?.entries || [];
  }

  function updateSlotOptions() {
    const selected = String(app.viewSlot ?? app.startSlot);
    ui.slot.replaceChildren();
    for (const slot of app.slots) {
      const option = document.createElement('option');
      option.value = String(slot);
      option.textContent = `Slot ${slot} · ${entriesFor(slot).length} entries`;
      ui.slot.append(option);
    }
    ui.slot.value = selected;
    ui.slot.disabled = app.slots.length === 0;
  }

  function updateControls() {
    ui.pause.disabled = !app.running || app.completed;
    ui.resume.disabled = app.running || app.completed || !app.slots.length;
    ui.step.disabled = app.completed && !app.replay;
    ui.rebuild.disabled = !app.viewSlot;
    ui.replay.checked = app.replay;
    $('replayBadge').textContent = app.replay ? 'Replay' : 'Live';
    $('replayBadge').classList.toggle('active', app.replay);
    const count = entriesFor(app.viewSlot).length;
    ui.slider.max = String(count);
    ui.slider.value = String(app.replay ? app.cursor : count);
    ui.slider.disabled = !app.replay || count === 0;
    setText('replayPosition', `${app.replay ? app.cursor : count} / ${count}`);
    setText('lastBatch', app.batchNumber ? `${app.batchNumber} · ${EVENTS_PER_BATCH} max` : '0');
    setText('rawEntryCount', app.rawCount);
  }

  function updateStatus(status) {
    const label = app.replay ? 'Replay mode' : status || (app.running ? 'Streaming' : app.completed ? 'Stream complete' : 'Paused');
    setText('streamStatus', label);
    $('streamStatus').classList.toggle('paused', !app.running || app.replay);
    $('connectionDot').dataset.state = app.replay || !app.running ? 'paused' : 'running';
    setText('currentSlot', app.viewSlot ? `Viewing slot ${app.viewSlot}` : 'No slot');
  }

  function candidateView(state, index) {
    const active = state.active[index];
    const evaluation = state.evaluations[index];
    const result = state.results[index];
    let status = 'skipped';
    let source = evaluation;
    if (active) { status = 'active'; source = active; }
    else if (result && (!evaluation || result.seq >= evaluation.seq)) { status = result.won ? 'won' : 'lost'; source = result; }
    else if (evaluation) status = evaluation.skipped ? 'skipped' : 'rejected';
    return { active, evaluation, result, status, source };
  }

  function renderCandidates(state) {
    const body = $('candidateRows');
    body.replaceChildren();
    CANDIDATES.forEach((candidate, index) => {
      const view = candidateView(state, index);
      const source = view.source || {};
      const row = document.createElement('tr');
      row.dataset.candidate = candidate;
      const values = [
        candidate,
        view.status,
        Number.isFinite(source.p) ? source.p.toFixed(3) : '—',
        source.stake ? fmtMoney(source.stake) : '$0.00',
        source.fee ? fmtMoney(source.fee) : '$0.00',
        Number.isFinite(source.weight) ? `${(source.weight * 100).toFixed(1)}%` : '—',
        `${state.attempts[index]}${index === 2 ? ' / 2' : ''}`,
      ];
      values.forEach((value, column) => {
        const cell = document.createElement('td');
        if (column === 1) {
          const badge = document.createElement('span');
          badge.className = `row-status ${view.status}`;
          badge.textContent = value;
          cell.append(badge);
        } else cell.textContent = value;
        row.append(cell);
      });
      body.append(row);
    });
    setText('activeExposure', `${fmtMoney(state.committed)} active`);
    const latest = state.evaluations.filter(Boolean).sort((a, b) => b.seq - a.seq)[0];
    setText('candidateDiagnostic', latest ? latest.diagnostic : 'Waiting for the first candidate evaluation.');
    const attemptC = state.evaluations[2];
    setText('attemptCDiagnostic', attemptC
      ? `${attemptC.diagnostic} Attempt C exhausted: ${state.flags.attemptCExhausted ? 'true' : 'false'}; attempts ${state.attempts[2]}/2.`
      : `Attempt C has not been evaluated. Exhausted: false; attempts ${state.attempts[2]}/2.`);
  }

  function renderHedge(state) {
    setText('bExposure', fmtMoney(state.bExposure));
    setText('bCostBasis', fmtMoney(state.bCostBasis, true));
    setText('bFees', fmtMoney(state.bFees));
    setText('weightA', `${(state.weightA * 100).toFixed(1)}%`);
    setText('weightB', `${(state.weightB * 100).toFixed(1)}%`);
    const status = state.flags.bLocked ? 'Locked' : state.bExposure > 0 ? 'Open' : state.flags.bTried ? 'Flat' : 'Waiting';
    setText('bStatus', status);
    $('bStatus').className = `status-pill ${state.flags.bLocked ? 'locked' : state.bExposure > 0 ? '' : 'neutral'}`;
    setText('bExposureNote', state.bExposure > 0
      ? `B is open with ${fmtMoney(state.bCostBasis)} net cash basis.`
      : state.flags.bTried ? 'B is flat; net basis retains realized cash flow and fees.' : 'No B position is open.');
  }

  function renderLedger(state) {
    const pnl = totalPnl(state);
    const score = totalScore(state);
    setText('totalPnl', fmtMoney(pnl, true));
    setText('totalScore', score.toFixed(2));
    setText('reserveValue', fmtMoney(state.reserve));
    setText('processedCount', state.processed);
    setText('settledCount', state.settled);
    setTone($('totalPnl'), pnl);
    setTone($('totalScore'), score);
    setText('pnlFormula', `${fmtMoney(state.recovered)} − ${fmtMoney(state.externalLoss)} − ${fmtMoney(state.bCostBasis)} − $20.00`);
    setText('workingBudget', fmtMoney(state.budget));
    setText('committedValue', fmtMoney(state.committed));
    setText('ledgerReserve', fmtMoney(state.reserve));
    setText('recoveredValue', fmtMoney(state.recovered));
    setText('externalLoss', fmtMoney(state.externalLoss));
    setText('rejectedFees', fmtMoney(state.spentOnRejected));
    setText('budgetInvariant', `${state.budget.toFixed(2)} = ${state.committed.toFixed(2)} + ${state.reserve.toFixed(2)}`);
    const denominator = Math.max(BUDGET, state.committed + state.reserve + state.recovered, 1);
    $('committedBar').style.width = `${state.committed / denominator * 100}%`;
    $('reserveBar').style.width = `${state.reserve / denominator * 100}%`;
    $('recoveredBar').style.width = `${state.recovered / denominator * 100}%`;
    $('ledgerBar').setAttribute('aria-label', `Committed ${fmtMoney(state.committed)}, reserve ${fmtMoney(state.reserve)}, separately recovered ${fmtMoney(state.recovered)}`);
  }

  function renderFlags(state) {
    const mapping = {
      flagExhausted: state.flags.exhausted,
      flagBLocked: state.flags.bLocked,
      flagBTried: state.flags.bTried,
      flagAttemptC: state.flags.attemptCExhausted,
    };
    for (const [id, value] of Object.entries(mapping)) {
      setText(id, value ? 'True' : 'False');
      $(id).dataset.state = String(value);
    }
  }

  function renderRejections(slot, cursor) {
    const rejected = entriesFor(slot).slice(0, cursor).filter(entry => entry.type === 'reject').reverse();
    const list = $('rejectionList');
    list.replaceChildren();
    setText('rejectionCount', `${rejected.length} rejected`);
    if (!rejected.length) {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = 'No rejected entries in the current view.';
      list.append(empty);
      return;
    }
    for (const entry of rejected) {
      const item = document.createElement('article');
      item.className = 'rejection-item';
      const header = document.createElement('header');
      const title = document.createElement('strong');
      title.textContent = `Candidate ${entry.candidate}${entry.skipped ? ' · skipped' : ''}`;
      const sequence = document.createElement('span');
      sequence.textContent = `Slot ${slot} / event ${entry.seq}`;
      header.append(title, sequence);
      const reason = document.createElement('p');
      reason.textContent = `${entry.reason} Rejected-entry fee ${fmtMoney(entry.fee)}. Reserve after ${fmtMoney(entry.reserveAfter)}.`;
      item.append(header, reason);
      list.append(item);
    }
  }

  function buildSeries(slot, cursor) {
    let state = initialState(slot);
    const series = [{ index: 0, pnl: totalPnl(state), weightA: state.weightA, weightB: state.weightB }];
    const entries = entriesFor(slot);
    for (let i = 0; i < cursor; i += 1) {
      state = foldEntry(state, entries[i]);
      series.push({ index: i + 1, pnl: totalPnl(state), weightA: state.weightA, weightB: state.weightB });
    }
    return series;
  }

  function linePath(points) {
    return points.map((point, index) => `${index ? 'L' : 'M'}${point[0].toFixed(2)},${point[1].toFixed(2)}`).join(' ');
  }

  function svgLabel(x, y, text, className = 'axis-label', anchor = 'start') {
    return `<text x="${x}" y="${y}" class="${className}" text-anchor="${anchor}">${text}</text>`;
  }

  function renderEquityChart(series) {
    const target = $('equityChart');
    if (series.length < 2) {
      target.innerHTML = '<div class="chart-empty">Process an event to draw total PnL.</div>';
      setText('equityFinding', 'The trajectory appears after the first event.');
      return;
    }
    const width = 720, height = 230, left = 54, right = 42, top = 16, bottom = 30;
    const plotWidth = width - left - right, plotHeight = height - top - bottom;
    const values = series.map(point => point.pnl).concat(0);
    let low = Math.min(...values), high = Math.max(...values);
    const padding = Math.max(1, (high - low) * 0.12);
    low -= padding; high += padding;
    const x = index => left + index / (series.length - 1) * plotWidth;
    const y = value => top + (high - value) / (high - low) * plotHeight;
    const points = series.map((point, index) => [x(index), y(point.pnl)]);
    const zeroY = y(0);
    let markup = `<svg viewBox="0 0 ${width} ${height}" aria-hidden="true">`;
    for (let tick = 0; tick <= 4; tick += 1) {
      const value = low + (high - low) * tick / 4;
      const py = y(value);
      markup += `<line class="grid-line" x1="${left}" y1="${py}" x2="${width - right}" y2="${py}"></line>`;
      markup += svgLabel(left - 8, py + 3, fmtMoney(value), 'axis-label', 'end');
    }
    markup += `<line class="baseline" x1="${left}" y1="${zeroY}" x2="${width - right}" y2="${zeroY}"></line>`;
    markup += `<path class="equity-area" d="${linePath(points)} L${points[points.length - 1][0]},${zeroY} L${points[0][0]},${zeroY} Z"></path>`;
    markup += `<path class="equity-line" d="${linePath(points)}"></path>`;
    const last = points[points.length - 1];
    markup += `<circle class="event-dot" cx="${last[0]}" cy="${last[1]}" r="3.5"></circle>`;
    markup += svgLabel(Math.min(width - right, last[0] + 8), Math.max(12, last[1] - 8), fmtMoney(series[series.length - 1].pnl, true), 'direct-label a');
    markup += svgLabel(left, height - 7, 'Event 0');
    markup += svgLabel(width - right, height - 7, `Event ${series.length - 1}`, 'axis-label', 'end');
    markup += '</svg>';
    target.innerHTML = markup;
    const first = series[0].pnl, latest = series[series.length - 1].pnl;
    setText('equityFinding', `Total PnL is ${fmtMoney(latest, true)} after ${series.length - 1} events, ${fmtMoney(latest - first, true)} from the initial state. Zero is the PnL reference.`);
    target.setAttribute('aria-label', `Total PnL after ${series.length - 1} events is ${fmtMoney(latest, true)}`);
  }

  function renderWeightChart(series) {
    const target = $('weightChart');
    if (series.length < 2) {
      target.innerHTML = '<div class="chart-empty">Process an event to draw dynamic weights.</div>';
      setText('weightFinding', 'Weight A starts at 52%; B starts at 24%.');
      return;
    }
    const width = 720, height = 230, left = 48, right = 72, top = 16, bottom = 30;
    const plotWidth = width - left - right, plotHeight = height - top - bottom;
    const x = index => left + index / (series.length - 1) * plotWidth;
    const y = value => top + (0.7 - value) / 0.7 * plotHeight;
    const aPoints = series.map((point, index) => [x(index), y(point.weightA)]);
    const bPoints = series.map((point, index) => [x(index), y(point.weightB)]);
    let markup = `<svg viewBox="0 0 ${width} ${height}" aria-hidden="true">`;
    for (let tick = 0; tick <= 7; tick += 1) {
      if (tick % 2 && tick !== 7) continue;
      const value = tick / 10;
      const py = y(value);
      markup += `<line class="grid-line" x1="${left}" y1="${py}" x2="${width - right}" y2="${py}"></line>`;
      markup += svgLabel(left - 8, py + 3, `${tick * 10}%`, 'axis-label', 'end');
    }
    const thresholdY = y(MODEL.minDynamicWeight);
    markup += `<line class="baseline" x1="${left}" y1="${thresholdY}" x2="${width - right}" y2="${thresholdY}"></line>`;
    markup += svgLabel(left + 5, thresholdY - 5, 'B minimum 24%');
    markup += `<path class="weight-a-line" d="${linePath(aPoints)}"></path>`;
    markup += `<path class="weight-b-line" d="${linePath(bPoints)}"></path>`;
    const lastA = aPoints[aPoints.length - 1], lastB = bPoints[bPoints.length - 1];
    markup += svgLabel(width - right + 8, lastA[1] + 3, `A ${(series[series.length - 1].weightA * 100).toFixed(1)}%`, 'direct-label a');
    markup += svgLabel(width - right + 8, lastB[1] + 3, `B ${(series[series.length - 1].weightB * 100).toFixed(1)}%`, 'direct-label b');
    markup += svgLabel(left, height - 7, 'Event 0');
    markup += svgLabel(width - right, height - 7, `Event ${series.length - 1}`, 'axis-label', 'end');
    markup += '</svg>';
    target.innerHTML = markup;
    const latest = series[series.length - 1];
    const threshold = latest.weightB >= MODEL.minDynamicWeight ? 'meets' : 'is below';
    setText('weightFinding', `Weight A is ${(latest.weightA * 100).toFixed(1)}%; B is ${(latest.weightB * 100).toFixed(1)}% and ${threshold} the 24% B threshold.`);
    setText('weightShift', `A ${(latest.weightA * 100).toFixed(1)} / B ${(latest.weightB * 100).toFixed(1)}`);
    target.setAttribute('aria-label', `Weight A ${(latest.weightA * 100).toFixed(1)} percent; weight B ${(latest.weightB * 100).toFixed(1)} percent`);
  }

  function render() {
    if (!app.viewSlot) return;
    const state = app.viewState;
    auditState(state);
    const cursor = app.replay ? app.cursor : entriesFor(app.viewSlot).length;
    renderCandidates(state);
    renderHedge(state);
    renderLedger(state);
    renderFlags(state);
    renderRejections(app.viewSlot, cursor);
    const series = buildSeries(app.viewSlot, cursor);
    renderEquityChart(series);
    renderWeightChart(series);
    updateSlotOptions();
    updateControls();
    updateStatus();
  }

  /** Rebuild is intentionally the only replay transition path. */
  function rebuildView(slot, cursor, source = 'Replay') {
    const numericSlot = Number(slot);
    const entries = entriesFor(numericSlot);
    const boundedCursor = clamp(Math.trunc(Number(cursor)) || 0, 0, entries.length);
    const rebuilt = replaySlot(numericSlot, entries, boundedCursor);
    auditState(rebuilt);
    app.viewSlot = numericSlot;
    app.cursor = boundedCursor;
    app.viewState = rebuilt;
    if (boundedCursor === entries.length && app.liveStates.has(numericSlot)) {
      const live = app.liveStates.get(numericSlot);
      const matches = stateFingerprint(live) === stateFingerprint(rebuilt);
      setText('replayChecks', `${source}: ${matches ? 'exact match' : 'mismatch'} · slot ${numericSlot}`);
      if (!matches) throw new Error(`Replay mismatch in slot ${numericSlot}`);
    } else setText('replayChecks', `${source}: ${boundedCursor} folds · slot ${numericSlot}`);
    render();
    return rebuilt;
  }

  function setReplay(enabled) {
    app.replay = Boolean(enabled);
    if (app.replay) {
      app.running = false;
      app.worker?.postMessage({ type: 'pause' });
      if (!app.viewSlot) app.viewSlot = app.currentSlot || app.startSlot;
      rebuildView(app.viewSlot, entriesFor(app.viewSlot).length, 'Replay rebuild');
      announce(`Replay enabled for slot ${app.viewSlot}.`);
    } else {
      app.viewSlot = app.currentSlot || app.viewSlot;
      if (app.viewSlot) app.viewState = app.liveStates.get(app.viewSlot) || initialState(app.viewSlot);
      setText('replayChecks', 'Live incremental fold');
      render();
      announce('Returned to the latest live state. Stream remains paused.');
    }
    updateControls();
    updateStatus();
  }

  function handleInit(message) {
    app.seed = message.seed;
    app.startSlot = message.startSlot;
    app.slots = [...message.slots];
    app.data = new Map(app.slots.map(slot => [slot, { initial: initialState(slot), entries: [] }]));
    app.liveStates = new Map(app.slots.map(slot => [slot, initialState(slot)]));
    app.currentSlot = app.startSlot;
    app.viewSlot = app.startSlot;
    app.viewState = initialState(app.startSlot);
    app.running = message.running;
    app.completed = false;
    app.replay = false;
    app.cursor = 0;
    app.batchNumber = 0;
    app.rawCount = 0;
    setText('replayChecks', 'Not run');
    updateSlotOptions();
    render();
    updateStatus(app.running ? 'Streaming' : 'Ready');
    announce(`Initialized slots ${app.startSlot} through ${app.startSlot + SLOT_COUNT - 1} with seed ${app.seed}.`);
  }

  function handleBatch(message) {
    for (const entry of message.entries) {
      if (!app.data.has(entry.slot)) app.data.set(entry.slot, { initial: initialState(entry.slot), entries: [] });
      app.data.get(entry.slot).entries.push(entry);
      const previous = app.liveStates.get(entry.slot) || initialState(entry.slot);
      const next = foldEntry(previous, entry);
      auditState(next);
      app.liveStates.set(entry.slot, next);
    }
    app.batchNumber = message.batchNumber;
    app.rawCount += message.entries.length;
    app.currentSlot = message.activeSlot;
    app.completed = Boolean(message.done);
    if (!app.replay) {
      app.viewSlot = app.currentSlot;
      app.viewState = app.liveStates.get(app.currentSlot);
      app.cursor = entriesFor(app.currentSlot).length;
      if (app.rawCount === message.entries.length) setText('replayChecks', 'Live incremental fold');
      render();
    } else {
      updateSlotOptions();
      updateControls();
    }
    updateStatus();
    announce(`Batch ${message.batchNumber}: ${message.entries.length} entries. Viewing slot ${app.viewSlot}.`);
  }

  function handleWorkerMessage(event) {
    const message = event.data || {};
    try {
      if (message.type === 'init') handleInit(message);
      else if (message.type === 'batch') handleBatch(message);
      else if (message.type === 'state') {
        app.running = message.running;
        updateControls();
        updateStatus(message.status === 'complete' ? 'Stream complete' : undefined);
      } else if (message.type === 'complete') {
        app.running = false;
        app.completed = true;
        updateControls();
        updateStatus('Stream complete');
        announce(`Stream complete after ${message.emitted} raw entries.`);
      } else if (message.type === 'seek') {
        if (app.replay && message.slot === app.viewSlot && message.index === app.cursor) {
          const matches = stateFingerprint(message.state) === stateFingerprint(app.viewState);
          setText('replayChecks', `Worker seek: ${matches ? 'exact match' : 'mismatch'} · event ${app.cursor}`);
          if (!matches) throw new Error('Worker and browser replay disagree');
        }
      }
    } catch (error) {
      app.running = false;
      setText('streamStatus', 'State error');
      $('connectionDot').dataset.state = 'error';
      announce(error.message);
      console.error(error);
    }
  }

  function numericInput(input, fallback) {
    const value = Number(input.value);
    return Number.isFinite(value) ? Math.trunc(value) : fallback;
  }

  function bindControls() {
    ui.start.addEventListener('click', () => {
      const seed = clamp(numericInput(ui.seed, 34731475), 1, 4294967295);
      const startSlot = clamp(numericInput(ui.startSlot, 12), 1, 9999);
      app.replay = false;
      app.worker?.postMessage({ type: 'init', seed, startSlot, autoStart: true });
    });
    ui.pause.addEventListener('click', () => {
      app.running = false;
      app.worker?.postMessage({ type: 'pause' });
      updateControls();
      updateStatus('Paused');
      announce('Stream paused.');
    });
    ui.resume.addEventListener('click', () => {
      if (app.replay) setReplay(false);
      app.worker?.postMessage({ type: 'resume' });
    });
    ui.step.addEventListener('click', () => {
      if (app.replay) {
        const next = Math.min(entriesFor(app.viewSlot).length, app.cursor + EVENTS_PER_BATCH);
        rebuildView(app.viewSlot, next, 'Replay step');
        app.worker?.postMessage({ type: 'seek', slot: app.viewSlot, index: next });
        announce(`Replay cursor advanced to event ${next}.`);
      } else {
        app.running = false;
        app.worker?.postMessage({ type: 'step' });
      }
    });
    ui.reset.addEventListener('click', () => {
      app.replay = false;
      app.worker?.postMessage({ type: 'reset', seed: clamp(numericInput(ui.seed, 34731475), 1, 4294967295), startSlot: clamp(numericInput(ui.startSlot, 12), 1, 9999) });
    });
    ui.replay.addEventListener('change', () => setReplay(ui.replay.checked));
    ui.slot.addEventListener('change', () => {
      const slot = Number(ui.slot.value);
      if (!app.replay) {
        app.replay = true;
        app.running = false;
        app.worker?.postMessage({ type: 'pause' });
      }
      rebuildView(slot, entriesFor(slot).length, 'Slot jump');
      app.worker?.postMessage({ type: 'seek', slot, index: entriesFor(slot).length });
      announce(`Jumped to slot ${slot}.`);
    });
    ui.slider.addEventListener('input', () => {
      if (!app.replay) return;
      rebuildView(app.viewSlot, Number(ui.slider.value), 'Slider rebuild');
    });
    ui.slider.addEventListener('change', () => {
      if (!app.replay) return;
      app.worker?.postMessage({ type: 'seek', slot: app.viewSlot, index: app.cursor });
    });
    ui.rebuild.addEventListener('click', () => {
      if (!app.replay) {
        app.replay = true;
        app.running = false;
        app.worker?.postMessage({ type: 'pause' });
      }
      rebuildView(app.viewSlot, app.replay ? app.cursor : entriesFor(app.viewSlot).length, 'Manual rebuild');
      app.worker?.postMessage({ type: 'seek', slot: app.viewSlot, index: app.cursor });
      announce(`Rebuilt slot ${app.viewSlot} from its initial state through event ${app.cursor}.`);
    });
  }

  function startWorker() {
    if (typeof Worker !== 'function') {
      setText('streamStatus', 'Worker unavailable');
      $('connectionDot').dataset.state = 'error';
      announce('This browser does not provide Web Workers. Serve the dashboard in a modern browser.');
      return;
    }
    app.worker = new Worker('worker.js');
    app.worker.onmessage = handleWorkerMessage;
    app.worker.onerror = error => {
      app.running = false;
      setText('streamStatus', 'Worker error');
      $('connectionDot').dataset.state = 'error';
      announce(error.message || 'The deterministic worker failed to start.');
      updateControls();
    };
    bindControls();
    app.worker.postMessage({ type: 'init', seed: app.seed, startSlot: app.startSlot, autoStart: true });
  }

  // Small read-only inspection surface for deterministic replay checks in browser tests.
  window.__replayDesk = Object.freeze({
    BUDGET, SLOT_COUNT, EVENTS_PER_BATCH, BATCH_SCHEDULE, MODEL,
    initialState, foldEntry, replaySlot, sampleStream, totalPnl, totalScore,
    getViewState: () => cloneState(app.viewState),
    getSlotEntries: slot => entriesFor(slot).map(entry => ({ ...entry })),
    rebuild: (slot, cursor) => cloneState(rebuildView(slot, cursor, 'Inspection rebuild')),
    fingerprint: stateFingerprint,
  });

  startWorker();
})();
