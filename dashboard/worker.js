/* Signal Economy deterministic stream worker. No imports, network, clocks, or generated timestamps. */
(() => {
  'use strict';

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

  let iterator = null;
  let timer = null;
  let running = false;
  let seed = 34731475;
  let startSlot = 12;
  let batchNumber = 0;
  let scheduleCursor = 0;
  let emitted = [];
  let runId = 0;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function postRunState(status) {
    postMessage({ type: 'state', status, running, batchNumber, emitted: emitted.length });
  }

  function initialize(nextSeed, nextSlot, autoStart) {
    clearTimer();
    runId += 1;
    seed = (Number(nextSeed) >>> 0) || 1;
    startSlot = clamp(Math.trunc(Number(nextSlot)) || 12, 1, 9999);
    iterator = sampleStream(seed, startSlot);
    emitted = [];
    batchNumber = 0;
    scheduleCursor = 0;
    running = Boolean(autoStart);
    postMessage({
      type: 'init', seed, startSlot, slotCount: SLOT_COUNT, eventsPerBatch: EVENTS_PER_BATCH,
      schedule: [...BATCH_SCHEDULE], slots: Array.from({ length: SLOT_COUNT }, (_, i) => startSlot + i),
      running, batchNumber,
    });
    if (running) scheduleNext(120);
  }

  function nextBatch() {
    if (!iterator) return false;
    const entries = [];
    const groups = [];
    while (entries.length < EVENTS_PER_BATCH) {
      const requested = BATCH_SCHEDULE[scheduleCursor % BATCH_SCHEDULE.length];
      scheduleCursor += 1;
      let count = 0;
      while (count < requested && entries.length < EVENTS_PER_BATCH) {
        const next = iterator.next();
        if (next.done) {
          if (count) groups.push(count);
          if (entries.length) {
            emitted.push(...entries);
            batchNumber += 1;
            postMessage({ type: 'batch', entries, batchNumber, groups, activeSlot: entries[entries.length - 1].slot, done: true });
          }
          running = false;
          postMessage({ type: 'complete', batchNumber, emitted: emitted.length });
          return false;
        }
        entries.push(next.value);
        count += 1;
      }
      groups.push(count);
    }
    emitted.push(...entries);
    batchNumber += 1;
    postMessage({ type: 'batch', entries, batchNumber, groups, activeSlot: entries[entries.length - 1].slot, done: false });
    return true;
  }

  function scheduleNext(delay = 520) {
    clearTimer();
    if (!running) return;
    const scheduledRun = runId;
    timer = setTimeout(() => {
      timer = null;
      if (!running || scheduledRun !== runId) return;
      const more = nextBatch();
      if (more && running) scheduleNext();
    }, delay);
  }

  onmessage = event => {
    const message = event.data || {};
    if (message.type === 'init' || message.type === 'start') {
      initialize(message.seed ?? seed, message.startSlot ?? startSlot, true);
    } else if (message.type === 'pause') {
      running = false;
      clearTimer();
      postRunState('paused');
    } else if (message.type === 'resume') {
      if (!iterator) initialize(seed, startSlot, true);
      else { running = true; postRunState('running'); scheduleNext(80); }
    } else if (message.type === 'step') {
      running = false;
      clearTimer();
      const more = nextBatch();
      postRunState(more ? 'paused' : 'complete');
    } else if (message.type === 'reset') {
      initialize(message.seed ?? seed, message.startSlot ?? startSlot, false);
      postRunState('ready');
    } else if (message.type === 'seek') {
      running = false;
      clearTimer();
      const slot = Number(message.slot);
      const slotEntries = emitted.filter(entry => entry.slot === slot);
      const cursor = clamp(Math.trunc(Number(message.index)) || 0, 0, slotEntries.length);
      const state = replaySlot(slot, slotEntries, cursor);
      postMessage({ type: 'seek', slot, index: cursor, state, totalPnl: totalPnl(state), totalScore: totalScore(state) });
      postRunState('paused');
    }
  };
})();
