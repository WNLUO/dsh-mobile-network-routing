// 2026-11-20：设备凭据被这台电脑拒收（未配对）时不再按「离线」展示，三处界面统一提示重新扫码配对。
// 2026-11-22：第三方线路（custom）作为当前通道时在设备行有一格显示，不再落回「没有通道」。
// 2026-11-22：导出 `hostOfAddress` 与 `customRouteLabel`，供网络页与诊断面板给第三方线路取名字（缺名用主机名兜底）。
/**
 * 设备「在线 / 离线」判据：一次探测失败不等于离线。
 *
 * 隧道一断，中转就把实例删掉，而未鉴权的 `/status` 不在镜像路由里、直接回 401 —— 手机侧的
 * 探测于是**秒级快速失败**，用户看到的就是「上一秒在线、下一秒离线」；同时 `/sessions`、
 * `/workspaces` 走镜像仍能供出旧清单，列表看着像缓存。
 *
 * 传输层早就有滞回（连续 2 次路由失败才降级），探测这条统一成同一套：**连续
 * DEVICE_OFFLINE_CONFIRMATIONS 次失败才算离线**，中间保持上一次的结论；失败一次就在
 * DEVICE_OFFLINE_RETRY_MS 内补一次探测，让结论快速收敛而不是干等下一个 30s 周期。
 *
 * 纯函数模块（`services/viewmodels/` 不许碰 I/O），便于自测。
 */

import type { ConnectionChannel } from '../../types';
import { MESSAGES as DEVICES_MESSAGES } from '../../i18n/messages/devices';
import { translate, type TranslateParams } from '../../i18n/translate';
import { SOURCE_LANGUAGE } from '../../i18n/language';
import { isPrivateLanHost } from './pairing';

/** 取词函数的形状（与 `useT()` 同签名）。 */
export type DeviceText = (key: string, params?: TranslateParams) => string;

/** 缺省那一份：源语言（守卫与没传 text 的调用方）。 */
export const sourceDeviceText: DeviceText = (key, params) =>
  translate(DEVICES_MESSAGES, SOURCE_LANGUAGE, key, params);

/** 连续失败几次才敢说离线；与 api/core.ts 的路由失败阈值保持一致。 */
export const DEVICE_OFFLINE_CONFIRMATIONS = 2;

/** 失败一次后补探测的间隔：快速失败（如隧道抖动期的 401）能在两秒内得出确定结论。 */
export const DEVICE_OFFLINE_RETRY_MS = 2000;

/**
 * 判死之后的回头阶梯：秒级起步、翻上去，最后一格就是常态心跳的三十秒。
 *
 * 原来是「失败一次补一发，确认离线之后就老实等下一个三十秒」。问题是那个三十秒是给
 * **一直连不上**的设备定的预算，而手机在外面遇到的大多是**抖**：出地铁、切基站、中转
 * 重注册 —— 断半分钟、好半分钟。这种设备按老规矩要灰满一整片才亮回来，用户读到的就是
 * 「侧栏断联了」。现在它一回来，最长几秒就能被发现，代价只是多打几发 `／status`
 * （几十字节，而且连不上时是秒级快速失败）。
 *
 * 最后一格刻意等于 30 秒：真死着的设备不因为这条更勤快，与常态心跳同价。
 */
export const RECOVERY_PROBE_LADDER_MS = [DEVICE_OFFLINE_RETRY_MS, 5_000, 10_000, 20_000, 30_000] as const;

/** 实测请求耗时超过此值时标为网络质量较差。 */
export const DEVICE_NETWORK_SLOW_MS = 500;

export type DeviceNetworkQuality = 'good' | 'poor';

/**
 * 单次实测的好 / 差：**全仓只有这一把尺子**（`DEVICE_NETWORK_SLOW_MS`）。
 *
 * 设备行那一格里的延迟条、以及浮窗里那条曲线的颜色都走这里 —— 两处若各写一组阈值
 * （80 / 200 / 500），同一个 300ms 会被一条说「好」、被另一条说「慢」。
 * 没量到（null / 缺失 / 负数）不给结论，调用方按「灰」画。
 */
export function latencyQuality(ms: number | null | undefined): DeviceNetworkQuality | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  return ms <= DEVICE_NETWORK_SLOW_MS ? 'good' : 'poor';
}

/** URL 里的主机段：去掉协议、端口与方括号（IPv6 字面量要留着里面的冒号）。 */
export function hostOfAddress(address: string): string {
  const rest = address.trim().replace(/^https?:\/\//i, '');
  const authority = rest.split(/[/?#]/)[0];
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end > 0 ? authority.slice(1, end) : authority;
  }
  return authority.replace(/:\d+$/, '');
}

/**
 * 第三方线路在界面上的名字：有名字用名字，没名字拿地址里的主机名兜底。
 *
 * **绝不退回「第三方线路」这种统称**：几条线路摆在一起时，全都叫「第三方线路」就分不出
 * 是哪一条；主机名（或地址本身）至少能让人对上号。
 */
export function customRouteLabel(route: { url?: string; name?: string } | null | undefined): string {
  const name = typeof route?.name === 'string' ? route.name.trim() : '';
  if (name) return name;
  return hostOfAddress(typeof route?.url === 'string' ? route.url : '');
}

/** 一个字面 IPv4（四段都 ≤255）；域名不会被认成它。 */
function isIpv4Literal(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}


/** 直连那条通道落在哪一档（入口文案要取词，判据只出一档，标签由调用方自己翻）。 */
export type DirectChannelKind = 'lan' | 'wan' | 'direct';

/**
 * 判据只出一档，标签由调用方自己翻：中文标签不能当判据（各语言翻译过来就对不上），
 * 也不能当映射键（侧栏那张表就是按档位查字典的）。
 */
export function directChannelKind(address?: string | null): DirectChannelKind {
  const text = String(address || '').trim();
  if (!text) return 'lan';
  const host = hostOfAddress(text);
  if (isPrivateLanHost(host)) return 'lan';
  return isIpv4Literal(host) || host.includes(':') ? 'wan' : 'direct';
}

/**
 * 直连候选按「这条是同一个网络里的地址，还是外面也能摸到的地址」分成两组。
 *
 * 为什么要分组：这两类地址的快慢**本来不可比** —— 同一个 WiFi 里内网是几毫秒，穿透域名
 * 或公网 IP 要绕出去，起步就是几十到几百毫秒。发现流程原先只按「谁先回话谁赢」挑一条，
 * 于是那条绕公网的地址一被选上就再也不会被内网地址替回来；现场表现是「以前在家里直连地址
 * 会自动变成内网 IP，现在不会了」。分成两组之后内网组先探，组内仍然让排头（上次成功那条）
 * 有宽限，两组之间是**优先级**而不是比赛。
 *
 * 分组只按地址判断，不看宿主给的标签：宿主的候选里两种混在一起报（`interface` 那个标记
 * App 侧本来就不收），域名解析到哪手机也拿不到，能确定的只有「是不是私网 / mDNS」。
 */
export interface DirectCandidateGroups {
  /** 内网：私网 IPv4、唯一本地 / 链路本地 IPv6、`.local` 名。 */
  lan: string[];
  /** 外网：穿透域名与公网 IP —— 离开这个网络之后还能拨到的那几条。 */
  wan: string[];
}

export function splitDirectCandidates(urls: readonly string[]): DirectCandidateGroups {
  const groups: DirectCandidateGroups = { lan: [], wan: [] };
  for (const url of urls) {
    const text = typeof url === 'string' ? url.trim() : '';
    if (!text) continue;
    (isPrivateLanHost(hostOfAddress(text)) ? groups.lan : groups.wan).push(text);
  }
  return groups;
}

/**
 * 当前这条直连地址是不是**内网**的（也就是「已经在家，不用再找了」）。
 *
 * 心跳拿它决定这一轮还要不要重新找地址：走在一条内网地址上时不必重找（换网会由系统通知
 * 当场补一发），走在穿透域名或中转上时必须核一次 —— 那很可能只是「刚从外面回来」。
 */
export function isInternalDirectChannel(
  channel: ConnectionChannel | undefined,
  baseUrl: string | undefined,
): boolean {
  if (channel !== 'lan') return false;
  const text = String(baseUrl || '').trim();
  return Boolean(text) && isPrivateLanHost(hostOfAddress(text));
}

/** 设备行那半句「通道 · Nms」落在哪一档：三条链路 + 三种隧道（含 TCP 直连）+ Cloudflare 兜底 + 第三方线路，直连那条再分三档。 */
export type DeviceLinkKind = DirectChannelKind | 'ipv6' | 'relay' | 'tunnel' | 'p2p' | 'tcp' | 'cloudflare' | 'custom';

/** 设备行那一格此刻该画什么；两个字段都可能缺，缺了就是「这一半暂时没有」。 */
export interface DeviceLinkDisplay {
  /** 这一格该说的通道；`undefined` = 这一刻、以及这个进程里都没确认过是哪条。 */
  kind?: DeviceLinkKind;
  /** 缀在通道后面的毫秒数；`undefined` = 还没量到（那就不缀，格子仍然在）。 */
  latencyMs?: number;
  /** 第三方线路（`kind==='custom'`）时具体那条线路的名字（缺名用主机名兜底）；其余档位为空。 */
  label?: string;
}

/** 第三方线路：按此刻真正在走的地址对上那一条，取它的名字（缺名用主机名）。对不上又只有一条就用那条。 */
function customLabelFor(
  routes: Array<{ url?: string; name?: string }> | undefined,
  baseUrl: string | undefined,
): string | undefined {
  const list = Array.isArray(routes) ? routes : [];
  if (list.length === 0) return undefined;
  const norm = (value: unknown) => String(value || '').trim().replace(/\/+$/, '');
  const target = norm(baseUrl);
  const hit = target ? list.find((route) => norm(route && route.url) === target) : undefined;
  const route = hit || (list.length === 1 ? list[0] : undefined);
  if (!route) return undefined;
  return customRouteLabel(route) || undefined;
}

/** 毫秒数只认真正量到的那一份（清空是允许的，写具体数字有别的约束，见 A2-64）。 */
function measuredLatency(ms: number | undefined): number | undefined {
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** 通道字段 → 显示档位；`unknown` / 缺失返回 `undefined`（这一刻没有结论）。 */
function linkKindOf(device: { connectionChannel?: ConnectionChannel; lanBaseUrl?: string }): DeviceLinkKind | undefined {
  const channel = device.connectionChannel;
  if (channel === 'relay') return 'relay';
  if (channel === 'ipv6') return 'ipv6';
  if (channel === 'tunnel') return 'tunnel';
  if (channel === 'p2p') return 'p2p';
  if (channel === 'tcp') return 'tcp';
  if (channel === 'cloudflare') return 'cloudflare';
  if (channel === 'custom') return 'custom';
  if (channel === 'lan') return directChannelKind(device.lanBaseUrl);
  return undefined;
}

/**
 * 设备行那一格「通道 · Nms」该画什么。
 *
 * 这一格不能拿「网快不快」当闸门：一旦延迟还没量出来（冷启动那一轮心跳、刚配对、这一发
 * 探测没通）或通道被写成 `unknown`，通道名和毫秒数会一起消失，屏幕上只剩名字。所以拆成两件事：
 * **通道只要确认过就一直在**，毫秒数量到了才缀上。
 * `previous` 是这一行上一次真的画出来的东西（调用方自己记着），当前结论缺失时用它顶着：
 * 数据变了才换，等待期间既不闪、也不写「检测中」这类暴露探测节奏的字。
 *
 * 换通道之后**不**沿用旧数值：那是另一条链路量出来的，贴到新通道旁边是假信息。已确认离线时
 * 也不沿用：传输层判离线那一刻就清掉了 `connectionLatencyMs`，再顶上会画出「中转 · 42 ms ·
 * 离线」这种自相矛盾的行。通道名留着（那是它最后一次走过的路），数字不留。
 */
export function deviceLinkDisplay(
  device: {
    online?: boolean;
    connectionChannel?: ConnectionChannel;
    connectionLatencyMs?: number;
    lanBaseUrl?: string;
    customRoutes?: Array<{ url?: string; name?: string }>;
    baseUrl?: string;
  },
  previous?: DeviceLinkDisplay,
): DeviceLinkDisplay {
  const fresh = linkKindOf(device);
  const kind = fresh || previous?.kind;
  // 离线时不拿「上一轮量到的数」顶上（见上）。
  const holdable = device.online !== false;
  const measured = holdable ? measuredLatency(device.connectionLatencyMs) : undefined;
  const latencyMs = measured !== undefined
    ? measured
    : holdable && kind && previous?.kind === kind ? measuredLatency(previous?.latencyMs) : undefined;
  // 第三方线路的名字：按当前地址匹到具体那条；这次对不上时沿用上一次同档的（线路清单偶有延迟）。
  const freshLabel = kind === 'custom' ? customLabelFor(device.customRoutes, device.baseUrl) : undefined;
  const label = freshLabel || (kind === 'custom' && previous?.kind === 'custom' ? previous?.label : undefined);
  return {
    ...(kind ? { kind } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(label ? { label } : {}),
  };
}

/**
 * 根据连续失败次数推出设备在线标志。
 *
 * `consecutiveFailures < DEVICE_OFFLINE_CONFIRMATIONS` 时原样返回 `previous`——
 * 包括 `undefined`（还没探测出结果，界面按设计显示为在线）。
 */
export function nextDeviceOnline(
  previous: boolean | undefined,
  consecutiveFailures: number,
): boolean | undefined {
  if (consecutiveFailures >= DEVICE_OFFLINE_CONFIRMATIONS) return false;
  return previous;
}

/**
 * 下一发「它回来了吗」该等多久；`null` = 这台没在失败，不必单独排。
 *
 * 从「补一发」升级成一条阶梯（2026-10-28）：原来只有第一次失败值得当场补探，确认离线之后就
 * 交给 30 秒周期 —— 而弱网下最常见的是「断一会儿、好一会儿」，那样侧栏要灰满一整片才亮回来。
 * 现在失败几次就问几次，间隔按 `RECOVERY_PROBE_LADDER_MS` 往上翻，封顶与常态心跳同价。
 *
 * 次数只用来选档，不参与别的判断：成功那一条会把计数清零（见调用方），于是阶梯自然复位。
 */
export function recoveryProbeDelayMs(consecutiveFailures: number): number | null {
  if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) return null;
  const index = Math.min(Math.floor(consecutiveFailures) - 1, RECOVERY_PROBE_LADDER_MS.length - 1);
  return RECOVERY_PROBE_LADDER_MS[index];
}

/**
 * 两次 `/status` 探测之间的最小间隔（按触发点算，补探不受这条管）。
 *
 * 触发点有四个：30 秒定时器、回到前台、失败后的补探、以及探测自己写回设备表引起的重挂载
 * （`hooks/useDeviceProbe` 的 effect 依赖 `liveDevices`，每次落盘都换一次引用，于是当场又
 * 探一发）。
 *
 * 取值是量出来的，不是拍的：真机抓包（2026-10-28）里同一台设备连着两发 `/status` 之间
 * **是两秒左右**（两发都回 200，不是失败后的补探），所以一秒的闸拦不住 —— 回前台那一刻
 * 系统会连着送两次 `active`、加上重挂载那一发，一台设备一次回前台就打三到四发。
 * 取 5 秒：30 秒的心跳与 2 秒的补探都不受影响（补探另有白名单，见下）。
 */
export const PROBE_MIN_GAP_MS = 5_000;

/**
 * 一轮探测里同时最多几台设备在问。
 *
 * 一轮探测不是每台只问一发：除了 `status`，还要核对中转地址、量往返、排户外通道。四台设备
 * 就是二十来发挤在一轮的 12 秒预算里。这条只压「同时在飞的台数」，压的是峰不是总量 ——
 * 台数少的时候压根不生效。
 *
 * 取 3：局域网 / 中转下单发都在几十到几百毫秒，三台并发刚好把一轮铺满又不至于互相超时；
 * 弱网下这个数会把一轮摊成几小段，每段之间留出让路的机会（回前台补那一发、用户在等的
 * 操作都走另一条路，不排这个队）。
 */
export const PROBE_ROUND_CONCURRENCY = 3;

/**
 * 这一轮实际开几路。
 *
 * 台数少的时候不设限（两台设备没必要排队），超过上限才压到 `PROBE_ROUND_CONCURRENCY`。
 * 上限压的是**同时在飞的台数**，不是总量：一轮问完还是会问完所有设备，只是分成几段，
 * 段与段之间留出让路的机会。
 */
export function probeRoundSlots(deviceCount: number): number {
  if (!Number.isFinite(deviceCount) || deviceCount <= 0) return 0;
  return Math.min(Math.floor(deviceCount), PROBE_ROUND_CONCURRENCY);
}

/**
 * 该不该跳过这一发探测。
 *
 * `fromRetry` 是**失败后的补探**：它存在的意义就是在两秒内尽快把「一台设备到底在不在」收敛
 * 出结论，被这道闸挡住等于把断线判定推迟到下一个 30 秒周期，所以它整条绕过闸门。
 */
export function probeTooSoon(
  lastProbeAt: number,
  now: number,
  gap = PROBE_MIN_GAP_MS,
  fromRetry = false,
): boolean {
  if (fromRetry) return false;
  if (!(lastProbeAt > 0)) return false;
  return now - lastProbeAt < gap;
}

export type DrawerSyncState = 'syncing' | 'waiting' | 'settled';

/**
 * 侧栏那条同步气泡先安静这么久再露脸。
 *
 * 它现在只在一件事上兜底：冷启动那一发（屏幕上摆着缓存、还没跟宿主对上）。`waiting` 那一档
 * 是「没确认上、正在重试」，本来就该看见，不靠这道延迟 —— **延迟不是主要的过滤手段**：拉一份
 * 变过的清单要在宿主那边真重建一遍（几百毫秒），比它还长，靠它挡不住日常那种刷新（那类状态
 * 2026-11-17 起根本不再进 `syncing`，见 `session-store` 的 `handleResume` 注释）。
 */
export const DRAWER_SYNC_HINT_SHOW_DELAY_MS = 400;

/**
 * 露脸之后自己收掉要等这么久（不等状态落地）。
 *
 * 气泡是回执，不是状态灯：设备一直离线、列表一直等重试时，一条永远挂着的横条只会盖住
 * 设备块最下面那几行，而那时用户也做不了什么。真对上了会当场收（`visible` 变假）。
 */
export const DRAWER_SYNC_HINT_HOLD_MS = 3_200;

/** 数台数与判显隐共用的入参：`online` 三态见 `DeviceSnapshot.online`。 */
interface SyncHintDevice {
  deviceId?: string;
  dataReady?: boolean;
  /**
   * 侧栏传下来的那一份：`App.tsx` 从 `deviceSnapshots` 投影、`drawerGroups.ts` 的
   * `DrawerDevice` 就这一个名字。只留这一个 —— 曾经两个名字并存，调用方给的是这个、
   * 判据读的是另一个，于是顶部那条提示一次都不会出现，而且不报错。
   */
  drawerSyncState?: DrawerSyncState;
  online?: boolean;
}

/**
 * 侧栏底部提示：这台设备的清单「还没对上」或「没确认上」时显示。
 *
 * 两档各有各的意思，都由 `session-store` 写：
 *  · `syncing` —— 本进程还没跟宿主对上一份清单（冷启动/消费者重新接上）。屏幕上这份是缓存。
 *  · `waiting` —— 这一发没确认上、正在按阶梯补拉（请求失败，或者答你的是中转手上那份镜像）。
 *
 * **不再认「正在拉一份变过的清单」**：那种刷新在聊天时每秒都在发生，它既不说明数据不可信，
 * 也不是用户需要知道的事（2026-11-17 用户口径：对话明明在正常同步，侧栏却老弹这条）。
 *
 * 按 `deviceId` 去重；未探测出在线状态的设备暂按可连接处理。确认离线的设备不算，因为它
 * 不会发列表请求、永远等不到「对上」。
 */
export function drawerShowsSyncHint(devices: readonly SyncHintDevice[]): boolean {
  const seen = new Set<string>();
  return devices.some((device, index) => {
    const key = device.deviceId || `#${index}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (device.online === false) return false;
    return Boolean(device.dataReady)
      && (device.drawerSyncState === 'syncing' || device.drawerSyncState === 'waiting');
  });
}

/**
 * 侧栏该不该把「一条都没有」写成「读取失败 · 重试」。
 *
 * 与 `degraded` 分工：那一位是「手上有旧数据、这一轮被兜底按住了」（有内容可显示，只是不新）；
 * 这一条是**本次启动从没拿到过清单、而这一轮已经落地成失败** —— 原来它落成「暂无会话」，
 * 用户读到的是「我的会话全没了」，其实只是首轮没连上（连接类失败被自动刷新静默吞掉，
 * 见 `viewmodels/sync-refresh` 的 `shouldSurfaceRefreshError`）。
 *
 * 判据全部取自现有投影，不需要为了它在 Store 里新开一路状态：
 *  · `dataReady === false`（每台都是）：这一次启动还没有任何可显示的清单（缓存 / 远端都没有）；
 *  · `drawerSyncState === 'waiting'`（有一台是）：这一轮**已经落地成失败**（还没发过时是
 *    `syncing`，那时该转圈，不能说成读失败）。
 *
 * 已确认离线的设备**也算**：它往往正是「首轮连接类失败」的那一台，设备行虽然会写「离线」，
 * 底下那句「暂无会话」仍然是在说「你没有会话」而不是「没读到」。
 *
 * 调用方只在「手上一条可显示内容都没有」时问它；有内容时什么都不该换成失败态。
 */
export function drawerReadFailed(devices: readonly SyncHintDevice[]): boolean {
  if (devices.length === 0) return false;
  if (devices.some((device) => device.dataReady === true)) return false;
  return devices.some((device) => device.drawerSyncState === 'waiting');
}

/** 只在没有任何请求进行、但仍有设备等待重试时显示等待文案。 */
export function drawerSyncHintMode(devices: readonly SyncHintDevice[]): 'syncing' | 'waiting' {
  const syncing = devices.some(
    (device) => device.online !== false && device.dataReady === true && device.drawerSyncState === 'syncing',
  );
  return syncing ? 'syncing' : 'waiting';
}

/**
 * 设备行上那句状态文字：只说「连不上」和「这份清单被兜底按住了」。
 *
 * 「清单来自中转的代读副本」不再上设备行（2026-10-29 用户要求摘掉）：那句话回答不了用户
 * 此刻要做的任何决定，点进去照样能看内容，只是把名字右边本来就窄的地方又占掉一截。
 * 判据仍在快照里（`stale`），要哪天换成别处的提示再取用。
 *
 * `degraded` 是「这台设备的列表响应被判为空/降级、store 把上一份数据按住了」。它在多设备
 * 侧栏里必须单独说出来：单设备那条路径把提示渲染在空会话英雄区，而多设备按设备分行渲染，
 * 一行 error 都不会渲染 —— 用户看到的就是「某台设备底下整树消失、零提示」。
 *
 * 在线且没被兜底时返回 `undefined`：不给正常的设备行加噪音。
 */
/** 这台手机的凭据已经不能用了：被电脑解绑 / 授权到期 / 本机压根没配对记录。 */
export type DeviceCredentialState = 'revoked' | 'expired' | 'unpaired';

export function deviceStatusNote(
  device: {
    online?: boolean;
    degraded?: boolean;
    /**
     * 凭据已经不能用了（被解绑 / 到期 / 本机没这台设备的配对记录）。有值时优先说这个，
     * 而不是「离线」—— 离线会让人以为是网络问题反复重连，其实要做的是重新配对。
     */
    credentialState?: DeviceCredentialState;
  },
  text: DeviceText = sourceDeviceText,
): string | undefined {
  if (device.credentialState) {
    if (device.credentialState === 'unpaired') return text('devices.status.unpaired');
    if (device.credentialState === 'expired') return text('devices.paired.revokedExpired');
    return text('devices.paired.revoked');
  }
  if (device.online === false) {
    return device.degraded ? text('devices.status.offlineDegraded') : text('devices.status.offline');
  }
  return device.degraded ? text('devices.status.degraded') : undefined;
}
