// IPv6发现准入取强制档白名单，隧道与TCP档不发旁路请求。
// 2026-11-22：第三方线路记成自己的通道名，延迟样本不再落进 unknown。
/**
 * 通道测速这一摊里的纯函数：档位闸门、探活地址、时延格式化与心跳测的节流。
 *
 * 「该走哪条通道」本身**不在这里**：自 2026-11-01 起判据只有一套 —— 实测往返进
 * `viewmodels/route-order` 的账，谁快谁排前面（换人要过那里的三道闸），出门那一下由
 * `services/outdoor-routing` 按带通道候选竞赛取先应答者。这里原先还有一套「挑战者要快出 30% 或
 * 100ms 才换」的偏好判据：它是给 `api.preferChannel()` 用的，而真实发序早被实测排序覆盖，
 * 两套并存只会让人以为哪套在起作用 —— 现在只剩一套。
 *
 * 留下的是三类**别人也要用**的东西：`ipv6ChannelAllowed()` 是「这一档还认不认 IPv6」的
 * 唯一闸门（候选清单、发现流程、户外竞赛都问它）；`probeHealthUrl()` 是两条探活打同一条
 * 未鉴权健康检查地址的唯一拼法（打不同路径就不可比）；`latencyProbeTarget()` /
 * `shouldMeasureLatency()` 管侧栏那格「通道 · Nms」量谁、多久量一次。
 *
 * 2026-11-19：哪些通道用隧道档预算改问 `route-channels` 表（`budgetOf`），不再内联
 * tunnel / p2p，补上 TCP 转发那条漏掉的隧道预算。
 */

// 探活节流允许校时回拨后立即重测，不把未来时间戳当等待窗口。
import { API_BASE, PATH } from './apiPaths';
import type { ChannelMode, ConnectionChannel } from '../../types';
import { MESSAGES as SERVICE_MESSAGES } from '../../i18n/messages/service';
import { translate, type TranslateParams } from '../../i18n/translate';
import { SOURCE_LANGUAGE } from '../../i18n/language';
import { budgetOf, discoveryAllowed } from './channel-specs';

/** 取词函数：调用方传 `useT()`；缺省源语言（守卫在裸 Node 里跑本文件）。 */
export type ProbeText = (key: string, params?: TranslateParams) => string;

const sourceProbeText: ProbeText = (key, params) =>
  translate(SERVICE_MESSAGES, SOURCE_LANGUAGE, key, params);

/**
 * 这一档还认不认 IPv6 直连这条通道：只走局域网与只走中转都不认。
 *
 * 它是「这一档还要不要碰 IPv6」的唯一判据：候选清单的闸门、发现流程里那半段探测、以及户外
 * 竞赛的候选集都问它。分散成几处各写一遍就会漂 —— 2026-10-28 只走中转档下发现流程照样把中转
 * 报回来的 IPv6 候选收下来探了一遍，探通后把「正在用的通道」写成 IPv6，而后一发心跳仍走中转，
 * 界面上就是「先闪一下 IPv6 再变回中转」。
 */
export function ipv6ChannelAllowed(mode: ChannelMode | undefined): boolean {
  return discoveryAllowed(mode, 'ipv6');
}

/**
 * 探活地址：两侧都在**鉴权之前**注册的 `/api/mobile/v1/health`。
 *
 * 必须两边打同一条路径才可比；这条未鉴权，所以探活不会带着设备凭据去问一个还没决定要走
 * 哪条的通道，也不参与任何业务请求的计数。
 */
export function probeHealthUrl(baseUrl: string): string {
  return `${String(baseUrl || '').trim().replace(/\/+$/, '')}${API_BASE}${PATH.health}`;
}

/**
 * 毫秒数怎么给人看：取整到整毫秒，不足 1 毫秒说「<1 ms」。
 *
 * 链路的抖动本来就是几毫秒到几十毫秒，小数那几位描述的不是我们测到的东西，写出来只会让人
 * 去盯上一位有没有变。不足 1 毫秒不写「0 ms」：本机 / 同一个 Wi-Fi 真的会量到零点几毫秒，
 * 写成 0 看着像这个功能坏了。类型不成立（没量出来、负数、NaN）回 `null`，调用方据此整段不画。
 */
export function formatLatencyMs(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1) return '<1 ms';
  return `${Math.round(ms)} ms`;
}

/** 手动检测只记录实测所在网络，不把同一 Wi-Fi 下的 IPv6 成功冒充公网验证。 */
export function ipv6TestNote(networkType: string, text: ProbeText = sourceProbeText): string {
  return text(networkType === 'cellular' ? 'svc.probe.cellular' : 'svc.probe.generic');
}

/**
 * 隧道档的通道一轮探活的预算：整轮 8 秒，与改造前那一发等长。
 *
 * 8 秒不是往返上限，是**建连**的上限：它拨的是本机回环地址，但背后要先穿一条 WireGuard
 * 隧道到电脑（首次拨号要握手、必要时经中继会合），实测常 1–2 秒甚至更久；其它几条是
 * 局域网 / IPv6 / 中转的裸 HTTP，几十毫秒就回来了。共用那一套 2 秒预算时，隧道会在**正常
 * 可用**的情况下被握手拖过窗口、报成「不通」——「线路检测」「选择线路」、心跳学延迟、
 * 户外重排四处都是同一个坑。
 *
 * **这笔开销只付一次**：打过之后同一个隧道上每一发都是回环往返。所以它和别的通道一样
 * 「连打几发取最小」—— 只发一发的数取决于这次是不是冷启动（冷时量到建连、暖时量到稳态
 * 往返），和局域网 / IPv6 / 中转那几个「几发取最小」放进同一张表就没法比：冷的那次被判死、
 * 永远不走它，暖的那次又几乎永远第一。多发取最小之后，那一格与别的通道是同一种量纲。
 *
 * 单发预算由总预算除出来，所以真打不通的隧道一轮仍然只花 8 秒，不会拖成十几秒。
 *
 * **隧道档的通道共用这一档**（直连隧道 / 点对点隧道 / TCP 转发，见 `route-channels` 表）：
 * 它们都要先建一条加密隧道，代价是同一类（唯一的差别是那条可能还要经中继会合、这条没有
 * 中继可退）。给其中任何一条用默认的短预算，它就会在真打通的情况下被量成超时 —— 自动档里
 * 永远拿不到数、永远排在已知通道后面，表现是「打通了却从来不走它」。
 *
 * 别在调用处再各写一份：四个地方各写一遍迟早漂成一个 8 秒一个 5 秒，同一条隧道在
 * 两个界面上一会儿通一会儿不通。
 */
export const TUNNEL_PROBE_BUDGET_MS = 8_000;
/** 与 `net-probe` 那套同值（三发足够让最小值落在稳态上，又不至于让一轮拖长）。 */
export const TUNNEL_PROBE_ATTEMPTS = 3;
export const TUNNEL_PROBE_TIMEOUT_MS = Math.floor(TUNNEL_PROBE_BUDGET_MS / TUNNEL_PROBE_ATTEMPTS);

/**
 * 某条通道该用多少预算去量 —— **唯一一处口径**。
 *
 * 建连档为 `tunnel` 的通道（见 `route-channels` 表）按上面那份预算给发数与单发上限（见上）；
 * 其余交给调用方 / `net-probe` 的默认值。返回 `undefined` 表示「用默认那套」，别在这里抄一份
 * 默认值：默认值只有一个出处。
 */
export function probeOptionsFor(channel: string | undefined): { attempts: number; timeoutMs: number } | undefined {
  if (budgetOf(channel) === 'tunnel') {
    return { attempts: TUNNEL_PROBE_ATTEMPTS, timeoutMs: TUNNEL_PROBE_TIMEOUT_MS };
  }
  return undefined;
}

/**
 * 这批探活最坏要等多久（发数 × 单发预算）。
 *
 * 给**一次只打一发**的调用方：出门竞赛每条候选只发一发、谁先应答用谁，拿单发那份去量一条
 * 冷启动的隧道就等于总预算的三分之一，它照样会被判死。缺省发数按 1 算 —— 其余通道给的
 * 本来就是单发预算，它们的「一轮」就是那一发。
 */
export function probeRoundBudgetMs(options: { attempts?: number; timeoutMs: number }): number {
  const attempts = typeof options.attempts === 'number' && Number.isFinite(options.attempts) && options.attempts > 0
    ? Math.floor(options.attempts)
    : 1;
  return attempts * options.timeoutMs;
}

/**
 * 往返时延隔多久量一次：与状态心跳同一个周期（30s 一轮）就够，但切前台、SSE 重连、改档位
 * 之后补的那一发也会触发探测，所以给一个最小间隔，避免一轮里量两遍。
 */
export const LATENCY_PROBE_MIN_INTERVAL_MS = 20_000;

/**
 * 该测哪条地址：**上一发真的走成了的那条**（`session.baseUrl`），连同它的通道名。
 *
 * 不按「候选清单里最靠前的那条」测：那可能是刚换上、还没走通过一次的地址，量出来的数
 * 与旁边写的通道名就对不上。`baseUrl` 是传输层每次成功请求都回写的那个，它既是界面上
 * 被展示的通道，也正是用户此刻实际在用的那条 —— 两条永远指同一件事。
 *
 * **各接入通道都要认**（含 `tunnel`）：漏掉哪一条，那一档的采样会被记成 `unknown`，
 * 「最近连接」那张流水账里换到它 / 离开它都不算换道，侧栏那个延迟条也拿不到通道名 ——
 * 表现就是「走隧道时那格只有毫秒数、没有通道，曲线还会断」。隧道的确诊由
 * `connectionChannel` 给，不用拿地址去猜。
 */
export function latencyProbeTarget(session: {
  baseUrl?: string;
  connectionChannel?: ConnectionChannel;
}): { url: string; channel: ConnectionChannel } | null {
  const url = String(session.baseUrl || '').trim();
  if (!url) return null;
  // 六条固定通道 + 第三方线路都要认：漏掉哪一条，那一档的采样会被记成 `unknown`，
  // `probeOptionsFor('unknown')` 回 undefined ⇒ 拿普通往返预算去量一条要先建隧道
  // 的通道 —— 正常可用时会被量成超时，侥幸量到了又会按往返记进时基。
  // Cloudflare 兜底刻意不在这里：它不进常态探活，采样记成 unknown 也不参与时基。
  const channel: ConnectionChannel = session.connectionChannel === 'lan'
    || session.connectionChannel === 'ipv6'
    || session.connectionChannel === 'relay'
    || session.connectionChannel === 'tunnel'
    || session.connectionChannel === 'p2p'
    || session.connectionChannel === 'tcp'
    || session.connectionChannel === 'custom'
    ? session.connectionChannel
    : 'unknown';
  return { url, channel };
}

/** 这一轮该不该量：设备没被确认离线，且过了最小间隔。 */
export function shouldMeasureLatency(input: {
  online: boolean | undefined;
  now: number;
  lastMeasuredAt: number;
}): boolean {
  if (input.online === false) return false;
  const elapsed = input.now - input.lastMeasuredAt;
  return input.lastMeasuredAt === 0 || elapsed < 0 || elapsed >= LATENCY_PROBE_MIN_INTERVAL_MS;
}
