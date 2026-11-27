// 2026-11-27：样本改为真实探活往返，不再取业务请求整段耗时（后者混着排队与响应体大小）。
// 修复：network-watch 改命名空间导入，端上 partial 假体缺 subscribeNetworkChange 时也能加载。
/**
 * 「这张网现在有多吃力」的发布层（services/network-stress）。
 *
 * 判据是纯函数（见 `viewmodels/network-stress`），这里只做四件事：
 *  1. 收传输内核喂进来的**真实探活往返**（成功）与传输层失败，滚动保留一小段 —— 不取业务请求的
 *     整段耗时：那里面混着本机排队与响应体大小，重度使用下会把好网判成「慢」；
 *  2. 从 `network-watch` 读刚采纳那张网的类型与「是不是计费网络」；
 *  3. 算出当前档位，**只有档位变化时**才通知订阅者；
 *  4. 系统换网时把上一张网的样本清掉 —— 旧网里的慢与新网无关。
 *
 * 订阅 `network-watch` 的那一半是懒挂的：没有消费者时一个原生监听都不加，老安装包
 * （原生网络模块缺席）上 `currentNetworkType()` 一直是 `null`，判据按 `good` 放行，
 * 行为与没有这一层时完全一样。
 */
// 命名空间导入：端上只补 partial 假体时（守卫只给用到的两个函数）也能加载，订阅缺失就跳过。
import * as networkWatch from './network-watch';
import {
  networkStressTier,
  STRESS_BUFFER,
  successMedianMs,
  type NetworkStress,
  type NetworkStressSample,
} from './viewmodels/network-stress';

type Listener = (tier: NetworkStress) => void;

const samples: NetworkStressSample[] = [];
const listeners = new Set<Listener>();
let tier: NetworkStress = 'good';
/** 懒挂的原生监听；最后一个订阅方走掉时摘掉。 */
let unsubscribeNetwork: (() => void) | null = null;

function publish(): void {
  const next = networkStressTier({
    previous: tier,
    samples,
    type: networkWatch.currentNetworkType(),
    expensive: networkWatch.isExpensiveNetwork(),
  });
  if (next === tier) return;
  tier = next;
  notifyTier();
}

function notifyTier(): void {
  for (const listener of [...listeners]) {
    try {
      listener(tier);
    } catch {
      // 一个消费者出错不该让别的链路跟着停在旧档位上。
    }
  }
}

function push(sample: NetworkStressSample): void {
  samples.push(sample);
  if (samples.length > STRESS_BUFFER) samples.splice(0, samples.length - STRESS_BUFFER);
  publish();
}

/** 一次真实探活往返成功：把内核量到的往返喂进来（不为此多发任何请求，样本来自已有探活）。 */
export function recordNetworkRequestMs(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  push(ms);
}

/** 一发业务请求在传输层失败（所有候选地址都没到达宿主）。 */
export function recordNetworkRequestFailure(): void {
  push(null);
}

/** 当前档位。没有样本 / 没有网卡信息时恒为 `good`。 */
export function currentNetworkStress(): NetworkStress {
  return tier;
}

/**
 * 订阅档位变化。回调**只在变化时**来一次；返回取消函数。
 */
export function subscribeNetworkStress(listener: Listener): () => void {
  listeners.add(listener);
  if (unsubscribeNetwork === null) {
    // 换网 = 换了一条链路，上一张网的样本没有意义。先清样本再重算，档位通常会回到 good。
    unsubscribeNetwork = networkWatch.subscribeNetworkChange?.(() => {
      samples.length = 0;
      publish();
    });
  }
  return () => {
    if (!listeners.delete(listener)) return;
    if (listeners.size > 0) return;
    unsubscribeNetwork?.();
    unsubscribeNetwork = null;
  };
}

/**
 * 最近几发成功请求的中位耗时（毫秒）；没有样本回 0。
 *
 * 采样类消费者（`hooks/useLatencyHistory`）读这个数给自己定节奏：网慢一档节奏就稀一档，
 * 不靠档位跳变。判据本身在 `viewmodels/network-stress` 的 `successMedianMs`。
 */
export function recentMedianMs(): number {
  return successMedianMs(samples);
}
