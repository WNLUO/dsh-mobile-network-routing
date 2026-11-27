/**
 * 手机侧的直连隧道（原生 `DSHTailcat`）：把电脑给的一个 tailcat 地址变成本机回环端口。
 *
 * 隧道是 WireGuard 加密的，所以这一跳对外看起来就是一条本机地址 `http://127.0.0.1:<port>`——
 * App 里所有请求代码一行都不用改，选路那边把它当成「最后一条候选」就够了。
 *
 * 原生模块随安装包走（OTA 只换 JS）。旧包上没有它，`canUseTunnel()` 就是给这种情况用的：
 * 调用方据此决定要不要把这条候选算进来，而不是摆一个必然失败的通道。
 *
 * 一把密钥对应一台电脑：客户端私钥跟设备凭据一起存在手机上，电脑那边只认这把公钥。
 * 登记表按**隧道地址**记账：地址本身就是「哪台电脑」的唯一标识，配对与自动接入两条路
 * 会各自算出同一个键，不会出现「同一台电脑两条隧道」。
 */

// 路径诊断保留原生 route 与 DERP region，读取失败按 unknown，不推断直连。
import { NativeModules } from 'react-native';

/** 二维码 / 电脑回给我们的那段隧道信息（`pairing-payload.cjs` 的 `tailcat` 字段）。 */
export interface TailcatInvitation {
  version: number;
  /** tailcat 地址（`tc…`）。它本身是密钥材料，能连上 = 持有者被允许连，所以只存本机。 */
  address: string;
  /** 电脑上那个固定端口（隧道里唯一开放的那个）。 */
  port: number;
  /** 配对窗口的一次性私钥：只在换正式地址那一下用，之后作废。 */
  key?: string;
  /** 配对窗口的证明串。 */
  proof?: string;
  expiresAt?: number;
}

export interface TailcatTunnel {
  handle: number;
  /** 本机回环端口拼出来的 base URL，直接能当请求地址用。 */
  baseUrl: string;
}

interface TailcatNativeModule {
  newClientKey(): string;
  publicKey(privateKey: string): string;
  /**
   * 回 `{"handle":n,"port":p}` 或 `{"error":"<码>"}`。
   *
   * `startAsync` 是新安装包上那条（起隧道要碰网络栈，同步版会卡住 JS 线程）；旧包里只有
   * `start`。两者回的 JSON 一字不差，调用方不用分叉 —— 见 `startTunnel` 里的取法。
   */
  startAsync?(address: string, clientKey: string, remotePort: number): Promise<string>;
  start?(address: string, clientKey: string, remotePort: number): string;
  stop(handle: number): number;
  /** `{"route":"direct"}` / `{"route":"relay","relay":"sfo"}` / `{"error":"<码>"}`。 */
  path(handle: number): Promise<string>;
  diagnose(handle: number): Promise<string>;
}

/** 每次现取：原生模块是 bridge 启动时挂上的，不缓存引用，也能真的测到「没有这个模块」。 */
function native(): TailcatNativeModule | undefined {
  return (NativeModules as { DSHTailcat?: TailcatNativeModule }).DSHTailcat;
}

/** 这条通道在这台手机上到底能不能用（问方法一级：「模块在、方法不在」是真实的安装包）。 */
export function canUseTunnel(): boolean {
  const module = native();
  if (!module || typeof module.stop !== 'function') return false;
  return typeof module.startAsync === 'function' || typeof module.start === 'function';
}

/** 原生回的 JSON 一律先当不可信数据解析：解不出来按失败处理，不让它继续往下流。 */
export function parseNativeReply<T extends object>(text: unknown): (T & { ok: true }) | { ok: false; code: string } {
  if (typeof text !== 'string' || !text) return { ok: false, code: 'unreadable' };
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (value && typeof value === 'object' && typeof value.error === 'string') {
      return { ok: false, code: value.error };
    }
    return { ok: true, ...(value as T) };
  } catch {
    return { ok: false, code: 'unreadable' };
  }
}

/** 一把新的客户端密钥（配对时生成一次，之后长期用）；没有原生模块时回空串。 */
export function newClientKey(): string {
  const module = native();
  if (!module) return '';
  return module.newClientKey() || '';
}

/** 由私钥算公钥（配对时上报给电脑）。 */
export function clientPublicKey(privateKey: string): string {
  const module = native();
  if (!module) return '';
  return module.publicKey(privateKey) || '';
}

/** 现在在跑的隧道（按隧道地址记账；配对窗口那两条临时的不在这里长期停留）。 */
const running = new Map<string, TailcatTunnel>();

/** 临时隧道（配对窗口用的那两条）的键前缀：它们不归「设备」管，清理时跳过。 */
const TRANSIENT = '__';

/**
 * 起隧道（同一条隧道重复调用是幂等的），**异步**。
 *
 * 为什么是 async：新安装包的原生 `start` 改成 Promise（`startAsync`），起隧道要建 WireGuard
 * 与回环监听 —— 老同步版把这段放在 JS 线程上，连接主路径上就是一次看得见的僵住。旧包里只有
 * 同步 `start`，这里退回它（行为与从前一致，只是那次仍然会卡）。
 *
 * 失败一律返回 null 并留一条诊断：这条路只是候选之一，起不来就当作没有它，
 * 不让一次失败把整台设备的连接拖下水。
 *
 * **并发下也只起一条**：两条同 `link` 的调用同时进来时，后到的那条等前一条落定再复用——
 * 原生那边有登记表能接住重复 start，但 JS 这份 `running` 里没有的话，两边的句柄会各记各的。
 */
const inflight = new Map<string, { generation: number; task: Promise<TailcatTunnel | null> }>();
const generations = new Map<string, number>();

export async function startTunnel(
  link: string,
  invitation: TailcatInvitation,
  clientKey: string,
): Promise<TailcatTunnel | null> {
  const generation = generations.get(link) ?? 0;
  const pending = inflight.get(link);
  if (pending) {
    const result = await pending.task;
    if ((generations.get(link) ?? 0) !== generation) return null;
    if (pending.generation === generation) return result;
    return startTunnel(link, invitation, clientKey);
  }
  const existing = running.get(link);
  if (existing) return existing;
  // 清理挂在**登记之后**：旧包里走同步 `start` 时，下面那个 async 体会在 `inflight.set`
  // 之前就跑完全程 —— 把删除写在 `finally` 里的话，那一次删除跑在登记之前，登记就永久留着，
  // 下一次同 link 的调用会拿到一个早已 resolved 的旧 Promise（隧道没进 `running`，谁都不知道）。
  const task = (async (): Promise<TailcatTunnel | null> => {
    const module = native();
    if (!module) return null;
    if (!invitation || typeof invitation.address !== 'string' || invitation.address === '') return null;
    if (!/^privkey:[0-9a-f]{64}$/.test(clientKey)) return null;
    const port = Number.isInteger(invitation.port) ? invitation.port : 0;
    if (port <= 0) return null;
    // 原生那条：新包走 `startAsync`（不占 JS 线程），旧包退回同步 `start`。
    let raw: unknown;
    if (typeof module.startAsync === 'function') {
      raw = await module.startAsync(invitation.address, clientKey, port);
    } else if (typeof module.start === 'function') {
      raw = module.start(invitation.address, clientKey, port);
    } else {
      return null;
    }
    const reply = parseNativeReply<{ handle?: number; port?: number }>(raw);
    if (!reply.ok || !Number.isInteger(reply.handle) || !Number.isInteger(reply.port) || !reply.port) {
      return null;
    }
    if ((generations.get(link) ?? 0) !== generation) {
      try { module.stop(reply.handle as number); } catch { /* 只收回本次过期返回的句柄。 */ }
      return null;
    }
    const tunnel: TailcatTunnel = {
      handle: reply.handle as number,
      baseUrl: `http://127.0.0.1:${reply.port}`,
    };
    running.set(link, tunnel);
    return tunnel;
  })().catch(() => null);
  const entry = { generation, task };
  inflight.set(link, entry);
  const cleanup = () => {
    if (inflight.get(link) === entry) inflight.delete(link);
  };
  // 成功与失败都要清：挂在这一发自己的 promise 上，顺序必然是「先登记、后清理」。
  void task.then(cleanup, cleanup);
  return task;
}

/** 这条隧道现在在不在跑；在跑就给回它的回环地址，不在就是空串。 */
export function tunnelBaseUrl(link: string): string {
  return running.get(link)?.baseUrl ?? '';
}

/** 停掉一条隧道（电脑换了地址、设备被删、用户手动断开时调）。 */
export function stopTunnel(link: string): void {
  generations.set(link, (generations.get(link) ?? 0) + 1);
  const tunnel = running.get(link);
  running.delete(link);
  if (!tunnel) return;
  const module = native();
  if (module) {
    try {
      module.stop(tunnel.handle);
    } catch {
      /* 已经没了 */
    }
  }
}

/**
 * 收掉「已经没人要」的隧道：传进来的这批地址是设备表里仍然配着的，其余一律停掉。
 *
 * 设备删了、或者换了电脑，旧的那条不能留——WireGuard 连接是进程级的，留着就是一条
 * 一直在跑的空隧道；同一台电脑两条隧道还会让两边都拿不到稳定路径。
 */
export function stopOrphanTunnels(keep: Iterable<string>): void {
  const alive = new Set(keep);
  for (const link of new Set([...running.keys(), ...inflight.keys()])) {
    if (link.startsWith(TRANSIENT)) continue;
    if (!alive.has(link)) stopTunnel(link);
  }
}

/**
 * 当前走的是直连还是中继——只用来在界面上说一句实话，失败不影响隧道。
 *
 * 它是异步的：这个答案要等电脑回一个 disco ping，同步会卡住 JS（原生那边同理，见 TailcatModule）。
 */
export interface TunnelPathState { route: 'direct' | 'relay' | 'unknown'; relay?: string }

export async function tunnelPathState(link: string): Promise<TunnelPathState> {
  const tunnel = running.get(link);
  const module = native();
  if (!tunnel || !module || typeof module.path !== 'function') return { route: 'unknown' };
  try {
    const reply = parseNativeReply<{ route?: string; relay?: string }>(await module.path(tunnel.handle));
    if (!reply.ok || running.get(link) !== tunnel) return { route: 'unknown' };
    const route = reply.route === 'direct' || reply.route === 'relay' ? reply.route : 'unknown';
    return { route, ...(route === 'relay' && typeof reply.relay === 'string' && reply.relay ? { relay: reply.relay } : {}) };
  } catch {
    return { route: 'unknown' };
  }
}

export async function tunnelPath(link: string): Promise<'direct' | 'relay' | 'unknown'> {
  return (await tunnelPathState(link)).route;
}

/**
 * 交给原生后台监控的那三格（地址 / 密钥 / 端口）。
 *
 * 后台服务是原生自己发请求的，进程被系统重建之后 JS 还不在 —— 它只拿到一份落盘配置，
 * 而里面那条回环地址是上一代的端口，早没人听了。把这三样一起交给它，它就能自己把隧道
 * 重建起来（见 `TaskKeepAliveService.ensureTunnels` / Android `TailcatTunnels`）。
 *
 * 没配隧道就回空对象：原生按「没有这条通道」处理，与老设备一个样子。
 */
export function tunnelMonitorFields(session: {
  tailcat?: { address: string; port: number };
  tailcatKey?: string;
}): { tunnelAddress?: string; tunnelKey?: string; tunnelPort?: number } {
  const tailcat = session.tailcat;
  const key = session.tailcatKey;
  if (!tailcat || !key || !tailcat.address) return {};
  if (!Number.isInteger(tailcat.port) || tailcat.port <= 0) return {};
  return { tunnelAddress: tailcat.address, tunnelKey: key, tunnelPort: tailcat.port };
}
