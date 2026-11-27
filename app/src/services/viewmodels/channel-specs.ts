// 2026-11-23：新增 LINE_ORDER（界面从内到外的显示顺序，网络页与左侧诊断面板共用），不影响选路优先级。
// 2026-11-22：'custom' 作为动态线路档——发现白名单挂 control，准入放行 custom 通道，模式白名单追加到末尾。
/**
 * 通道描述表：各条接入方式是什么，一处说清。
 *
 * 改造前这些信息散在十来个地方各写一遍 —— `api/core.ts` 的候选拼装是一长串按档位的
 * if/else，另有四份「六个强制档」的白名单、三份地址槽读取、两份预算判据、界面上一份
 * 档位列表。加第七种接入方式要改将近十个文件、二十几处，而且**漏一处不报错**：该排的
 * 通道没排进去、被挡掉的通道从兜底里溜回来、预算走错档，全都是静默失效。
 *
 * 这张表把「一条通道是什么」收成一份数据：地址从会话哪一格取、挂哪个 `ConnectionChannel`、
 * 要不要参与自动档竞争、能不能退避、用哪一档预算。选路与那些白名单都从表里派生。
 *
 * 纯数据 + 纯函数（`services/viewmodels/` 不许碰 I/O），便于自测与守卫钉住。
 *
 * 2026-11-19：失败阈值与建连档位改从 `route-channels` 通道表按通道取（表是唯一真源，
 * App 与桌面共用），并导出 `budgetOf` 供各处问表，不再各自内联「哪些通道用隧道档」的名单。
 */

// 自动候选按inAuto遍历，三条本地通道保留当前地址兜底之后的装配位置。
// 强制档的发现白名单与业务候选共用通道档位，不因地址未就绪扩大范围。
import type { ChannelMode, ConnectionChannel, MobileSession } from '../../types';
import { routableRelayAddresses } from './relay-address';
import { ROUTE_CHANNELS } from './route-channels';

/**
 * 一条通道的完整描述。
 *
 * 顺序即「同分时的稳定序」（候选在实测排序前按它排），所以数组顺序有意义。
 */
export interface ChannelSpec {
  /** 网络页里那一档的标识（`auto` 不算通道，不在这张表里）。 */
  mode: Exclude<ChannelMode, 'auto'>;
  /** 挂到 `ConnectionChannel` 上的名字（手填直连挂 `lan`，与发现流程那条同一类）。 */
  channel: ConnectionChannel;
  /** 从会话里取这条通道的地址；没有就是「这条此刻不可用」。 */
  addressOf: (session: MobileSession) => string;
  /** 批量取可拨地址；当前中转只返回宿主注册的一条。 */
  addressesOf?: (session: MobileSession) => string[];
  /**
   * 是否参与自动档的「谁快走谁」。
   *
   * 中转只把宿主当前真实注册的一条加入，配置容灾列表不参与手机竞争。
   */
  inAuto: boolean;
  /** 自动档保留本地通道在当前地址兜底之后的既有位置，不改变实测排序。 */
  afterCurrentFallback?: boolean;
  /**
   * 自动档的**绝对队尾兜底**：不参与普通自动候选的批量装配与实测排序。
   *
   * 只有 Cloudflare 兜底用它：`api/core.ts` 的 `pushAutoBatch` 跳过它，改成在
   * `orderRouteCandidates(...)` 之后单独 append —— 这样它永远是最后一条、不被实测重排。
   * 用户显式选「只走 Cloudflare」时走强制档，不受这个标记影响。
   */
  autoTail?: boolean;
  /** 失败多少次才进退避窗口（判断的是「这条通道什么性格」，不跟链路变）。取值从 `route-channels` 表。 */
  backoffThreshold: number;
  /**
   * 用哪一档预算。
   *
   * `tunnel` 那一档不跟往返时基走：它要先穿一条加密隧道，代价是建连不是往返。
   * 取值从 `route-channels` 表（表是唯一真源，App 与桌面共用）。
   */
  budget: 'lan' | 'tunnel';
  /** 强制档（只走这一条）时给用户看的副标题里要不要提示「离开某网络就断了」。 */
  single?: boolean;
}

/** 取会话上某一格地址，去掉尾部斜杠与空白；空就是空。 */
function addr(value: string | undefined): string {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
}

/** 中转只跟宿主当前注册线路；配置容灾项不参加手机竞争。 */
function relayList(session: MobileSession): string[] {
  return routableRelayAddresses(session);
}

/**
 * 一条通道的失败阈值与建连档位：从 `route-channels` 表按通道名取。
 *
 * 表里没有说明漏了登记 —— 守卫钉住「每条通道都能从表里读到」，这里不兜底，免得静默用错档位。
 */
function factsOf(channel: ConnectionChannel): { backoffThreshold: number; budget: 'lan' | 'tunnel' } {
  const row = ROUTE_CHANNELS.find((item) => item.channel === channel);
  if (!row) throw new Error(`通道 ${channel} 不在 route-channels 表里`); // i18n-allow: 开发期不变量报错（通道漏登记），不面向用户
  return { backoffThreshold: row.backoffThreshold, budget: row.budget };
}

/** 这条通道用哪一档建连预算（表是唯一出处）；认不出来回 `null`，调用方按非隧道档处理。 */
export function budgetOf(channel: string | undefined): 'lan' | 'tunnel' | null {
  if (!channel) return null;
  return ROUTE_CHANNELS.find((row) => row.channel === channel)?.budget ?? null;
}

/**
 * 六条通道，按候选的缺省顺序排：局域网 → 直连 → IPv6 → 中转 → 直连隧道 → 点对点隧道。
 *
 * 这个顺序只在没有实测结果时起作用（有数之后按实测重排），以及同分时的稳定序。
 */
export const CHANNELS: readonly ChannelSpec[] = [
  {
    mode: 'lan',
    channel: 'lan',
    // 局域网那条也可能是公网明文（宿主只有公网 IP）：真正去拨的是回环入口，换算在选路内核与
    // 发现流程里做（viewmodels 不许碰原生转发那层），这里保持「宿主真地址」的语义。
    addressOf: (session) => addr(session.lanBaseUrl),
    inAuto: true,
    ...factsOf('lan'),
    single: true,
  },
  {
    mode: 'direct',
    channel: 'lan',
    // 人填的那条（穿透域名 / 公网 IP）。公网明文在 iOS 上真正去拨的是回环转发入口，
    // 换成入口的那一步在选路内核（`api/core.ts` 的 `urlDialBase`）与线路检测里做，
    // 这里保持「这一栏是什么地址」的语义（viewmodels 不许碰原生转发那层）。
    addressOf: (session) => addr(session.lanManualBaseUrl),
    inAuto: true,
    ...factsOf('lan'),
    single: true,
  },
  {
    mode: 'ipv6',
    channel: 'ipv6',
    addressOf: (session) => addr(session.ipv6BaseUrl),
    inAuto: true,
    ...factsOf('ipv6'),
    single: true,
  },
  {
    mode: 'wan',
    channel: 'relay',
    addressOf: (session) => relayList(session)[0] || '',
    addressesOf: relayList,
    inAuto: true,
    ...factsOf('relay'),
  },
  {
    mode: 'tunnel',
    channel: 'tunnel',
    addressOf: (session) => addr(session.tunnelBaseUrl),
    inAuto: true,
    afterCurrentFallback: true,
    ...factsOf('tunnel'),
    single: true,
  },
  {
    mode: 'p2p',
    channel: 'p2p',
    addressOf: (session) => addr(session.p2pBaseUrl),
    inAuto: true,
    afterCurrentFallback: true,
    ...factsOf('p2p'),
    single: true,
  },
  {
    mode: 'tcp',
    channel: 'tcp',
    addressOf: (session) => addr(session.tcpBaseUrl),
    inAuto: true,
    afterCurrentFallback: true,
    ...factsOf('tcp'),
    single: true,
  },
  {
    // Cloudflare 兜底：既有可见的「只走 Cloudflare」档，又是自动档的绝对队尾兜底。
    // 地址来自会话里独立的一格（总控 `kind:'cf'` 落下来的那条），不蹭其它通道。
    mode: 'cloudflare',
    channel: 'cloudflare',
    addressOf: (session) => addr(session.cloudflareBaseUrl),
    inAuto: true,
    autoTail: true,
    ...factsOf('cloudflare'),
    single: true,
  },
];

export type DiscoveryKind = 'lan' | 'direct' | 'ipv6' | 'relay' | 'control';
const DISCOVERY_KINDS: Record<ChannelMode, readonly DiscoveryKind[]> = {
  auto: ['lan', 'direct', 'ipv6', 'relay', 'control'],
  lan: ['lan'], direct: ['direct'], ipv6: ['ipv6', 'relay', 'control'],
  wan: ['relay', 'control'],
  tunnel: [], p2p: [], tcp: [],
  cloudflare: ['control'],
  // 第三方线路的地址清单本身也经总控/心跳下发，发现白名单挂在 control 上。
  custom: ['control'],
};

/** 发现只问本档白名单；取地址不等于把来源通道放进业务候选。 */
export function discoveryAllowed(mode: ChannelMode | undefined, kind: DiscoveryKind): boolean {
  return (DISCOVERY_KINDS[mode ?? 'auto'] ?? DISCOVERY_KINDS.auto).includes(kind);
}

/** 主选路与旁路共用的通道准入，地址为空不会改成自动档。 */
export function channelModeAllows(mode: ChannelMode | undefined, channel: ConnectionChannel): boolean {
  if (!mode || mode === 'auto') return true;
  // 第三方线路不是固定档：选 custom 只放行 custom 通道，其余一律不许。
  if (mode === 'custom') return channel === 'custom';
  if (channel === 'lan') return discoveryAllowed(mode, 'lan') || discoveryAllowed(mode, 'direct');
  if (channel === 'ipv6') return discoveryAllowed(mode, 'ipv6');
  if (channel === 'relay') return mode !== 'ipv6' && discoveryAllowed(mode, 'relay');
  return channelSpec(mode)?.channel === channel;
}

/** 所有合法的通道档标识（含 `auto`）：落盘白名单、档位校验都从这一处取。 */
// custom 是动态线路档，不在固定 CHANNELS 表里，单独追加到末尾。
/**
 * 线路在界面上「从内到外」的显示顺序（App 网络页四个区域与左侧诊断面板共用）：
 * 局域网 → IPv6 → 直连 → TCP 直连 → P2P 打洞 → 隧道 → 自建中转 → Cloudflare → 第三方线路。
 *
 * 只用于展示排序，**不是**选路优先级（那条看实测，见 `CHANNELS` 与自动档）。
 */
export const LINE_ORDER = ['lan', 'ipv6', 'direct', 'tcp', 'p2p', 'tunnel', 'relay', 'cloudflare', 'custom'] as const;

export const CHANNEL_MODES: readonly ChannelMode[] = ['auto', ...CHANNELS.map((spec) => spec.mode), 'custom'];

/** 按档位取描述；`auto` 或认不出来给 `null`。 */
export function channelSpec(mode: ChannelMode | undefined): ChannelSpec | null {
  if (!mode || mode === 'auto') return null;
  return CHANNELS.find((spec) => spec.mode === mode) || null;
}

/** 这条档位此刻有没有可用地址（没有就不该在界面上给这一档）。 */
export function channelAvailable(mode: ChannelMode, session: MobileSession): boolean {
  const spec = channelSpec(mode);
  if (!spec) return false;
  if (spec.addressesOf) return spec.addressesOf(session).length > 0;
  return Boolean(spec.addressOf(session));
}

/**
 * 账本键：通道名 + 地址。
 *
 * **必须带地址**：局域网那一条与手填直连挂的是同一个 `channel: 'lan'`，只按通道记会让
 * 「一条穿透域名失效」把同一 Wi-Fi 下本来很快的局域网一起停掉（改造前正是这个 bug）。
 * 中转也一直是按地址记的，理由相同。
 */
export function accountKey(channel: ConnectionChannel, url: string): string {
  return `${channel}|${addr(url)}`;
}
