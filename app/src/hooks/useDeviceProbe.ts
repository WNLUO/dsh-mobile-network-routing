// 2026-11-24：心跳里已跑的健康检查顺手记进浮窗展示账，不给曲线另发请求。
// 总控离线/实时流断开催来的补探，先在探测侧合并到一发；避免两个信号同时到达时重复打 /status。
// 心跳把宿主报来的 Cloudflare 兜底现场（status.cloudflare）落 session.hostCloudflare，照 p2p 先例。
// 2026-11-21：心跳问到宿主后补推上次没同步成功的地址改动，推成功即清待推标记。
// 离线地址发现按设备独立节流，目录订阅取到新入口后另行立即验证恢复。
// 修复：identity-sync 已按目录语义移入 services/viewmodels，更新引用路径。
// 心跳只采纳宿主实际线路，旁路探活同样遵守强制档边界。
// 心跳给当前线路/隧道/p2p 起探时登记时刻，户外常态重排同拍跳过这些地址、不并发重复探活。
// 探测回包说「已解绑 / 已过期」时直接落成凭据作废并把在线状态按不可用落地，侧栏才会换成需重新扫码而不是离线。
/**
 * 设备状态/名称的低频探测循环；回前台由原生按设备放行，周期与失败补探沿用各自节奏。
 *
 * 只问 `/status`、必要时顺带核对一次中转地址，把「这台机器还在不在、叫什么名、是哪个系统」
 * 写进设备快照表；绝不触发 sessions/workspaces。
 *
 * 探测按「这一发真的会走的那条通道」打，稳态下每台设备只花一发 `/status`，不再把所有候选
 * 地址挨个撞一遍。户外那几条通道谁快不在这里测：`api.rankOutdoorRoutes()` 约 20 秒自己比一轮
 * （候选集与条件在 viewmodels/outdoor-routes，落地在 services/outdoor-routing），这里只每轮
 * 踢它一脚。
 *
 * 判据（该不该探、失败几次算离线、要不要补探）全在 viewmodels/device-online 里，这里只负责
 * 发请求与落地。
 */
// 心跳节流使用经过时钟，P2P 探活只接受本地仍健康的回环入口。
import { useEffect, useRef, type MutableRefObject } from 'react';
import { AppState } from 'react-native';

import { measureDeviceRoundTrip, recordDeviceRoundTrip } from '../services/channel-latency';
import { learnRouteLatency } from '../services/route-latency';
import { p2pAddressKnown, p2pRouteReady } from '../services/p2p-tunnel';
import { subscribeNetworkChange } from '../services/network-watch';
import { currentNetworkStress, subscribeNetworkStress } from '../services/network-stress';
import { armRecoveryRetry, onAppResume } from '../services/app-resume';
import {
  latencySampleTargets,
  recordRouteLatencySample,
  subscribeLatencyWatch,
} from '../services/viewmodels/latency-history';
import { latencyWatchIntervalMs } from './useLatencyHistory';
import { useAppActive } from './useChatPageGate';
import { getSessionStore } from '../services/session-store';
import { canNativeCadence, removeCadenceJob, setCadenceJobs, subscribeCadenceTick } from '../services/native-cadence';
import { currentRecovery, hasNativeRecovery, recoveryDevice } from '../services/native-recovery';
import {
  nextDeviceOnline,
  PROBE_MIN_GAP_MS,
  probeRoundSlots,
  probeTooSoon,
  recoveryProbeDelayMs,
} from '../services/viewmodels/device-online';
import { platformLabel } from '../drawerGroups';
import { applyReportedRelayAddress } from '../services/viewmodels/relay-address';
import { channelModeAllows } from '../services/viewmodels/channel-specs';
import { sanitizePermissions } from '../services/viewmodels/device-permissions';
import { requestIdentitySync } from '../services/viewmodels/identity-sync';
import { hostMissingCount } from '../services/viewmodels/host-capabilities';

/** 宿主报的 `path` 只认这几种；认不出的折成 unknown，别让脏值一路流到界面上。 */
function normalizeP2PPath(value: unknown): 'direct' | 'failed' | 'punching' | 'waiting' | 'unknown' {
  return value === 'direct' || value === 'failed' || value === 'punching' || value === 'waiting'
    ? value
    : 'unknown';
}
import { isInternalDirectChannel } from '../services/viewmodels/device-online';
import { sessionDeviceId, updateDevice, type StoredMobileDevice } from '../session';
import type { MobileApi } from '../api';
import { takeOfflineDiscovery } from '../api/offlineDiscovery';

/**
 * 把「上次保存时电脑不可达、只落在本机」的地址改动补推给电脑。
 *
 * 能走到这里说明这一轮 `/status` 已经问到了宿主，路是通的；推成功就摘标记，之后发现流程
 * 才能重新以宿主为准。推不动（传输层失败，没有 `code`）留着下一轮继续试；宿主收到了却拒绝
 * （4xx，`code` 形如 `http-400`）说明这份配置本身有问题，别再每轮重试，交给下一次保存纠正。
 */
async function flushPendingHostAddressPatch(remoteApi: MobileApi): Promise<void> {
  const patch = remoteApi.session.pendingHostAddressPatch;
  if (!patch) return;
  try {
    await remoteApi.relayConfigSave(patch);
    delete remoteApi.session.pendingHostAddressPatch;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && code.startsWith('http-4')) delete remoteApi.session.pendingHostAddressPatch;
  }
}
import { watchControlRecovery } from '../api/controlWatch';
import type { ConnectionChannel } from '../types';
import { probeOptionsFor } from '../services/viewmodels/channel-probe';
import { noteRouteLearnProbe } from '../services/outdoor-routing';
import { emptyDeviceSnapshot, type DeviceSnapshot } from './useDeviceSnapshots';

/** 状态轮询间隔。宿主那一侧的心跳/缓存都以它为准，别单方面调快。 */
const PROBE_INTERVAL_MS = 30000;

/**
 * 总控 offline / 流断开催来的补探合并窗口：这台设备几秒内只响应一次提示。
 * 关电脑时两个信号几乎同时到，合成一发就够；探测自身失败后还有两秒阶梯补探去确认。
 */
const PRESENCE_HINT_MERGE_MS = 3000;

/** 常规探测周期在原生节拍里的作业 id（失败补探不走这里，见 `probeRetryRef`）。 */
const PROBE_JOB_ID = 'probe';

/**
 * 直连隧道那条的探测预算：它拨的是本机回环、背后要等一次 wireguard 建连（常 1–2 秒），
 * 用默认 2 秒预算会一直量不出来。口径统一在 `viewmodels/channel-probe`（线路检测、选择
 * 线路、这里、户外重排四处共用），别在本文件再写一份。
 */
const TUNNEL_LEARN_OPTIONS = probeOptionsFor('tunnel');

/**
 * 网吃力时的状态轮询间隔：30 秒 → 60 秒。
 *
 * 这条心跳本身就是为了「宿主还在不在」问的，晚半分钟知道并不影响什么；而网抖的时候
 * 每台设备都按 30 秒发，四台就是每分钟八发，全挤在一条要 1.5 秒才回得来的链路上
 * （见 `services/network-stress`）。不放到 90 秒是因为判离线本来就要两发、再乘 90 秒
 * 之后「设备回来了」要等三分钟，侧栏那行灰得太久。
 */
const PROBE_SLOW_INTERVAL_MS = 60000;

/**
 * 一整轮探测的预算：一轮里串着每台设备的发现、核对与 `/status`，正常几秒内就该回来。
 *
 * 它挡的不是慢，是「回不来」：一台设备的原生调用卡住，这一轮的 `Promise.all` 就永远不
 * 结算，而 `inFlight` 是整轮共用的闸门 —— 下一轮永远排不上，侧栏于是「所有设备一起
 * 离线」，只有杀 App 能清。超时只是让出闸门，那条还在飞的照旧会把自己那一台的结论落地。
 */
const PROBE_ROUND_BUDGET_MS = 12_000;

/**
 * 判成离线之后，多久允许再做一次地址重新发现。
 *
 * 离线期间发现要被跳过（每 30 秒问一次中转、拿回一台死机的地址纯属白发），但**不能永久
 * 跳过**：那台电脑换了 IP、换了网段之后，`/status` 会一直打在旧地址上，靠它自己永远回
 * 不来 —— 真机上就是「地址一变就永久离线，只有重启 App 才行」。两分钟一次的代价可以忽略。
 */
const OFFLINE_DISCOVERY_MS = 120_000;

export function useDeviceProbe(args: {
  booted: boolean;
  liveDevices: StoredMobileDevice[];
  deviceApis: Map<string, MobileApi>;
  snapshotsRef: MutableRefObject<Record<string, DeviceSnapshot>>;
  patchSnapshot: (
    deviceId: string,
    update: (previous: DeviceSnapshot | undefined) => DeviceSnapshot | undefined,
  ) => void;
  /** 回到前台时顺带对一次账（预览浮层的存活判定）。 */
  onForeground?: () => void;
}): void {
  const { booted, liveDevices, deviceApis, snapshotsRef, patchSnapshot, onForeground } = args;
  /**
   * 每台设备的连续探测失败次数。
   *
   * 一次失败只记数、不改在线标志，连续失败到阈值才写 `online: false`。中转隧道抖一下
   * （1006 关闭 → 0.5s 后重注册）时 `/status` 会秒级回 401，旧写法会让侧栏
   * 「在线 → 离线」闪一下，而设备其实没坏。
   */
  const probeFailuresRef = useRef<Record<string, number>>({});
  /** 每台设备上一次收到「可能离线」提示（总控 offline / 流断开）的时刻，用于合并同一阵信号。 */
  const lastPresenceHintRef = useRef<Record<string, number>>({});
  /**
   * 每台设备上一次推给 React 的「通道 · 延迟」。量完那一发只在**这两个数真的变了**
   * 时才换快照 —— 否则每 30 秒一次的整屏重画（见 P04 #33）。
   */
  const lastLatencyRef = useRef(new Map<string, { latency: number | undefined; channel: string | undefined }>());

  /** 失败后的补探测定时器（同一时刻只允许一个）。 */
  const probeRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * 当前那一版探测函数：换网恢复时要立刻叫醒它，而它每换一次设备表就重建一份。
   *
   * 订阅只挂一次（依赖空着、读 ref 里最新那份）：跟着重订会让 `network-watch` 在退订那一刻
   * 把还没到点的稳定窗口一起清掉，正好落在那几百毫秒里的换网就被吞了 —— 与 `useDeviceApis`
   * 那条同一个理由。
   */
  const probeImplRef = useRef<((fromRetry?: boolean) => Promise<void>) | null>(null);
  /**
   * 上一轮探测发出的时刻。
   *
   * 这个 effect 依赖 `liveDevices`，而探测自己会 `updateDevice` 落盘 —— 每次落盘都换一次
   * 设备数组的引用，effect 于是重挂载、当场又探一发，真机上就是「每台设备 30 秒一轮变成
   * 15 秒两轮」。闸门按时刻挡住这些重挂载引起的重复，判据与取值理由见
   * `viewmodels/device-online` 的 `probeTooSoon`。
   */
  const lastProbeAtRef = useRef(0);
  /** 最近一次**整轮**探测收尾的时刻：节奏闸只认「发出去」，这里认「问完了」。 */
  const lastRoundDoneAtRef = useRef(0);
  /** 判成离线之后，上一次允许做地址重新发现的时刻（见 OFFLINE_DISCOVERY_MS）。 */
  const lastOfflineDiscoveryAtRef = useRef(new Map<string, number>());
  /** 正在换身份的请求（按 `deviceId|目标新号` 去重）：同一轮别对一个新号反复要凭据。 */
  const identitySyncInFlightRef = useRef<Record<string, true>>({});
  useEffect(() => {
    if (!booted || liveDevices.length === 0) return;
    let cancelled = false;
    let inFlight = false;
    const recoveringDevices = new Set<string>();
    const deviceProbes = new Map<string, Promise<void>>();
    /** 回前台那一轮的兜底闹钟：这一轮没落地就再探一次。 */
    let resumeWatchdog: (() => void) | null = null;
    /**
     * 换网唤醒来的时候上一发正卡在旧网那条地址上。
     *
     * 直接丢掉的话，这一下要等那一发自己走完（它带着的是换网前的候选清单），而换网那一刻
     * 本该立刻出结论 —— 侧栏那行通道、设备在不在线都跟着晚。所以记下来，等这一发收尾再补一发。
     */
    let pendingWake = false;
    const probe = async (fromRetry = false, targetDeviceId?: string): Promise<void> => {
      if (targetDeviceId && recoveringDevices.has(targetDeviceId)) return;
      if (inFlight && !targetDeviceId) {
        if (fromRetry) pendingWake = true;
        return;
      }
      if (AppState.currentState !== 'active') return;
      // 同一小段时间内的重复触发只算一发：回前台那一刻系统会连着送两次 `active`，这个
      // effect 又会因为探测自己落盘而重挂载一次，重挂载那一刻同样当场再调一次 probe。
      // 失败后的补探整条绕过（它要的就是两秒内出结论，见 `probeTooSoon`）。
      const probeAt = performance.now();
      if (probeTooSoon(lastProbeAtRef.current, probeAt, PROBE_MIN_GAP_MS, fromRetry)) return;
      lastProbeAtRef.current = probeAt;
      if (targetDeviceId) recoveringDevices.add(targetDeviceId);
      else inFlight = true;
      let roundGuardTimer: ReturnType<typeof setTimeout> | null = null;
      const targets = targetDeviceId ? liveDevices.filter((device) => device.deviceId === targetDeviceId) : liveDevices;
      /**
       * 这一轮的并发名额（判据见 `viewmodels/device-online` 的 `probeRoundSlots`）。
       *
       * **每轮新建一份**：名额要是跨轮共用，上一轮某台彻底卡住（原生调用不返回）就会
       * 永久占着名额，之后每一轮都排不进队、一台都探不了 —— 那正是「设备全灰、只有重启
       * 才行」。每轮重开闸，卡住的那一台最多坑自己那一轮，下一轮照常。
       */
      let slotsInUse = 0;
      const slotWaiters: (() => void)[] = [];
      const takeProbeSlot = async (): Promise<void> => {
        if (slotsInUse < probeRoundSlots(liveDevices.length)) { slotsInUse += 1; return; }
        await new Promise<void>((resolve) => { slotWaiters.push(resolve); });
        slotsInUse += 1;
      };
      const releaseProbeSlot = (): void => {
        slotsInUse = Math.max(0, slotsInUse - 1);
        const next = slotWaiters.shift();
        if (next) next();
      };
      try {
        // 整轮也要有终点：这一轮的结论是「一轮问完」，而一台设备的原生调用卡住就会让它
        // 永远问不完 —— 那台上层看到的是「全部设备一起离线」，因为下一轮永远排不上。
        // 超时只让出闸门，还在飞的那一条照旧会把自己那一台的结果落地（那是真结论）。
        await Promise.race([
          Promise.all(targets.map(async (device) => {
          const existing = deviceProbes.get(device.deviceId);
          if (existing) { await existing; return; }
          let finish!: () => void;
          deviceProbes.set(device.deviceId, new Promise<void>((resolve) => { finish = resolve; }));
          // 一轮里同时在飞的台数有上限（判据见 `viewmodels/device-online` 的
          // `probeRoundSlots`）：四台设备一轮不止四发（还要核中转地址、量往返、排通道），
          // 全挤在同一刻只会互相把整轮预算吃光。台数少的时候这个闸不生效。
          await takeProbeSlot();
          try {
          if (cancelled || AppState.currentState !== 'active') return;
          // 已被这台电脑解绑 / 授权到期的设备不再探（§3.8）：宿主回那个码的意思是这枚
          // 凭据以后都不行了，继续 30 秒一轮只是把电池与日志刷满。会话行仍然留着，
          // 由用户自己决定删不删。
          if (device.session.credentialRevokedAt) {
            // 但显示要跟上：凭据状态也可能是别的请求先记下的（列表轮询同样会记），
            // 这里不再探活，也得把在线状态落成不可用，否则侧栏那行不会重画、停在旧结论上。
            if (!cancelled && AppState.currentState === 'active') {
              const offline = false;
              patchSnapshot(device.deviceId, (snapshot) => (
                snapshot && snapshot.online === offline ? snapshot : { ...(snapshot || emptyDeviceSnapshot()), online: offline }
              ));
            }
            return;
          }
          const remoteApi = deviceApis.get(device.deviceId);
          if (!remoteApi) return;
          // 心跳刚补齐的目录令牌/档位当场交给持续订阅，不等设备表换引用。
          remoteApi.syncControlWatch(true);
          const previous = snapshotsRef.current[device.deviceId];
          try {
            // 探测只走「这一发真的会走的那条通道」，不再每轮把所有候选挨个问一遍。
            //
            // 现在按通道分工：
            //   - 一条**内网**直连地址上：`/status` 本身就是心跳，通了就算这一轮成功，不再额外
            //     问候选。中转地址的变化改由 `refreshRelayInfo()` 以更长的周期单独核对。
            //   - 其它任何情况（中转 / IPv6 / **穿透域名那条直连**）：每轮核一次地址。走在穿透
            //     域名上时尤其要核 —— 那往往就是「刚从外面回到家」，而这条地址本身一直是通的，
            //     不主动找就永远发现不了家里那条内网地址（2026-10-30 用户报的「现在没有局域网了」）。
            //   - 远端通道（中转 / IPv6）：先探当前那条；**通了就不再探备选**——备选只在
            //     这一条失败时才值得试，那正好由传输层的换路兜底完成。
            //   - 已确认离线：不再每轮去问候选地址，但**低频仍要发现一次** —— 那台电脑
            //     换了 IP / 换了网段之后，`/status` 会一直打在旧地址上，靠它自己永远回不来。
            //     两分钟一次的代价可以忽略，"永久离线只有重启 App 才行"正是这道闸开太大。
            // 网已经判死（连续几发业务请求都没到达宿主）时**一条发现都不发**：发现本身
            // 就是挨个地址去撞，在一条整条都不通的链路上只会把这一轮的 12 秒预算吃光，
            // 而它查的是「地址换没换」，不是「网通没通」—— 这个结论由 `network-stress` 给。
            const mayDiscover = currentNetworkStress() !== 'dead';
            if (previous?.online !== false) {
              // 判「现在是不是已经在家里那条内网地址上」要看**当前实际走的地址**（`base('')`），
              // 不能看 `lanBaseUrl`：走公网穿透域名时通道名也是 `lan`（两条同属直连），
              // 拿 `lanBaseUrl` 去判会得出「已经在家」⇒ 整轮不发起局域网发现，于是从外面
              // 回到家再也不会自己变成内网 IP。
              if (mayDiscover && !isInternalDirectChannel(remoteApi.connectionChannel(), remoteApi.base(''))) {
                await remoteApi.discoverLan(false);
              }
            } else if (mayDiscover && takeOfflineDiscovery(lastOfflineDiscoveryAtRef.current, device.deviceId, Date.now(), OFFLINE_DISCOVERY_MS)) {
              await remoteApi.discoverLan(false);
            }
            // 走在一条内网直连地址上时这里什么都不问候选：`/status` 本身就是心跳，通了就算
            // 这一轮成功。中转地址核对自带 2 分钟节流，所以稳态下它不会跟着 30s 心跳
            // 打到宿主。
            if (cancelled || AppState.currentState !== 'active') return;
            await remoteApi.refreshRelayInfo();
            if (cancelled || AppState.currentState !== 'active') return;
            // 这一发就是界面上那个毫秒数的来源：过鉴权、走当前通道、电脑必须真回话。
            // 量在请求两侧，不另打一条健康检查 —— 两条数字摆在一起，没人分得清哪个代表
            // 「现在能不能用」（见 services/channel-latency 的文件头）。
            const statusStartedAt = performance.now();
            // 常态心跳这一发不许把 Cloudflare 兜底追加成候选：它是安静的最低优先级线路，后台
            // 探活反复撞它只会白等、拖慢主路径；只有它已是当前线路时才照常走它。用内核的抑制
            // 计数，`finally` 里成对清掉，绝不泄漏到业务请求。
            const suppressCloudflare = remoteApi.connectionChannel() !== 'cloudflare';
            if (suppressCloudflare) remoteApi.beginCloudflareProbeSuppress();
            const status = await remoteApi.status().finally(() => {
              if (suppressCloudflare) remoteApi.endCloudflareProbeSuppress();
            });
            const statusRoundTripMs = performance.now() - statusStartedAt;
            if (cancelled || AppState.currentState !== 'active') return;
            recordDeviceRoundTrip(remoteApi, device.deviceId, statusRoundTripMs);
            // 上一轮保存时电脑不可达、地址只落在本机：既然这一发问到了 /status，路已经通了，
            // 顺手把欠着的那份补推过去（推成功就摘标记，之后发现流程恢复「以宿主为准」）。
            await flushPendingHostAddressPatch(remoteApi);
            // 顺手把「这一轮实际走的那条地址」量一次往返：自动档按实测排候选（见
            // `viewmodels/route-order`），没有这个数就没有可比的东西；已有结论也按节流重测。
            // 直连隧道也量一发：它现在也是自动档里按快慢竞争的一条普通候选（不再只是兜底），
            // 不主动量它就永远拿不到数、永远排在已知通道后面。
            const currentBase = remoteApi.base('');
            const tunnelBase = typeof remoteApi.session.tunnelBaseUrl === 'string' ? remoteApi.session.tunnelBaseUrl.trim() : '';
            const p2pBase = typeof remoteApi.session.p2pBaseUrl === 'string' ? remoteApi.session.p2pBaseUrl.trim() : '';
            // 收件人跟着**这台设备**的内核走：时基是每设备一份的，走全局注册会被后建的
            // 那台顶掉（多设备时先建那台永远收不到样本，预算再也不自适应）。
            // 这一发量的是「往返」还是两条隧道的「建连」由 `channel` 明说：它作为第二参一起交给
            // 收件人，由内核决定记进哪本账（隧道类样本必须进隧道基线，混进往返会把整台设备的
            // 预算抬到秒级），钩子这边不再自己拼 'tunnel' / 'p2p'。
            const sink = (ms: number, channel?: ConnectionChannel): void => {
              remoteApi.noteProbeSample(ms, channel);
              // 同一发顺手喂浮窗那本账：显示口径与逐线诊断一致，不再另打一组健康检查。
              recordRouteLatencySample(device.deviceId, ms, { channel });
            };
            // 「当前地址」这条按它**实际是不是隧道**分两种预算：
            //  · 是隧道：带 `probeOptionsFor` 那套（要等一次 WireGuard 建连，常 1~2 秒，用普通
            //    往返预算会一直量不出来），并显式带上 `channel` 说明这是建连耗时；
            //  · 不是隧道：向**这台设备的内核**要这一发的往返预算（`probeBudgetMs()`），别落回
            //    `net-probe` 的模块保底 —— 那一本全局一格，多设备时慢的那台会把快的那台一起拖慢。
            const scope = sessionDeviceId(remoteApi.session);
            // `markLearned` 随 context 一起递给这一拍的 learn 调用：顺手把起探地址登记给户外重排，
            // 让它在同一拍里跳过这条、不再并发重复打一发（逻辑在 services/outdoor-routing）。
            const context = {
              scope,
              instanceId: remoteApi.session.instanceId,
              markLearned: (url: string): void => noteRouteLearnProbe(url, scope),
            };
            const channel = remoteApi.connectionChannel();
            if ((channel !== 'p2p' && !p2pAddressKnown(remoteApi.session, currentBase)) || p2pRouteReady(remoteApi.session, currentBase)) {
              context.markLearned?.(currentBase);
              learnRouteLatency(currentBase, {
                ...context,
                ...(probeOptionsFor(channel) ?? { timeoutMs: remoteApi.probeBudgetMs(currentBase) }),
                channel,
                onMeasured: sink,
              });
            }
            if (channelModeAllows(remoteApi.session.channelMode, 'tunnel') && tunnelBase && tunnelBase !== currentBase) {
              context.markLearned?.(tunnelBase);
              learnRouteLatency(tunnelBase, { ...context, ...TUNNEL_LEARN_OPTIONS, channel: 'tunnel' });
            }
            if (channelModeAllows(remoteApi.session.channelMode, 'p2p') && p2pBase && p2pBase !== currentBase && p2pRouteReady(remoteApi.session, p2pBase)) {
              context.markLearned?.(p2pBase);
              learnRouteLatency(p2pBase, { ...context, ...TUNNEL_LEARN_OPTIONS, channel: 'p2p' });
            }
            // 宿主在 `/status` 上回它当前的中转地址，采纳这条当前线路作为唯一自愈来源；
            // 以宿主真实上报为准，不再用本地保存的旧值或额外等待窗口覆盖。
            applyReportedRelayAddress(remoteApi.session, status);
            // 总控目录：插件把内置地址与这台设备的令牌挂在心跳上。地址照存；令牌只在真拿到时覆盖
            // （宿主还没连上总控时是 null，别拿它清掉上次那枚仍可能有效的令牌）。老插件不报
            // `control` 这一格时保持原值。
            if (status.control !== undefined) {
              const control = status.control;
              if (control && typeof control.url === 'string' && control.url) {
                remoteApi.session.controlBaseUrl = control.url.trim();
              }
              if (control && typeof control.token === 'string' && control.token) {
                remoteApi.session.controlToken = control.token;
              }
              remoteApi.syncControlWatch(true);
            }
            // 点对点隧道这一格：**连上插件就能知道这台电脑上有没有、走到哪一步了**。
            // 它是 App 侧唯一的来源（会合那条只管「去接上」，答不了「有没有」）。
            // 老宿主不报这一格时保持原值，别用 undefined 把它抹成「没有」。
            if (status.p2p !== undefined) {
              remoteApi.session.hostP2P = status.p2p
                ? {
                    available: status.p2p.available !== false,
                    enabled: status.p2p.enabled !== false,
                    ready: status.p2p.ready === true,
                    started: status.p2p.started === true,
                    path: normalizeP2PPath(status.p2p.path),
                    candidates: Array.isArray(status.p2p.candidates) ? status.p2p.candidates : [],
                  }
                : null;
            }
            // Cloudflare 兜底这一格：照点对点隧道的先例，把宿主报来的现场直接落会话。
            // 老宿主不报这一格时保持原值，别用 undefined 把它抹成「没有」。
            if (status.cloudflare !== undefined) {
              remoteApi.session.hostCloudflare = status.cloudflare
                ? {
                    available: status.cloudflare.available !== false,
                    running: status.cloudflare.running === true,
                    error: typeof status.cloudflare.error === 'string' ? status.cloudflare.error : '',
                    url: typeof status.cloudflare.url === 'string' ? status.cloudflare.url : '',
                    enabled: status.cloudflare.enabled !== false,
                    starting: status.cloudflare.starting === true,
                    retrying: status.cloudflare.retrying === true,
                    waitingForPort: status.cloudflare.waitingForPort === true,
                  }
                : null;
            }
            // 通用线路（ZeroNews 等）：心跳每轮都带，落进会话即进自动档候选、网络页可见。
            // 老宿主不报这一格（undefined）保持原值；报空数组 = 电脑上一条都没接，跟着清。
            if (status.customRoutes !== undefined) {
              const routes = Array.isArray(status.customRoutes)
                ? status.customRoutes
                  .filter((route) => route && typeof route.url === 'string' && route.url.trim())
                  .map((route) => ({
                    url: route.url.trim().replace(/\/+$/, ''),
                    name: typeof route.name === 'string' ? route.name.trim().slice(0, 80) : '',
                    transport: route.transport === 'tcp' ? 'tcp' as const : 'http' as const,
                  }))
                : [];
              if (routes.length) remoteApi.session.customRoutes = routes;
              else delete remoteApi.session.customRoutes;
            }
            // 这一代宿主少挂了哪几项（插件启动时对齐官方工具的结论）。
            // 与上面 P2P 那条同一条规矩：老宿主不报这一格时保持原值，别抹成「一样没少」。
            if (status.capabilities !== undefined) {
              const count = hostMissingCount(status.capabilities)
              remoteApi.session.hostMissingCount = count > 0 ? count : undefined
            }
            // 这台电脑装没装「智能体团队」：新对话页没有会话号、读不到团队投影，
            // 判断那一行画不画只能靠这一格。老宿主不报时保持原值（`undefined` = 不知道，
            // 别当成「没有」写下去，那会让升级前后的界面跳一下）。
            if (status.teamAvailable !== undefined) {
              remoteApi.session.hostTeam = status.teamAvailable === true
            }
            // 这台设备当前有效的权限位（电脑侧改过档位之后，手机靠心跳跟上）。
            // **只有回包里真有这一格才动**（`undefined` = 老宿主不报它 —— 那不是「从没设过」，
            // 而是「不知道」，当成 null 写下去会把一台受限设备清成全权）。`null` = 从没设过 =
            // 全权，洗出来就是 `undefined`；数组照写（含 `[]` = 明确什么都不给）。
            if (status.permissions !== undefined) {
              remoteApi.session.permissions = sanitizePermissions(status.permissions);
            }
            // 宿主换了身份：status 报的 instanceId 与本地不同，说明这台电脑已经把实例号换成新号。
            // 本地手上可能还是旧号的凭据 —— 只改 id 不改凭据会让请求 401，所以先向宿主换回
            // 「当前号 + 一套能用的新凭据」，拿到完整一套后再把 id / token / cookie / 凭据一起换掉。
            // 失败静默，下一次状态心跳再试；同一轮对一个目标新号只发一次。
            const hostInstanceId = typeof status.instanceId === 'string' ? status.instanceId.trim() : '';
            if (hostInstanceId && hostInstanceId !== remoteApi.session.instanceId) {
              const syncKey = `${device.deviceId}|${hostInstanceId}`;
              if (!identitySyncInFlightRef.current[syncKey]) {
                identitySyncInFlightRef.current[syncKey] = true;
                try {
                  const patch = await requestIdentitySync(remoteApi, remoteApi.session);
                  if (!cancelled && AppState.currentState === 'active' && patch) {
                    // 原子替换：instanceId / token / cookie / deviceCredential（含 keyId / 权限）一起写，
                    // 不能只改 id。随后同一次 updateDevice 会把整份会话落盘。
                    Object.assign(remoteApi.session, patch);
                  }
                } catch {
                  /* 换身份失败静默：下一次状态心跳/轮询再试 */
                } finally {
                  delete identitySyncInFlightRef.current[syncKey];
                }
              }
            }
            const hostName = typeof status.name === 'string' ? status.name.trim() : '';
            void updateDevice(device.deviceId, {
              session: remoteApi.session,
              ...(hostName ? { hostName } : {}),
            });
            const platform = platformLabel(status.platform || status.os);
            probeFailuresRef.current[device.deviceId] = 0;
            // 这台设备此前被判离线、现在探测通了：把它的列表轮询与设备级信号拉回来。
            // 离线期间列表与信号都停着（见 session-store 的 suspend），这里恢复并强制
            // 刷新一次，补上离线期间漏掉的会话/工作区变化。
            if (previous?.online === false) getSessionStore(remoteApi).resume();
            // 图标读快照里这份 `hostPlatform`，优先用会话落盘的那个（配对时宿主给的），
            // 缺失时用本次 status 的平台补上——老会话没存过就靠这一步自愈，不用重绑。
            const hostPlatform = device.session.hostPlatform || status.platform || status.os || previous?.hostPlatform;
            // **值没变就不要换快照**：patchSnapshot 换的是整个 App 的 state，屏栈里
            // 保活的那几页（设置 / 统计 / Git）全是当场新建的元素、没有 memo，照原样每
            // 30 秒整屏重画一次。这里先比一遍要写的四个字段（见 P04 #33）。
            patchSnapshot(device.deviceId, (current) => {
              const base = current || emptyDeviceSnapshot();
              const online = true as const;
              // 宿主展示名的唯一来源是 status.name（插件 status.js 报的那个，即面板里
              // 给这台电脑起的名字）；`status.deviceName` 三个子项目里都没有生产者，
              // 那个分支是死的，别再挂回去。
              const name = hostName || current?.name || previous?.name || device.hostName || device.label;
              const os = [platform, status.osVersion].filter(Boolean).join(' ') || current?.os;
              if (
                base.online === online
                && base.name === name
                && base.os === os
                && (hostPlatform ? base.hostPlatform === hostPlatform : true)
              ) {
                return current;
              }
              return {
                ...base,
                online,
                name,
                os,
                ...(hostPlatform ? { hostPlatform } : {}),
              };
            });
          } catch (error) {
            const failures = (probeFailuresRef.current[device.deviceId] || 0) + 1;
            probeFailuresRef.current[device.deviceId] = failures;
            // 电脑明确回「已解绑 / 已过期」：这不是网络抖一下，是这枚凭据以后都不行了。
            // 单独记下来，并把在线状态按不可用落地 —— 否则侧栏那行只会停在「离线」，
            // 因为 React 只在快照变了时才重画，光改会话字段它看不到。
            const errorCode = (error as { code?: unknown } | null)?.code;
            const revokedCode = errorCode === 'device-revoked' || errorCode === 'device-expired' ? errorCode : '';
            if (revokedCode && !device.session.credentialRevokedAt) {
              device.session.credentialRevokedAt = Date.now();
              device.session.credentialRevokedReason = revokedCode === 'device-revoked' ? 'revoked' : 'expired';
              void updateDevice(device.deviceId, { session: device.session });
            }
            const revoked = Boolean(device.session.credentialRevokedAt);
            if (!cancelled && AppState.currentState === 'active') {
              const current = snapshotsRef.current[device.deviceId] || previous || emptyDeviceSnapshot();
              // 一次失败只记数；没到阈值就保持上一次的结论（含 undefined）。
              const online = nextDeviceOnline(current.online, failures);
              // 凭据作废：这台已经不可用，在线结论按离线落地（不管失败计数到没到阈值）。
              const effectiveOnline = revoked ? false : online;
              // 刚刚确认离线（从在线/未知翻成离线）：停掉这台设备的列表轮询与设备级信号，
              // 别让它每隔十几秒去打一台没有宿主的设备。30s 的 status 探测继续，等它回来。
              const justOffline = online === false && current.online !== false;
              if (online === false && current.online !== false) getSessionStore(remoteApi).suspend();
              if (revoked) getSessionStore(remoteApi).suspend();
              // 刚判离线：主动催一次总控反查（内部有节流），把换中转/换网后的恢复缩短。
              // 不 await：旁路，别拖慢这一轮。
              if (justOffline) void remoteApi.recoverFromControl();
              patchSnapshot(device.deviceId, (snapshot) => {
                const base = snapshot || current;
                // 凭据作废：即使在线结论没变也要换一份快照，让侧栏重画读到新的凭据状态。
                if (revoked) return { ...base, online: effectiveOnline };
                // 结论没变（绝大多数轮次都是「还是离线」）就不换快照，理由同上面那条。
                return base.online === online ? snapshot : { ...base, online };
              });
            }
          }
          // 状态结论已经落进快照（成功与失败两条路径都写了），再踢一脚户外重排：手上有多条
          // 拨得通的通道时它按实测重排，约 20 秒才有一次真量（条件在 viewmodels/outdoor-routes）。
          // 不 await：它是旁路，不该把状态轮询推后一个探活预算。
          if (!cancelled) void remoteApi.rankOutdoorRoutes(snapshotsRef.current[device.deviceId]?.online);
          // 会话字段是就地改的、`devices` 不换引用就不会重画（与改档位那条同一个坑），
          // 所以量到新数必须换一次快照，侧栏那行「通道 · Nms」才会跟着更新。
          // **只在这格真的变了时才换**：数字没变（绝大多数轮次）就不该让整个 App 重画一遍。
          if (!cancelled && snapshotsRef.current[device.deviceId]) {
            const latency = remoteApi.session.connectionLatencyMs;
            const channel = remoteApi.session.connectionChannel;
            const seen = lastLatencyRef.current.get(device.deviceId);
            if (!seen || seen.latency !== latency || seen.channel !== channel) {
              lastLatencyRef.current.set(device.deviceId, { latency, channel });
              patchSnapshot(device.deviceId, (snapshot) => (snapshot ? { ...snapshot } : snapshot));
            }
          }
          } finally {
            // 名额必须还回来：这台中途 `return`（凭据吊销 / 不在前台）也要还，
            // 否则少还一个就少一路并发，几轮之后整轮探测会停在原地。
            releaseProbeSlot();
            deviceProbes.delete(device.deviceId);
            finish();
          }
        })),
          new Promise<void>((resolve) => { roundGuardTimer = setTimeout(resolve, PROBE_ROUND_BUDGET_MS); }),
        ]);
      } finally {
        if (roundGuardTimer !== null) { clearTimeout(roundGuardTimer); roundGuardTimer = null; }
        lastRoundDoneAtRef.current = Date.now();
        if (targetDeviceId) recoveringDevices.delete(targetDeviceId);
        else inFlight = false;
        // 这一轮刚把在线结论写进快照：按新的结论重排下一个周期（全网判死才用得上 60 秒那档）。
        if (!cancelled) armTimer();
        if (probeRetryRef.current !== null) { clearTimeout(probeRetryRef.current); probeRetryRef.current = null; }
        // 有换网唤醒在排队就先补那一发：它比阶梯更急，而且这一发自己的结论会决定阶梯要不要
        // 重排（成功即清零），两条同时发只是白打一遍。
        // **但不在前台时不许「补一发」**：那个入口自己会早返回，补等于把这一发和阶梯一起
        // 吃掉（阶梯就断在这里了）。不在前台就按阶梯正常排下一发。
        const wake = !targetDeviceId && pendingWake;
        if (!targetDeviceId) pendingWake = false;
        // 失败过就按阶梯排下一发：秒级起步、逐级翻上去、封顶与常态心跳同价。原来只有
        // 「失败一次」值得当场补探，确认离线之后就交给 30 秒周期 —— 弱网下最常见的是
        // 「断一会儿好一会儿」，那样侧栏要灰满一整片才亮回来（见 RECOVERY_PROBE_LADDER_MS）。
        // 多个设备各有各的次数，取最短的那一格：先回来看谁回来了，下一位归零之后自然往后挪。
        const delays = liveDevices
          .map((device) => recoveryProbeDelayMs(probeFailuresRef.current[device.deviceId] || 0))
          .filter((delay): delay is number => delay !== null);
        const active = AppState.currentState === 'active';
        if (!cancelled && wake && active) {
          // 走 `fromRetry`：换网那一刻要的就是「立刻」，不受探测最小间隔约束。
          void probe(true);
        } else if (!cancelled && delays.length > 0) {
          // 走 `fromRetry`：这一发要的就是「两秒后立刻再问一次」，不受探测最小间隔约束。
          probeRetryRef.current = setTimeout(() => { probeRetryRef.current = null; void probe(true); }, Math.min(...delays));
        }
      }
    };
    probeImplRef.current = probe;
    const controlRecoveryCleanups = liveDevices.flatMap(device => {
      const api = deviceApis.get(device.deviceId);
      return api ? [watchControlRecovery(api, () => {
        // 总控 offline 与实时流断开会在关电脑时几乎同时到达，几秒内合成一发补探。
        const now = Date.now();
        if (now - (lastPresenceHintRef.current[device.deviceId] || 0) < PRESENCE_HINT_MERGE_MS) return;
        lastPresenceHintRef.current[device.deviceId] = now;
        void probe(true, device.deviceId);
      })] : [];
    });
    void probe();
    /**
     * 按当前网吃力档位排下一个周期：`good` 30 秒，吃力时 60 秒。
     *
     * 档位会变，所以定时器不能在挂载时钉死一个数；档位一变就重排（`armTimer` 幂等，
     * 同一个间隔重复调用只清一次、建一次）。
     */
    let timer: ReturnType<typeof setInterval> | null = null;
    /**
     * 原生节拍接管时的 tick 订阅：常规周期那一拍走原生，收到 `probe` 的 tick 才探。
     *
     * 失败后的补探阶梯（见下面的 `probeRetryRef` / `recoveryProbeDelayMs`）属于「要尽快出结论」，
     * 仍走 JS 的 `setTimeout` 直发，不进 cadence 的周期节拍，否则语义会变。
     */
    const cadenceTickUnsubscribe = canNativeCadence()
      ? subscribeCadenceTick((tick) => { if (tick.id === PROBE_JOB_ID) void probe(); })
      : null;
    const armTimer = (): void => {
      let interval = currentNetworkStress() === 'good' ? PROBE_INTERVAL_MS : PROBE_SLOW_INTERVAL_MS;
      // 网吃力时的省电只压在「一直连不上」那侧：只要还有设备显示在线（含还没探出结论的），
      // 就保持常态心跳 —— 否则网一抖，正用着的那台也要等到一分钟才问一次，侧栏读起来
      // 就像「刚回来又灰掉」。
      if (interval === PROBE_SLOW_INTERVAL_MS
        && liveDevices.some((device) => snapshotsRef.current[device.deviceId]?.online !== false)) {
        interval = PROBE_INTERVAL_MS;
      }
      if (!canNativeCadence()) {
        if (timer !== null) clearInterval(timer);
        timer = setInterval(() => { void probe(); }, interval);
        return;
      }
      // 原生节拍接管：常规周期登记成一条作业，相位取一个间隔 —— 与 `setInterval` 的
      // 「隔一个周期才第一拍」等价（首拍由挂载时那次 `probe()` 当场补上）。
      if (timer !== null) { clearInterval(timer); timer = null; }
      setCadenceJobs([{ id: PROBE_JOB_ID, intervalMs: interval, phaseMs: interval }]);
    };
    armTimer();
    const unsubscribeStress = subscribeNetworkStress(armTimer);
    // 回前台这一条也走统一入口（services/app-resume）：它知道这次离开得久不久，
    // 也会先替我们把「其实有网」判回来。离开很久时走 fromRetry 整条绕过最小间隔 ——
    // 那一刻要的就是一个立刻的结论，而不是「五秒内已经探过」的省。
    const recoveryCleanups = liveDevices.map((device) => recoveryDevice(device.deviceId, 'probe',
      () => probe(true, device.deviceId)));
    const unsubscribeResume = onAppResume((event) => {
      const roundStart = Date.now();
      if (hasNativeRecovery()) {
        armTimer();
        onForeground?.();
        return;
      }
      // 进后台时节拍表被整体清空，回前台先把常规周期这条作业重推回去（相位取一个间隔）。
      armTimer();
      if (!hasNativeRecovery()) void probe(event.kind === 'long');
      // 探测自己会失败、也会很快落地，所以这条只看「这一轮有没有问完」：问完了就不该再叫，
      // 没问完（被冻在某一发的 await 上）才重来一次。
      resumeWatchdog?.();
      resumeWatchdog = armRecoveryRetry({
        label: 'device-probe',
        landed: () => lastRoundDoneAtRef.current >= roundStart,
        retry: () => { void probe(true); },
      });
      // 预览管道活在 App 进程里，回到前台时对一次账：进程被杀过的话，浮层不能继续
      // 假装页面还在后台。
      onForeground?.();
    });
    return () => {
      cancelled = true;
      if (timer !== null) clearInterval(timer);
      cadenceTickUnsubscribe?.();
      if (canNativeCadence()) removeCadenceJob(PROBE_JOB_ID);
      unsubscribeStress();
      unsubscribeResume();
      recoveryCleanups.forEach((cleanup) => cleanup());
      controlRecoveryCleanups.forEach(cleanup => cleanup());
      resumeWatchdog?.();
      resumeWatchdog = null;
      if (probeImplRef.current === probe) probeImplRef.current = null;
      if (probeRetryRef.current !== null) { clearTimeout(probeRetryRef.current); probeRetryRef.current = null; }
    };
  }, [booted, liveDevices, deviceApis, snapshotsRef, patchSnapshot, onForeground]);

  /**
   * 手机自己把网换回来了（4G ↔ Wi-Fi、出地铁、飞行模式关掉）：立刻探一发，不等下一个周期。
   *
   * 这一条直接决定设备行多久亮回来：判成离线之后那台设备的列表轮询与实时通道都停着
   * （见 session-store 的 `suspend`），能把它叫醒的只剩这条探测 —— 而按周期等的话，网明明
   * 已经回来了，侧栏还要灰半分钟。换网那一刻上一发多半正卡在旧地址上，所以走 `fromRetry`
   * 绕过最小间隔。
   */
  useEffect(() => subscribeNetworkChange((action) => {
    if (action !== 'restored') return;
    if (hasNativeRecovery() && currentRecovery()) return;
    void probeImplRef.current?.(true);
  }), []);

  /**
   * 密集采样：侧栏那些实时曲线图标、以及开着的状态浮窗，按 `latencyWatchIntervalMs()`
   * 量一轮 —— 网好时是两秒，网吃力时降到十秒（判据在 `hooks/useLatencyHistory`）。
   *
   * 常态的 30 秒心跳照旧（它也往同一本账里记），这条只负责把曲线上的颗粒度补上来：
   * 侧栏上的每一行都有一颗十几像素的曲线图标，那个「在动」就是靠它喂出来的。
   * 要采哪几台由 `latencySampleTargets` 决定（浮窗那台 + 侧栏露着的那些），
   * 一并了就没有定时器，账留着。请求走 `measureDeviceRoundTrip`：发的是心跳那一发
   * （已鉴权），在飞合并、「写回只有一处」这些口径都不变，`force` 只跳过最小间隔。
   *
   * **退到后台就不采**：图标看不见，省下的电是实打实的。判据走总闸的前后台那一档
   * （`hooks/useChatPageGate` 的 `useAppActive`）而不是自己再挂一份 `AppState`：进后台就
   * 停表，回前台先补一拍再按实测间隔起表 —— 「回来看到的第一帧就是当下」。
   */
  const apisRef = useRef(deviceApis);
  apisRef.current = deviceApis;
  const appActive = useAppActive();
  useEffect(() => {
    if (!booted || !appActive) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    /** 当前定时器用的间隔；间隔变了才重建。`0` = 这一档不采。 */
    let intervalMs = 0;
    const measureTargets = () => {
      if (AppState.currentState !== 'active') return;
      latencySampleTargets().forEach((deviceId) => {
        const api = apisRef.current.get(deviceId);
        // 密集采样也走心跳那一发（真请求），不再打未鉴权的健康检查：曲线上的每一个点
        // 都要能回答「那一刻这台电脑认不认我」。
        if (!api) return;
        // 密集采样同样把 Cloudflare 兜底挡在后台候选外（除非它已是当前线路），理由见常态探活那处。
        const suppressCloudflare = api.connectionChannel() !== 'cloudflare';
        if (suppressCloudflare) api.beginCloudflareProbeSuppress();
        void measureDeviceRoundTrip(api, deviceId, { force: true }).finally(() => {
          if (suppressCloudflare) api.endCloudflareProbeSuppress();
        });
      });
      // 这一拍已经发出去了，按新的实测中位数重排下一拍：网慢一档节奏就稀一档，不用等它跨过
      // 某个档位边界才整块变（判据见 `hooks/useLatencyHistory`）。
      arm();
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      intervalMs = 0;
    };
    const arm = () => {
      const next = latencyWatchIntervalMs();
      // 0 = 判死档：这一档不采（每发都注定吃满超时，而那时曲线没人看）。
      if (next <= 0) {
        stop();
        return;
      }
      if (timer !== null && next === intervalMs) return;
      if (timer !== null) clearInterval(timer);
      intervalMs = next;
      timer = setInterval(measureTargets, next);
    };
    const sync = () => {
      if (latencySampleTargets().length === 0) {
        stop();
        return;
      }
      // 判死档连这一发都不发：`measureTargets` 里也有一句 `arm()`，但那是在发出之后才判，
      // 每次拉开侧栏都会白发一轮注定吃满超时的探测。
      if (latencyWatchIntervalMs() <= 0) {
        stop();
        return;
      }
      // 先当场量一轮，别让曲线/图标空着等满一个间隔。
      measureTargets();
      arm();
    };
    const unsubscribeWatch = subscribeLatencyWatch(sync);
    // 档位变化只重排间隔，不补量（补量是 `sync` 的事，别在抖动时说降频又多发一发）。
    const unsubscribeStress = subscribeNetworkStress(() => { arm(); });
    // 起表那一趟先当场量一轮（`sync` 的第一句就是 `measureTargets`）——
    // 从后台回来、或者侧栏刚拉开，都是这一下在补那一拍。
    sync();
    return () => {
      unsubscribeWatch();
      unsubscribeStress();
      stop();
    };
  }, [booted, appActive]);
}
