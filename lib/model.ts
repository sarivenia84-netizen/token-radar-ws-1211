/** Deterministic, snapshot-only valuation and farming economics for token-radar-01. */
export interface Protocol {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
}
export interface Snapshot {
  as_of: string; source: string; floor_usd: number;
  protocols: Protocol[]; watchlist: string[];
}
export interface FarmPlanStep {
  phase: 'Day 1' | 'Week 1' | 'Month 1';
  action: string; cost_usd: number; hours: number; condition: string;
}
export interface BoardRow {
  slug: string; name: string; rank: number; implied_value_usd: number;
  category: string | null; chains: string[]; tvl_usd: number;
  change_7d: number | null; listed_at: string | null; age_days: number | null;
  watchlist: boolean; size_value_usd: number; token_odds: number;
  value_low: number; value_high: number; curve_sigma: number;
  effort_hours: number; estimated_fees_usd: number; budget_gross_usd: number;
  budget_alloc_usd: number; expected_airdrop_usd: number; net_ev_usd: number;
  ev_per_hour_usd: number; assumed_active_wallets: number;
  farm_steps: string[]; farm_plan: FarmPlanStep[];
}

const DAY = 86_400_000;
const TARGET_ROWS = 200;
const DEFAULT_BUDGET = 5_000;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const round = (n: number, places = 2) => Number(n.toFixed(places));
const median = (xs: number[]) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length === 0 ? 0 : a.length % 2 ? a[(a.length - 1) / 2]! : (a[a.length / 2 - 1]! + a[a.length / 2]!) / 2;
};

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (!listedAt) return null;
  const end = Date.parse(`${asOf}T00:00:00Z`), start = Date.parse(`${listedAt}T00:00:00Z`);
  return Number.isFinite(end) && Number.isFinite(start) ? Math.max(0, Math.floor((end - start) / DAY)) : null;
}

/** Validate the input instead of letting malformed values silently steer a monetary ranking. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error('snapshot is not valid JSON'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('snapshot must be an object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new Error('invalid as_of');
  if (typeof o.source !== 'string' || !Number.isSafeInteger(o.floor_usd) || (o.floor_usd as number) <= 0) throw new Error('invalid source or floor_usd');
  if (!Array.isArray(o.protocols) || !Array.isArray(o.watchlist)) throw new Error('protocols and watchlist must be arrays');
  const nullableNumber = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));
  const protocols = o.protocols.map((v, i): Protocol => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || !/^\S{1,128}$/.test(p.slug) || typeof p.name !== 'string' || !p.name.trim()) throw new Error(`protocol ${i} has invalid identity`);
    if (typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd) || p.tvl_usd <= 0 || !nullableNumber(p.mcap_usd) || !nullableNumber(p.change_7d)) throw new Error(`${p.slug} has invalid numbers`);
    return {
      slug: p.slug, name: p.name, category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd, change_7d: p.change_7d as number | null, mcap_usd: p.mcap_usd as number | null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null, symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  const slugs = new Set(protocols.map(p => p.slug));
  if (slugs.size !== protocols.length) throw new Error('duplicate protocol slug');
  const watchlist = o.watchlist.map((s, i) => { if (typeof s !== 'string' || !slugs.has(s)) throw new Error(`invalid watchlist entry ${i}`); return s; });
  if (new Set(watchlist).size !== watchlist.length) throw new Error('duplicate watchlist slug');
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd as number, protocols, watchlist };
}

interface Curve { intercept: number; slope: number; sigma: number; n: number }
interface Point { x: number; y: number }
/** Huber IRLS: large residuals retain influence, but only linearly beyond 1.5 robust scales. */
function robustCurve(points: Point[]): Curve {
  let weights = points.map(() => 1), intercept = 0, slope = 0.6;
  for (let iteration = 0; iteration < 14; iteration++) {
    const total = weights.reduce((a, b) => a + b, 0);
    const mx = points.reduce((s, p, i) => s + weights[i]! * p.x, 0) / total;
    const my = points.reduce((s, p, i) => s + weights[i]! * p.y, 0) / total;
    const denominator = points.reduce((s, p, i) => s + weights[i]! * (p.x - mx) ** 2, 0);
    const numerator = points.reduce((s, p, i) => s + weights[i]! * (p.x - mx) * (p.y - my), 0);
    slope = denominator > 1e-9 ? clamp(numerator / denominator, 0, 1.75) : 0.6;
    intercept = my - slope * mx;
    const residuals = points.map(p => p.y - intercept - slope * p.x);
    const scale = Math.max(0.12, 1.4826 * median(residuals.map(Math.abs)));
    weights = residuals.map(r => Math.abs(r) <= 1.5 * scale ? 1 : 1.5 * scale / Math.abs(r));
  }
  const sigma = clamp(1.4826 * median(points.map(p => Math.abs(p.y - intercept - slope * p.x))), 0.15, 3);
  return { intercept, slope, sigma, n: points.length };
}
function fitSizeCurves(snapshot: Snapshot) {
  const tokenedRecords = snapshot.protocols.filter(p => p.mcap_usd !== null);
  const peers = tokenedRecords.filter(p => p.mcap_usd! > 0);
  const points = (rows: Protocol[]): Point[] => rows.map(p => ({ x: Math.log(p.tvl_usd), y: Math.log(p.mcap_usd!) }));
  const global = robustCurve(points(peers));
  const groups = new Map<string, Protocol[]>();
  for (const p of peers) { const key = p.category ?? 'Uncategorized'; const group = groups.get(key) ?? []; group.push(p); groups.set(key, group); }
  const curves = new Map<string, Curve>();
  for (const [category, rows] of [...groups].sort(([a], [b]) => a < b ? -1 : 1)) {
    if (rows.length < 5) continue;
    const local = robustCurve(points(rows)), share = rows.length / (rows.length + 10);
    curves.set(category, {
      intercept: local.intercept * share + global.intercept * (1 - share),
      slope: local.slope * share + global.slope * (1 - share),
      sigma: local.sigma * share + global.sigma * (1 - share), n: rows.length,
    });
  }
  const curveFor = (p: Protocol) => curves.get(p.category ?? 'Uncategorized') ?? global;
  return { curveFor, notes: {
    method: 'Huber IRLS on ln(mcap) ~ ln(TVL); category curves need 5 peers and shrink 10 pseudo-peers toward the global fit',
    tokened_records: tokenedRecords.length, excluded_non_positive_mcap: tokenedRecords.length - peers.length,
    peers: peers.length, global: Object.fromEntries(Object.entries(global).map(([k, v]) => [k, round(v, 6)])),
    categories: Object.fromEntries([...curves].map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([key, n]) => [key, round(n, 6)]))])),
  } };
}

/** Logistic token-presence odds. The label is observed token status, not a guaranteed future launch. */
function fitTokenOdds(snapshot: Snapshot) {
  const rows = snapshot.protocols, knownAges = rows.map(p => ageDays(snapshot.as_of, p.listed_at)).filter((n): n is number => n !== null);
  const unknownAge = median(knownAges), raw = rows.map(p => [Math.log(p.tvl_usd), clamp(p.change_7d ?? 0, -100, 200), Math.log1p(ageDays(snapshot.as_of, p.listed_at) ?? unknownAge)]);
  const means = [0, 1, 2].map(j => raw.reduce((s, r) => s + r[j]!, 0) / rows.length);
  const scales = [0, 1, 2].map(j => Math.max(0.1, Math.sqrt(raw.reduce((s, r) => s + (r[j]! - means[j]!) ** 2, 0) / rows.length)));
  const counts = new Map<string, number>();
  for (const p of rows) { const key = p.category ?? 'Uncategorized'; counts.set(key, (counts.get(key) ?? 0) + 1); }
  const categories = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 12).map(([name]) => name);
  const names = ['intercept', 'ln_tvl_z', 'change_7d_z', 'ln_age_z', ...categories.map(c => `category:${c}`)];
  const vector = (p: Protocol) => {
    const r = [Math.log(p.tvl_usd), clamp(p.change_7d ?? 0, -100, 200), Math.log1p(ageDays(snapshot.as_of, p.listed_at) ?? unknownAge)];
    return [1, ...r.map((v, j) => (v - means[j]!) / scales[j]!), ...categories.map(c => c === (p.category ?? 'Uncategorized') ? 1 : 0)];
  };
  const x = rows.map(vector), y = rows.map(p => p.mcap_usd === null ? 0 : 1), weights = names.map(() => 0);
  const positives = y.reduce((a, b) => a + b, 0);
  weights[0] = Math.log(positives / (rows.length - positives));
  for (let iteration = 0; iteration < 650; iteration++) {
    const gradient = names.map(() => 0);
    for (let i = 0; i < rows.length; i++) {
      const z = clamp(x[i]!.reduce((s, v, j) => s + v * weights[j]!, 0), -30, 30);
      const error = 1 / (1 + Math.exp(-z)) - y[i]!;
      for (let j = 0; j < weights.length; j++) gradient[j]! += error * x[i]![j]!;
    }
    const rate = 0.3 / (1 + iteration / 350);
    for (let j = 0; j < weights.length; j++) weights[j]! -= rate * (gradient[j]! / rows.length + (j ? 0.012 * weights[j]! : 0));
  }
  const probability = (p: Protocol) => clamp(1 / (1 + Math.exp(-clamp(vector(p).reduce((s, v, j) => s + v * weights[j]!, 0), -30, 30))), 0.005, 0.995);
  const probabilities = rows.map(probability);
  const logLoss = -rows.reduce((s, _, i) => s + y[i]! * Math.log(probabilities[i]!) + (1 - y[i]!) * Math.log(1 - probabilities[i]!), 0) / rows.length;
  const brier = rows.reduce((s, _, i) => s + (probabilities[i]! - y[i]!) ** 2, 0) / rows.length;
  const ordered = probabilities.map((p, i) => ({ p, y: y[i]! })).sort((a, b) => a.p - b.p);
  const rankSum = ordered.reduce((s, r, i) => s + (r.y ? i + 1 : 0), 0), negatives = rows.length - positives;
  const auc = (rankSum - positives * (positives + 1) / 2) / (positives * negatives);
  return { probability, notes: {
    method: 'L2-regularized batch logistic regression; positives have mcap_usd, features are ln TVL, 7d change, ln age and 12 category indicators',
    training_rows: rows.length, positives, iterations: 650, learning_rate: 0.3, l2: 0.012,
    log_loss: round(logLoss, 6), brier: round(brier, 6), auc: round(auc, 6),
    feature_names: names, weights: weights.map(w => round(w, 6)),
    caveat: 'Observed token-status odds are a transparent 12-month launch propensity proxy, not a launch promise.',
  } };
}

const CHAIN_FEES: Record<string, number> = { Ethereum: 6, Solana: 0.08, Base: 0.12, Arbitrum: 0.18, Optimism: 0.16, Polygon: 0.08, Avalanche: 0.2, BSC: 0.15, Binance: 0.15, Linea: 0.2, Blast: 0.15, Scroll: 0.2, zkSync: 0.25 };
function primaryAction(p: Protocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase(), n = p.name;
  if (/lend|cdp|collateral/.test(c)) return `Supply $${capital} USDC to ${n} on ${chain}; if borrowing is available, keep debt below 20% of collateral.`;
  if (/dex|yield|farming|allocator|curator/.test(c)) return `Swap $${capital / 2} USDC into the other main-pool asset on ${n}, then supply both sides to its ${chain} pool.`;
  if (/perpetual|derivative|options/.test(c)) return `Deposit $${capital} USDC as ${n} margin on ${chain} and open one position at no more than 2x leverage.`;
  if (/bridge|cross chain/.test(c)) return `Bridge $${capital} USDC through ${n} to ${chain}, then return 10% in a second transaction.`;
  if (/staking|restak/.test(c)) return `Stake $${capital} of the supported asset through ${n} on ${chain} and retain the receipt token.`;
  if (/prediction/.test(c)) return `Fund ${n} with $${capital} USDC on ${chain} and take one small market position you can exit safely.`;
  if (/rwa/.test(c)) return `Check ${n}'s eligibility and jurisdiction screen first; if eligible, deposit $${capital} on ${chain}, otherwise skip this row.`;
  return `Open ${n} on ${chain} and complete a $${capital} USDC deposit or swap supported by its documented app flow.`;
}
function farmingPlan(p: Protocol) {
  const chain = p.chains[0] ?? 'Ethereum', gas = CHAIN_FEES[chain] ?? 0.5;
  const capital = clamp(Math.round(Math.sqrt(p.tvl_usd) / 100), 25, 250), fees = round(gas * 6 + capital * 0.002);
  const plan: FarmPlanStep[] = [
    { phase: 'Day 1', action: `Create a dedicated wallet on ${chain}, record its address, and fund only this plan's capital plus gas.`, cost_usd: round(gas), hours: 0.25, condition: 'Wallet is funded and the seed phrase is offline.' },
    { phase: 'Day 1', action: primaryAction(p, capital, chain), cost_usd: round(capital + gas), hours: 0.5, condition: 'The transaction is confirmed and the position is visible in the app.' },
    { phase: 'Week 1', action: `Make a small second ${p.name} interaction, such as a $5 swap, deposit top-up, or partial withdrawal that does not close the position.`, cost_usd: round(5 + gas), hours: 0.33, condition: 'A second calendar day has confirmed activity.' },
    { phase: 'Month 1', action: `Repeat one genuine ${p.name} action each week for four weeks; review smart-contract and market risk before each action.`, cost_usd: round(gas * 4), hours: 1.25, condition: 'Four weekly confirmations appear in the farm log.' },
    { phase: 'Month 1', action: `Check ${p.name}'s official rewards page, claim only if a reward exists, and unwind if your risk limit is reached; no token is guaranteed.`, cost_usd: round(gas * 2), hours: 0.5, condition: 'Reward status and the final position balance are recorded.' },
  ];
  return { plan, fees, effort: round(plan.reduce((s, step) => s + step.hours, 0)), capital };
}
const stepText = (s: FarmPlanStep) => `${s.phase}: ${s.action} Cost: $${s.cost_usd.toFixed(2)}. Time: ${s.hours.toFixed(2)} hours. Condition: ${s.condition}`;

interface Score { p: Protocol; size: number; odds: number; value: number; low: number; high: number; sigma: number; age: number | null }
/** Fit peers, score every null-mcap record, then select watchlist plus next-by-TVL early candidates. */
export function buildRadar(snapshot: Snapshot) {
  const sizeModel = fitSizeCurves(snapshot), oddsModel = fitTokenOdds(snapshot), scores = new Map<string, Score>();
  for (const p of snapshot.protocols.filter(p => p.mcap_usd === null)) {
    const curve = sizeModel.curveFor(p), size = Math.exp(clamp(curve.intercept + curve.slope * Math.log(p.tvl_usd), 0, Math.log(1e15)));
    const odds = oddsModel.probability(p), value = clamp(Math.round(size * odds), 1, 1e14);
    scores.set(p.slug, { p, size, odds, value, sigma: curve.sigma, age: ageDays(snapshot.as_of, p.listed_at), low: clamp(Math.floor(value * Math.exp(-curve.sigma)), 1, value), high: clamp(Math.ceil(value * Math.exp(curve.sigma)), value, 1e14) });
  }
  const watch = new Set(snapshot.watchlist), selected = new Map<string, Score>();
  for (const slug of snapshot.watchlist) { const score = scores.get(slug); if (!score) throw new Error(`watchlist slug ${slug} is not scoreable as pre-token`); selected.set(slug, score); }
  const early = [...scores.values()].filter(s => !watch.has(s.p.slug) && s.p.tvl_usd < snapshot.floor_usd && s.p.gecko_id === null && s.p.symbol === null && s.p.category !== 'CEX' && !/\s(?:[Vv]\d+(?:\.\d+)?|\d+\.\d+)$/.test(s.p.name));
  early.sort((a, b) => b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : 1));
  for (const score of early) { if (selected.size >= TARGET_ROWS) break; selected.set(score.p.slug, score); }
  if (selected.size < 150) throw new Error(`only ${selected.size} eligible rows; 150 required`);
  const ranked = [...selected.values()].sort((a, b) => b.value - a.value || b.size - a.size || (a.p.slug < b.p.slug ? -1 : 1));
  const rows: BoardRow[] = ranked.map((s, i) => {
    const farm = farmingPlan(s.p);
    return {
      slug: s.p.slug, name: s.p.name, rank: i + 1, implied_value_usd: s.value,
      category: s.p.category, chains: s.p.chains, tvl_usd: s.p.tvl_usd, change_7d: s.p.change_7d,
      listed_at: s.p.listed_at, age_days: s.age, watchlist: watch.has(s.p.slug),
      size_value_usd: Math.round(s.size), token_odds: round(s.odds, 6), value_low: s.low, value_high: s.high, curve_sigma: round(s.sigma, 6),
      effort_hours: farm.effort, estimated_fees_usd: farm.fees, budget_gross_usd: 0, budget_alloc_usd: 0,
      expected_airdrop_usd: 0, net_ev_usd: 0, ev_per_hour_usd: 0, assumed_active_wallets: clamp(Math.round(s.p.tvl_usd / 25_000), 5_000, 100_000),
      farm_steps: farm.plan.map(stepText), farm_plan: farm.plan,
    };
  });
  allocateBudget(rows);
  const summary = {
    as_of: snapshot.as_of, source: snapshot.source, snapshot_protocols: snapshot.protocols.length,
    watchlist_protocols: snapshot.watchlist.length, rows: rows.length, early_rows: rows.filter(r => !r.watchlist).length,
    tokened_peers: sizeModel.notes.peers, default_budget_usd: DEFAULT_BUDGET,
    gross_allocated_usd: round(rows.reduce((s, r) => s + r.budget_gross_usd, 0)),
    net_allocated_usd: round(rows.reduce((s, r) => s + r.budget_alloc_usd, 0)),
    estimated_fees_usd: round(rows.reduce((s, r) => s + r.estimated_fees_usd, 0)),
  };
  const model_notes = {
    valuation: 'implied value = round(category size-curve value x observed-token logistic odds), capped at $100 trillion; ranges use +/- one robust residual sigma',
    size_curve: sizeModel.notes, token_odds: oddsModel.notes,
    budget: '$5,000 is split pro-rata by implied value to cents; budget_alloc_usd is deployable capital after six estimated chain transactions plus 0.20% protocol/swap fees',
    farming_ev: 'Illustrative scenario only: 0.5% of implied value is shared among max(5,000, min(100,000, TVL/$25,000)) active wallets; sqrt(net allocation/$100) weights capture. net EV subtracts estimated fees; no reward is promised.',
    selection: 'All watchlist slugs, then unversioned non-CEX records below the floor with null mcap, CoinGecko id and symbol, ordered by TVL until 200 rows.',
  };
  return { rows, summary, model_notes };
}

function allocateBudget(rows: BoardRow[]) {
  const total = rows.reduce((s, r) => s + r.implied_value_usd, 0);
  let cumulative = 0, previousBoundary = 0;
  rows.forEach((row, i) => {
    cumulative += row.implied_value_usd;
    const boundary = i === rows.length - 1 ? DEFAULT_BUDGET : round(DEFAULT_BUDGET * cumulative / total);
    const gross = round(boundary - previousBoundary); previousBoundary = boundary;
    const net = round(Math.max(0, gross - row.estimated_fees_usd));
    const expected = round(row.implied_value_usd * 0.005 / row.assumed_active_wallets * Math.sqrt(net / 100));
    row.budget_gross_usd = gross; row.budget_alloc_usd = net; row.expected_airdrop_usd = expected;
    row.net_ev_usd = round(expected - row.estimated_fees_usd); row.ev_per_hour_usd = round(row.net_ev_usd / row.effort_hours);
  });
}

/** Return the first gate-shaped defect, or null when the board is safe to write. */
export function boardIssue(rows: BoardRow[], snapshot: Snapshot): string | null {
  if (rows.length < 150 || rows.length > 4_000) return `row count ${rows.length} is outside 150..4000`;
  const known = new Set(snapshot.protocols.map(p => p.slug)), seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!known.has(r.slug) || seen.has(r.slug)) return `invalid or duplicate slug at row ${i + 1}: ${r.slug}`; seen.add(r.slug);
    if (!r.name.trim() || r.rank !== i + 1) return `invalid name or rank at ${r.slug}`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) return `invalid implied value at ${r.slug}`;
    if (i && r.implied_value_usd > rows[i - 1]!.implied_value_usd) return `value rises at rank ${r.rank}`;
    if (r.value_low > r.implied_value_usd || r.value_high < r.implied_value_usd || r.token_odds < 0 || r.token_odds > 1) return `invalid range or odds at ${r.slug}`;
    if (![r.budget_alloc_usd, r.effort_hours, r.ev_per_hour_usd].every(Number.isFinite) || r.budget_alloc_usd < 0 || r.effort_hours <= 0) return `invalid economics at ${r.slug}`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `invalid farm-step count at ${r.slug}`;
    for (const step of r.farm_steps) if (step.trim().length < 20 || step.trim().length > 600 || !/Cost: \$\d/.test(step) || !/Time: /.test(step)) return `invalid farm step at ${r.slug}`;
  }
  const missing = snapshot.watchlist.filter(slug => !seen.has(slug));
  if (missing.length) return `missing watchlist slugs: ${missing.join(', ')}`;
  if (rows.length > 1 && rows.every(r => r.implied_value_usd === rows[0]!.implied_value_usd)) return 'all implied values are equal';
  return null;
}

export function dataScript(data: { rows: BoardRow[]; summary: unknown; model_notes: unknown }): string {
  return `window.TOKENRADAR_DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')};\n`;
}
