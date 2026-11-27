/**
 * 宿主心跳声明或已收心跳启动静默检测，覆盖第一帧尚未到达的连接。
 * 两条长连接（会话流、设备级信号流）「还是活着吗」的判据。
 *
 * 真机现象：网络差的时候，对话里的回复突然不再往下走，要干等十几秒才蹦出一段，而且之后
 * 这条会话再没有实时。根因不是「流断了」——断了的流会报错、会被重连；真正吃掉它的是
 * **正常收尾**：中转隧道掉了、中转重启、宿主插件自己结束响应，手机这边收到的是一次看起来
 * 完全正常的 HTTP 结束。旧实现（已删掉的 `react-native-sse`）在 readyState 走到 DONE 时
 * 既不派发 error 也不派发 close，于是 `streamConnected` 永远为真：不进重连退避、兜底轮询
 * 还停在 15s。现在的原生传输也会在 socket 正常收尾时走到同一处，判据照旧。
 *
 * 所以判活不能靠等错误，得自己数：插件每 15s 发一帧 `session/heartbeat`（设备级流是
 * `device/heartbeat`，一直就有）。两拍没到就该自己断开重连。
 *
 * **兼容前提**：宿主响应明确声明心跳，或已收到心跳，才开启静默检测。
 * 老插件没有声明也不发心跳时不判；新插件从握手起就受静默期限约束。
 *
 * **阈值按链路实测往返走**：同一条 8ms 的局域网与一条 2s 的弱网，用同一个握手时限时，
 * 前者白白等十几秒、后者还没连上就被判死。所以三档阈值都写成 rtt 的函数：快网更快换通道，
 * 慢网放宽——但**上界不让**：静默最多等 4 拍心跳（60000），巡检永远明显快于它要发现的那两个
 * 判据（否则看见了也来不及）。rtt 缺失时一律落回原来的固定值，老路径行为一个字不变。
 *
 * 纯函数模块（`services/viewmodels/` 不许碰 I/O），便于自测。
 */

/** 插件发心跳的间隔；必须与 `dsh-mobile-plugin/lib/mobile/stream.js` 的 HEARTBEAT_MS 一致。 */
export const STREAM_HEARTBEAT_MS = 15_000;

/**
 * 静默多久算死（rtt 缺失时的默认值，也是下限）。
 *
 * 取 2 拍 + 余量：少一次抖动就误判（重连本身要重放一段历史，不便宜），多等一拍用户已经在
 * 盯着不动的界面了。
 */
export const STREAM_SILENT_MS = 35_000;

/**
 * 从发起连接到必须进入 open 的时限（rtt 缺失时的默认值）。
 *
 * 弱网 / NAT 表项丢了的时候，握手可能既不成功也不失败地挂很久；这期间不换通道、不进退避、
 * 界面也不会亮「正在恢复实时连接」（那条提示要连续两次失败才出现），用户看到的就是干等。
 */
export const STREAM_CONNECT_TIMEOUT_MS = 10_000;

/** 巡检周期（rtt 缺失时的默认值）：判据都是秒级的，5s 一拍足够，也不至于把静默判定拖得太晚。 */
export const STREAM_WATCHDOG_TICK_MS = 5_000;

/**
 * 一次连接要活多久才算「真的连上了」，从而把重连退避清零（rtt 缺失时的默认值）。
 *
 * 原来只要 `open` 就把退避清零：链路时好时坏的时候，连上一秒就断、断了又从 1 秒重来，
 * 变成一秒一次的重连风暴 —— 而每次重连宿主都要重读一节历史、重新订阅，正好是网络最差
 * 的时候加码。
 */
export const STREAM_STABLE_MS = 10_000;

/** 建连时限的下界：再快的链路也别 1 秒就换通道，宿主侧冷启动本来也要几百毫秒。 */
const CONNECT_TIMEOUT_MIN_MS = 3_000;
/** 建连时限的上界：比这更久，用户已经认定「点了没反应」。 */
const CONNECT_TIMEOUT_MAX_MS = 15_000;
/** 稳定门槛的下界 / 上界：至少让巡检看得见一轮，最长也就等到半分钟。 */
const STABLE_MIN_MS = 5_000;
const STABLE_MAX_MS = 30_000;
/** 巡检的上下界：太密只是白唤醒；太疏则会晚于判据本身才发现。 */
const WATCHDOG_MIN_MS = 2_000;
/** 静默判死的硬上界：4 拍心跳。过了这条线，界面就是「用户盯着不动的屏幕」。 */
const SILENT_MAX_MS = STREAM_HEARTBEAT_MS * 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * 把调用方给的 rtt 收成一个「能拿来算」的正数。
 *
 * NaN / 0 / 负数 / Infinity 一律当没测过：链路时延是测量结果，脏数据只能说明这一发没量到，
 * 拿它算出来的一堆阈值会把健康的连接掐掉。
 */
function normalizeRtt(rttMs?: number | null): number | null {
  if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs <= 0) return null;
  return rttMs;
}

/**
 * 建连时限：8 个往返（握手 + 宿主侧接手），夹在 3s–15s。
 *
 * 快网 3 秒还没 open 就已经不对劲了，再等只是让用户干瞪眼；慢网给到 15 秒，再多也不划算。
 */
export function connectTimeoutMs(rttMs?: number | null): number {
  const rtt = normalizeRtt(rttMs);
  if (rtt === null) return STREAM_CONNECT_TIMEOUT_MS;
  return clamp(rtt * 8, CONNECT_TIMEOUT_MIN_MS, CONNECT_TIMEOUT_MAX_MS);
}

/**
 * 静默多久算死：两拍心跳 + 一个往返，且不低于默认的 35s，封顶 4 拍心跳。
 *
 * 上界是硬的：超过 4 拍心跳还没判死，用户看到的就是一屏不再更新的对话。
 */
export function silentMs(rttMs?: number | null): number {
  const rtt = normalizeRtt(rttMs);
  if (rtt === null) return STREAM_SILENT_MS;
  return Math.min(Math.max(STREAM_HEARTBEAT_MS * 2 + rtt, STREAM_SILENT_MS), SILENT_MAX_MS);
}

/**
 * 稳定门槛：6 个往返，夹在 5s–30s。
 *
 * 快网连上 5 秒就算稳，可以清零退避；慢网给 30 秒，别让「刚连上就断」的链路一直从 1s 重来。
 */
export function stableMs(rttMs?: number | null): number {
  const rtt = normalizeRtt(rttMs);
  if (rtt === null) return STREAM_STABLE_MS;
  return clamp(rtt * 6, STABLE_MIN_MS, STABLE_MAX_MS);
}

/**
 * 巡检周期：半个往返，夹在 2s–5s（rtt 缺失时取默认的 5s）。
 *
 * 但**上限优先于下界**：巡检必须始终明显快于它要发现的那两个判据 —— 静默阈值的四分之一、
 * 建连时限的一半。快网那档建连时限收到 3s，半拍就是 1.5s，此时宁可巡检密一点，也不能让
 * 判据先到、巡检后到。
 */
export function watchdogTickMs(rttMs?: number | null): number {
  const rtt = normalizeRtt(rttMs);
  const base = rtt === null
    ? STREAM_WATCHDOG_TICK_MS
    : clamp(rtt / 2, WATCHDOG_MIN_MS, STREAM_WATCHDOG_TICK_MS);
  return Math.min(base, silentMs(rttMs) / 4, connectTimeoutMs(rttMs) / 2);
}

/**
 * 握手超时：`opened` 为假且已经过去 `timeoutMs` 就当作这一代失败（换下一条通道或报错）。
 *
 * `startedAt` 非法时一律不判：宁可漏判一次，也不要在时间戳是脏数据时把好连接掐掉。
 */
export function shouldAbortConnect(
  opened: boolean,
  startedAt: number,
  now: number,
  timeoutMs: number = STREAM_CONNECT_TIMEOUT_MS,
): boolean {
  if (opened) return false;
  if (!Number.isFinite(startedAt) || startedAt <= 0) return false;
  return now - startedAt >= timeoutMs;
}

/**
 * 半开判定：心跳已声明或已实收，且静默超过阈值。
 *
 * 调用方将握手声明与实收心跳合成同一能力位；未声明的旧插件仍不按静默判死。
 *
 * `lastFrameAt` 记的是**任何**一帧（不只是心跳）：一帧正文刚到，就没必要因为它没带心跳
 * 而提前判死。
 */
export function shouldRestartSilentStream(
  heartbeatSeen: boolean,
  lastFrameAt: number,
  now: number,
  silent: number = STREAM_SILENT_MS,
): boolean {
  if (!heartbeatSeen) return false;
  if (!Number.isFinite(lastFrameAt) || lastFrameAt <= 0) return false;
  return now - lastFrameAt > silent;
}
