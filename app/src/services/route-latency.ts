// 探活按远端设备隔离节流与代次，旧网络的迟到结果不回灌新账。
import {
  forgetRouteFacts, noteRouteForeign, noteRouteLatency, noteRouteVerified,
} from './viewmodels/route-order';
import { probeRoundTripDetail, type ProbeOptions, type RoundTripDetail } from './net-probe';
import type { ConnectionChannel } from '../types';

const LEARN_GAP_MS = 15_000;
const generations = new Map<string, number>();
const learners = new Map<string, Map<string, { at: number; pending?: object }>>();

export type TimebaseSink = (measuredMs: number) => void;
let legacySink: TimebaseSink | null = null;

/** 无设备上下文的旧调用保留收件人；App 生产调用显式传设备 scope 与收件人。 */
export function setTimebaseSink(sink: TimebaseSink | null): void {
  legacySink = typeof sink === 'function' ? sink : null;
}

export interface LearnOptions extends ProbeOptions {
  scope?: string;
  channel?: ConnectionChannel;
  onMeasured?: (measuredMs: number, channel?: ConnectionChannel) => void;
}

function norm(url: string | undefined): string {
  return String(url || '').trim().replace(/\/+$/, '');
}

/** 旁路开始时捕获；换网、改地址或删除设备后，旧结果不能写回。 */
export function routeFactsGeneration(scope: string): number {
  return generations.get(scope) ?? 0;
}

/** 同发身份结果与测量只写入发起它的设备，不把探活成功当业务成功。 */
export function recordRouteProbe(url: string, detail: RoundTripDetail, scope: string): void {
  if (detail.foreign) {
    noteRouteForeign(url, scope);
    return;
  }
  if (detail.verified) noteRouteVerified(url, scope);
  if (detail.minMs !== null) {
    noteRouteLatency(url, detail.minMs, { ok: detail.ok, attempts: detail.attempts }, scope);
  }
}

/** 心跳顺带量一轮，节流只防重复，不靠旧值重复喂时基。 */
export function learnRouteLatency(url: string, options: LearnOptions = {}): void {
  const key = norm(url);
  if (!key) return;
  const scope = options.scope ?? '';
  const generation = routeFactsGeneration(scope);
  let rows = learners.get(scope);
  if (!rows) { rows = new Map(); learners.set(scope, rows); }
  const previous = rows.get(key);
  const now = performance.now();
  const elapsed = previous ? now - previous.at : LEARN_GAP_MS;
  if (previous?.pending || (elapsed >= 0 && elapsed < LEARN_GAP_MS)) return;
  const pending = {};
  rows.set(key, { at: now, pending });
  void probeRoundTripDetail(key, options)
    .then((detail) => {
      if (routeFactsGeneration(scope) !== generation) return;
      recordRouteProbe(key, detail, scope);
      if (detail.minMs !== null && !detail.foreign) (options.onMeasured ?? legacySink)?.(detail.minMs, options.channel);
    })
    .catch(() => { /* 这一轮没有测量事实，不记业务失败。 */ })
    .finally(() => {
      const current = learners.get(scope)?.get(key);
      if (current?.pending === pending) delete current.pending;
    });
}

/** 只作废目标设备的事实与旁路代次，其他设备原样保留。 */
export function resetRouteFacts(scope = ''): void {
  generations.set(scope, routeFactsGeneration(scope) + 1);
  learners.delete(scope);
  forgetRouteFacts(scope);
}
