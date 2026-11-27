/**
 * 网络时基：所有超时、退避、节流都写成**当前链路实测往返的倍数**，不写绝对秒数。
 *
 * 为什么要有这一层：同一个 8 秒，在局域网里等于「一万个往返」（永远不会触发，等于没有超时），
 * 在中转上等于「八个往返」（略慢就误判成断线）。一台手机一天之内要在家里 Wi-Fi、
 * 公司网络、地铁蜂窝、机场公共网之间来回切，链路差着两个数量级 —— 一个常数不可能同时对。
 *
 * 所以这里不定义「请求该等几秒」，只定义「请求该等几个往返」，再按实测往返换算成毫秒。
 *
 * ## 三条不能破的口径
 *
 *  1. **样本只来自实测往返**（`services/net-probe` 量的那套：握手不进窗口、几发取最小）。
 *     业务请求的耗时**不能**进来当样本 —— 它混着响应体大小与宿主现算的时间，把大响应
 *     判成链路慢（`services/route-latency` 的文件头就是这条）。
 *  2. **探活自己的预算不能用这一发的结果算**。用「通了的耗时」去决定「给多久」，冷启动
 *     必然死锁：给得少 → 不通 → 更加给得少。探活预算只认**上一次成功时的样本**，没有就
 *     走保底值。
 *  3. **没有样本时不猜，落回保底值**，且保底值取的就是改造前那套固定数 —— 老设备、冷启动
 *     第一拍、刚换网的前几发，行为与改造前一字不差。自适应是**有证据之后**才接管。
 *
 * ## 为什么样本要清空而不是过期
 *
 * 上一张网里量到的 40ms 与这一张网无关，但「多久算过期」是个时间常数 —— 又一个拍脑袋的
 * 数。这里不设过期时间：换网、改地址的时候整份清空（与 `route-order` 的实测账同一个时机），
 * 结论由**新证据**替换，不由定时器决定。
 *
 * 纯函数模块（`services/viewmodels/` 不许碰 I/O），便于自测。
 */

// 候选探活只参考自身历史，冷探预算不借用当前通道的快样本。
import { medianOf } from './network-stress';

/**
 * 一台手机可能遇到的链路，从回环到很差的中转。
 *
 * 下界 2ms：本机回环与同机局域网真的会量到零点几毫秒，直接拿它当基本单位会算出几十毫秒的
 * 等待，那不是超时，是热循环。
 * 上界 3000ms：再慢的链路也已经到了「用户认定点了没反应」的区间，再往上换算只是把失败
 * 拖得更久。
 */
export const TIMEBASE_FLOOR_MS = 2;
export const TIMEBASE_CEIL_MS = 3_000;

/**
 * 一条样本都还没有时的时基（毫秒）。
 *
 * 它是把改造前那套固定值反推回来的：80 × 100 = 8 秒请求预算、80 × 31 ≈ 2.5 秒可疑预算、
 * 80 × 25 = 2 秒探活预算。取 80 而不是取局域网真实量到的那几毫秒，是因为**没有证据**时
 * 不能假设链路很快 —— 假设快就是假设「一超时就换路」永远不会误伤。
 */
export const TIMEBASE_DEFAULT_MS = 80;

/** 算时基时最多看最近几条样本；再多也只是把很久以前的状态掺进来。 */
export const TIMEBASE_SAMPLES = 7;

/** `viewmodels/network-stress` 的三档，在这里只用来把一个数放大，不改判据本身。 */
export type StressTier = 'good' | 'shaky' | 'dead';

/**
 * 预算的种类。**加一种要在这里登记**，别在调用处各写一份倍数 —— 那正是改造前那个坑：
 * 同一个「局域网预算」在三个文件里有三个值。
 */
export type TimebaseKind =
  /** 一个逻辑请求的总预算（GET 换路共享这一份）。 */
  | 'request'
  /** 可疑通道（还没成功过 / 刚刚失败过）的单发预算。 */
  | 'suspect'
  /** 一次探活（几发取最小）里单发的上限。 */
  | 'probe'
  /** 换网之后「写请求先避开未证实直连」的窗口。 */
  | 'writeGrace'
  /** 两次自动发现之间的最小间隔。 */
  | 'discovery'
  /** 隧道类通道（要先穿一条加密隧道）的单发预算。 */
  | 'tunnel';

/**
 * 每种预算相对时基的倍数与上下界。
 *
 * 倍数怎么来的：**从改造前那套固定值反推**，保证「实测往返 = 时基默认值」时结果与改造前
 * 完全一致。这样这次改造在还没有样本的那几拍上不改变任何行为，只在拿到真实样本之后才开始
 * 按链路伸缩。
 *
 * 上下界不是「再来一组秒数」，而是防两种畸形：倍数乘以一个脏样本（0.2ms 或 5s）算出来的
 * 等待会把健康连接掐掉，或者把失败拖到用户以为死机。
 */
const KIND_TABLE: Record<TimebaseKind, { factor: number; min: number; max: number }> = {
  request: { factor: 100, min: 4_000, max: 30_000 },
  suspect: { factor: 31, min: 1_200, max: 8_000 },
  probe: { factor: 25, min: 800, max: 4_000 },
  writeGrace: { factor: 190, min: 5_000, max: 60_000 },
  discovery: { factor: 250, min: 5_000, max: 120_000 },
  /**
   * 隧道那一档的倍数按**它的基线**算，不是按往返：基线默认 1 秒 × 8 = 8 秒，
   * 正是改造前那个值。量到真实建连耗时之后按同一个倍数伸缩（2 秒建连 → 16 秒预算）。
   */
  tunnel: { factor: 8, min: 4_000, max: 60_000 },
};

/**
 * 隧道那个基线的默认值（毫秒）。
 *
 * 隧道**不能跟着局域网的往返时基走**：它拨的是本机回环地址，但背后要先建一条加密隧道
 * （握手、必要时经中继会合），代价是**建连**而不是往返。用往返倍数换算，它会在正常可用
 * 的情况下被量成超时 —— 改造前那个 8 秒就是为这件事留的。
 *
 * 所以它用自己的基线：第一次连上时量到的建连耗时，之后拿它当参照。没量过就落回这个默认值。
 */
export const TUNNEL_BASELINE_DEFAULT_MS = 1_000;

/** 网况档怎么放大预算：网越糟，给的时间越长（不是越短——越短只会更早误判）。 */
function stressFactor(stress: StressTier | undefined): number {
  if (stress === 'dead') return 2.5;
  if (stress === 'shaky') return 1.5;
  return 1;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * 挑出能用的样本：非数字、负数、非有限值一律当「这一发没量到」。
 *
 * 脏样本只能说明这一发没量出东西，拿它算出来的时基会把健康的连接掐掉。
 */
export function cleanSamples(
  samples: readonly (number | null | undefined)[] | undefined,
): number[] {
  const out: number[] = [];
  for (const value of samples || []) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
    out.push(value);
  }
  return out;
}

/** 时基的输入：都是**已经发生过**的观测，不在这里发任何请求。 */
export interface TimebaseInput {
  /** 最近实测往返（毫秒），从旧到新。只放探活量到的那套数。 */
  samples?: readonly (number | null | undefined)[];
  /** 「这张网现在有多吃力」的当前档位；缺省按 `good`。 */
  stress?: StressTier;
  /** 隧道自学的建连基线（毫秒）；`null` = 还没量到过。 */
  tunnelBaselineMs?: number | null;
}

/**
 * 当前时基（毫秒）：最近几条样本的中位数，掐进上下界。
 *
 * 用中位数不用最小值：最小值是「最顺的那一发」，拿它当整条链路的基本单位会系统性偏乐观，
 * 弱网里每隔几发就误判一次。取最小值的那个量法属于**单次测量内部**（`net-probe` 几发取
 * 最小是去掉网卡唤醒抖动），两层不是一回事。
 *
 * 一条样本都没有时回 `TIMEBASE_DEFAULT_MS`（= 改造前那套固定值）。
 */
export function timebaseMs(input: TimebaseInput = {}): number {
  const clean = cleanSamples(input.samples).slice(-TIMEBASE_SAMPLES);
  if (clean.length === 0) return TIMEBASE_DEFAULT_MS;
  return clamp(medianOf(clean), TIMEBASE_FLOOR_MS, TIMEBASE_CEIL_MS);
}

/**
 * 某一类预算现在该给多少毫秒。
 *
 * @param kind 预算种类（见 `TimebaseKind`）
 * @param input 观测；`request` / `suspect` / `writeGrace` / `discovery` 都用返回时基
 *
 * 隧道那类（`tunnel`）走它自己的基线，与往返时基无关 —— 理由见 `TUNNEL_BASELINE_DEFAULT_MS`。
 */
export function budgetMs(kind: TimebaseKind, input: TimebaseInput = {}): number {
  const { factor, min, max } = KIND_TABLE[kind];
  const base = kind === 'tunnel'
    ? clamp(
      typeof input.tunnelBaselineMs === 'number' && Number.isFinite(input.tunnelBaselineMs) && input.tunnelBaselineMs > 0
        ? input.tunnelBaselineMs
        : TUNNEL_BASELINE_DEFAULT_MS,
      TIMEBASE_FLOOR_MS,
      TIMEBASE_CEIL_MS,
    )
    : timebaseMs(input);
  return Math.round(clamp(base * factor * stressFactor(input.stress), min, max));
}

/** 被测地址自己的探活单发预算；未知地址给冷连接余量，上限与原生一致。 */
export function candidateProbeBudgetMs(measuredMs: number | null | undefined): number {
  if (typeof measuredMs !== 'number' || !Number.isFinite(measuredMs) || measuredMs < 0) return 4_000;
  return Math.round(clamp(measuredMs * 25, 800, 10_000));
}

/**
 * 退避阶梯的第 `index` 格（毫秒），乘法递增。
 *
 * 改造前是一个写死的阶梯 `[1s, 5s, 15s, 30s]`：对局域网太慢（一条断了的地址要等十五秒才
 * 重新试），对中转又太快（一秒后立刻重撞一条正在重启的中转）。同一个常数被套到六种链路
 * 上，本来就不可能都对。
 *
 * 现在基数也来自时基、逐格翻倍，上限跟着时基走 —— 快链路退得快、慢链路退得慢。
 *
 * @param index 第几次连续失败（0 = 第一次）
 */
export function backoffStepMs(index: number, input: TimebaseInput = {}): number {
  const step = Math.max(0, Math.floor(Number.isFinite(index) ? index : 0));
  const base = timebaseMs(input);
  const ceiling = clamp(base * 375, 6_000, 120_000);
  const raw = base * 12 * Math.pow(2, Math.min(step, 8));
  // 下限跟着时基走，不写死：写死一个 400 会把快链路的第 0、1 格压成同一个数（退避就不再
  // 递增）；下限本身要够大，否则一格几十毫秒的等待就是热循环。400 是「再快也不该比这更密」
  // 的那条线，与改造前的第一格同量级。
  const floor = Math.max(400, base * 8);
  return Math.round(clamp(raw * stressFactor(input.stress), Math.min(floor, ceiling), ceiling));
}

/**
 * 把「几发探活」喂成下一轮的时基样本。
 *
 * 探活预算是**用上一轮的结论算的**，这一轮的结论只影响下一轮 —— 用同一发的结果算自己的
 * 预算会死锁（见文件头第 2 条）。
 */
export function nextSamples(
  previous: readonly (number | null | undefined)[] | undefined,
  measuredMs: number | null | undefined,
): number[] {
  const kept = cleanSamples(previous).slice(-(TIMEBASE_SAMPLES - 1));
  if (typeof measuredMs !== 'number' || !Number.isFinite(measuredMs) || measuredMs < 0) return kept;
  return [...kept, measuredMs];
}
