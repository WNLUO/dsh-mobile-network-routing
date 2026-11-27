// 户外复用主选路带通道候选，重排不能覆盖真实LAN地址槽。
// 常态重排才推进设备证据轮次，探活只读该候选的新鲜实测，过期后恢复冷探预算。
// 周期心跳与常态重排同拍不再对同一地址并发探活：心跳起探时登记，重排本拍跳过、沿用其实测。
import { sessionDeviceId } from '../session';
import { acceptsIpv6Candidates } from './pairApi';
import { probeRoundBudgetMs } from './viewmodels/channel-probe';
import { currentNetworkStress } from './network-stress';
import { probeRoundTripDetail, type ProbeOptions } from './net-probe';
import { recordRouteProbe, routeFactsGeneration } from './route-latency';
import { advanceRouteEvidenceRound, orderRouteCandidates, freshRouteLatencyOf } from './viewmodels/route-order';
import { candidateProbeBudgetMs } from './viewmodels/network-timebase';
import { isInternalDirectChannel } from './viewmodels/device-online';
import {
  MAX_RANK_PROBES, pickRankProbes, outdoorProbeOptions, outdoorRoutes,
  raceFirstReachable, shouldRankOutdoorRoutes, type OutdoorRoute,
} from './viewmodels/outdoor-routes';
import type { ConnectionChannel, MobileSession } from '../types';
import { urlDialBase } from './tcp-forward';

export interface OutdoorRoutingHost {
  session: MobileSession;
  connectionRoutes(): OutdoorRoute[];
  onSessionChanged?: (session: MobileSession) => void;
  outdoorRaceInFlight: Promise<void> | null;
  outdoorRankInFlight: Promise<void> | null;
  lastOutdoorRankAt: number;
  probeBudgetMs?: (url?: string) => number;
  suspendedAmong?: (entries: readonly OutdoorRoute[]) => string[];
}

const rankProbeCursors = new Map<string, { generation: number; cursor: number }>();

/**
 * 周期探测刚给「当前线路 / 隧道 / p2p」打过 health 的地址与时刻（按设备隔离）。
 *
 * 这两套探活各有自己的节流：周期心跳（`hooks/useDeviceProbe` 里的 `learnRouteLatency`）在给
 * `/status` 计时之外，还顺手给这几条地址各打一发健康检查取时基样本；户外常态重排
 * （`rankOutdoorRoutes`）又按自己的 20 秒节奏去探同一批候选。两者都是「真实往返」的合法来源，
 * 谁也不能删 —— 但同一拍里对同一地址并发打两发纯属重复。心跳这一轮起探时把地址记在这里，
 * 重排本拍挑中同一条就跳过，沿用那发心跳的实测（它已写进同一本选路账 `route-order`）。
 */
const recentLearnProbes = new Map<string, number>();
/** 心跳那一发从「起探」到落地通常百毫秒级，5 秒宽裕窗口足够覆盖同一拍。 */
const RANK_LEARN_DEDUP_MS = 5_000;

function learnProbeKey(url: string, scope: string): string {
  return `${scope}\u0000${trimBase(url)}`;
}

/** 周期探测即将对这条地址起探：记下时刻，供户外重排本拍去重。 */
export function noteRouteLearnProbe(url: string, scope = '', at = performance.now()): void {
  if (!trimBase(url)) return;
  recentLearnProbes.set(learnProbeKey(url, scope), at);
}

/** 这条地址是否刚被周期探测量过（同一拍内）：是则重排不再重复发 health。 */
function justLearnedRouteProbe(url: string, scope: string, now: number): boolean {
  const key = learnProbeKey(url, scope);
  const at = recentLearnProbes.get(key);
  if (at === undefined) return false;
  // 时钟回拨也当刚探过：宁可少一发，也不并发重复。
  if (now - at > RANK_LEARN_DEDUP_MS) {
    recentLearnProbes.delete(key);
    return false;
  }
  return true;
}

function suspendedOf(host: OutdoorRoutingHost, routes: readonly OutdoorRoute[]): string[] {
  return host.suspendedAmong?.(routes) ?? [];
}

function trimBase(url: unknown): string {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

function probeOptions(host: OutdoorRoutingHost, route: OutdoorRoute, scope: string): ProbeOptions & { timeoutMs: number } {
  // 户外按各候选自己的实测时基给预算（缺则 4s 冷探），不拿整台设备一个预算给整组。
  const budget = candidateProbeBudgetMs(freshRouteLatencyOf(route.url, scope));
  return {
    ...outdoorProbeOptions(route.channel, budget),
    channel: route.channel,
    instanceId: host.session.instanceId,
  };
}

/** 出门各打一发抢首个有效应答，单发不能冲掉已有多发丢包结论。 */
export async function raceOutdoorRoutes(host: OutdoorRoutingHost): Promise<void> {
  if (host.outdoorRaceInFlight) return host.outdoorRaceInFlight;
  const routes = outdoorRoutes(host.session, { ipv6Allowed: acceptsIpv6Candidates(), candidates: host.connectionRoutes() });
  if (routes.length === 0) return;
  const scope = sessionDeviceId(host.session);
  const generation = routeFactsGeneration(scope);
  const task = (async () => {
    try {
      const current = trimBase(host.session.baseUrl);
      const cooling = new Set(suspendedOf(host, routes));
      const probing = pickRankProbes(routes.filter((route) => trimBase(route.url) !== current
        && !cooling.has(trimBase(route.url))), '', MAX_RANK_PROBES);
      await raceFirstReachable(probing, async (route) => {
        const options = probeOptions(host, route, scope);
        const detail = await probeRoundTripDetail(route.url, {
          ...options, attempts: 1, timeoutMs: Math.min(10_000, probeRoundBudgetMs(options)),
        });
        if (sessionDeviceId(host.session) !== scope || routeFactsGeneration(scope) !== generation) return null;
        recordRouteProbe(route.url, { ...detail, attempts: 0 }, scope);
        return detail.minMs;
      });
      if (sessionDeviceId(host.session) === scope && routeFactsGeneration(scope) === generation) adoptLeader(host, routes, scope);
    } catch {
      // 旁路无结果不记业务失败，下一轮仍可重探。
    }
  })();
  host.outdoorRaceInFlight = task;
  try { await task; }
  finally { if (host.outdoorRaceInFlight === task) host.outdoorRaceInFlight = null; }
}

/** 当前候选必测，其余轮转补到四条；整轮并发，不串行累加候选预算。 */
export async function rankOutdoorRoutes(host: OutdoorRoutingHost, online: boolean | undefined): Promise<void> {
  if (host.outdoorRankInFlight) return host.outdoorRankInFlight;
  const onInternalLan = isInternalDirectChannel(host.session.connectionChannel, host.session.baseUrl);
  const routes = outdoorRoutes(host.session, { ipv6Allowed: acceptsIpv6Candidates(), includeInternalDirect: onInternalLan, candidates: host.connectionRoutes() });
  const now = performance.now();
  if (!shouldRankOutdoorRoutes({
    routes: routes.length, onInternalLan, online, stress: currentNetworkStress(), now, lastAt: host.lastOutdoorRankAt,
  })) return;
  const scope = sessionDeviceId(host.session);
  const generation = routeFactsGeneration(scope);
  const previous = rankProbeCursors.get(scope);
  const cursor = previous?.generation === generation ? previous.cursor + Math.max(1, MAX_RANK_PROBES - 1) : 0;
  rankProbeCursors.set(scope, { generation, cursor });
  const picked = pickRankProbes(routes, host.session.baseUrl, MAX_RANK_PROBES, cursor);
  if (picked.length === 0) return;
  // 周期心跳这一拍刚对当前线路 / 隧道 / p2p 起探的地址，不再并发重复打一发：沿用它的实测。
  const toMeasure = picked.filter((route) => !justLearnedRouteProbe(route.url, scope, now));
  host.lastOutdoorRankAt = now;
  advanceRouteEvidenceRound(routes.length, MAX_RANK_PROBES, scope);
  const task = (async () => {
    try {
      const measured = await Promise.all(toMeasure.map(async (route) => ({
        route, detail: await probeRoundTripDetail(route.url, probeOptions(host, route, scope)),
      })));
      if (sessionDeviceId(host.session) !== scope || routeFactsGeneration(scope) !== generation) return;
      for (const { route, detail } of measured) recordRouteProbe(route.url, detail, scope);
      adoptLeader(host, routes, scope);
    } catch {
      // 没有测量事实就保留旧账，不让探活改写业务失败。
    }
  })();
  host.outdoorRankInFlight = task;
  try { await task; }
  finally { if (host.outdoorRankInFlight === task) host.outdoorRankInFlight = null; }
}

function adoptLeader(host: OutdoorRoutingHost, routes: OutdoorRoute[], scope: string): void {
  const head = orderRouteCandidates(routes, host.session.baseUrl, suspendedOf(host, routes), scope)[0];
  if (head) adoptOutdoorRoute(host, head.url, head.channel);
}

/** 只准备地址槽；业务成功与实际使用的通道仍由传输内核发布。 */
export function adoptOutdoorRoute(host: OutdoorRoutingHost, url: string, channel: ConnectionChannel): boolean {
  const target = trimBase(url);
  if (!target) return false;
  if (channel === 'ipv6') {
    const changed = trimBase(host.session.ipv6BaseUrl) !== target;
    host.session.ipv6BaseUrl = target;
    if (changed) host.onSessionChanged?.(host.session);
    return true;
  }
  if (channel === 'lan') {
    // 手填直连已有独立槽；回环/TCP/隧道绝不能因重排覆盖真正LAN地址。
    if (target === urlDialBase(host.session.lanManualBaseUrl)
      || /^https?:\/\/(?:127(?:\.\d+){3}|localhost|\[::1\])(?::|\/|$)/i.test(target)
      || [host.session.tcpBaseUrl, host.session.tunnelBaseUrl, host.session.p2pBaseUrl,
        host.session.tcpTarget ? `http://${host.session.tcpTarget}` : ''].map(trimBase).includes(target)) return false;
    if (target !== urlDialBase(host.session.lanBaseUrl)) return false;
    return true;
  }
  return false;
}
