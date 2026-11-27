/** 每设备的选路证据：预算只读新鲜实测，最近展示值在证据过期后仍保留。 */

/** 这里只重排已有地址，通道类型不决定谁更快。 */
export interface RouteCandidate {
  url: string;
  channel: string;
}

/** 同一次测量的成功发数与总发数；缺失表示没有新的丢包结论。 */
export interface RouteAttempts {
  ok: number;
  attempts: number;
}

const LOSS_PENALTY_MAX = 4;
const FAILURE_PENALTY_STEP = 1.5;
const FAILURE_PENALTY_MAX = 4;
const SAMPLE_WINDOW = 5;
const MIN_NOISE_SAMPLES = 2;
const ROUTE_SWITCH_SHARE = 1 / 3;
const SWITCH_GAIN_FLOOR_MS = 10;
const SETTLE_ROUNDS = 4;

interface RouteFacts {
  latency: Map<string, number>;
  samples: Map<string, number[]>;
  lossPenalty: Map<string, number>;
  failurePenalty: Map<string, number>;
  foreign: Set<string>;
  evidenceAtRound: Map<string, number>;
  evidenceRound: number;
  staleRounds: number;
  lastSwitch: { from: string; to: string; round: number } | null;
}

/** scope 由装配方传设备标识；纯内核不读取会话。空 scope 保留独立的默认账。 */
const factsByScope = new Map<string, RouteFacts>();

function factsOf(scope: string): RouteFacts {
  let facts = factsByScope.get(scope);
  if (!facts) {
    facts = {
      latency: new Map(), samples: new Map(), lossPenalty: new Map(), failurePenalty: new Map(),
      foreign: new Set(), evidenceAtRound: new Map(), evidenceRound: 0, staleRounds: 2, lastSwitch: null,
    };
    factsByScope.set(scope, facts);
  }
  return facts;
}

function norm(url: string | undefined): string {
  return String(url || '').trim().replace(/\/+$/, '');
}

function penaltyOf(attempts?: RouteAttempts | null): number | null {
  if (!attempts) return null;
  const total = Number(attempts.attempts);
  const ok = Number(attempts.ok);
  if (!Number.isFinite(total) || total <= 0) return null;
  if (!Number.isFinite(ok) || ok <= 0) return LOSS_PENALTY_MAX;
  return Math.max(1, Math.min(LOSS_PENALTY_MAX, total / ok));
}

/**
 * 仅在一次真实常态重排开始时调用一次。候选轮转两次仍没补到数，旧结论才降级。
 * 心跳、密采、请求与排序都不推进轮次，也不读取时钟。
 */
export function advanceRouteEvidenceRound(candidateCount: number, probeLimit: number, scope = ''): void {
  const facts = factsOf(scope);
  const count = Number.isFinite(candidateCount) ? Math.max(1, Math.ceil(candidateCount)) : 1;
  const limit = Number.isFinite(probeLimit) ? Math.max(1, Math.floor(probeLimit)) : 1;
  facts.staleRounds = 2 * Math.ceil(count / limit);
  facts.evidenceRound += 1;
  for (const [key, at] of facts.evidenceAtRound) {
    if (facts.evidenceRound - at <= facts.staleRounds) continue;
    facts.evidenceAtRound.delete(key);
    facts.samples.delete(key);
  }
  if (facts.lastSwitch && facts.evidenceRound - facts.lastSwitch.round > SETTLE_ROUNDS) facts.lastSwitch = null;
}

function isFresh(facts: RouteFacts, key: string): boolean {
  const at = facts.evidenceAtRound.get(key);
  return at !== undefined && facts.evidenceRound - at <= facts.staleRounds;
}

/**
 * 探活只记录合法实测：null 不改样本、惩罚或新鲜度；缺 attempts 保留原丢包结论。
 * 已过期的样本窗口重新积累，真实业务失败只由 noteRouteProven 清除。
 */
export function noteRouteLatency(
  url: string | undefined,
  ms: number | null,
  attempts?: RouteAttempts | null,
  scope = '',
): void {
  const key = norm(url);
  if (!key || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
  const facts = factsOf(scope);
  const window = facts.samples.get(key) ?? [];
  window.push(ms);
  facts.samples.set(key, window.slice(-SAMPLE_WINDOW));
  facts.latency.set(key, ms);
  facts.evidenceAtRound.set(key, facts.evidenceRound);
  const penalty = penaltyOf(attempts);
  if (penalty !== null) facts.lossPenalty.set(key, penalty);
}

/** 真实业务失败只提高代价，不造延迟、不清样本、不拨动证据轮次。 */
export function noteRouteFailure(url: string | undefined, scope = ''): void {
  const key = norm(url);
  if (!key) return;
  const facts = factsOf(scope);
  const prev = facts.failurePenalty.get(key) ?? 1;
  facts.failurePenalty.set(key, Math.min(FAILURE_PENALTY_MAX, prev * FAILURE_PENALTY_STEP));
}

/** 真实业务成功清业务失败与身份排除；测量丢包、样本和新鲜度均保留。 */
export function noteRouteProven(url: string | undefined, scope = ''): void {
  const key = norm(url);
  if (!key) return;
  const facts = factsByScope.get(scope);
  facts?.failurePenalty.delete(key);
  facts?.foreign.delete(key);
}

/**
 * 同发 health 的 service 与预期 instanceId 匹配后，仅解除身份排除。
 * 这是旁机与门户识别，调用方不应把自报身份当作主动 MITM 防护。
 */
export function noteRouteVerified(url: string | undefined, scope = ''): void {
  factsByScope.get(scope)?.foreign.delete(norm(url));
}

/** 仅在已验证应答属于另一实例时记入；门户与旧包未验证不在这里下结论。 */
export function noteRouteForeign(url: string | undefined, scope = ''): void {
  const key = norm(url);
  if (key) factsOf(scope).foreign.add(key);
}

export function isRouteForeign(url: string | undefined, scope = ''): boolean {
  return factsByScope.get(scope)?.foreign.has(norm(url)) ?? false;
}

/** 界面读最近一次实测，排序另外读取样本中位数。 */
export function routeLatencyOf(url: string | undefined, scope = ''): number | null {
  return factsByScope.get(scope)?.latency.get(norm(url)) ?? null;
}

/** 预算只认尚未过期的实测；展示保留的旧毫秒数不能锁住下一轮冷探。 */
export function freshRouteLatencyOf(url: string | undefined, scope = ''): number | null {
  const facts = factsByScope.get(scope);
  const key = norm(url);
  return facts && isFresh(facts, key) ? facts.latency.get(key) ?? null : null;
}

function penaltyFor(facts: RouteFacts, key: string): number {
  return (facts.lossPenalty.get(key) ?? 1) * (facts.failurePenalty.get(key) ?? 1);
}

export function routeCostOf(url: string | undefined, scope = ''): number | null {
  const facts = factsByScope.get(scope);
  const key = norm(url);
  const ms = facts?.latency.get(key);
  return facts && ms !== undefined ? ms * penaltyFor(facts, key) : null;
}

/** 换网或改地址只作废这台设备的整份证据。 */
export function forgetRouteFacts(scope = ''): void {
  factsByScope.delete(scope);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function settledCostOf(facts: RouteFacts, key: string): number | undefined {
  const window = facts.samples.get(key);
  const ms = window?.length ? median(window) : facts.latency.get(key);
  return ms === undefined ? undefined : ms * penaltyFor(facts, key);
}

/** 四格以上去掉两端各一格，单个唤醒离群值不再把换路门槛顶高。 */
function noiseCostOf(facts: RouteFacts, key: string): number {
  const sorted = [...(facts.samples.get(key) ?? [])].sort((a, b) => a - b);
  if (sorted.length < MIN_NOISE_SAMPLES) return 0;
  const stable = sorted.length >= 4 ? sorted.slice(1, -1) : sorted;
  return (stable[stable.length - 1] - stable[0]) / 2 * penaltyFor(facts, key);
}

/**
 * 按稳定代价排序，退避地址放后、foreign 排除；不添加任何候选。
 * 有当前线路时，挑战者至少两格新鲜样本才能换人；单样本仍可供首次选路使用。
 * 当前线路证据过期但最近代价仍在时，只快一点点的新鲜挑战者同样要被门槛挡住，别把在用的线路顶掉。
 */
export function orderRouteCandidates<T extends RouteCandidate>(
  routes: T[],
  currentUrl = '',
  suspended: readonly string[] = [],
  scope = '',
): T[] {
  const facts = factsOf(scope);
  const current = norm(currentUrl);
  const foreignFree = routes.filter((route) => !facts.foreign.has(norm(route.url)));
  const cooling = new Set((suspended || []).map(norm).filter(Boolean));
  const allCooling = foreignFree.length > 0 && foreignFree.every((route) => cooling.has(norm(route.url)));
  const cool = allCooling ? new Set<string>() : cooling;
  const warm = foreignFree.filter((route) => !cool.has(norm(route.url)));
  const cold = foreignFree.filter((route) => cool.has(norm(route.url)));
  const known = warm.filter((route) => isFresh(facts, norm(route.url)))
    .sort((a, b) => (settledCostOf(facts, norm(a.url)) as number) - (settledCostOf(facts, norm(b.url)) as number));
  const unknown = warm.filter((route) => !isFresh(facts, norm(route.url)));
  const ordered = [...known, ...unknown, ...cold];
  const at = ordered.findIndex((route) => norm(route.url) === current);
  if (at <= 0 || cool.has(current)) return ordered;
  const currentCost = settledCostOf(facts, current);
  if (currentCost === undefined) return ordered;

  // 跳过单样本排头继续找充分证据，不能让它遮挡后面稳定更快的线路。
  const challenger = known.find((route) => norm(route.url) !== current
    && (facts.samples.get(norm(route.url))?.length ?? 0) >= MIN_NOISE_SAMPLES);
  const headUrl = challenger ? norm(challenger.url) : '';
  const headCost = challenger ? settledCostOf(facts, headUrl) : undefined;
  const gain = headCost !== undefined ? currentCost - headCost : 0;
  const noise = noiseCostOf(facts, current) + noiseCostOf(facts, headUrl);
  // 10ms 只挡两边都干净时的无意义切换；丢包和真实失败仍由相对收益决定。
  const clean = penaltyFor(facts, current) === 1 && penaltyFor(facts, headUrl) === 1;
  const required = Math.max(noise, currentCost * ROUTE_SWITCH_SHARE, clean ? SWITCH_GAIN_FLOOR_MS : 0);

  // 当前线路证据已过期、但最近代价仍可用时，挑战者要顶替仍需过门槛：
  // 只比旧代价快一点点（未达噪声带、1/3 与 10ms 地板）的新鲜样本不能把在用的线路顶掉。
  if (!isFresh(facts, current)) {
    if (challenger && gain > 0 && gain <= required) {
      const [item] = ordered.splice(at, 1);
      ordered.unshift(item);
    }
    return ordered;
  }

  const bouncingBack = facts.lastSwitch?.to === current && facts.lastSwitch.from === headUrl;
  const worthwhile = headCost !== undefined && gain > required;
  const settled = !bouncingBack || gain > required * 2;
  if (challenger && settled && worthwhile) {
    facts.lastSwitch = { from: current, to: headUrl, round: facts.evidenceRound };
    const headAt = ordered.indexOf(challenger);
    ordered.splice(headAt, 1);
    ordered.unshift(challenger);
    return ordered;
  }
  const [item] = ordered.splice(at, 1);
  ordered.unshift(item);
  return ordered;
}
