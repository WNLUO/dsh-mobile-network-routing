// 2026-11-24：补 currentNetworkAddress()（本机 IP/子网）给网络体检判「同不同网段」用。
/**
 * 系统网络变化 → 一条「停 / 立刻重拨」的边沿通知。
 *
 * 两条长连接（会话流、设备级信号流）都靠这一处知道「本机换网了」。实现在这里只做一次，
 * 订阅方各自决定怎么反应 —— 会话流要按新网段重算候选再拨，设备流同理；各写一份的代价
 * 是两边迟早对不上（当初写帧的实现分家就是这么漏的）。
 *
 * 为什么需要它：切网时旧连接经常是**半开**的（TCP 层面没人举手），App 既不知道网络变了、
 * 也不会重连，只能等 35s 的静默判死；而这段时间里退避阶梯已经从 1s 涨到 30s，网回来了
 * 还要再等那个定时器数完 —— 这就是「换了网，半分钟不动」的真身。
 *
 * 这里**只采纳网卡层与网络身份**（见 `services/viewmodels/network-gate.ts` 的取舍），
 * 不用 NetInfo 的「能不能上外网」：那要它自己去探测公网，既慢又容易误判。既然不用，
 * 就连它那套探测一起关掉（见下面 `configure` 处），别让它在后台空转。
 *
 * 切网是两步（旧网先断、新网再连），所以收到通知先等一个稳定窗口再采纳。
 */

import type { NetInfoState } from '@react-native-community/netinfo';
import {
  NETWORK_FLAP_MS,
  NETWORK_SETTLE_MS,
  isSameNetworkFlap,
  networkAction,
  networkSnapshotOf,
  type NetworkAction,
  type NetworkSnapshot,
} from './viewmodels/network-gate';

/**
 * 订阅回调：`action` 是「停 / 重拨 / 没变」，`snapshot` 是**刚采纳的那张网**。
 *
 * 订阅方大多只关心前者；需要按「新这张网还可能是同一张局域网吗」决断的（选路那层）读后者的
 * `type` —— 别自己去碰原生模块，那份状态只在这里维护一次。
 */
type Listener = (action: NetworkAction, snapshot: NetworkSnapshot) => void;

/** 原生那半边真正用到的东西。 */
type NetInfoHandle = {
  addEventListener: (listener: (state: NetInfoState) => void) => () => void;
  /** 老包里可能没有，按可选用。 */
  configure?: (configuration: { reachabilityShouldRun: () => boolean }) => void;
  /**
   * 主动问一次原生「现在到底有没有网」，并把结果再派发给所有订阅者。
   *
   * 库的 `fetch()` 不干这件事：它手上已经有 `_latestState` 时直接回那份缓存（见
   * `internal/state` 的 `latest`），问一圈等于白问。真正去问原生的是 `refresh()`，
   * 它走 `NativeInterface.getCurrentState` 并顺手重新通知一遍订阅者。
   */
  refresh?: () => Promise<NetInfoState | null>;
};

/**
 * 取原生模块；拿不到就降级成「一直在线」。
 *
 * 这不是防御性写法：**装着的包比 JS 旧是这条链路的常态**（旧包装新 JS、或者新增了原生
 * 依赖的那一版还没出包）。而 netinfo 在原生模块缺席时是在**模块求值阶段直接 throw** 的，
 * 静态 import 兜不住 —— 后果不是「加速没生效」，是 sse.ts 连导入都过不去，红屏报一句
 * `Cannot read property 'isNetworkOnline' of undefined`，真正的原因在几层之外。所以这里
 * 用 require 把它包起来，缺席时安静降级：行为与没有这条判据时完全一样，只是少了换网加速。
 *
 * 只能用**模块作用域**的 require（Metro 把每个模块的 require 作为局部参数注入，它不在
 * `globalThis` 上，去那儿取永远是 undefined —— 那会让降级恒触发，看着像原生模块没进包）。
 */
function loadNetInfo(): NetInfoHandle | null {
  try {
    const loaded: unknown = require('@react-native-community/netinfo');
    const candidate = (loaded as { default?: unknown } | undefined)?.default ?? loaded;
    if (candidate && typeof (candidate as NetInfoHandle).addEventListener === 'function') {
      return candidate as NetInfoHandle;
    }
  } catch (error) {
    console.warn(
      '[network-watch] 原生网络模块不可用，换网加速停用（其余行为不变）',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
  console.warn('[network-watch] 原生网络模块形状不对，换网加速停用（其余行为不变）');
  return null;
}

const netInfo = loadNetInfo();

// 这库判断「能不能上外网」默认去请求 https://clients3.google.com/generate_204，原生没给出
// 结论时（iOS 就是这样，它只回报网卡连没连上）每 5 秒重试一次。国内这个地址永远不通，
// 于是一直空转、白耗流量。我们只读 isConnected / 网络身份，用不上这个结论，直接关掉；
// 关掉后 isInternetReachable 恒为 false，本文件与全仓都没有读者。
netInfo?.configure?.({ reachabilityShouldRun: () => false });

const listeners = new Set<Listener>();
/** 上一次**采纳过**的状态。首次通知只记账、不广播（那不是「网络刚恢复」）。 */
let current: NetworkSnapshot | null = null;
let pending: NetworkSnapshot | null = null;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let nativeUnsub: (() => void) | null = null;
/** 最近一次 `lost` 的时刻与离开前那张网的签名：判「回来的是不是同一张网」要用。 */
let lastLostAt = 0;
let lastLostSignature = '';
/** 最近一次「同一张网抖了一下」的 restored 时刻；0 表示当前不是这种恢复。 */
let flapRestoredAt = 0;
/**
 * 最近一条原始网络状态里本机的 IP 与子网（只给判「同不同网段」用，别处别碰）。
 * 与 `NetworkSnapshot` 分开维护：那份是给选路看的身份签名，这份是给人判网段用的明细。
 */
let lastAddress: { ipAddress: string | null; subnet: string | null } | null = null;

function flush(): void {
  settleTimer = null;
  const next = pending;
  pending = null;
  if (next === null) return;
  const prev = current;
  current = next;
  const action = networkAction(prev, next);
  if (action === 'none') return;
  // 记「离开」那一刻的身份与时刻；回来时身份没变、离开很短就只是同一张网抖了一下。
  const now = Date.now();
  if (action === 'lost') {
    lastLostAt = now;
    lastLostSignature = prev !== null && prev.connected ? prev.signature : '';
    flapRestoredAt = 0;
  } else if (action === 'restored') {
    flapRestoredAt = isSameNetworkFlap(lastLostSignature, next, lastLostAt, now) ? now : 0;
    lastLostAt = 0;
    lastLostSignature = '';
  }
  for (const listener of [...listeners]) {
    try {
      listener(action, next);
    } catch {
      // 一个订阅方出错不该把别的流一起卡住（网络事件是公共入口）。
    }
  }
}

function onChange(state: NetInfoState): void {
  if (netInfo === null) return;
  const raw = (state as { details?: unknown }).details;
  const details = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
  lastAddress = { ipAddress: text(details.ipAddress), subnet: text(details.subnet) };
  const next = networkSnapshotOf(state);
  // 同一张网反复上报（信号差的时候很常见）连窗口都不用起，否则会一直把采纳往后推。
  if (pending === null && current !== null && networkAction(current, next) === 'none') return;
  pending = next;
  if (settleTimer !== null) clearTimeout(settleTimer);
  settleTimer = setTimeout(flush, NETWORK_SETTLE_MS);
}

/**
 * 现在有没有网。
 *
 * 还没收到过第一条通知时按「有」处理：乐观比悲观好 —— 启动时把流挂在等待网络上，会
 * 让一次本来能成功的连接白白等到第一条回调。
 */
export function isNetworkOnline(): boolean {
  return current === null ? true : current.connected;
}

/**
 * 刚刚那次 `restored` 是不是「同一张网抖了一下」。
 *
 * 订阅方照常收到 `restored` 并让长连接重连；只有昂贵的选路账清理（`noteNetworkChanged`）用这条
 * 判据跳过 —— 同一张网抖一下不换网，上一张网的选路证据、时基、发现节流都还是这张网的事实，
 * 每抖一次就推倒重来一次，等于把抖动放大成一轮轮重探与换路。
 */
export function isRecentFlapRestore(now: number = Date.now()): boolean {
  if (flapRestoredAt <= 0) return false;
  const gap = now - flapRestoredAt;
  return gap >= 0 && gap <= NETWORK_FLAP_MS;
}

/**
 * 现在是不是走蜂窝（只读**刚采纳**的那张网；还没收到过通知时按「不是」处理）。
 *
 * 目前只有一条判据用它：OTA 预下载别在流量上偷偷跑几个兆。
 */
export function isCellularNetwork(): boolean {
  return current?.type === 'cellular';
}

/**
 * 刚采纳那张网的网卡类型；还没收到过通知时回 `null`。
 *
 * 「这张网现在有多吃力」的判据（`viewmodels/network-stress`）要按网卡类型挑阈值，
 * 而那份状态只在这里维护一次 —— 别让每个消费者自己去碰原生模块。
 */
export function currentNetworkType(): string | null {
  return current === null ? null : current.type;
}

/**
 * 本机当前这条网络的 IP 与子网（判「手机和电脑在不在同一个局域网」用）。
 *
 * 还没收到过通知、或系统没给地址/子网时回 `null` —— 判不了就不判，宁可不提示也别乱提示。
 * 只读这里维护的那一份，别让调用方自己去碰原生模块。
 */
export function currentNetworkAddress(): { ipAddress: string | null; subnet: string | null } | null {
  return lastAddress;
}

/**
 * 刚采纳那张网是不是系统标明的计费网络（蜂窝 / 热点）；还没收到过通知时按「不是」。
 *
 * 与 `isCellularNetwork` 分开：`type === 'cellular'` 认的是网卡类别，
 * `isConnectionExpensive` 认的是系统对「这网要花流量钱」的判断（热点、按流量计费的 Wi-Fi）。
 */
export function isExpensiveNetwork(): boolean {
  return current?.expensive === true;
}

/**
 * 主动问一次原生：现在到底有没有网，有变化就当成一次正常的边沿广播出去。
 *
 * 为什么必须有这一条：系统的网络通知只在**变化**时来，而「同一张网」从长时间后台回来
 * 是这条链路上最常见的一种情况 —— Wi-Fi 在锁屏时被系统收走、解锁后又接回来，类型、地址、
 * 子网全都一模一样，两端原生库都把它去重掉（Android 比上一次发出去的值，iOS 比
 * `SCNetworkReachability` 的 flags），一条事件都不会发。于是 `current` 永远停在后台前
 * 最后那句「没网」上：`isNetworkOnline()` 恒假 → 新的 SSE 一出生就静默挂起（不拨号、
 * 不报错、也不留任何定时器）→ 界面看着连着，实际一条消息都不收；发件箱也永远「等待网络」。
 *
 * 返回值是**问完之后**的结论（原生当场答的那一份），方便调用方当场决定要不要重拨。
 * 注意它与订阅者收到的边沿不是同一个时刻：广播仍要走 `NETWORK_SETTLE_MS` 那条稳定窗口，
 * 这里返回的是「刚刚问到的事实」，不是「已经采纳的事实」—— 拿 `isNetworkOnline()` 当返回
 * 值会答成上一次采纳的旧结论，调用方就会在真正有网的第一拍上什么都不做。
 */
export async function recheckNetwork(): Promise<boolean> {
  if (netInfo === null) return true;
  /** 原生当场答的那一份；问不到就是 null（沿用手里那份）。 */
  let asked: boolean | null = null;
  try {
    if (typeof netInfo.refresh === 'function') {
      const state = await netInfo.refresh();
      // `refresh()` 之后库自己也会把新状态派发给订阅者，这里再喂一次是为了兜住
      // 「派发被稳定窗口吃掉」以及没有订阅者的那几段：`onChange` 自己会去重。
      if (state) {
        asked = state.isConnected === true;
        onChange(state);
      }
    }
  } catch {
    // 问不到就沿用手里那份：这条只是加速，不该变成新的失败点。
  }
  return asked ?? isNetworkOnline();
}

/**
 * 订阅「停 / 重拨」。返回取消函数；最后一个订阅方退订时把原生监听也摘掉（NetInfo 的
 * 监听是常驻的，对话页开开关关不该把它攒成一串）。
 */
export function subscribeNetworkChange(listener: Listener): () => void {
  if (netInfo === null) return () => {};
  listeners.add(listener);
  if (nativeUnsub === null) nativeUnsub = netInfo.addEventListener(onChange);
  return () => {
    if (!listeners.delete(listener)) return;
    if (listeners.size > 0) return;
    nativeUnsub?.();
    nativeUnsub = null;
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    pending = null;
  };
}
