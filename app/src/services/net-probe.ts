/**
 * 通道往返时延的实测（services/net-probe）。
 *
 * 侧栏那行「局域网 · 12ms」与网络页「检测」的毫秒数都来自这里，量的是**一次往返**：从请求
 * 头发完到响应首字节回来，取几发里的最小值。
 *
 * 三个决定，都是为了「三条通道能直接比」：
 *
 *  1. **握手不进窗口**：取的是「请求发完 → 响应首字节」，不是「发起 → 收到」。后者把 DNS /
 *     TCP / TLS 握手一起算进去，同一个中转（https）就永远比局域网（http）凭空慢一截，而 App
 *     平时走的是 keep-alive 长连接，那几次握手并不真的发生。
 *  2. **走原生**：RN 的 fetch 读不到「连接有没有被复用」，也不归我们管连接池；复用上的老连接
 *     量出来其实是「服务器处理时间」而不是链路时延（本机实测局域网几百微秒就回来了）。原生
 *     侧能精确拿到上面那两个时间点。
 *  3. **连打几发取最小**：手机 WiFi 网卡空闲时会进省电，单个包常被唤醒那一下拖慢几十毫秒；
 *     最小值才是链路本身的量，取中位数会把这几发的抖动留在数上。
 *
 * 第 3 条把丢包藏了起来：三发掉一发，最小值照样漂亮。所以 `probeRoundTripDetail` 除了最小值
 * 还报「几发成了几发」（原生那两格 `succeeded` / `attempted`），自动档据此按有效代价排序；
 * 缺同发身份样本的旧原生包如实答未验证（`attempts: 0`），不沿用聚合毫秒数。
 *
 * 原生模块缺失时退回 fetch 逐发测量：数字不如上面准，但不会
 * 让整个探测流程报错。判据只看模块在不在，不看平台。
 *
 * **预算由调用方给，这里不留样本**（2026-11-09 定）：早先这里存着一本模块级的往返样本，
 * 只用来算「下一发探活该等多久」。它跟内核里那本**每台设备一份**的往返样本记的是同一个事实，
 * 却是全局一格 —— 同时连着两台电脑时，慢那台的样本会把快那台的探活预算一起抬高，而一台设备
 * 的慢与另一台毫无关系。现在预算一律由调用方向**这台设备的内核**要（`probeBudgetMs`），
 * 这里的默认值只是「没设备上下文时」的保底，等于改造前那个 2 秒。
 *
 * 于是「这一发量到什么」也只由调用方处置：本模块只管量，学不学是调用处的决定（不存在
 * 「传没传超时」这种隐式的学/不学判据）。隧道那类量的是建连耗时、不是往返，调用处据此
 * 把它喂进隧道基线而不是往返样本。
 */

// 同次健康响应的身份与首字节往返绑定，未验证结果不进入实测账。
import { NativeModules } from 'react-native';

import { requestWithTimeout } from './http';
import { probeHealthUrl } from './viewmodels/channel-probe';
import { budgetMs } from './viewmodels/network-timebase';

/** 每发测几次。三次足够让最小值落在线路本身上，又不至于让一轮探测拖长。 */
export const NET_PROBE_ATTEMPTS = 3;

/**
 * 保底探活预算（毫秒）：**一条实测样本都没有**时该等多久。
 *
 * 它就是时基的保底值 × 探活倍数，也就是改造前那个写死的 2 秒 —— 冷启动第一拍、刚换网的前
 * 几发、以及调用方手上没有设备上下文时（配对流程那几发），行为与改造前一致。
 *
 * 它**不是**运行时预算。有设备上下文时调用方递 `timeoutMs`，向那台设备的内核要
 * （`budgetMs('probe', …)`），自适应从那里接管。
 */
export const NET_PROBE_TIMEOUT_MS = budgetMs('probe');

/**
 * 原生模块的契约（两侧同名同形状，见 NetProbeModule.kt / DSHNetProbe.swift）。
 *
 * `succeeded` / `attempted` 是 2026-11 加的两格：几发里成了几发。没有它们的话「三发掉一发」
 * 在最小值上看不出来 —— 5ms 但掉一半包的通道照样赢过 8ms 稳稳的通道。
 */
export interface ProbeIdentitySample {
  ms: number;
  service: 'dsh-mobile-plugin' | 'dsh-mobile-relay';
  instanceId?: string;
}

interface NetProbeNativeModule {
  probe(urls: string[], attempts: number, timeoutMs: number): Promise<Array<{
    url: string;
    minMs?: number | null;
    succeeded?: number;
    attempted?: number;
    samples?: ProbeIdentitySample[];
  }>>;
}

export interface ProbeOptions {
  attempts?: number;
  timeoutMs?: number;
  /** 中转只验证入口服务；直连验证目标宿主实例。 */
  channel?: string;
  instanceId?: string;
}

function nativeProbe(): NetProbeNativeModule | undefined {
  const module = (NativeModules as Record<string, NetProbeNativeModule | undefined>).DSHNetProbe;
  return typeof module?.probe === 'function' ? module : undefined;
}

/** 这一批样本里能用的最小非负值；一个都不成立给 null。 */
export function minSample(samples: Array<number | null | undefined>): number | null {
  let best: number | null = null;
  for (const sample of samples) {
    if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0) continue;
    if (best === null || sample < best) best = sample;
  }
  return best;
}

/**
 * 一次往返测量的完整结果：最小值 + 几发成了几发。
 *
 * `attempts === 0` 表示没有可验证的测量能力：旧包只回聚合数，无法证明身份和往返出自同次
 * 响应。此时不产生毫秒数，不记失败或丢包；已验证能力下的真实尝试才有成功/总发数。
 */
export interface RoundTripDetail {
  /** 几发里最小的那一发（毫秒）；一发都没量出来给 null。 */
  minMs: number | null;
  /** 成功的发数。`attempts === 0` 时这个数没有意义。 */
  ok: number;
  /** 一共打了几发。`0` = 没有丢包结论。 */
  attempts: number;
  /** 有明确同服务、异实例应答；超时、门户与旧包不属于 foreign。 */
  foreign?: boolean;
  /** 只有宿主同实例匹配才能解除旧的身份排除。 */
  verified?: boolean;
}

/** 原生报回来的计数：只认非负有限数，缺失 / 老包 / NaN 一律当「不知道」。 */
function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/** 地址不成立或整条路出错时的答案：什么都没量到，也没有丢包结论。 */
function noDetail(): RoundTripDetail {
  return { minMs: null, ok: 0, attempts: 0 };
}

/**
 * 测一条**地址**并回报「几发成了几发」。判据与量法都同 `probeRoundTrip`，只是多带一份
 * 成功发数给自动档排序用（`viewmodels/route-order` 按「延迟 × 平均发数/成功」排代价）。
 */
export async function probeRoundTripDetail(
  baseUrl: string,
  options: ProbeOptions = {},
): Promise<RoundTripDetail> {
  if (!String(baseUrl || '').trim()) return noDetail();
  const url = probeHealthUrl(baseUrl);
  const attempts = typeof options.attempts === 'number' && Number.isFinite(options.attempts)
    ? Math.max(1, Math.min(5, Math.floor(options.attempts))) : NET_PROBE_ATTEMPTS;
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
    ? Math.max(200, Math.min(10_000, options.timeoutMs)) : NET_PROBE_TIMEOUT_MS;
  const native = nativeProbe();
  if (native) {
    try {
      const result = await native.probe([url], attempts, timeoutMs);
      const entry = Array.isArray(result) ? result.find((item) => item.url === url) : undefined;
      // 缺 samples 的旧包没有同发身份事实，不能把旧聚合数当成已验证。
      if (!entry || !Array.isArray(entry.samples)) return noDetail();
      const reported = countOf(entry.attempted);
      if (reported === null || reported <= 0) return noDetail();
      // 旧包只报 attempted+samples、缺 succeeded：样本数不等于成功数，不能把它当丢包去罚重。
      // 缺 succeeded 时按「实际拿到的样本数」计，避免凭空造出丢包惩罚。
      const denominator = entry.succeeded !== undefined ? reported : entry.samples.length;
      return detailOf(entry.samples, denominator, options);
    } catch {
      return noDetail();
    }
  }
  const samples: ProbeIdentitySample[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const sample = await fetchOnce(url, timeoutMs);
    if (sample === undefined) return noDetail();
    if (sample) samples.push(sample);
  }
  return detailOf(samples, attempts, options);
}

/** 身份与往返来自同次尝试，筛完目标实例后再取最小值。 */
function detailOf(raw: readonly ProbeIdentitySample[], attempts: number, options: ProbeOptions): RoundTripDetail {
  const expected = options.instanceId?.trim() || '';
  const relay = options.channel === 'relay';
  const samples = raw.filter((sample) => sample && minSample([sample.ms]) !== null
    && (sample.service === 'dsh-mobile-relay'
      || (sample.service === 'dsh-mobile-plugin' && typeof sample.instanceId === 'string' && sample.instanceId.trim() !== '')));
  const matching = samples.filter((sample) => relay
    ? sample.service === 'dsh-mobile-relay'
    : options.channel === undefined && !expected
      ? true
      : sample.service === 'dsh-mobile-plugin' && expected !== '' && sample.instanceId === expected);
  const usable = matching.slice(0, attempts);
  return {
    minMs: minSample(usable.map((sample) => sample.ms)),
    ok: usable.length,
    attempts,
    verified: !relay && expected !== '' && usable.length > 0,
    foreign: !relay && expected !== '' && usable.length === 0
      && samples.some((sample) => sample.service === 'dsh-mobile-plugin' && sample.instanceId !== expected),
  };
}

/**
 * 测一条**地址**（baseUrl，不带路径）的往返时延，单位毫秒；不通给 null。
 *
 * 打的那条接口是三条通道都在鉴权之前回、且内容只有几十字节的 `/api/mobile/v1/health`：
 * 探活不该带着设备凭据去问一条还没决定要走哪的通道，内容够小才能让「传输」成为耗时的
 * 唯一成分。同一台机器上「量的是什么」在局域网 / IPv6 / 中转之间完全一致，数字才可比。
 *
 * 原生每发返回绑定身份的首字节样本，JS筛过目标实例后再取最小；缺位时的fetch退路核验同发
 * 健康正文，拒绝跟跳或无法证明原URL的结果。
 */
export async function probeRoundTrip(
  baseUrl: string,
  options?: ProbeOptions,
): Promise<number | null> {
  const detail = await probeRoundTripDetail(baseUrl, options);
  return detail.minMs;
}

/** 退路同样拒绝重定向；运行时不能证明原 URL 时如实回未验证。 */
async function fetchOnce(url: string, timeoutMs: number): Promise<ProbeIdentitySample | null | undefined> {
  const startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await requestWithTimeout(url, { redirect: 'manual' }, timeoutMs);
    const ms = performance.now() - startedAt;
    if (response.redirected === undefined || !response.url) return undefined;
    if (!response.ok || response.redirected !== false || response.url !== url) return null;
    const remaining = timeoutMs - (performance.now() - startedAt);
    if (remaining <= 0) return null;
    const body = await Promise.race([
      response.json(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          void response.body?.cancel().catch(() => {});
          resolve(null);
        }, remaining);
      }),
    ]);
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.ok !== true) return null;
    if (body.service === 'dsh-mobile-relay') return { ms, service: body.service };
    if (body.service !== 'dsh-mobile-plugin' || typeof body.instanceId !== 'string' || !body.instanceId.trim()) return null;
    return { ms, service: body.service, instanceId: body.instanceId.trim() };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
