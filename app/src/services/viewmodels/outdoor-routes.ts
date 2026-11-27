/**
 * 户外（不在自家局域网里）时「外面拨得通」的那几条通道，以及常态重排的判据。
 *
 * 自动档的候选顺序由**实测往返**决定（见 `route-order`）。要先量，就得先知道「该量哪几条」：
 * 出了门之后手机能拨到宿主的其实是四条互相独立的路 —— 中转、IPv6 直连、外网直连（穿透域名
 * 或公网 IP）、直连隧道（tailcat，本机回环入口），而它们平时各活在各的字段里（`relayBaseUrl`
 * / `ipv6BaseUrl` / `lanBaseUrl` / `tunnelBaseUrl`）。这份清单就是把四条汇总成一张「可以
 * 一起比」的表 —— 同一条比较口径，谁快走谁，隧道不特殊对待。
 *
 * 两条口径（用户 2026-11-01）：
 *
 *  1. **出门那一下几条一起打，谁先应答就用谁**，不等其余（`api/core.ts` 的 `raceOutdoorRoutes`）。
 *     等探测预算等于让用户先在中转上多看几百毫秒。落后者不取消，它们的往返数正是下一步
 *     排序的依据。
 *  2. **在户外待着的时候常态重量**（`rankOutdoorRoutes`），约 20 秒一轮（走在内网地址上时
 *     3 分钟一轮）。不等「现在这条变差了」才动手 —— 那时用户已经在忍了。
 *
 * 直连那条在选路上与局域网**共用同一个通道和同一个地址槽**（`channel === 'lan'`），这里只是
 * 把「外网那一组」挑出来当候选，不是给它另立一本账：回家时靠同一本账自动切回内网。
 *
 * 正在用的那条**永远在清单最前**（2026-11-12）：排序那层的滞回要回答「现在这条要不要换」，
 * 它得先在候选里 —— 户外的候选清单原本不含内网地址，出门后「现在这条」就是那条内网地址，
 * 它一缺席，滞回形同不存在，每轮按最小值重排就横跳。所以不管现在走的是内网、外网直连、
 * IPv6、中转还是一条隧道，它都进来（已在清单里就只留一份）。
 *
 * 在家也照样比（2026-11-11）：常态重排走内网地址时不再整段跳过，改成 3 分钟一轮，并且
 * 「家里这条」按上面那条口径自然就进来了 —— 否则它的旧数永远不刷新。
 */

// 常态重排节流允许首次启动及校时回拨立即发起一轮。
// 户外只筛选主选路的带通道候选，不另造可连集合或把回环猜成LAN。
// P2P 只沿用主选路已核验的本地 direct；纯地址调用不把回环或宿主缓存当准入。
import type { ChannelMode, ConnectionChannel, MobileSession } from '../../types';
import { CHANNELS } from './channel-specs';
import { ipv6ChannelAllowed, probeOptionsFor } from './channel-probe';
import { directChannelKind } from './device-online';

/**
 * 户外常态重排的最小间隔，与发现流程同一个数（20s）。
 *
 * 切前台、SSE 重连、30s 状态周期各自都会触发一轮，不能叠成两波探活；间距再短也只是在
 * 同一条网线上重复量同几个数。
 */
export const OUTDOOR_RANK_MIN_INTERVAL_MS = 20_000;

/**
 * 正走一条**内网**地址时（在家 Wi-Fi）的重排间隔：3 分钟。
 *
 * 比户外那 20 秒稀得多 —— 此刻在用的那条每 30 秒心跳都会重量一次、并喂进选路账，这里只负责
 * 刷新「别的那几条候选」有没有变得更划算，不必跟着心跳走。原来那一档是「整段不比」，代价是
 * 那条内网地址的毫秒数永远停在第一次量到的值：Wi-Fi 变挤、走远了、邻居大流量都发现不了，
 * 除非真撞上一次硬失败。
 */
export const OUTDOOR_RANK_HOME_INTERVAL_MS = 180_000;

/**
 * 户外探活的**保底**预算：调用方手上没有这台设备的探活预算时用这个。
 *
 * 比局域网那 1.2 秒宽一倍：这条路上要经运营商、可能还要先解析域名，蜂窝网第一个包本身
 * 常常就要一秒上下。拿局域网那个预算去量，结论会是「穿透域名不通」——而它其实只是慢。
 *
 * 它只在**没有设备上下文**时生效（守卫、配对早期的几发）。有设备上下文时预算由调用方从
 * 内核要（`probeBudgetMs`），那台设备慢就宽、快就紧，不拿一个写死的数替所有设备定。
 */
export const OUTDOOR_PROBE_TIMEOUT_MS = 2_500;

/**
 * 一条候选该用多少预算去量 —— 按通道给，不按「户外一律 2.5 秒」给。
 *
 * 隧道那条交回 `channel-probe` 那份唯一口径（它拨回环、背后要等一次 WireGuard 建连，
 * 用 2.5 秒 × 3 会一直量成「不通」；那一档的发数与单发上限都在那边）；其余先用调用方递
 * 进来的 `budgetMs`（这台设备的探活预算），没有才落回户外这份保底。**别在这里再写一遍
 * 那套数字**：线路检测、选择线路、心跳学延迟、户外重排四处各抄一份，迟早漂成一个界面通
 * 一个界面不通。
 */
export function outdoorProbeOptions(
  channel: ConnectionChannel,
  budgetMs?: number,
): { attempts?: number; timeoutMs: number } {
  // 隧道那两条不接设备预算：它量的不是往返、是建连，预算与设备无关。
  const byChannel = probeOptionsFor(channel);
  if (byChannel) return byChannel;
  const budget = typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : undefined;
  return { timeoutMs: budget ?? OUTDOOR_PROBE_TIMEOUT_MS };
}

/**
 * 外网直连最多同时比几条：正在用的那条 + 一条兜底就够。
 *
 * 宿主可能报一串穿透地址，全打一遍是白发请求；数据路一次只走一条，比到第三条之外对
 * 「谁排前面」没有任何影响。
 */

/** 一条值得出去拨的户外通道。`channel` 直接取选路那套的名字，落地址时按它分槽位。 */
export interface OutdoorRoute {
  url: string;
  channel: ConnectionChannel;
}

/** 只读这几个字段：清单是纯函数算的，别把整个 session 递进来（守卫才能在裸 Node 里跑）。 */
export interface OutdoorRouteSource {
  channelMode?: ChannelMode;
  relayBaseUrl?: string;
  /** 宿主配的整组中转地址（`relayUrls[0]` 恒等于 `relayBaseUrl`）：用来认出「当前这条」是不是中转地址。 */
  relayUrls?: string[];
  ipv6BaseUrl?: string;
  lanBaseUrl?: string;
  lanManualBaseUrl?: string;
  lanCandidates?: string[];
  relayConfiguredUrls?: string[];
  connectedRelayUrl?: string | null;
  /** 直连隧道（tailcat）那条的回环入口地址。它也是一条按快慢竞争的候选。 */
  tunnelBaseUrl?: string;
  /** 点对点隧道的回环入口。同样按快慢竞争，且通常比前一条快（不必先穿中继）。 */
  p2pBaseUrl?: string;
  /** TCP 直连的本机回环入口（用户填的 host:port 经原生裸 TCP 出站；对外是 127.0.0.1）。 */
  tcpBaseUrl?: string;
  /**
   * 此刻正在用的那条地址（`session.baseUrl`）与它的通道。
   *
   * 清单里得有它，滞回才谈得上「现在这条要不要换」（见文件头）。通道只用来给这一条挑对槽位
   * 与探活预算：地址本身能判出内网 / 外网 / IPv6，判不出来（中转、隧道）才看这一格。
   */
  baseUrl?: string;
  connectionChannel?: ConnectionChannel;
}

function trimBase(url: unknown): string {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

/**
 * 这台设备此刻「外面拨得通」的通道清单；不在户外能用的（或这一档本就不认的）一条都不给。
 *
 * 各档语义照抄路由内核，不另立一套：只走局域网、只走直连、只走隧道这三种只有一条固定
 * 地址（或本来就只在内网），外面没有可比的候选，一条都不给；只走中转只剩中转；只走 IPv6
 * 只剩 IPv6；自动档四条全上（IPv6 / 中转 / 外网直连 / 直连隧道）。直连那条只在自动档参与
 * —— 它在选路上挂在 `lan` 通道下，强制档把它排除掉的口径与局域网一致。
 *
 * **正在用的那条永远排最前**：排序那层的滞回问的是「现在这条要不要换」，它不在候选里就永远
 * 换不成「不换」。这条与它是不是内网地址无关 —— 内网、穿透域名、公网 IP、IPv6、中转、隧道
 * 都把它自己那一格原样放进来，已经在清单里的（局域网 / 外网直连那几档）就只留那一个位置。
 *
 * `ipv6Allowed` 由调用方给（iOS 上公开 IPv6 明文地址会被系统掐，候选阶段就不收）。
 */
export function outdoorRoutes(
  source: OutdoorRouteSource,
  options: {
    ipv6Allowed: boolean;
    /**
     * 正在用的那条是不是**内网**地址时，还要不要照旧把宿主的公网候选也拉进来。
     *
     * 为真：只比「家里这条 + 中转 + 两条本地隧道」。家里 Wi-Fi 里探 IPv6 / 穿透域名会撞 NAT
     * 回环（多数路由器不支持 hairpin），探不通不代表出门后不通、探通了也不代表出门后快，沿
     * A2-83「不在出门前预测」那条口径。为假（缺省）：户外那一套，四条全上。
     *
     * 它现在只管「要不要碰公网候选」，不再兼管「当前这条进不进来」—— 后者按文件头那条统一
     * 口径，一律进来。
     */
    includeInternalDirect?: boolean;
    /** 生产入口必传主选路结果；纯函数调用沿通道表取地址。 */
    candidates?: readonly OutdoorRoute[];
  },
): OutdoorRoute[] {
  const mode = source.channelMode ?? 'auto';
  if (mode === 'lan' || mode === 'direct' || mode === 'tunnel' || mode === 'p2p' || mode === 'tcp' || mode === 'cloudflare') return [];
  const current = trimBase(source.baseUrl) || trimBase(source.lanBaseUrl);
  // 无宿主内核的纯函数调用从同一通道表取值；生产始终给已过滤/已拨号映射的主候选。
  const candidates = options.candidates ?? CHANNELS
    .filter((spec) => mode === 'auto' ? spec.inAuto : spec.mode === mode)
    .flatMap((spec) => (spec.addressesOf ? spec.addressesOf(source as MobileSession) : [spec.addressOf(source as MobileSession)])
      .filter(Boolean).map((url) => ({ url, channel: spec.channel })));
  const routes: OutdoorRoute[] = [];
  const indoor = options.includeInternalDirect === true && directChannelKind(current) === 'lan';
  const relayEndpoints = new Set([source.relayBaseUrl,
    ...(source.relayUrls ?? []), ...(source.relayConfiguredUrls ?? [])].map(trimBase));
  const push = (route: OutdoorRoute): void => {
    const url = trimBase(route.url);
    if (!url || routes.some((entry) => entry.url === url && entry.channel === route.channel)) return;
    // Cloudflare 兜底不进户外抢答 / 常态重排：它是一条安静的最低优先级线路，只在自动档的
    // 实测排序之后作为绝对队尾被追加（见 `api/core.ts`），不能在这里和别的通道比快慢。
    if (route.channel === 'cloudflare') return;
    // 生产 candidates 来自主选路的健康准入；没有内核时，地址本身不证明 P2P 已通。
    if (route.channel === 'p2p' && options.candidates === undefined) return;
    if (route.channel === 'ipv6' && (!options.ipv6Allowed || !ipv6ChannelAllowed(mode))) return;
    if (mode === 'wan') { if (route.channel !== 'relay') return; }
    else if (mode === 'ipv6' && route.channel !== 'ipv6') return;
    if (route.channel === 'lan') {
      if (relayEndpoints.has(url)
        || [source.tcpBaseUrl, source.tunnelBaseUrl, source.p2pBaseUrl].map(trimBase).includes(url)) return;
      if (/^https?:\/\/(?:127(?:\.\d+){3}|localhost|\[::1\])(?::|\/|$)/i.test(url)
        && url !== current && options.candidates === undefined) return;
    }
    if (indoor && url !== current && (route.channel === 'ipv6'
      || (route.channel === 'lan' && directChannelKind(url) !== 'lan'))) return;
    routes.push({ url, channel: route.channel });
  };
  const incumbent = candidates.find((route) => trimBase(route.url) === current);
  if (incumbent) push(incumbent);
  candidates.forEach(push);
  return routes;
}

/**
 * 网吃力时重排间隔乘上这么多：`shaky` 3 倍（20 秒 → 1 分钟），`dead` 9 倍（3 分钟）。
 *
 * 一轮重排是四五条候选各连打几发，网已经吃力的时候这轮探活既抢用户手上那一发，又因为
 * 抖动把结论量得忽好忽坏 —— 这种时候少量一轮的收益比「早一分钟知道谁快」大得多。乘的是
 * 档位而不是「网有多慢」：三档是三档的判据（带滞回，见 `viewmodels/network-stress`），
 * 这里只在它上面定节奏。
 *
 * 不设「吃力就整轮不比」：那样一条真变好了的候选永远等不到下一轮，用户会觉得一直卡在
 * 现在这条上。稀疏一点但一直走，比断掉好。
 */
const RANK_INTERVAL_STRESS_FACTOR: Record<'good' | 'shaky' | 'dead', number> = {
  good: 1,
  shaky: 3,
  dead: 9,
};

/**
 * 这一轮该不该做户外常态重排。
 *
 * 四条「不该」：手上凑不齐两条候选（没什么可比）、设备已确认离线（宿主压根不在）、离上一轮
 * 太近、网太吃力。间隔按「此刻是不是走在一条内网地址上」分两档：内网用
 * `OUTDOOR_RANK_HOME_INTERVAL_MS`（3 分钟），外面用 `OUTDOOR_RANK_MIN_INTERVAL_MS`（20 秒）；
 * 网吃力时这两档一起按 `RANK_INTERVAL_STRESS_FACTOR` 拉长。
 *
 * 内网不再「整段不比」（2026-11-11 改）：那一刻在用的地址变慢了只有真撞上硬失败才会被发现，
 * 家里 Wi-Fi 变挤、走远了、邻居大流量都得靠这一档把它重新量一遍。它比户外稀，是因为在用的
 * 那条每 30 秒心跳都会重量并发给选路账，这一档只负责刷新别的那几条候选。
 *
 * 离线那一条只认 `false`：还没探出结论时照跑 —— 设备多半在线，干等一个周期只是白慢一轮。
 * 网况档缺省时乘 1，与没有这一格之前一字不差。
 */
export function shouldRankOutdoorRoutes(input: {
  /** `outdoorRoutes()` 给出的候选条数。 */
  routes: number;
  /** 正在用的是一条内网地址（`isInternalDirectChannel` 的结论）：按更慢的那一档比。 */
  onInternalLan: boolean;
  /** 设备在线结论：`false` = 已确认离线。 */
  online: boolean | undefined;
  /** 这张网现在有多吃力（`services/network-stress` 的当前档位）；缺省按 `good`。 */
  stress?: 'good' | 'shaky' | 'dead';
  now: number;
  lastAt: number;
}): boolean {
  if (input.routes < 2) return false;
  if (input.online === false) return false;
  const base = input.onInternalLan ? OUTDOOR_RANK_HOME_INTERVAL_MS : OUTDOOR_RANK_MIN_INTERVAL_MS;
  const interval = base * (RANK_INTERVAL_STRESS_FACTOR[input.stress ?? 'good'] ?? 1);
  const elapsed = input.now - input.lastAt;
  return input.lastAt === 0 || elapsed < 0 || elapsed >= interval;
}

/**
 * 一轮常态重排最多真去拨几条。
 *
 * 为什么要封顶（2026-11-13）：候选只有几条时全量打一遍无所谓，但线路一多（几十上百条），
 * 每 20 秒把所有候选挨个打一遍本身就是一笔可见的开销 —— 连接、并发、宿主那侧的排队全跟着
 * 涨，而这笔钱只换来「名次可能动一点点」。而排序已经用中位数 + 噪声带（见 `route-order`），
 * 真正值得换人的情形很少，没必要为它每轮全量测。
 *
 * 取 4：当前那条（必测，滞回要有它的新数）+ 最多三条挑战者。**挑挑战者用轮转**，保证别的
 * 候选不会被永远跳过、迟早各轮到一次。
 */
export const MAX_RANK_PROBES = 4;

/**
 * 从候选里挑出这一轮真去量的那几条：**当前那条一定在里面**，其余按轮转补到上限。
 *
 * 当前那条必须在：滞回问的是「现在这条要不要换」，它没有新数就退化成「谁有数谁上」，
 * 那正是横跳的老病根。其余轮转是为了让每一条迟早被量到、又不至于一轮全量打。
 */
export function pickRankProbes<T extends OutdoorRoute>(
  routes: readonly T[],
  currentUrl: string | undefined,
  max = MAX_RANK_PROBES,
  offset = 0,
): T[] {
  if (routes.length <= max) return [...routes];
  const current = trimBase(currentUrl);
  const currentIndex = routes.findIndex((route) => trimBase(route.url) === current);
  const picked: T[] = [];
  if (currentIndex >= 0) picked.push(routes[currentIndex]);
  const others = routes.filter((_, index) => index !== currentIndex);
  for (let step = 0; step < others.length && picked.length < max; step += 1) {
    picked.push(others[(offset + step) % others.length]);
  }
  return picked;
}

/**
 * 出门竞赛：几条路**同时**各量一发，**谁先应答就是谁**，不等其余（用户 2026-11-01 口径）。
 *
 * 与发现流程里那套「先探排头再并行其余」的区别在**等不等**：那边要的是「长期用哪条地址」，
 * 值得多等几百毫秒挑出最快的；这里要的是「用户点亮屏幕这一下现在能走哪条」——早上半秒网
 * 比「可能不是最快那条」重要得多。所以第一个应答立刻返回，剩下的照旧跑完：`onSettled` 把
 * 每条的结果交出去（不通就是 `null`），它们正是下一轮排序的依据，下一轮会把落后者可能的
 * 优势纠正回来。
 *
 * `probe` 由调用方给（生产里是 `pairApi.probeLatency` 打未鉴权健康检查），留成参数是为了
 * 这一层能在裸 Node 里测「先答者胜」而不用伪造网络。
 *
 * 返回 `null` = 一条都没通。
 */
export async function raceFirstReachable<T>(
  items: readonly T[],
  probe: (item: T) => Promise<number | null>,
  onSettled?: (item: T, ms: number | null) => void,
): Promise<{ item: T; ms: number } | null> {
  if (items.length === 0) return null;
  return new Promise((resolve) => {
    let remaining = items.length;
    let settled = false;
    for (const item of items) {
      void probe(item).then((ms) => {
        onSettled?.(item, ms);
        if (settled) return;
        if (ms !== null) {
          settled = true;
          resolve({ item, ms });
          return;
        }
        remaining -= 1;
        if (remaining === 0) {
          settled = true;
          resolve(null);
        }
      });
    }
  });
}
