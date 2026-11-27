/**
 * 手机侧的点对点隧道（P2P）：原生 `DSHP2P` 的包装。
 *
 * 对外交回一个本机回环地址 `http://127.0.0.1:<port>`，App 里所有请求代码一行都不用改 ——
 * 与直连隧道（`tailcat-tunnel`）同一条形状。区别只在：那条要经中继会合，这条两端直接打洞，
 * 打通之后数据面完全不经过任何服务器。
 *
 * 原生模块随安装包走（OTA 只换 JS）。旧包上没有它时 `canUseP2P()` 回假，调用方据此决定
 * 要不要把这条候选算进来，而不是摆一条必然失败的通道。
 *
 * 一把密钥对应一台电脑：手机在配对时生成一对，私钥跟设备凭据一起存，电脑那头只认这把公钥。
 */

// 未就绪 P2P 在原 socket 接纳新对端候选，健康直连继续复用且迟到更新不得跨网络代次。
import { NativeModules } from 'react-native';

/** 电脑在二维码 / 配对响应里给我们的那段 P2P 信息。 */
export interface P2PInvitation {
  /** 电脑的公钥（base64）。手机据此确认「对面是那台电脑」。 */
  peerKey: string;
  /** 电脑在隧道里听的端口。 */
  port: number;
  /** 电脑自己探到的公网候选（`ip:port`），打洞时要往这些地址打。 */
  candidates: string[];
  /** 同一个局域网里可以直接连的候选，优先试。 */
  localCandidates?: string[];
}

export interface P2PTunnel {
  handle: number;
  /** 本机回环端口拼出来的 base URL，直接能当请求地址用。 */
  baseUrl: string;
  /** 我自己从外面看的打洞候选 —— **要报给电脑**，否则只有单向、打不通。 */
  candidates: string[];
  /**
   * 这条隧道最近接纳了**电脑哪一份候选** —— 复用判据只跟它比。
   *
   * 早先这里拿 `candidates`（我自己的）去比会合换回来的那份（电脑的），两个东西天生不同，
   * 于是「候选没变就复用」永远不成立：每一轮会合都把隧道停掉重开，打洞的洞每分钟白踢一次，
   * 用户感受到的是「一会儿通一会儿断」。判据必须两边都是电脑的候选。
   */
  startedWith: string[];
  localTargets: string[];
  /** 是否读到带候选与健康有效期的原生契约；null 表示本代尚未读取。 */
  snapshotSupported: boolean | null;
  snapshot: P2PDiagnostic | null;
}

export interface P2PDiagnostic {
  path: P2PPath;
  peer: string;
  error: string;
  attempts: number;
  candidates: string[];
  candidateMaxAgeMs: number;
  healthMaxAgeMs: number;
  mtu: number;
}

export interface P2PSessionSource {
  p2p?: { privateKey: string; peerKey: string; port: number; candidates?: string[]; localCandidates?: string[]; ownCandidates?: string[] };
  p2pBaseUrl?: string;
  baseUrl?: string;
  p2pNote?: string;
}

const CANDIDATE_MAX_AGE_MS = 30_000;
const HEALTH_MAX_AGE_MS = 180_000;

interface P2PNativeModule {
  /** 回 `{"private":"…","public":"…"}`。 */
  newKeyPair(): string;
  /** 由私钥推公钥，回 `{"public":"…"}`（老设备补公钥用）。 */
  publicKey(privateKey: string): string;
  /**
   * 回 `{"handle":n,"url":"…"}` 或 `{"error":"<码>"}`。
   *
   * `startAsync` 是新安装包上那条（起隧道要碰网络栈，同步版会卡住 JS 线程）；旧包里只有
   * `start`。回的 JSON 一字不差，调用方不用分叉。
   */
  startAsync?(
    privateKey: string,
    peerKey: string,
    peerCandidates: string,
    peerLocalCandidates: string,
    remotePort: number,
  ): Promise<string>;
  start?(
    privateKey: string,
    peerKey: string,
    peerCandidates: string,
    peerLocalCandidates: string,
    remotePort: number,
  ): string;
  /** 同一 UDP socket 更新对端目标；旧安装包没有此方法，保留原复用策略。 */
  updateCandidates?(handle: number, peerCandidates: string, peerLocalCandidates: string): Promise<string>;
  stop(handle: number): number;
  /** 我自己的打洞候选（JSON 数组串）。 */
  candidates(handle: number): string;
  /** `direct` / `failed` / `punching` / `waiting` / `unknown`。这条通道没有「经中继」那一档。 */
  path(handle: number): string;
  diagnose(handle: number): Promise<string>;
}

/**
 * 这条通道此刻的结论。
 *
 * `direct` 只在本地认证健康仍新鲜时成立，失效后可退回 `punching` / `failed`；
 * `punching` 是「我这边在主动打洞」，`waiting` 是「我这边没有
 * 对端候选、站着等人来打」。后两种都不是「通了」，但界面必须分得开 —— 都折成 `unknown`
 * 的话，用户只能看到一个说不清的「正在打洞」或者干脆一句「未配置」。
 */
export type P2PPath = 'direct' | 'failed' | 'punching' | 'waiting' | 'unknown';

/** 每次现取：原生模块是 bridge 启动时挂上的，不缓存引用，也能真的测到「没有这个模块」。 */
function native(): P2PNativeModule | undefined {
  return (NativeModules as { DSHP2P?: P2PNativeModule }).DSHP2P;
}

/** 这条通道在这台手机上到底能不能用（问方法一级：「模块在、方法不在」是真实的安装包）。 */
export function canUseP2P(): boolean {
  const module = native();
  if (!module || typeof module.stop !== 'function' || typeof module.path !== 'function'
    || typeof module.diagnose !== 'function') return false;
  return typeof module.startAsync === 'function' || typeof module.start === 'function';
}

/** 原生回的 JSON 一律先当不可信数据解析：解不出来按失败处理，不让它继续往下流。 */
function parseNativeReply<T extends object>(text: unknown): (T & { ok: true }) | { ok: false; code: string } {
  if (typeof text !== 'string' || !text) return { ok: false, code: 'unreadable' };
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed?.error === 'string') return { ok: false, code: parsed.error };
    return { ok: true, ...(parsed as T) };
  } catch {
    return { ok: false, code: 'unreadable' };
  }
}

/**
 * 生成一对新的密钥。
 *
 * 拿到 `null` 说明这台手机的安装包还没有这个原生模块——配对流程据此跳过 P2P 那一段，
 * 而不是让整次配对失败（老包配新电脑是受支持的组合）。
 */
export function newP2PKeyPair(): { privateKey: string; publicKey: string } | null {
  const module = native();
  if (!module || typeof module.newKeyPair !== 'function') return null;
  const parsed = parseNativeReply<{ private: unknown; public: unknown }>(module.newKeyPair());
  if (!parsed.ok) return null;
  const privateKey = typeof parsed.private === 'string' ? parsed.private : '';
  const publicKey = typeof parsed.public === 'string' ? parsed.public : '';
  if (!privateKey || !publicKey) return null;
  return { privateKey, publicKey };
}

/**
 * 由私钥推回公钥（老设备补身份用）。
 *
 * 有一版配对只把私钥存进了会话、公钥没存，于是会合时报不出自己的公钥、电脑那头配不出
 * 对端。公钥本来就能从私钥算出来，算一次补上即可，不必让用户重新扫码。
 */
export function p2pPublicKeyFrom(privateKey: string): string {
  const module = native();
  if (!module || typeof module.publicKey !== 'function' || !privateKey) return '';
  try {
    const parsed = parseNativeReply<{ public: unknown }>(module.publicKey(privateKey));
    if (!parsed.ok) return '';
    return typeof parsed.public === 'string' ? parsed.public : '';
  } catch {
    return '';
  }
}

/** 原生回的候选可能是数组、也可能是 JSON 串：两种都收，坏形状丢掉。 */
function normalizeCandidates(value: unknown): string[] {
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 64)
    .slice(0, 16);
}

/** 已经起来的隧道，按「对端公钥 + 端口」记账（与原生那张登记表同一口径）。 */
const tunnels = new Map<string, P2PTunnel>();
const inflight = new Map<string, { network: number; task: Promise<P2PTunnel | null> }>();
const generations = new Map<string, number>();
// 只保留业务曾用入口与最近退役入口，未承载业务的重试不能盖掉仍存于 baseUrl 的地址。
const retiredAddresses = new WeakMap<P2PSessionSource, { business: string; previous: string }>();
function rememberRetiredAddress(session: P2PSessionSource): void {
  const active = String(session.baseUrl || '').replace(/\/+$/, '');
  const current = String(session.p2pBaseUrl || '').replace(/\/+$/, '');
  if (!current) return;
  const retired = retiredAddresses.get(session);
  retiredAddresses.set(session, { business: active === current ? current : retired?.business || current, previous: current });
}
export function p2pAddressKnown(session: P2PSessionSource, url: string): boolean {
  const norm = (value?: string) => String(value || '').replace(/\/+$/, '');
  const retired = retiredAddresses.get(session);
  return !!url && [norm(session.p2pBaseUrl), retired?.business, retired?.previous].includes(norm(url));
}
/** 换网后使尚在途的会合结果失效。 */
let networkGeneration = 0;
let networkAvailable = true;
export function p2pNetworkGeneration(): number { return networkGeneration; }
function tunnelKey(peerKey: string, port: number): string {
  return `${peerKey}|${port}`;
}

/**
 * 按电脑给的身份拉起（或复用）一条隧道，**异步**。
 *
 * 幂等：同一个对端重复调用直接回原来那条。原生那边也有同一份登记表，这里是第二道——
 * 少一道的话每次进网络页都会多一次跨语言调用，而且返回值还得自己对齐。
 *
 * 为什么是 async：新安装包的原生 `start` 改成 Promise（`startAsync`），起隧道要建 WireGuard
 * 与环回监听；老同步版把这段放在 JS 线程上。旧包里只有同步 `start`，这里退回它。
 */
export async function startP2PTunnel(invite: P2PInvitation, privateKey: string): Promise<P2PTunnel | null> {
  const key = tunnelKey(String(invite.peerKey || '').trim(), Number(invite.port));
  const pending = inflight.get(key);
  if (pending) {
    const result = await pending.task;
    if (!result && pending.network === networkGeneration) return null;
    return startP2PTunnel(invite, privateKey);
  }
  const task = startP2POnce(invite, privateKey).catch(() => null);
  const entry = { network: networkGeneration, task };
  inflight.set(key, entry);
  const cleanup = () => { if (inflight.get(key) === entry) inflight.delete(key); };
  void task.then(cleanup, cleanup);
  return task;
}

async function startP2POnce(invite: P2PInvitation, privateKey: string): Promise<P2PTunnel | null> {
  const module = native();
  if (!module || !canUseP2P() || !networkAvailable) return null;
  if (typeof module.startAsync !== 'function' && typeof module.start !== 'function') return null;
  const peerKey = String(invite.peerKey || '').trim();
  const port = Number(invite.port);
  if (!peerKey || !Number.isFinite(port) || port <= 0) return null;
  if (!privateKey) return null;

  const key = tunnelKey(peerKey, port);
  // 电脑这一轮给的候选 ——**复用判据比的只能是这一份**。
  const incoming = Array.isArray(invite.candidates)
    ? invite.candidates.filter((item): item is string => typeof item === 'string')
    : [];
  const incomingLocal = Array.isArray(invite.localCandidates)
    ? invite.localCandidates.filter((item): item is string => typeof item === 'string')
    : [];
  const existing = tunnels.get(key);
  // **比的是 `startedWith`（起这条隧道时用的电脑候选），不是 `candidates`。**
  //
  // 后者是我自己的出口地址，天然跟电脑给的整数不同，拿它比等于「永远不一致」，每一轮会合
  // 都会把打通的洞停掉重开 —— 用户感受到的就是「一分钟断一次」。判据两边必须都是电脑的候选。
  const sameCandidates = existing
    && existing.startedWith.length === incoming.length
    && existing.startedWith.every((item) => incoming.includes(item))
    && existing.localTargets.length === incomingLocal.length
    && existing.localTargets.every((item) => incomingLocal.includes(item));
  const failed = existing && p2pPath(existing.handle) === 'failed';
  if (existing && !failed && sameCandidates) return existing;
  // 已认证直连靠 WireGuard 漫游，不因会合地址抖动改端口或重启打洞。
  if (existing && p2pPath(existing.handle) === 'direct') return existing;
  if (existing && !sameCandidates && incoming.length + incomingLocal.length > 0
    && typeof module.updateCandidates === 'function') {
    const network = networkGeneration;
    const generation = generations.get(key) ?? 0;
    try {
      const reply = parseNativeReply<{ updated: boolean }>(await module.updateCandidates(
        existing.handle, incoming.join(','), incomingLocal.join(','),
      ));
      if (network !== networkGeneration || (generations.get(key) ?? 0) !== generation
        || tunnels.get(key) !== existing) return null;
      if (reply.ok && reply.updated === true) {
        existing.startedWith = incoming;
        existing.localTargets = incomingLocal;
        await readP2PDiagnostic(existing);
      }
    } catch { /* 下一次会合再交接目标，不重建刚报给电脑的本机端口。 */ }
    return network === networkGeneration && tunnels.get(key) === existing ? existing : null;
  }
  // 旧包没有同 socket 更新接口时维持原策略，避免两端互相追逐新端口。
  if (existing && existing.startedWith.length > 0 && !failed) return existing;
  if (existing) stopP2PTunnel(peerKey, port);
  const generation = generations.get(key) ?? 0;

  const candidates = Array.isArray(invite.candidates)
    ? invite.candidates.filter((item): item is string => typeof item === 'string').join(',')
    : '';
  const localCandidates = Array.isArray(invite.localCandidates)
    ? invite.localCandidates.filter((item): item is string => typeof item === 'string').join(',')
    : '';

  // 新包走 `startAsync`（不占 JS 线程），旧包退回同步 `start`。
  const raw = typeof module.startAsync === 'function'
    ? await module.startAsync(privateKey, peerKey, candidates, localCandidates, port)
    : module.start!(privateKey, peerKey, candidates, localCandidates, port);
  const parsed = parseNativeReply<{ handle: unknown; url: unknown; candidates: unknown }>(raw);
  if (!parsed.ok) return null;
  const handle = Number(parsed.handle);
  const baseUrl = typeof parsed.url === 'string' ? parsed.url : '';
  if (!Number.isFinite(handle) || handle <= 0 || !baseUrl) return null;
  if ((generations.get(key) ?? 0) !== generation) {
    try { module.stop(handle); } catch { /* 已失效的本代句柄。 */ }
    return null;
  }

  const tunnel: P2PTunnel = {
    handle,
    baseUrl,
    candidates: normalizeCandidates(parsed.candidates),
    startedWith: incoming,
    localTargets: incomingLocal,
    snapshotSupported: null,
    snapshot: null,
  };
  tunnels.set(key, tunnel);
  await readP2PDiagnostic(tunnel);
  return tunnels.get(key) === tunnel ? tunnel : null;
}

/** 只读原生维护的当前网卡与未过期映射；这一读不会强制 STUN。 */
async function readP2PDiagnostic(tunnel: P2PTunnel): Promise<P2PDiagnostic | null> {
  const module = native();
  if (!module || typeof module.diagnose !== 'function') return null;
  try {
    // Diagnose 的 error 是隧道状态的一部分，不能套用 start 的「有 error 即失败」解析器。
    const value: unknown = JSON.parse(await module.diagnose(tunnel.handle));
    const reply = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    if (reply.error === 'no-peer' && reply.path === undefined) {
      for (const [key, live] of tunnels) if (live === tunnel) tunnels.delete(key);
      tunnel.snapshot = null; tunnel.candidates = [];
      return null;
    }
    const supported = Array.isArray(reply.candidates) && reply.candidateMaxAgeMs === CANDIDATE_MAX_AGE_MS
      && reply.healthMaxAgeMs === HEALTH_MAX_AGE_MS && reply.mtu === 1200;
    tunnel.snapshotSupported = supported;
    if (!supported) {
      unsupportedSnapshots.add(module);
      tunnel.snapshot = null; tunnel.candidates = []; return null;
    }
    unsupportedSnapshots.delete(module);
    const snapshot: P2PDiagnostic = {
      path: normalizePath(reply.path), peer: typeof reply.peer === 'string' ? reply.peer : '',
      error: typeof reply.error === 'string' ? reply.error : '',
      attempts: typeof reply.attempts === 'number' ? reply.attempts : 0,
      candidates: normalizeCandidates(reply.candidates),
      candidateMaxAgeMs: CANDIDATE_MAX_AGE_MS, healthMaxAgeMs: HEALTH_MAX_AGE_MS, mtu: 1200,
    };
    tunnel.snapshot = snapshot;
    tunnel.candidates = snapshot.candidates;
    return snapshot;
  } catch {
    tunnel.snapshot = null;
    tunnel.candidates = [];
    return null;
  }
}

/** 旧包缺现场契约时只保留配置，不维持会合空转。 */
const unsupportedSnapshots = new WeakSet<P2PNativeModule>();
export function p2pCanRendezvous(session: P2PSessionSource): boolean {
  const module = native();
  if (!canUseP2P() || !module || !networkAvailable || unsupportedSnapshots.has(module)) return false;
  const slot = session.p2p;
  return !slot || p2pTunnelFor(slot.peerKey, slot.port)?.snapshotSupported !== false;
}

/** 本机 path 每读都由原生核对认证健康；不采信宿主心跳缓存的 direct。 */
export function p2pRouteReady(session: P2PSessionSource, url = session.p2pBaseUrl): boolean {
  const slot = session.p2p;
  const tunnel = slot && p2pTunnelFor(slot.peerKey, slot.port);
  return !!tunnel && tunnel.snapshotSupported === true
    && String(url || '').replace(/\/+$/, '') === tunnel.baseUrl
    && p2pPath(tunnel.handle) === 'direct';
}

/** 给诊断读取真实的本地状态与最近现场；start 成功不等于 direct。 */
export function p2pState(session: P2PSessionSource): { path: P2PPath; reason: string; diagnostic: P2PDiagnostic | null } {
  const slot = session.p2p;
  const tunnel = slot && p2pTunnelFor(slot.peerKey, slot.port);
  if (!tunnel) return { path: 'unknown', reason: canUseP2P() ? 'not-started' : 'noModule', diagnostic: null };
  if (tunnel.snapshotSupported !== true) return { path: 'unknown', reason: 'unsupported-health', diagnostic: null };
  const path = p2pPath(tunnel.handle);
  return { path, reason: path === 'failed' ? (tunnel.snapshot?.path === 'failed' && tunnel.snapshot.error) || 'failed' : '', diagnostic: tunnel.snapshot };
}

export async function readP2PState(session: P2PSessionSource): Promise<ReturnType<typeof p2pState>> {
  const slot = session.p2p;
  const tunnel = slot && p2pTunnelFor(slot.peerKey, slot.port);
  if (tunnel) await readP2PDiagnostic(tunnel);
  return p2pState(session);
}

/** 会合前取得本机候选快照；没有本半边时先起隧道，不沿用上一张网的 ownCandidates。 */
export async function ensureOwnCandidates(session: P2PSessionSource): Promise<string[]> {
  const slot = session.p2p;
  if (!slot || !slot.privateKey || !slot.peerKey || !Number.isFinite(slot.port) || slot.port <= 0) return [];
  const generation = networkGeneration;
  const started = await startP2PTunnel({
    peerKey: slot.peerKey,
    port: slot.port,
    candidates: slot.candidates || [],
    localCandidates: slot.localCandidates || [],
  }, slot.privateKey);
  if (!started || networkGeneration !== generation || session.p2p !== slot) return [];
  const snapshot = await readP2PDiagnostic(started);
  if (networkGeneration !== generation || session.p2p !== slot
    || p2pTunnelFor(slot.peerKey, slot.port) !== started) return [];
  if (session.p2pBaseUrl && session.p2pBaseUrl !== started.baseUrl) rememberRetiredAddress(session);
  session.p2pBaseUrl = started.baseUrl;
  slot.ownCandidates = snapshot?.candidates || [];
  return slot.ownCandidates;
}

/** 真换网先作废地址与在途结果，再 stop；恢复时 start 会重建 socket 并真实 STUN。 */
export function invalidateP2PNetwork(sessions: Iterable<P2PSessionSource>, connected = true): void {
  networkGeneration += 1;
  networkAvailable = connected;
  const keys = new Set([...tunnels.keys(), ...inflight.keys()]);
  for (const key of keys) {
    const tunnel = tunnels.get(key);
    generations.set(key, (generations.get(key) ?? 0) + 1);
    tunnels.delete(key);
    if (tunnel) { try { native()?.stop(tunnel.handle); } catch { /* 已收回。 */ } }
  }
  for (const session of sessions) {
    rememberRetiredAddress(session);
    delete session.p2pBaseUrl;
    if (session.p2p) session.p2p.ownCandidates = [];
  }
}

/** 停掉一条（按对端）。重复调用是空操作。 */
export function stopP2PTunnel(peerKey: string, port: number): void {
  const module = native();
  const key = tunnelKey(String(peerKey || '').trim(), Number(port));
  generations.set(key, (generations.get(key) ?? 0) + 1);
  const tunnel = tunnels.get(key);
  tunnels.delete(key);
  if (!tunnel) return;
  try {
    module?.stop(tunnel.handle);
  } catch {
    // 停失败不改账：原生那边自己也有一份登记表，重复停是空操作。
  }
}

/**
 * 收掉「已经没人要」的隧道：传进来的这批键（`peerKey|port`）是设备表里仍然配着的，其余一律停掉。
 *
 * 设备删了、或者换了电脑，旧的那条不能留：WireGuard 连接是进程级的，留着就是一条一直在
 * 跑的隧道；同一台电脑两条隧道还会让两边都拿不到稳定路径。
 */
export function stopOrphanP2P(keep: Iterable<string>): void {
  const alive = new Set(keep);
  for (const key of new Set([...tunnels.keys(), ...inflight.keys()])) {
    if (alive.has(key)) continue;
    const split = key.lastIndexOf('|');
    stopP2PTunnel(key.slice(0, split), Number(key.slice(split + 1)));
  }
}

/** 这台设备现在有没有一条在跑的 P2P 隧道（按本机地址判断，与 `p2pBaseUrl` 同一份）。 */
export function p2pTunnelFor(peerKey: string | undefined, port: number | undefined): P2PTunnel | null {
  if (!peerKey || !port) return null;
  return tunnels.get(tunnelKey(String(peerKey).trim(), Number(port))) || null;
}

/**
 * 这条隧道此刻的五态结论；原生每读会重新核对认证健康。
 *
 * 与 tailcat 的 `path()` 不同，这个不用等电脑回话——打洞结果早就存在 Go 那边，读一个字段
 * 就回来了，所以是同步的。没有原生模块或没有句柄时回 `unknown`。
 */
function normalizePath(value: unknown): P2PPath {
  return value === 'direct' || value === 'failed' || value === 'punching' || value === 'waiting' ? value : 'unknown';
}

export function p2pPath(handle: number): P2PPath {
  const module = native();
  if (!module || typeof module.path !== 'function') return 'unknown';
  const tunnel = [...tunnels.values()].find((entry) => entry.handle === handle);
  // 旧库的 direct 可能只表示 UDP 打洞，缺少新健康契约时不能宣传数据面已通。
  if (!tunnel || tunnel.snapshotSupported !== true || !networkAvailable) return 'unknown';
  try { return normalizePath(module.path(handle)); } catch { return 'unknown'; }
}

/**
 * 把 P2P 的五样交给原生后台（与 `tailcat-tunnel` 的 `tunnelMonitorFields` 同一件事）。
 *
 * 安卓的后台提醒是**原生自己发请求**的：进程被系统重建、手机重启之后 JS 还不在，而候选里
 * 那条 `127.0.0.1:<上一代的端口>` 早就没人听了。把这几样一起交给它，它就能自己接回去
 * （见 `TaskKeepAliveService.ensureP2P`）。没配过就回空对象，原生按「没有这条通道」处理。
 */
export function p2pMonitorFields(session: {
  p2p?: { privateKey: string; peerKey: string; port: number; candidates?: string[]; localCandidates?: string[] };
}): {
  p2pPrivateKey?: string;
  p2pPeerKey?: string;
  p2pPort?: number;
  p2pCandidates?: string;
  p2pLocalCandidates?: string;
} {
  const p2p = session.p2p;
  if (!p2p || !p2p.privateKey || !p2p.peerKey) return {};
  if (!Number.isInteger(p2p.port) || p2p.port <= 0) return {};
  return {
    p2pPrivateKey: p2p.privateKey,
    p2pPeerKey: p2p.peerKey,
    p2pPort: p2p.port,
    // 原生那边收的是逗号分隔的整串（跨桥只传基本类型），拼法在 Go 侧再拆。
    p2pCandidates: Array.isArray(p2p.candidates) ? p2p.candidates.join(',') : '',
    p2pLocalCandidates: Array.isArray(p2p.localCandidates) ? p2p.localCandidates.join(',') : '',
  };
}

/**
 * 一次会合的结果。
 *
 * `available: false` 是**正常结局**：这台电脑没装 P2P 助手、或者它那半边起不来。
 * 调用方据此把这条通道当作「这次没有」，而不是当成错误。
 */
export interface P2PRendezvousResult {
  available: boolean;
  /** 电脑在隧道里听的那个端口（手机拨它）。 */
  port?: number;
  /** 电脑自己的打洞候选 —— **没有这一份就打不通**。 */
  candidates?: string[];
  /**
   * 电脑那把公钥 —— **必须原样交上去**。
   *
   * 会合回包里本来就有这一格（`lib/p2p/rendezvous.cjs` 回的 `publicKey`），但这里早先没有
   * 承它的字段，于是它只活在原始响应里、到调用方手上就没了：`adoptP2P` 拿
   * `reply.publicKey` 取到 undefined，又因为没有旧会话的 `peerKey` 可以退，当场判
   * 「不可用」并返回 —— 隧道一次都没起过，所以日志里连这条通道的请求都看不到，
   * 而会合本身是成功的（200、有端口、有候选）。
   */
  publicKey?: string;
  /**
   * 不可用的原因。**这几种必须分开说**：
   *   - `busy`：电脑上这条通道被**另一台手机**占着（它一次只服务一个对端）。这不是
   *     「连不上」，等原来那台退出、或者去关掉它就行 —— 用户看到「连不上」会去查网络，
   *     方向全错。
   *   - `unreachable`：这一发根本没送到（电脑不在、这条链路断了）。
   *   - `p2p-unavailable` / `start-failed` / `no-candidates` / `bad-port`：电脑那头没有这条
   *     通道，或者它自己那半边起不来。
   */
  reason?: string;
}

/**
 * 发起一次会合：把本机的打洞候选报给电脑，换回电脑的候选。
 *
 * 这是整条通道的**命门**：两端各自知道自己的出口地址，但彼此不知道对方的；不换这一下，
 * 双方都只能往空气里发包。它借的是已经通着的那条链路（局域网 / 中转 / 直连隧道都能承载
 * 这一发），只传几十个字节，不搬任何业务数据 —— 所以它不构成「一台服务器」。
 *
 * 传 `send` 而不是自己发请求：这一层不碰 I/O，守卫才能在裸 Node 里跑；也能让调用方复用它
 * 手上那个已经选好路、带好了凭据的传输内核。
 */
export async function requestP2PRendezvous(
  send: (body: unknown) => Promise<unknown>,
  local: {
    candidates: string[];
    localCandidates?: string[];
    phonePublicKey?: string;
    /**
     * 这一发**走的是哪条链路**（`lan` / `relay` / `tunnel` …）。
     *
     * 插件那边不落盘，事后只能翻设备 logcat，所以日志必须自己说清楚：链路、报出去几条候选、
     * 回的是什么。早先只打「会合成功」或「不可用」，照着看根本分不出「局域网没通所以走了
     * 中转」与「根本没送出去」。
     */
    via?: string;
  },
): Promise<P2PRendezvousResult> {
  const via = local.via || 'unknown';
  const mine = Array.isArray(local.candidates) ? local.candidates.length : 0;
  let raw: unknown;
  try {
    raw = await send({
      // **不许带 `peerKey`**：会话里那一格是**电脑的公钥**（配对时从二维码拿的），报回去等于
      // 告诉电脑「你的对端是你自己」—— 电脑拿它配 WireGuard，洞能开、`path` 报 `direct`，
      // 但握手永远对不上，数据面一个包都过不去。电脑要的是我这把，见 `phonePublicKey`。
      // **我自己的公钥**：电脑要拿它对 WireGuard 握手。不报的话电脑那头配不出对端，
      // 这条通道连设备都配不上，看起来却像「打洞打不通」。
      phonePublicKey: local.phonePublicKey || '',
      candidates: Array.isArray(local.candidates) ? local.candidates : [],
      localCandidates: Array.isArray(local.localCandidates) ? local.localCandidates : [],
    });
  } catch (error) {
    // 送不出去（电脑不在、这条链路断了）也是「这次没有」，不是异常。**但原因必须留下来**：
    // 这一句早先是个空 catch，于是「解开回包时炸了」与「请求根本没送到」在日志里长得一模一样
    // —— 上一轮就是被这句盖住，一直在错的方向上找。
    const code = (error as { code?: unknown })?.code;
    console.warn(`[p2p] 会合这一发没送到（经 ${via}，报出去 ${mine} 条自己的候选）：`,
      typeof code === 'string' ? code : '', String((error as Error)?.message || error).slice(0, 200));
    return { available: false, reason: 'unreachable' };
  }
  if (!raw || typeof raw !== 'object') {
    console.warn(`[p2p] 会合回包不成形（经 ${via}）`);
    return { available: false, reason: 'bad-reply' };
  }
  const reply = raw as Record<string, unknown>;
  if (reply.available !== true) {
    // **`busy` 与「没法用」必须是两句不同的话**：前者是电脑上另一台手机正占着这条通道
    // （它一次只服务一台），等那台退出就行，跟网络、跟 NAT 都没关系。折成 `unreachable`
    // 会让人去查链路，方向全错。
    const reason = typeof reply.reason === 'string' ? reply.reason : 'unavailable';
    if (reason === 'busy') {
      console.warn(`[p2p] 会合被拒：电脑那条通道正被**另一台手机**占着（经 ${via}，报出去 ${mine} 条自己的候选）`);
    } else {
      console.warn(`[p2p] 会合回了不可用：${reason}（经 ${via}，报出去 ${mine} 条自己的候选）`);
    }
    return { available: false, reason };
  }
  const port = Number(reply.port);
  const candidates = Array.isArray(reply.candidates)
    ? reply.candidates.filter((item): item is string => typeof item === 'string')
    : [];
  // 说「可用」却一条候选都不给：等于没换到能打的东西，按不可用处理 —— 拿它去起隧道
  // 只会得到一条永远打不通的通道，而界面会显示「有这条」。宁可说没有。
  if (!candidates.length) return { available: false, reason: 'no-candidates' };
  if (!Number.isFinite(port) || port <= 0) return { available: false, reason: 'bad-port' };
  // 电脑那把公钥也必须带出去（见 `P2PRendezvousResult.publicKey`）。
  const publicKey = typeof reply.publicKey === 'string' ? reply.publicKey.trim() : '';
  return { available: true, port, candidates, ...(publicKey ? { publicKey } : {}) };
}
