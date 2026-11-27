// 显示的毫秒数只认「真实往返」：心跳这一发要过鉴权、电脑必须回话，才记一次。
/**
 * 侧栏那格「通道 · Nms」与浮窗曲线喂数。
 *
 * **量的是心跳那一发**（`/api/mobile/v1/status`）：它带身份、走当前通道、电脑必须真回话。
 * 以前这里打的是未鉴权的 `/health`，那条能证明「这条网络 / 这台中转是活的」，证明不了
 * 「这台电脑认你这台手机」—— 设备被解绑、凭据过期时它照样 200，界面上就出现一个「延迟正常
 * 却用不了」的数；别人自建的中转更明显，中转本身回话就算通，电脑在不在后面它不管。
 *
 * 只保留一种数字，是因为两种数字摆在一起没人分得清哪个能代表「现在能不能用」。
 * 选路排序要的「这条链路快不快」是另一件事，走 `hooks/useDeviceProbe` 里的
 * `learnRouteLatency`，不往这本账里记。
 *
 * **走势账的键用「设备记录 id」，不是会话实例号**：手机跟随宿主换过身份号之后
 * `session.instanceId` 变了，但设备表那条记录的 id 不变，界面一律按设备记录 id 读账。
 */
import type { MobileApi } from '../api';
import { sessionDeviceId } from '../session';
import { clearLatencyHistory, recordLatencySample } from './viewmodels/latency-history';
import { resetRouteFacts } from './route-latency';

/** 两次主动测量之间的最小间隔：心跳与密集采样会撞在同一刻，没必要各打一发。 */
const MIN_MEASURE_INTERVAL_MS = 1_000;

const lastMeasuredAt = new Map<string, number>();
const inFlight = new Map<string, Promise<number | null>>();

/** 把一次**已经完成**的真实往返记进走势账与会话。心跳自己量完、密集采样量完都走这里。 */
export function recordDeviceRoundTrip(api: MobileApi, deviceId: string, ms: number): void {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
  const key = deviceId || sessionDeviceId(api.session);
  api.session.connectionLatencyMs = ms;
  recordLatencySample(key, ms, { channel: api.connectionChannel() });
}

/**
 * 主动量一次真实往返；电脑没回话、凭据已被解绑就回 `null`（界面上就是没有数字）。
 *
 * `force` 只绕开最小间隔、不跳过在飞合并：同一条设备同一刻只发一发。
 */
export async function measureDeviceRoundTrip(
  api: MobileApi,
  deviceId: string,
  opts: { force?: boolean } = {},
): Promise<number | null> {
  const key = deviceId || sessionDeviceId(api.session);
  // 凭据已作废的设备不再探：它这一发必然被拒，记下来也只会是一个骗人的毫秒数。
  if (api.session.credentialRevokedAt) return null;
  const pending = inFlight.get(key);
  if (pending) return pending;
  if (!opts.force && performance.now() - (lastMeasuredAt.get(key) ?? 0) < MIN_MEASURE_INTERVAL_MS) return null;
  const task = (async (): Promise<number | null> => {
    const started = performance.now();
    try {
      await api.status();
    } catch {
      return null;
    }
    const ms = performance.now() - started;
    lastMeasuredAt.set(key, performance.now());
    recordDeviceRoundTrip(api, key, ms);
    return ms;
  })();
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}

/** 删除或重新配对同时作废在飞结果，避免旧设备的测量复活。 */
export function forgetChannelLatency(deviceId: string): void {
  lastMeasuredAt.delete(deviceId);
  inFlight.delete(deviceId);
  resetRouteFacts(deviceId);
  clearLatencyHistory(deviceId);
}
