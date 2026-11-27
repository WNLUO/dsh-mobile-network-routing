// 2026-11-27：网况样本改由真实探活往返喂（不再取业务请求整段耗时，避免重度使用下自减并发、越忙越慢）。
// 恢复主动取消立即退出选路与响应处理，不污染线路证据或新一轮状态。
// 总控报离线与实时流异常断开共用一条「去补探一次」提示，先于 N 秒周期发现真离线。
// 换路耗尽仍保留已认证业务原因，每条失败响应关联操作和线路进入现有诊断。
// 2026-11-22：支持强制档只走某条第三方线路（channelMode==='custom' + customRouteUrl 定位那一条）。
// 每设备目录订阅与地址恢复交给独立模块，完整快照验证后通知长连接。
// 修复：时钟偏差按明文业务错误直接读，HTTP 与 mux 同一口径，别套中转迁移的可信来源闸门。
// 自动档参与者由通道表派生，准入、退避与当前地址兜底仍在传输内核执行。
// 控制状态只采信同源 TLS 终端或真实解密的内层正文，响应关联不等于认证。
// 局域网明文回来的 device-revoked / device-expired 在整发全败时也计入凭据作废；未授权/认不出凭据按重扫计数；备用通道成功则不吊销。
// 预算只读本设备新鲜候选实测，mux 静默容忍按其当前地址往返更新。
// 请求前的预热、随机数准备与加密分别计时，不混入网络等待。
// 正式版仅在手动录制期间留请求台账，停止后不再采集。
/**
 * 手动录制关联请求起止、未完成请求与响应处理区间。
 * 传输内核：决定「这一发请求从哪条通道出去、失败了怎么办」。
 *
 * 每发请求的兼容鉴权头由 authHeaders 统一构造，完全等值的 Cookie 副本可省略。这里只做
 * 选路、发包、收包三件事；19 个 API 域在 `api/domains/`，只经
 * `this.base / this.headers / this.request / this.unwrap` 接触内核。
 *
 * 非幂等请求只在「根本没送到宿主」的传输层失败时才换通道重投，否则同一次写会执行两遍。
 *
 * **预算与时基**：这里不写死「请求该等几秒」。超时、退避阶梯、发现间隔、写请求宽限全部从
 * `viewmodels/network-timebase` 按实测往返换算（`budgetMs` / `backoffStepMs`），没有样本时
 * 它落回改造前那套固定值 —— 自适应只在有证据之后接管。
 *
 * 这里的状态是「哪条通道被证明过、失败过几次」，都绑在**当前这张网**上：系统换网的通知由
 * 设备 API 缓存那一层转达（`noteNetworkChanged`），上一张网里的账与「已证实」一律作废，
 * 否则走出去的头一发会按满额预算去撞一条已经不可达的地址。
 *
 * 总控兜底这条也带健康：信封里写着宿主当前连的中转与隧道通断，拿到就把那条提到候选队首，
 * 手机只跟宿主当前实际注册的那条，不背整份配置清单（总控原样存发密文即可）。
 *
 * 另外顺手消费中转的一个信号：**503 + `code:"migrated"` + `to`** 表示这台电脑已经搬到别处，
 * 把会话里的中转地址换成 `to` 并落盘，下一发按新地址走（判据与去重窗口在 viewmodels/relay-address）。
 *
 * 2026-11-19：隧道档的通道名单改问 `route-channels` 表（`budgetOf`），补上 TCP 转发的隧道预算。
 */

// mux 与 HTTP 共用幂等回执、一次时钟校准和响应校验，保留每设备选路与强制档边界。
// P2P 普通候选、当前地址与最后兜底统一只接纳本地认证健康的 direct。
import { actionTraceGeneration, beginActionRequest, endActionRequest, beginActionWork, endActionPhase } from '../utils/actionTrace';
import { noteNet } from './netLog';
import { recordResponseFailure, responseFailure, tagFailureContext } from './responseFailure';
import { applyClockCorrection, isReplayResponse, isTransportFailure, muxClockResponses, p2pAddressOf, sealedClockResponses, specBudgetOf, specForChannel } from './transportUtils';
import { publishRoute } from './publishRoute';
import type { ConnectionChannel, MobileSession } from '../types';
import { throwIfAborted, type SessionListRead } from './listRead';
import { ApiError, hasJsonObjectResponse, muxResponse, requestWithTimeout, responseJson, timeoutError, unwrapResult } from '../services/http';
import { authHeaders } from '../services/viewmodels/authHeaders';
import { PATH } from '../services/viewmodels/apiPaths';
import { e2eeContextOf, openEnvelopeBody, prepareSessionEnvelope, tagResponse, tagResponseTarget, taggedRequest, trustedControlBody, trustedDirectBody, type SealedOnce } from './envelope';
import { ensureRandom } from '../services/e2ee-random';
import { absorbIpv6Bookkeeping, discoverLanFromRelay, fetchConnectionInfo } from '../services/pairApi';
import { recoverRejectedCredential } from '../services/credential-upgrade';
import { isMuxEligible, mayRetryWriteTransport, shouldFallbackMux, shouldTryNextRoute } from '../services/viewmodels/routeFallback';
import { currentNetworkType, isRecentFlapRestore } from '../services/network-watch';
import { noteRouteFailure as noteRouteFailureEvidence, noteRouteProven, orderRouteCandidates, freshRouteLatencyOf } from '../services/viewmodels/route-order';
import { resetRouteFacts, routeFactsGeneration } from '../services/route-latency'; import { customRouteDialBase, urlDialBase } from '../services/tcp-forward';
import { rankOutdoorRoutes, raceOutdoorRoutes } from '../services/outdoor-routing';
import {
  applyConfiguredRelayAddresses, applyReportedRelayAddress, configuredRelayAddresses,
  mergeAddressCandidates, relayAddressesWithPrimary, relayMigrateRecentAt, relayMigrationUpdate,
  routableRelayAddresses,
} from '../services/viewmodels/relay-address';
import { createControlWatch, hintControlPresence } from './controlWatch';
import { channelOfAddress, sessionDeviceId } from '../session';
import { currentNetworkStress } from '../services/network-stress';
import { recordNetworkRequestFailure, recordNetworkRequestMs } from '../services/network-stress';
import { candidateProbeBudgetMs, type TimebaseKind } from '../services/viewmodels/network-timebase';
import { createTimebase } from '../services/viewmodels/route-timebase-state';
import { createChannelLedger } from '../services/viewmodels/route-ledger';
import { CHANNEL_MODES, CHANNELS, budgetOf, discoveryAllowed, channelModeAllows } from '../services/viewmodels/channel-specs';
import { LocalizedError } from '../utils/errors';
import { localNetworkAccessEvidence, localNetworkPermissionReady } from '../services/local-network-permission';
import { p2pAddressKnown, p2pRouteReady } from '../services/p2p-tunnel';
import { splitDirectCandidates } from '../services/viewmodels/device-online';
import { requestPriorityOf } from '../services/viewmodels/net-priority';
import { clearRouteSwitch, noteRouteSwitch } from '../services/viewmodels/route-switch';
import { MuxManager } from '../services/mux/manager';
import { muxUrlFromBase } from '../services/mux/connection';

/**
 * 一个逻辑请求的总预算**不写死秒数**：倍数、上下界、没样本时的保底值都在
 * `viewmodels/network-timebase`，这里只负责「什么时候去取一次数」。一个常数不可能同时对上
 * 家里 Wi-Fi（等于一万个往返）、中转（八个往返就判断线）与地铁蜂窝。
 */
const MIN_REQUEST_TIMEOUT_MS = 1;
/**
 * 大响应（进对话首屏整页 / 补历史整份 / 扩展整包下载）的总预算倍数，由调用方带 `longRequest`。
 * 倍数取 4、再掐一个上限：放宽是为了让大响应走完，不是为了把失败拖成死机。
 */
const LONG_REQUEST_BUDGET_RATIO = 4;
const LONG_REQUEST_CEIL_MS = 60_000;
/** 整包下载单列一档：20MB 的单包在 1Mbps 上要 160 秒，通用的 60 秒顶永远装不完。 */
const ARCHIVE_BUDGET_MS = 600_000;
/**
 * 退避阶梯、失败阈值、发现间隔、写请求宽限**都不在这里定**：它们随链路变，见
 * `viewmodels/network-timebase` 的 `backoffStepMs` / `budgetMs`，阈值按通道从
 * `viewmodels/channel-specs` 的 `ChannelSpec.backoffThreshold` 读。
 *
 * 下面这几个刻意**保持固定**，因为它们量的不是链路：
 *
 * - `RELAY_INFO_MIN_INTERVAL_MS`：问的是「用户在插件里改了中转没有」，手动操作、低频，
 *   与往返快慢无关。跟着时基缩会在慢网上把这条低频核对放大成每几十秒一问。
 * - `LAN_WARMUP_BUDGET_MS` / `LAN_WARMUP_SKIP_MS`：冷启动热身的上限，量的是「首屏能等多久」，
 *   是产品口径不是链路口径。让它跟时基走，弱网下首屏会被压在一次长探测后面 ——
 *   而热身的全部意义就是「绝不压住首屏」。探不到就照旧走换路兜底。
 */
const RELAY_INFO_MIN_INTERVAL_MS = 120_000;
const LAN_WARMUP_BUDGET_MS = 600;
/** 热身没探通时局域网被临时撤下的时长：只影响冷启动那一发，后台探测的结果会立刻纠正它。 */
const LAN_WARMUP_SKIP_MS = 3_000;

/** 退避账按「通道 + 地址」记、各通道阈值为何不同，见 `viewmodels/route-ledger` 的文件头。 */
/** p2p 隧道的回环入口地址（由原生在运行时给出，每次起都可能不同）。 */
/** send/stop 只有明确 e2ee-replay 才按已执行收尾；其它 409 仍是业务冲突。 */
const replayedWrite = new WeakSet<object>();
const traceResponses = new WeakMap<Response, { id: number; run: number }>();

export class ApiTransport {
  /** 连接会话（SSE 订阅等需要 baseUrl/cookie/token）。 */
  readonly session: MobileSession;
  private s: MobileSession;
  /**
   * 合并同时发起的会话列表请求，避免多个页面/监控器重复扫描远端会话。
   *
   * 类型是**整页**而不是纯数组：`generatedAt` / `revision` 等元信息必须和 items 出自同一次
   * 响应，拆开就再也对不上了。
   */
  sessionsInFlight: SessionListRead | null = null;
  /** Monotonic request ordinal; only the latest request may publish route state. */
  private routeUpdateOrdinal = 0;
  /** 连续全路由失败次数：偶发单次超时不立即判离线，连续 2 次才降级为 unknown。 */
  consecutiveRouteFailures = 0;
  /**
   * 探活发起请求时的 Cloudflare 抑制计数。
   *
   * 常态 30s 心跳与密集采样打的是 `/status`，它会走 `routeCandidates()` 全部候选。Cloudflare
   * 兜底不该被这些后台探活反复追加成候选（连不上时只会白撞、拖慢主路径），除非它已是当前
   * 线路。用**计数**而不是布尔：常态探活与密集采样可能同时在飞，谁先结束都不该清掉别人的抑制。
   */
  private cloudflareProbeSuppress = 0;
  /**
   * 对话页长连接（mux）管理器：一台设备一条，发送优先走它、连不上/失败就回退 HTTP。
   * 只在测试环境之外、真有 WebSocket 时才可能连上；纯 Node 守卫里永不打开，行为与今天一致。
   */
  private readonly muxManager: MuxManager;
  /**
   * 各通道的退避账：**键是「通道 + 地址」**（`accountKey`），一本账管六条通道。
   *
   * 改造前是「局域网 / IPv6 / 点对点各一组标量 + 中转一本按地址的 Map」四本账。四本账
   * 各自复制同一套「计数、阈值、阶梯」代码，而且最关键的一条规则表达不出来：
   * **局域网那一条与人填的穿透域名挂的是同一个 `channel: 'lan'`**，只按通道记会让
   * 「一条穿透域名失效」把同一 Wi-Fi 下本来很快的局域网一起停掉（反之亦然）。
   * 键带上地址之后，这件事自然分成两行，不需要再加第五本账。
   *
   * 退避语义按通道性格分（见 `channel-specs` 的 `backoffThreshold`）：局域网 / IPv6 /
   * 中转撑两次再退（第一次常常只是抖动），隧道 / 打洞第一次就让路（失败基本是确定性的）。
   */
  /**
   * 时基状态（往返样本 + 隧道建连基线 + 网况档 → 一档预算）。
   *
   * 住在 `services/viewmodels/route-timebase-state`：行数棘轮是「内核不许重新长胖」，而这块
   * 跟「打在哪条地址上」无关。**每条设备一份**，不能做成模块全局 —— 同时连两台电脑时，
   * 慢的那台不该把快的那台预算一起抬上去。
   */
  timebase = createTimebase({
    // 网况档是唯一知道「这张网现在有多吃力」的地方（它收真实业务请求的成功耗时与失败）。
    // 注入而不是让时基层去 import：那个模块订阅 NetInfo，时基层要保持纯。
    stress: () => currentNetworkStress(),
  });
  /** 六条通道的失败账（**按「通道 + 地址」记**，状态与判断在 `viewmodels/route-ledger`）。 */
  private ledger = createChannelLedger({
    backoffMs: (index) => this.timebase.backoff(index),
    addressOf: (channel) => this.channelAddress(channel),
  });
  /** 户外竞赛 / 常态重排的在飞请求与上次时刻（逻辑在 `services/outdoor-routing`，旁路）。 */
  outdoorRaceInFlight: Promise<void> | null = null;
  outdoorRankInFlight: Promise<void> | null = null;
  lastOutdoorRankAt = 0;
  /** 上次自动发现时间，避免多个调用方重复探测。 */
  private lastLanDiscoveryAt = 0;
  private lanDiscoveryInFlight: Promise<boolean> | null = null;
  /** 中转地址核对的在飞请求（局域网可达时经局域网问 /connection-info）。 */
  relayInfoInFlight: Promise<void> | null = null;
  /**
   * 上次真去核对中转地址的时刻。
   *
   * 节流放在这一层而不是调用方，是为了让「想核对就调」在语义上永远成立。
   */
  lastRelayInfoAt = 0;
  /** 每设备订阅与验证状态独立；前后台由 API 缓存生命周期转达。 */
  private controlWatch: ReturnType<typeof createControlWatch>;
  /** 总控信封带来的中转短清单：当前连的那条排头，只活在本内核实例里，不落盘。宿主直连够不到时它兜底。 */
  /**
   * 宿主明说它没有子代理目录接口（host-unsupported）时置位；置位后不再为它发请求。
   *
   * 团队看板每次打开会话都会拉一次目录，在没有这个能力的宿主上那是每次必失败的
   * 往返（走中转还要多一个 RTT）。记住结论直接当空目录即可；宿主升级后要重启 App 才
   * 重新探测。
   */
  subagentCatalogUnsupported = false;
  readonly onSessionChanged?: (session: MobileSession) => void;

  /** 「内核换通道了」的订阅者（长连接挂在上面）：流只在开流与回网时取候选，不通知就要等
   *  看门狗数满静默时长（35s 起）才换。这一格不是新增状态，只是把 `publishRoute` 已算出的事实说出去。 */
  private routeFollowers = new Set<(forced?: boolean) => void>();
  /** 上次通知过订阅者的「通道|地址」（会话那一格会被就地改，不能拿它比）。 */
  notifiedRoute = '';

  constructor(s: MobileSession, onSessionChanged?: (session: MobileSession) => void) {
    this.s = s;
    this.session = s;
    this.onSessionChanged = onSessionChanged;
    this.controlWatch = createControlWatch(this);
    this.muxManager = new MuxManager({
      urlsProvider: () => this.connectionBases().map(muxUrlFromBase),
      headersProvider: () => authHeaders(this.s),
      connectTimeoutMs: (base) => this.probeBudgetMs(base),
      rttMs: (base) => freshRouteLatencyOf(base, sessionDeviceId(this.s)),
      backoffMs: (failure) => this.timebase.backoff(failure),
      // resetRouteWindows 先作废旧 mux，再清设备账；旧拨号回调由 manager 身份闸丢弃。
      onDead: (base) => { if (base) this.noteChannelFailure({ url: base, channel: channelOfAddress(this.s, base) }); },
    });
    // 探活样本由**发起那一发的调用方**递给这台设备的内核（`learnRouteLatency` 的
    // `options.onMeasured`，见 hooks/useDeviceProbe）。这里刻意不向全局注册：内核是每台设备
    // 一份，而全局只有一格 —— 后建的那台会把先建那台的收件人顶掉，先建那台就再也收不到
    // 样本、时基永远停在保底值。多设备是这个 App 的常态，不能靠「只有一台」的前提接线。
  }

  /** 订阅「当前通道变了」，返回退订函数。**用集合**：会话流与设备信号流两个消费者，单槽位会互相顶掉。
   *  回调带一个 `forced`：为真表示「用户主动改了通道偏好」，不是一次实测换通道。 */
  watchRoutes(listener: (forced?: boolean) => void): () => void {
    this.routeFollowers.add(listener);
    return () => { this.routeFollowers.delete(listener); };
  }

  /** 通知所有订阅者。一个订阅者抛错不该让别的停在旧状态，也不该影响这一发已成功的请求。 */
  notifyRouteFollowers(forced = false): void {
    for (const listener of [...this.routeFollowers]) { try { listener(forced); } catch { /* 旁路 */ } }
  }

  /** 用户的通道偏好刚变（网络页切档位）：通知订阅者按新候选重算一次。**不在这里重拨** ——
   *  候选、看门狗与许可只有长连接那层认得；也不碰 `notifiedRoute`，那不是一次实测换通道。
   *
   *  与 `publishRoute` 那条通知的区别在 `forced`：档位变化可能只是把某条通道排掉，首选地址
   *  可以一个都不变（同一个地址也还由同一个通道承载），按「首选变了才动」判就什么都不做，
   *  用户点了「只走局域网」却要等下一次请求成功才生效。 */
  notifyChannelPreferenceChanged(): void {
    this.muxManager.wake(true); this.notifyRouteFollowers(true);
  }

  /** 这批地址里哪些此刻在退避窗口里（交给户外重排；判据在 `viewmodels/route-ledger`）。 */
  suspendedAmong(entries: readonly { url: string; channel: ConnectionChannel }[]): string[] {
    return this.ledger.suspendedAmong(entries);
  }

  /** 一条候选在**长连接**上被判死：报进来记一次账。流与普通请求走同一批地址，从前只有
   *  普通请求在写账，一条在流上连着死的地址还标着「已证实」。429 不收（名额满了 ≠ 地址坏）。 */
  noteStreamRouteFailed(url: string, channel: ConnectionChannel): void {
    if (!url) return; this.noteChannelFailure({ url, channel });
  }

  /**
   * 地址被手动改过（网络页那两栏）之后调用：清掉各通道的失败账与窗口。
   *
   * 不清的话，旧地址刚失败攒下的窗口会继续把**新地址**挡在外面，人看到的就是「保存成功
   * 了，可它还是连不上」。只清路由状态，不碰会话字段，也不改通道偏好。
   *
   * 中转那本账是**按地址**记的，改一条地址只该清那一条 —— 但这里整份清掉：改地址这个动作
   * 本来就意味着「我刚改了配置」，别的几条是不是还挂着不需要在这里判，清完下一次失败会
   * 重新攒；留着它们只会让用户以为「改了没生效」。
   */
  resetRouteWindows(): void {
    this.muxManager.wake(true);
    resetRouteFacts(sessionDeviceId(this.s));
    this.routeUpdateOrdinal += 1;
    this.outdoorRaceInFlight = null;
    this.outdoorRankInFlight = null;
    this.lastOutdoorRankAt = 0;
    this.ledger.clear();
    // 时基样本也是上一张网 / 上一个地址量出来的：清完下一拍按保底值走，等新证据接管。
    this.timebase.reset();
  }

  /**
   * 系统换网（切 Wi-Fi / 切蜂窝 / 换网段）时调用：把上一张网里的账全清掉。
   *
   * 为什么非要清：这里的状态是「哪条通道被证明过能用、失败过几次」，而它记的是**上一张网**
   * 里的事实。不清的话离开家里那一下就按「局域网已证实、给它满额预算」去撞一条已经不可达的
   * 地址，总预算被它吃完，连该兜底的中转都分不到时间；走回家那一下又还挂着旧网里攒的退避
   * 窗口，半小时的网络换了、它却还在等那个定时器数完。
   *
   * 清的是：两条直连通道的失败计数、退避窗口与「已证实」标记，外加发现流程的节流 —— 换网
   * 之后旧地址必须立刻可重探，别被「二十秒内不重复探」挡住。不碰会话字段，也不改通道偏好。
   *
   * `lanPossible` 按新网的网卡类型给（见 `viewmodels/network-gate` 的 `mayStillBeLan`）：
   * **明确不在局域网里**（切蜂窝 / 断网）时，那条存着的直连地址已经不可能可达，头一发不许再
   * 撞它 —— 撞一次最贵 2.5 秒才有结论，写请求撞上就是整发失败，侧栏那行通道也跟着晚三秒。
   * 回家那一半**不撤**：地址还是老的那个、也依然有效。调用方在恢复时顺手发现一次（回家的时机）。
   */
  noteNetworkChanged(lanPossible: boolean): void {
    // 同一张网抖一下又回来了：边沿照发（长连接已重连），但上一张网的选路证据不该再全清一遍。
    if (isRecentFlapRestore()) return;
    this.resetRouteWindows();
    // 写请求在换网后的一小段里避开还没证明可用的直连地址（窗口长度按时基换算）。
    this.writesAvoidLanUntil = Date.now() + this.budget('writeGrace');
    // 这条往返测量属于上一张网：清成「未量过」，让下一拍按保守缺省走（判据见 stream-liveness）。
    this.s.connectionLatencyMs = undefined;
    this.lastLanDiscoveryAt = 0;
    this.lastOutdoorRankAt = 0;
    if (!lanPossible) {
      this.noteLanUnreachable(); // 必须排在 resetRouteWindows 之后：它刚把窗口清零
      // 走出家门这一刻：外面那几条一起打、谁先应答用谁（旁路，不等它）。
      void raceOutdoorRoutes(this);
    }
  }

  /** 换网后到这个时刻为止，写请求不走还没证明可用的直连地址（窗口按时基换算）。 */
  private writesAvoidLanUntil = 0;

  /** 本进程是否已做过冷启动地址热身。 */
  private lanWarmupStarted = false;

  /**
   * 喂一条探活样本（毫秒；`null` = 这一发没量到，只保留旧样本）。
   *
   * 由发起探活的那一方在这一发之后调用，喂给**这台设备的**时基（不是全局那本）。
   *
   * `channel` 只用来分流隧道档的通道：它们的数记在**隧道基线**上，不进往返时基。这一步不能省 ——
   * 隧道拨的是回环、量到的是建连耗时（一两秒），混进往返时基会把整台设备的时基抬到秒级。 */
  noteProbeSample(ms: number | null, channel?: ConnectionChannel): void {
    if (budgetOf(channel) === 'tunnel') {
      // 隧道那一档量的是建连耗时，混进往返会把整台设备的时基抬到秒级：只进隧道基线，不当网况样本。
      this.timebase.noteTunnelConnect(ms);
      return;
    }
    this.timebase.noteRoundTrip(ms);
    // 「这张网现在有多吃力」的样本只认**真实探活往返**。业务请求的整段耗时混着响应体大小、
    // 宿主现算与在本机队列里排队的时间：重度使用（大会话补拉、并发请求多）时会把它虚高成
    // 「网慢」，调度器据此自动减并发、停后台请求，越忙越慢 —— 好网也被判成差。探活往返不背这些，
    // 才配当链路快慢的样本（与 network-timebase 的口径一致）。非数字 / 负数当没量到。
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) recordNetworkRequestMs(ms);
  }

  /** 取一档预算（口径全在 `viewmodels/network-timebase`，这里只转发）。 */
  private budget(kind: TimebaseKind): number {
    return this.timebase.budget(kind);
  }

  /** 被测候选用该设备、该地址的既有实测算预算；未知地址走冷探档，不借当前LAN的低时基。 */
  probeBudgetMs(url = this.s.baseUrl): number {
    return candidateProbeBudgetMs(freshRouteLatencyOf(url, sessionDeviceId(this.s)));
  }

  /** 大响应那档的总预算；整包下载走 `ARCHIVE_BUDGET_MS`（见常量旁的理由）。 */
  private longRequestBudget(path = ''): number {
    if (path.includes(PATH.extensionCatalogArchive) || path.includes(PATH.extensionDevArchive)) return ARCHIVE_BUDGET_MS;
    return Math.min(this.budget('request') * LONG_REQUEST_BUDGET_RATIO, LONG_REQUEST_CEIL_MS);
  }

  /**
   * 冷启动地址热身：**整个进程只做一次**，且有 LAN_WARMUP_BUDGET_MS 上限。
   *
   * 已经有验证过的局域网通道时直接跳过。超时不算失败：探测继续在后台跑，热身只是不再
   * 阻塞这一发请求。
   */
  private async warmUpLanOnce(): Promise<void> {
    if (this.lanWarmupStarted) return;
    this.lanWarmupStarted = true;
    // 强制档（六档里除了 auto / lan 的每一档）下局域网不在候选里，热身纯属白发请求。
    if (this.lanExcludedByMode()) return;
    // **刻意不拿 isLanRouteUsable() 当跳过的理由**：冷启动这一刻，手机上存着的地址
    // 本身就是「看起来可用」的那个，正是它过期了才要核。
    const warmed = await Promise.race([
      this.discoverLan(true).catch(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), LAN_WARMUP_BUDGET_MS)),
    ]);
    if (!warmed) this.ledger.suspend('lan', LAN_WARMUP_SKIP_MS);
  }

  /**
   * 自动发现局域网直连地址。命中后写入 session.lanBaseUrl，此后请求优先走
   * 局域网、失败自动回退中转；回到该网络后由下一次发现自动切回。
   *
   * 多个调用方（App 状态轮询、前台唤醒、设置页）会并发触发，这里做并发合并与
   * 最小间隔，避免把探测超时叠加成界面卡顿。
   */
  async discoverLan(force = false): Promise<boolean> {
    // 强制公网：局域网那半一发都不发，但 IPv6 那半照旧跑 —— 它是公网请求，也是把宿主
    // 报来的候选变成一条可拨地址的唯一一步。
    if (this.lanDiscoveryInFlight) return this.lanDiscoveryInFlight;
    const discoveryElapsed = Date.now() - this.lastLanDiscoveryAt;
    if (!force && this.lastLanDiscoveryAt > 0 && discoveryElapsed >= 0 && discoveryElapsed < this.budget('discovery')) {
      return this.isLanRouteUsable();
    }
    this.lastLanDiscoveryAt = Date.now();
    this.lanDiscoveryInFlight = this.runLanDiscovery();
    try {
      const ok = await this.lanDiscoveryInFlight;
      // 直接地址全都没探到：宿主可能换了中转 / 换过网，最后向总控目录反查一次地址（带节流）。
      // 放在这里而不是 runLanDiscovery 里，是为了不动那两行被守卫钉住的「授权没给不记整批不通」。
      if (!ok) await this.refreshFromControl();
      return ok;
    } finally {
      this.lanDiscoveryInFlight = null;
    }
  }

  /**
   * 这一档是不是把局域网排除掉了（`lan` / `auto` 之外都是）。
   *
   * 判据来自 `channel-specs` 的 `CHANNEL_MODES`：改造前这段白名单在三个方法里各抄了一遍，
   * 加一档漏一处就是「强制档下白发一轮探测」。
   */
  lanExcludedByMode(): boolean {
    const mode = this.s.channelMode;
    if (!mode) return false;
    return CHANNEL_MODES.includes(mode) && mode !== 'auto' && mode !== 'lan';
  }

  /** 当前是否存在可用（未被退避）的局域网候选；不代表一定可达。 */
  private isLanRouteUsable(): boolean {
    return !!urlDialBase(this.s.lanBaseUrl) && !this.ledger.isSuspended('lan', urlDialBase(this.s.lanBaseUrl));
  }

  private async runLanDiscovery(): Promise<boolean> {
    const scope = sessionDeviceId(this.s);
    const generation = routeFactsGeneration(scope);
    // 强制档（只走直连 / 只走中转 / 只走 IPv6 / 只走隧道）下局域网不在候选里。
    const lanExcluded = this.lanExcludedByMode();
    // 安卓「本地网络」授权没给时，往内网发的每条探测都只会等满超时：只查不弹窗，申请放人看得见的地方。
    const lanAllowed = lanExcluded || await localNetworkPermissionReady();
    try {
      // 只走局域网时**不许问中转**（全败时那次 `/connection-info` 就是一次公网请求），全试过就到此为止。
      // 只走中转 / 只走 IPv6 时**要问**：这一问只取地址（`skipLan` 保证不拨不探），不发业务请求 ——
      // 不问的代价是宿主换了 IP / 端口之后地址簿永远停留在旧的（2026-10-30：那条旧地址指到了隔壁
      // 另一台也跑着 DSH 的电脑上，用户切回自动那一刻手上还是一条错的）。
      // 内网那条刚被证过不通（退避窗口里）就先探外面那组：作废的内网地址各白等一次探测预算没有意义。
      const result = await discoverLanFromRelay(this.s, {
        refreshFromRelay: discoveryAllowed(this.s.channelMode, 'relay'),
        skipLan: (!discoveryAllowed(this.s.channelMode, 'lan') && !discoveryAllowed(this.s.channelMode, 'direct'))
          || (!lanAllowed && localNetworkAccessEvidence().source !== 'probe'),
        skipInternalLan: !lanAllowed,
        preferWan: !lanAllowed || this.ledger.isSuspended('lan', urlDialBase(this.s.lanBaseUrl)),
      });
      if (sessionDeviceId(this.s) !== scope || routeFactsGeneration(scope) !== generation) return false;
      if (result.candidates.length) this.s.lanCandidates = mergeAddressCandidates(result.candidates, this.s.lanCandidates, [this.s.lanManualBaseUrl, this.s.lanBaseUrl]);
      // 命中 IPv6 直连时 `url` 为 null：两条通道互斥、局域网先判。**不在这里清账是对的**——
      // IPv6 那本账由真正走成一次请求的 `publishRoute` 清，发现阶段只负责写地址。
      if (!result.url) { if (lanAllowed) this.noteLanUnreachable(); return false }
      // 探通即算「已验证」：结论比「上一发请求成功过」更新，热身之后的第一发就能直接用。
      this.markChannelProven('lan', urlDialBase(result.url));
      // `discoverLanFromRelay` 探到可用地址后已问过一次 `/connection-info`，把轻量核对的
      // 节流一起推走，省掉紧接着那轮设备状态探测的重复一问。
      this.lastRelayInfoAt = Date.now();
      this.onSessionChanged?.(this.s);
      return true;
    } catch { if (lanAllowed && sessionDeviceId(this.s) === scope && routeFactsGeneration(scope) === generation) this.noteLanUnreachable(); return false }
  }

  /**
   * 整批探完、局域网一条都不通：立刻把它从请求路径上撤下来（再撞只会白等一次探测预算，
   * 写请求撞上就是一次失败）。「只走局域网」档不撤。
   *
   * 顺带把「已证实」撤掉：那一轮已经把整批候选都试过了，结论比进程启动时那次成功更新。
   * 不撤的话，窗口一到期它又按「这条通道很快」吃满额预算，探一个刚证明不通的地址。
   */
  private noteLanUnreachable(): void {
    // 强制「只走局域网」与「只走直连」都不撤：前者还要继续撞，后者这条账与它的地址无关。
    if (this.s.channelMode === 'lan' || this.s.channelMode === 'direct') return;
    // 撤掉「已证实」再进窗口：窗口到期后它只配拿短探测预算，不再按「它很快」占满整发。
    this.ledger.forgetProven('lan', urlDialBase(this.s.lanBaseUrl));
    // 窗口必须盖过**一轮发现**：发现由 30 秒一轮的状态轮询触发，只有发现间隔那么长会在两轮
    // 之间留出空档，正好落进空档的那一发又按满额预算去撞一个刚证明不通的地址。1.7 倍是
    // 「比探测周期多留几秒」的倍数关系，跟着时基一起伸缩。键取真正去拨的入口（与请求侧同一本账）。
    this.ledger.suspend('lan', Math.round(this.budget('discovery') * 1.7), urlDialBase(this.s.lanBaseUrl));
  }

  /**
   * 核对宿主当前的中转地址（局域网可达时经局域网问 `/connection-info`）。
   *
   * 与 `discoverLan` 分工：后者负责「有没有局域网可用」并顺带核对一次，但有 20s 最小间隔
   * 且只做完整探测；本方法做的是**轻量核对**——不重探候选，只问一次 `/connection-info`，
   * 把中转地址变更即时吸收，并顺手把宿主的 IPv6 候选记进地址簿。自带最小间隔，调用方不用
   * 关心节流。它也是手机待在家里（走局域网、不再跑地址发现）时唯一还在定期问宿主的机会，
   * 所以 IPv6 地址簿的稳态刷新落在这里。
   *
   * 拿到空值不动、拿到新值才更新：宿主状态未同步时的瞬时空不该清掉已配好的中转。
   */
  async refreshRelayInfo(): Promise<void> {
    if (this.relayInfoInFlight) return this.relayInfoInFlight;
    // 强制档：这条问的是**局域网地址上**的 `/connection-info`，局域网已被排除就不再问。
    if (this.lanExcludedByMode()) return;
    const lan = urlDialBase(this.s.lanBaseUrl);
    if (!lan || this.ledger.isSuspended('lan', lan)) return;
    if (this.lastRelayInfoAt > 0 && Date.now() - this.lastRelayInfoAt < RELAY_INFO_MIN_INTERVAL_MS) return;
    this.lastRelayInfoAt = Date.now();
    this.relayInfoInFlight = (async () => {
      try {
        const info = await fetchConnectionInfo(this.s, lan);
        // 三处采纳点（这里 / 心跳 / 直连发现）共用同一份判据与窗口；整组一起跟进。
        const next = applyReportedRelayAddress(this.s, info);
        // 顺带刷新地址簿：手机走在家里的局域网上时不会再跑地址发现，这一问是它唯一还会问
        // 宿主的机会，把 IPv6 候选一起记下来 —— 否则切了档位得等重启才看得到 IPv6。
        const learnedIpv6 = absorbIpv6Bookkeeping(this.s, info.ipv6Candidates);
        if (next || learnedIpv6) this.onSessionChanged?.(this.s);
      } catch {
        // 核对失败静默：下一次周期再试，不打扰本轮状态探测。
      }
    })();
    try {
      await this.relayInfoInFlight;
    } finally {
      this.relayInfoInFlight = null;
    }
  }

  private async refreshFromControl(): Promise<void> { await this.controlWatch.refresh(); }

  /** 前台持续订阅，回网可主动换掉旧socket并补最新快照。 */
  syncControlWatch(foreground: boolean, reconnect = false): void { this.controlWatch.sync(foreground, reconnect); }
  stopControlWatch(): void { this.controlWatch.stop(); }

  /** 上层「刚判某台离线」时催一次总控反查（内部有节流与档位判断，多调无妨）。 */
  async recoverFromControl(): Promise<void> {
    await this.controlWatch.refresh(true);
  }

  /**
   * 实时流异常断开：提示状态探测立刻补一发（不直接改在线结论）。
   * 探测成功会清零失败计数，所以隧道抖动期的误提示不会把在线设备标离线。
   */
  noteLiveStreamBroken(): void { hintControlPresence(this); }

  base(path: string): string {
    return (typeof this.s.baseUrl === 'string' ? this.s.baseUrl : '').replace(/\/+$/, '') + path; // 残缺会话缺 baseUrl 按空串
  }

  /**
   * 当前按偏好排序的连接地址（局域网优先、退避窗口内跳过局域网）。
   * SSE 等长连接复用排序及既有失败账；不额外发稳定性探针。
   */
  connectionBases(): string[] {
    return this.connectionRoutes().map((entry) => entry.url);
  }

  /** 户外、流与下载沿用同一批带通道的候选。 */
  connectionRoutes(): { url: string; channel: ConnectionChannel }[] {
    return this.routeCandidates();
  }

  /** 当前实际使用的连接通道，供 UI 展示。 */
  connectionChannel(): ConnectionChannel {
    return this.s.connectionChannel || 'unknown';
  }

  /** 探活（常态心跳 / 密集采样）发起前调用：抑制把 Cloudflare 兜底追加成后台候选。 */
  beginCloudflareProbeSuppress(): void {
    this.cloudflareProbeSuppress += 1;
  }

  /** 与 `beginCloudflareProbeSuppress` 成对调用，必须放在 finally 里，别让抑制泄漏到业务请求。 */
  endCloudflareProbeSuppress(): void {
    this.cloudflareProbeSuppress = Math.max(0, this.cloudflareProbeSuppress - 1);
  }

  /**
   * 这条中转地址此刻是不是在退避窗口里，供网络页逐条说明状态。
   *
   * 只回答「窗口」这一件事，「在用」由调用方拿会话里当前那条地址比 —— 那一格是选路的
   * 结果，不该在这里再算一遍。
   */
  isRelayAddressWaiting(url: string): boolean {
    return this.ledger.isSuspended('relay', url);
  }

  /** 局域网 / IPv6 那条地址「上次被证明能通」的时刻（0 = 本进程还没证过）。只作诊断与守卫读取 ——
   *  状态本身住在按地址的账里，不另开一份平行状态。 */
  get lanProvenAt(): number {
    return this.ledger.provenAtOf('lan', this.s.lanBaseUrl || '');
  }

  get ipv6ProvenAt(): number {
    return this.ledger.provenAtOf('ipv6', this.s.ipv6BaseUrl || '');
  }

  /** 户外常态重排：心跳每轮碰一下，自带最小间隔与在飞合并（见 `services/outdoor-routing`）。 */
  rankOutdoorRoutes(online: boolean | undefined): Promise<void> {
    return rankOutdoorRoutes(this, online);
  }

  /** 记「这条地址刚证明过能通」（口径见 `route-ledger`；请求成功与探活同源）。 */
  markChannelProven(channel: ConnectionChannel, url?: string): void {
    this.ledger.noteProven(channel, url);
  }

  /** 不给地址时这条通道当前的地址（只用于「整批」那几处，如发现流程判整批不通）。 */
  private channelAddress(channel: ConnectionChannel): string {
    // **不许回落到中转**：从前这里 `|| relayAddressesOf(...)[0]`，于是冷启动时 `lanBaseUrl`
    // 还空着，「局域网撤下 3 秒」会记到那条中转地址的账上。选路碰巧不受影响（没人按那个
    // 组合查），但诊断与网络页会读到错的行。取不到就是空串，记账那边会直接跳过。
    return specForChannel(channel)?.addressOf(this.s) || '';
  }

  headers(json = false, requestId?: string): Record<string, string> {
    return authHeaders(this.s, json, requestId);
  }


  /** 候选顺序：局域网 → 直连 → IPv6 → 中转 → 上次成功地址兜底，末尾按实测重排（见 `route-order`）。自动档里直连隧道也作为一条普通候选一起进这次重排，谁快走谁。 */
  private routeCandidates(): { url: string; channel: ConnectionChannel }[] {
    const s = this.s;
    const current = typeof s.baseUrl === 'string' ? s.baseUrl.trim().replace(/\/+$/, '') : ''; // 残缺会话缺 baseUrl 时按空串，只影响排序与兜底。
    // 局域网那条也可能是公网明文（宿主只有公网 IP 时二维码里带的就是它）：iOS 上要经回环转发，
    // 所以真正去拨的入口与「宿主真地址」不是同一个串（见 `urlDialBase`）。
    const lan = urlDialBase(s.lanBaseUrl);
    // 直连地址（人填的穿透域名 / 公网 IP）：与发现流程算出来的 `lanBaseUrl` 分开一格，接同一个通道。
    // 公网明文那类在 iOS 上必须经本机回环转发出去（ATS 只放行本地网络）：会话里记的仍是用户填的
    // 真地址，真正去拨的是转发起来的回环入口（取不到就按原地址拨，见 `urlDialBase`）。
    const direct = urlDialBase(s.lanManualBaseUrl);
    const ipv6 = typeof s.ipv6BaseUrl === 'string' ? s.ipv6BaseUrl.trim().replace(/\/+$/, '') : '';
    const relays = routableRelayAddresses(s); // 能往哪打的中转（废弃的内置地址已剔掉）
    const pending: { url: string; channel: ConnectionChannel }[] = [];
    const push = (url: string, channel: ConnectionChannel) => {
      // Cloudflare 兜底不走这条普通过滤：它只能在实测排序之后作为绝对队尾被追加（见本函数末尾），
      // 也不许借「当前地址兜底」插到中间。故这里直接挡掉，交给末尾那段单独处理。
      if (channel === 'cloudflare') return;
      if (!url || !channelModeAllows(s.channelMode, channel)
        || ((channel === 'p2p' || p2pAddressKnown(s, url)) && !p2pRouteReady(s, url))
        || (channel === 'lan' && localNetworkAccessEvidence().suspected && splitDirectCandidates([url === lan ? s.lanBaseUrl || url : url]).lan.length > 0)
        || pending.some((entry) => entry.url === url && entry.channel === channel)) return;
      pending.push({ url, channel });
    };
    // 退避窗口内跳过局域网：手机离开该网络后不能每个请求都先等一次探测超时。
    const lanSuspended = this.ledger.isSuspended('lan', lan || '');
    // IPv6 用它自己那个窗口，与局域网互不牵连（宿主那边也是这么分的）。
    const ipv6Suspended = this.ledger.isSuspended('ipv6', ipv6 || '');
    // 点对点隧道同理，第三本账：打洞失败是它特有的结局，不该拿局域网的窗口去压它。
    const p2pSuspended = this.ledger.isSuspended('p2p', p2pAddressOf(s));
    // 请求路径上只放**已验证过**的 `lanBaseUrl`：`lanCandidates` 里那批在换网/冷启动后
    // 多半已作废，挨个撞是每条一个探测预算，而写请求不换通道重投，整发就死在这一轮。
    // 候选只交给后台发现，它探通的那条会写回 `lanBaseUrl`。
    // 自动档逐地址看窗口：局域网不通不代表手填的那条也不通。
    // 强制档不看窗口：窗口把唯一那条清掉就等于当发失败，慢由可疑通道预算兜住。
    const pushLanBatch = () => { if (lan) push(lan, 'lan'); };
    const pushDirectBatch = () => { if (direct) push(direct, 'lan'); };
    // 中转只含宿主实际注册的一条；退避窗口仍按这条地址成立，
    // 生效方式是**排到后面**而不是从候选里剔除：一条都不剩时这一发就发不出去，用户看到的
    // 会是「完全连不上」而不是「这条慢」。整组都在窗口里时两组各自就是原顺序，拼起来仍是
    // 原顺序 —— 契约第 4 条。
    const pushRelayBatch = () => {
      const ready: string[] = [];
      const waiting: string[] = [];
      for (const url of relays) (this.ledger.isSuspended('relay', url) ? waiting : ready).push(url);
      [...ready, ...waiting].forEach((url) => push(url, 'relay'));
    };
    // 两条隧道都以运行时回环入口参与实测竞争。
    const tunnel = typeof s.tunnelBaseUrl === 'string' ? s.tunnelBaseUrl.trim().replace(/\/+$/, '') : '';
    const p2p = typeof s.p2pBaseUrl === 'string' ? s.p2pBaseUrl.trim().replace(/\/+$/, '') : '';
    // TCP 直连：本机回环入口，由原生裸 TCP 出站到用户填的 host:port。
    const tcp = typeof s.tcpBaseUrl === 'string' ? s.tcpBaseUrl.trim().replace(/\/+$/, '') : '';
    // Cloudflare 兜底：会话里独立一格的公网域名。自动档只在排序结果之后追加它，强制档只给这一条。
    const cloudflare = typeof s.cloudflareBaseUrl === 'string' ? s.cloudflareBaseUrl.trim().replace(/\/+$/, '') : '';
    // 「网络」页里选的通道偏好：只决定**排除哪些通道**，不碰失败计数与退避窗口 ——
    // 强制档下让窗口清掉唯一那条通道，请求就发不出去。六档彼此不重叠，谁都不许偷偷退回别的。
    const wanted = s.channelMode === 'lan' || s.channelMode === 'direct'
      || s.channelMode === 'wan' || s.channelMode === 'ipv6' || s.channelMode === 'tunnel'
      || s.channelMode === 'p2p' || s.channelMode === 'tcp' || s.channelMode === 'cloudflare' || s.channelMode === 'custom'
      ? s.channelMode
      : 'auto';
    // 强制档地址未就绪时保持当前不可用，不能扩成自动档。
    const missing = (wanted === 'lan' && !lan)
      || (wanted === 'direct' && !direct)
      || (wanted === 'ipv6' && !ipv6)
      || (wanted === 'tunnel' && !tunnel)
      || (wanted === 'p2p' && !p2pRouteReady(s, p2p))
      || (wanted === 'tcp' && !tcp)
      // 第三方线路：选中的那条 url 必须还在当前清单里，否则算未就绪。
      || (wanted === 'custom' && !(s.customRoutes?.some((route) => route && route.url === s.customRouteUrl)))
      // Cloudflare 兜底没有地址时保持不可用，不能扩成自动档。
      || (wanted === 'cloudflare' && !cloudflare);
    // 用户明确选择的通道是硬边界；地址未就绪时保留空候选。
    if (missing) return [];
    const forced = wanted;
    if (forced === 'lan') {
      // 只走局域网：整批无条件上，公网一条都不留兜底。
      pushLanBatch();
      return orderRouteCandidates(pending, current, [], sessionDeviceId(s));
    } else if (forced === 'direct') {
      // 只走直连：用户填的那一条，别的地址一条都不留。强制档不看退避窗口（同「只走局域网」）。
      pushDirectBatch();
      return orderRouteCandidates(pending, current, [], sessionDeviceId(s));
    } else if (forced === 'tunnel') {
      // 只走隧道：只有这一条，别的地址一条都不留。它没有延迟可言，也不进实测重排。
      return orderRouteCandidates([{ url: tunnel, channel: 'tunnel' }], current, [], sessionDeviceId(s));
    } else if (forced === 'p2p') {
      // 强制 P2P 不扩成其它通道；握手未成或健康失效时保持空候选，由诊断读取具体状态。
      if (!p2pRouteReady(s, p2p)) return [];
      return orderRouteCandidates([{ url: p2p, channel: 'p2p' }], current, [], sessionDeviceId(s));
    } else if (forced === 'tcp') {
      // 只走 TCP 直连：只有这一条（本机回环入口），强制档不看退避窗口。
      return orderRouteCandidates([{ url: tcp, channel: 'tcp' }], current, [], sessionDeviceId(s));
    } else if (forced === 'ipv6') {
      // 只走 IPv6：`ipv6BaseUrl` 就是唯一候选，中转一发都不留，窗口不生效（同「只走局域网」）。
      push(ipv6, 'ipv6');
      return orderRouteCandidates(pending, current, [], sessionDeviceId(s));
    } else if (forced === 'cloudflare') {
      // 只走 Cloudflare：唯一这一条。强制档不看退避窗口 / 长冷却 —— 用户显式选了它就是要它。
      return orderRouteCandidates([{ url: cloudflare, channel: 'cloudflare' }], current, [], sessionDeviceId(s));
    } else if (forced === 'custom') { const picked = s.customRoutes?.find((route) => route && route.url === s.customRouteUrl); return orderRouteCandidates(picked ? [{ url: customRouteDialBase(picked), channel: 'custom' }] : [], current, [], sessionDeviceId(s)); }
    // 自动档两段都遍历同一通道表；本地通道保留在当前地址兜底之后，参与者只看inAuto。
    const autoSpecs = CHANNELS.filter((spec) => spec.inAuto);
    const pushAutoBatch = (afterCurrentFallback: boolean) => {
      for (const spec of autoSpecs) {
        // `autoTail` 的通道（Cloudflare 兜底）不进普通自动候选：它在排序结果之后单独 append。
        if (spec.autoTail) continue;
        if (Boolean(spec.afterCurrentFallback) !== afterCurrentFallback) continue;
        const addresses = spec.addressesOf ? spec.addressesOf(s) : [spec.addressOf(s)];
        for (const address of addresses) {
          const url = spec.channel === 'lan' ? urlDialBase(address) : address;
          // 中转窗口保留候选并交给排序放后，其余通道仍逐地址跳过窗口。
          if (spec.channel !== 'relay' && this.ledger.isSuspended(spec.channel, url)) continue;
          push(url, spec.channel);
        }
      }
      // 通用线路是动态清单，不在固定通道表里；只在自动档参与，按「通道 + 地址」各记各的退避。
      // 强制档一律不带它们（用户显式锁了某条路，就不能被电脑上报的第三方线路混进来）。
      if (forced === 'auto' && !afterCurrentFallback && Array.isArray(s.customRoutes)) {
        for (const route of s.customRoutes) push(customRouteDialBase(route), 'custom');
      }
    };
    // 强制公网保持原单真实中转入口；自动档先铺局域网/直连/IPv6/当前中转。
    if (forced === 'wan') pushRelayBatch();
    else pushAutoBatch(false);
    // 强制档下，`current` 这条兜底也不能把被排除的通道放回来（它往往就是上次成功过的地址）。
    // 走到这里只剩「自动档」与「只走公网」两种：其余五个强制档各自只有一条固定地址，上面
    // 都已经直接返回，兜底这条路径对它们根本不成立。
    const matchesAddress = (spec: (typeof CHANNELS)[number], url: string): boolean =>
      (spec.addressesOf ? spec.addressesOf(s) : [spec.addressOf(s)])
        .some((address) => (spec.channel === 'lan' ? urlDialBase(address) : address) === url);
    const channelAllowed = (channel: ConnectionChannel, url = current): boolean => {
      if ((forced === 'wan' && channel !== 'relay') || (channel === 'relay' && !relays.includes(url))) return false;
      if (forced !== 'auto') return true;
      const configured = CHANNELS.filter((spec) => spec.channel === channel && matchesAddress(spec, url));
      return configured.length > 0 ? configured.some((spec) => spec.inAuto)
        : channel === 'unknown' || autoSpecs.some((spec) => spec.channel === channel);
    };
    // 窗口里的地址，`current` 这条兜底也得认（直连隧道从前漏了：它常常正是 `current`）。
    const suspended = [
      ...(lanSuspended && lan ? [lan] : []),
      ...(ipv6Suspended && ipv6 ? [ipv6] : []),
      ...(p2pSuspended && p2p ? [p2p] : []),
      ...(tunnel && this.ledger.isSuspended('tunnel', tunnel) ? [tunnel] : []),
    ];
    const currentChannel = configuredRelayAddresses(s).includes(current)
      ? 'relay' : channelOfAddress(s, current);
    if (!suspended.includes(current) && channelAllowed(currentChannel) && !pending.some((entry) => entry.url === current)) {
      push(current, currentChannel);
    }
    // 最后兜底也只补**没被窗口排除**的那条。`current` 为空时才退到中转，所以通道要按「这笔
    // 地址是谁」重新算，不能沿用由空串推出来的 `currentChannel`。
    const fallbackUrl = current || relays[0] || '';
    const fallbackChannel: ConnectionChannel = current ? currentChannel : 'relay';
    if (!pending.length && !suspended.includes(fallbackUrl) && channelAllowed(fallbackChannel, fallbackUrl)) {
      push(fallbackUrl, fallbackChannel);
    }
    // 本地通道仍作为普通候选进同一次实测排序，强制档不借这一步扩候选。
    if (forced === 'auto') pushAutoBatch(true);
    // 交给排序层的「正在退避」清单：按候选自己那条通道 + 地址问账本。窗口内的一律排到队尾
    // 而不是剔除 —— 整组都在窗口里时也得有东西可发。
    const ordered = orderRouteCandidates(pending, current, this.ledger.suspendedAmong(pending), sessionDeviceId(s));
    // **Cloudflare 兜底刻意绕过排序层**：在自动档实测排序结果之后单独追加，永远绝对队尾、不被
    // 实测重排。仅当有地址、且不在它自己的退避/长冷却里才追加；探活发起的请求（`cloudflareProbeSuppress`
    // > 0）默认不追加，除非它已是当前线路。详见 `channel-specs` 的 `autoTail` 与 `route-ledger` 的长冷却。
    if (forced === 'auto' && cloudflare && !this.ledger.isSuspended('cloudflare', cloudflare)
      && (this.cloudflareProbeSuppress === 0 || currentChannel === 'cloudflare')
      && !ordered.some((entry) => entry.url === cloudflare && entry.channel === 'cloudflare')) {
      ordered.push({ url: cloudflare, channel: 'cloudflare' });
    }
    return ordered;
  }

  /**
   * 请求成功后回写路由状态：通道、地址与成功时刻。**这里不写延迟** —— 这一发的耗时混着
   * 响应体大小与宿主现算的时间，不是链路时延。那一格由 `services/net-probe` 单独量。
   */
  private publishRoute(route: { url: string; channel: ConnectionChannel }, startedAt: number, longRequest = false): void {
    // 每条可退避的通道各清各的账：局域网成功不代表 IPv6 也通，反之亦然。
    this.markChannelProven(route.channel, route.url);
    publishRoute(this, route, startedAt, longRequest);
  }

  /**
   * 记一次失败：**按「通道 + 地址」**记，六条通道共用一本账（`services/route-ledger`）。
   *
   * 改造前这里是一个按通道分叉的调度器，四份几乎逐字相同的记账代码分散在四个方法里，
   * 阈值差异藏在 `failures-1` 与 `failures-THRESHOLD` 之间 —— 改一个漏一个是迟早的事。
   * 更要紧的是局域网那一本同时挂着两条地址（自动发现的 `lanBaseUrl` 与人手填的
   * `lanManualBaseUrl`），于是「一条穿透域名失效」能把同一 Wi-Fi 下很快的局域网一起停掉。
   * 现在键带地址，那条 bug 从结构上消失了。
   */
  private noteChannelFailure(route: { url: string; channel: ConnectionChannel }): void {
    this.ledger.noteFailure(route.channel, route.url);
    noteRouteFailureEvidence(route.url, sessionDeviceId(this.s));
  }

  /** 这一发是否该按「可疑」给短试探预算（各通道口径不同，理由见 `route-ledger`）。 */
  private isSuspectChannel(channel: ConnectionChannel, url = ''): boolean {
    return this.ledger.isSuspect(channel, url);
  }

  /** 全路由失败的降级处理：偶发单次失败不立即判离线，连续 2 次才降级为 unknown。 */
  private noteRouteFailure(ordinal: number): void {
    if (ordinal !== this.routeUpdateOrdinal) return;
    this.consecutiveRouteFailures += 1;
    const offline = this.consecutiveRouteFailures >= 2;
    this.s.connectionChannel = 'unknown';
    this.s.connectionCheckedAt = Date.now();
    if (offline) this.s.connectionLatencyMs = undefined;
    this.onSessionChanged?.(this.s);
  }

  /** 请求关联只供解密；控制正文必须另有真实 TLS 终源或 AEAD 认证。 */
  private async controlBody(res: Response, request: SealedOnce | null, expectedBase?: string): Promise<any> {
    const context = this.envelopeContext();
    let body = await res.clone().json().catch(() => null);
    if (context && body !== null) body = await openEnvelopeBody(context, body, res.status, '', request?.request || null, res);
    return trustedControlBody(res, body, expectedBase);
  }

  /** 只采已知中转 TLS 终源或宿主认证正文里的迁移；下一发跟随，不原地重投写请求。 */
  private async adoptRelayMigration(res: Response, request: SealedOnce | null): Promise<void> {
    const current = routableRelayAddresses(this.s)[0];
    const body = await this.controlBody(res, request, current || '');
    const next = relayMigrationUpdate(body, current, relayMigrateRecentAt(this.s));
    if (!next) return;
    applyConfiguredRelayAddresses(this.s, relayAddressesWithPrimary(configuredRelayAddresses(this.s), next.address));
    applyReportedRelayAddress(this.s, { relayUrl: next.address });
    this.s.relayMigratedAt = next.at;
    // 落盘与其余会话改动同一条路（`useDeviceApis` 注进来的 updateDevice）；就地改只影响本进程，
    // 不写盘的话 App 被杀一次就退回收到的旧地址，下一次又白跑一轮。
    this.onSessionChanged?.(this.s);
  }

  /** 常驻资格由聊天页持有，恢复边沿只重建已有人持有的连接。 */
  muxRetain(): () => void { return this.muxManager.retain(); }
  muxWarm(rebuild = false): void { this.muxManager.wake(rebuild); void this.muxManager.ensureConnected(); }
  muxPause(): void { this.muxManager.invalidate(); }
  muxClose(): void { this.muxManager.close(); }

  /** 只加速 send/stop，回执与 HTTP 一起收尾，普通写不会因结果不明重复执行。 */
  private async tryMuxRequest(method: string, init: RequestInit, sealed: SealedOnce | null,
    suffix: string, timeoutMs: number): Promise<Response | null> {
    const mgr = this.muxManager;
    if (!mgr.isOpen) { if (mgr.retained) void mgr.ensureConnected(); return null; }
    const headers = sealed ? sealed.init.headers as Record<string, string>
      : { ...authHeaders(this.s), ...((init.headers as Record<string, string>) || {}) };
    const body = sealed ? sealed.init.body : init.body;
    const startedAt = Date.now();
    const base = mgr.base;
    const connection = mgr.connection;
    try {
      const response = muxResponse(await mgr.request(method, sealed?.suffix || suffix, headers,
        typeof body === 'string' ? body : undefined, timeoutMs));
      tagResponseTarget(response, `${base}${sealed?.suffix || suffix}`);
      tagFailureContext(response, method, suffix, 'mux');
      muxClockResponses.add(response as unknown as object);
      noteNet({ at: startedAt, method, path: suffix, channel: 'mux', url: `${base}${suffix}`, status: response.status, ms: Date.now() - startedAt });
      return response;
    } catch (error) {
      noteNet({ at: startedAt, method, path: suffix, channel: 'mux', url: `${base}${suffix}`, ms: Date.now() - startedAt, error: 'transport', detail: String(error).slice(0, 200) });
      mgr.markBroken(connection);
      return null;
    }
  }

  /** 明确拒绝执行的时钟偏差，HTTP/mux 共用，整发重试次数由 request 持有。 */
  private async correctClock(response: Response, _options?: { request?: unknown }): Promise<boolean> {
    return applyClockCorrection(response, this.s, () => this.onSessionChanged?.(this.s));
  }

  async request(input: string, init: RequestInit = {}): Promise<Response> {
    const checkActive = () => throwIfAborted(init.signal);
    checkActive();
    // 冷启动头一发之前先热身一次：存着的局域网地址可能已经过期，不热身就会先按旧地址
    // 白失败一轮。只做一次，且有上限。
    const warmupWork = beginActionWork();
    try { await this.warmUpLanOnce(); }
    finally { endActionPhase('net:prepare-warmup', warmupWork); }
    checkActive();
    const method = String(init.method || 'GET').toUpperCase();
    const retryable = method === 'GET';
    const longRequest = (init as { longRequest?: boolean }).longRequest === true;
    // 换网后的一小段里，写请求先绕开还没证明可用的直连地址（理由见 WRITE_LAN_GRACE_MS）。
    // 只是**换首选候选**，不做失败后重投 —— 候选全被过滤光时按原样走。
    const allRoutes = this.routeCandidates();
    if (allRoutes.length === 0) throw new LocalizedError('err.net.connectFailed');
    const ordinal = ++this.routeUpdateOrdinal;
    const scope = sessionDeviceId(this.s);
    const generation = routeFactsGeneration(scope);
    const currentRouteFacts = () => !init.signal?.aborted && sessionDeviceId(this.s) === scope && routeFactsGeneration(scope) === generation;
    const writeAvoidsUnprovenLan = !retryable && Date.now() < this.writesAvoidLanUntil;
    const filteredRoutes = writeAvoidsUnprovenLan
      ? allRoutes.filter((route) => (route.channel !== 'lan' && route.channel !== 'ipv6')
        || !this.isSuspectChannel(route.channel, route.url))
      : allRoutes;
    const routes = filteredRoutes.length > 0 ? filteredRoutes : allRoutes;
    // 信封头是同步取 nonce 的：池空先捂热（冷启动/热重载后必空）。
    const randomWork = beginActionWork();
    try { if (this.envelopeContext()) await ensureRandom(); }
    finally { endActionPhase('net:prepare-random', randomWork); }
    checkActive();
    // 协议 v2：先把这条请求封好，**一次封、多条路由复用**。
    //
    // 复用同一份密文与签名是有意的：换通道重投时宿主看到的必须是同一条请求（同一 ts、
    // 同一 nonce），否则非 GET 的重投会被 nonce 表判成重放。GET 重复不算重放。
    const envelopeWork = beginActionWork();
    let sealed: Awaited<ReturnType<typeof this.prepareEnvelope>>;
    try { sealed = await this.prepareEnvelope(input, init, method); }
    finally { endActionPhase('net:prepare-envelope', envelopeWork, 0, `${method} ${input.replace(/^https?:\/\/[^/]+/, '')} device=${sessionDeviceId(this.s)}`); }
    checkActive();
    const suffixFor = (url: string): string => (sealed ? sealed.suffix : url.replace(/^https?:\/\/[^/]+/, ''));
    /** 时钟校准只纠正一次（§8.3(7)）：再不对就是真错，继续重发只会换个说法地失败。 */
    let skewRetried = false;

    // 与具体路由无关的请求路径（去掉可能存在的 scheme://host 前缀）。
    const suffix = input.replace(/^https?:\/\/[^/]+/, '');
    const deadline = Date.now() + (longRequest ? this.longRequestBudget(suffix) : this.budget('request'));
    while (!longRequest && isMuxEligible(suffix)) {
      const connection = this.muxManager.connection;
      const viaMux = await this.tryMuxRequest(method, init, sealed, suffix, Math.max(1, (deadline - Date.now()) / 2));
      if (!viaMux) break;
      if (sealed && !skewRetried && currentRouteFacts() && await this.correctClock(viaMux)) {
        skewRetried = true;
        sealed = await this.prepareEnvelope(input, init, method);
        continue;
      }
      if (sealed && viaMux.status === 409 && await isReplayResponse(viaMux)) replayedWrite.add(viaMux);
      if (!await hasJsonObjectResponse(viaMux, suffix, deadline - Date.now())) {
        noteNet({ at: Date.now(), method, path: suffix, channel: 'mux', status: viaMux.status, ms: 0, error: 'invalid-response' });
        if (currentRouteFacts()) this.muxManager.markBroken(connection);
        throw Object.assign(new LocalizedError('err.net.failed'), { code: 'response-unknown' });
      }
      if (viaMux.status === 503) await this.adoptRelayMigration(viaMux, sealed);
      if (sealed) { tagResponse(viaMux, sealed.request); sealed.memo(viaMux); }
      if (replayedWrite.has(viaMux) || !shouldFallbackMux(viaMux.status)) return viaMux;
      await responseFailure(viaMux, () => this.unwrap(viaMux, true));
      break;
    }
    let lastError: unknown;
    // 中途有通道回「这枚设备凭据已解绑 / 已过期」：先只记着，等这一发**真的全败**了再落地 ——
    // 备用通道成功就说明只是那条通道的凭据不行（见 test-route-switching 的观察用例），
    // 不能把整台设备判成作废。全败时才落地，局域网明文回的这条也能被认下。
    let revokedCode = '';
    const noteRevocation = (error: unknown): void => {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'device-revoked' || code === 'device-expired') revokedCode = code;
    };
    const recordRevocation = (): void => {
      if (init.signal?.aborted || !revokedCode || this.s.credentialRevokedAt) return;
      this.s.credentialRevokedAt = Date.now();
      this.s.credentialRevokedReason = revokedCode === 'device-revoked' ? 'revoked' : 'expired';
      this.onSessionChanged?.(this.s);
    };
    // 只报「用户当场在等」的那一发：后台轮询 / 探测每几秒就在换通道或退避，漏进来一次，
    // 状态行那行字就成了常亮的噪音（判据与显示口径都在 viewmodels/route-switch）。
    const reportsRouteSwitch = requestPriorityOf(input, init) === 'user';
    const routeSwitchDevice = reportsRouteSwitch ? sessionDeviceId(this.s) : '';
    /** 这一发报过没有：没报过就不清 —— 键是设备，别把同一台电脑上另一发正在显示的状态清掉。 */
    let routeSwitchReported = false;
    /** 这一发有了终局（拿到响应 / 全败）就收掉换路状态；没报过的不清，别动别人正在显示的那一条。 */
    const settleRouteSwitch = (): void => {
      if (!routeSwitchReported) return;
      routeSwitchReported = false;
      clearRouteSwitch(routeSwitchDevice);
    };
    for (let index = 0; index < routes.length; index += 1) {
      checkActive();
      const route = routes[index];
      // 进到下一条候选才算「换」：头一条不是换。万一这一发最终全败，上面那条清账会把它收掉。
      if (index > 0 && reportsRouteSwitch) {
        noteRouteSwitch(routeSwitchDevice, index + 1, routes.length);
        routeSwitchReported = true;
      }
      const candidate = `${route.url}${suffixFor(suffix)}`;
      const startedAt = Date.now();
      // 写操作默认不做多路尝试：换通道重投可能让同一次写执行两遍。唯一的例外是
      // 第一段：把请求发出去、拿到响应。只有这一段抛出的异常才真的代表「没送到宿主」，
      // 也只有它可以驱动换通道重投。
      let response: Response;
      /** 这一条真发出去过没有：没发出去的不许记账、也不算传输失败（见 catch）。 */
      let attempted = false;
      let traceRequest: ReturnType<typeof beginActionRequest> = null;
      try {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw timeoutError(method, suffix);
        attempted = true;
        traceRequest = beginActionRequest(method, suffix, route.channel);
        // 可疑通道（还没成功过 / 刚失败过）只给短试探预算；其余吃满剩余预算，别把「可达但慢」
        // 误判成故障。必须给后面还没试的候选**留份额**：一条已证实的地址卡住时会吃光整发预算，
        // 后面那条几十毫秒就能通的地址连试都没试过（真机日志里 `timeout 30010ms` 紧跟 `timeout 0ms`）。
        const rest = routes.length - index - 1;
        const share = rest > 0 ? remainingMs - Math.min(remainingMs / 2, rest * this.budget('suspect')) : remainingMs;
        // `longRequest` 不切分：整包下载 / 整页历史要一笔走完，切一半等于装不完。
        const budgetMs = longRequest || !this.isSuspectChannel(route.channel, route.url)
          ? share
          : Math.min(share, this.budget(specBudgetOf(route.channel)));
        response = await requestWithTimeout(candidate, sealed ? sealed.init : init, Math.max(MIN_REQUEST_TIMEOUT_MS, budgetMs));
        checkActive();
        tagResponseTarget(response, candidate);
        tagFailureContext(response, method, suffix, route.channel);
        endActionRequest(traceRequest, response.status);
        if (traceRequest) traceResponses.set(response, { id: traceRequest.id, run: traceRequest.run });
      } catch (error) {
        endActionRequest(traceRequest, 0, init.signal?.aborted ? 'canceled' : error instanceof ApiError ? error.code : 'transport');
        if (init.signal?.aborted) { settleRouteSwitch(); checkActive(); }
        lastError = error;
        noteNet({
          at: startedAt,
          method,
          path: suffix,
          channel: route.channel,
          url: candidate,
          ms: Date.now() - startedAt,
          error: error instanceof ApiError ? error.code : 'transport',
          detail: String((error as { cause?: { message?: unknown } })?.cause?.message || (error as Error)?.message || error).slice(0, 200),
        });
        // 写请求另一把尺子：只换「可证明拨不到」的候选（见 mayRetryWriteTransport）。
        const transportFailed = !attempted ? false : retryable
          ? isTransportFailure(error, retryable)
          : mayRetryWriteTransport({
            channel: route.channel,
            url: route.url,
            networkType: currentNetworkType(),
            apiError: error instanceof ApiError,
          });
        // 失败证据传**基址**（`route.url`）而不是拼了路径与查询串的 `candidate`：账按基址记，
        // 两边对不上就等于这一发没记上。记的是「这条现在更贵」，**不撤**已量到的往返 ——
        // 撤掉会把它变回「没量过」，正在用的那条连滞回保护一起丢，一次超时就能让数据路横跳。
        if (attempted && currentRouteFacts()) this.noteChannelFailure(route);
        if (!transportFailed || index === routes.length - 1) {
          // 网况只吃整发的观测：一发会撞六条候选，逐条记等于把一次失败说成六次。
          if (currentRouteFacts()) recordNetworkRequestFailure();
          if (currentRouteFacts()) this.noteRouteFailure(ordinal);
          recordRevocation();
          settleRouteSwitch();
          throw lastError instanceof Error ? lastError : new LocalizedError('err.net.connectFailed');
        }
        continue;
      }
      // 只有同一份密文的 send/stop 重放回执可按已执行收尾，普通 409 保留业务错误。
      if (!retryable && sealed && response.status === 409 && isMuxEligible(suffix)
        && await isReplayResponse(response)) {
        noteNet({ at: startedAt, method, path: suffix, channel: route.channel, url: candidate, status: 409, ms: Date.now() - startedAt });
        replayedWrite.add(response);
        settleRouteSwitch();
        return response;
      }
      // 第二段：响应已经到手，写操作可能已经执行了。这一段里任何抛错都不能再被当成
      // 「传输失败」去重投，否则同一次写会执行两遍 —— publishRoute 里的 onSessionChanged
      // 会写 Keychain，是可能抛错的。
      // 哪些状态码允许换下一条通道由 services/viewmodels/routeFallback 统一决定（含 401/403：
      // 局域网凭据过期时必须能回退到中转）。
      // 时钟偏差按明文错误读，原路最多重封一次（HTTP 与 mux 同一口径）。
      if (sealed) sealedClockResponses.add(response as unknown as object);
      if (sealed && !skewRetried && currentRouteFacts() && await this.correctClock(response)) {
        noteNet({ at: startedAt, method, path: suffix, channel: route.channel, url: candidate, status: response.status, ms: Date.now() - startedAt });
        skewRetried = true;
        sealed = await this.prepareEnvelope(input, init, method);
        index -= 1; // 同一条路由重来一次，mux/HTTP 共用重试次数
        continue;
      }
      const validResponse = await hasJsonObjectResponse(response, suffix, deadline - Date.now());
      checkActive();
      if (!validResponse) {
        noteNet({ at: startedAt, method, path: suffix, channel: route.channel, url: candidate, status: response.status, ms: Date.now() - startedAt, error: 'invalid-response' });
        if (currentRouteFacts()) this.noteChannelFailure(route);
        lastError = Object.assign(new LocalizedError('err.net.failed'), { code: 'response-unknown' });
        if (retryable && index < routes.length - 1) continue;
        if (currentRouteFacts()) this.noteRouteFailure(ordinal);
        recordRevocation();
        settleRouteSwitch();
        throw lastError;
      }
      const httpFallback = shouldTryNextRoute(response.status, retryable);
      // 中转说「这台电脑已经搬到 to 了」：换会话里的中转地址并落盘，**下一发**按新地址走。
      // 这一发照常按失败处理（不在这里原地重投）：响应已经到手的写操作重投会执行两遍，
      // 而换地址这件事对下一发同样生效，多等一发不会更糟。
      if (response.status === 503) await this.adoptRelayMigration(response, sealed);
      noteNet({
        at: startedAt,
        method,
        path: suffix,
        channel: route.channel,
        url: candidate,
        status: response.status,
        ms: Date.now() - startedAt,
      });
      // 网况样本不再取这一发整段耗时：它混着排队与响应体大小，重度使用下会把好网判成「慢」，
      // 进而自减并发（形成越忙越慢的正反馈）。已改由 `noteProbeSample` 只用真实探活往返喂。
      try {
        if (response.ok && currentRouteFacts()) noteRouteProven(route.url, scope);
        if (response.ok && currentRouteFacts() && ordinal === this.routeUpdateOrdinal) {
          this.publishRoute(route, startedAt, longRequest);
        }
      } catch {
        // 忽略：通道回写失败，不影响这次已经完成的请求。
      }
      if (sealed) {
        // 材料跟着这一条响应走：后面别的请求把管道占满也不影响它。
        tagResponse(response, sealed.request);
        sealed.memo(response);
      }
      if (response.ok || !httpFallback) {
        settleRouteSwitch();
        return response;
      }
      lastError = await responseFailure(response, () => this.unwrap(response, index < routes.length - 1, init.signal));
      checkActive();
      noteRevocation(lastError);
      if (currentRouteFacts()) this.noteChannelFailure(route);
      if (index === routes.length - 1) {
        if (currentRouteFacts()) this.noteRouteFailure(ordinal);
        recordRevocation();
        settleRouteSwitch();
        throw lastError;
      }
    }
    settleRouteSwitch();
    recordRevocation();
    throw lastError instanceof Error ? lastError : new LocalizedError('err.net.connectFailed');
  }

  /** 这条会话的加密上下文；非 v2 会话返回 null。**公开**：不走内核直发的域方法（日志导出下载）要自己封包。 */
  envelopeContext() {
    return e2eeContextOf(this.s);
  }

  /** 请求材料与时钟回写由既有信封模块装配。 */
  private prepareEnvelope(input: string, init: RequestInit, method: string): Promise<SealedOnce | null> {
    return prepareSessionEnvelope(this.s, input, init, method, () => this.onSessionChanged?.(this.s));
  }

  async unwrap<T>(res: Response, observeOnly = false, signal?: AbortSignal | null): Promise<T> {
    throwIfAborted(signal);
    // 409 `e2ee-replay`：已经在宿主执行过，按「已送达」交出结果。
    if (replayedWrite.has(res)) return { ok: true, accepted: true, replayed: true } as unknown as T;
    let body: any = null;
    const traceResponse = traceResponses.get(res);
    const traceId = traceResponse?.run === actionTraceGeneration() ? traceResponse.id : 0;
    const readWork = beginActionWork();
    try {
      body = await responseJson(res);
    } catch {
      /* 非 JSON 响应 */
    } finally { endActionPhase('net:body', readWork, traceId); }
    throwIfAborted(signal);
    // 协议 v2 的响应是信封：在这里解，业务域一律看不到密文。
    //
    // 错误状态中的真信封同样认证；明文错误可读，但只有可信终源或认证内层正文能改控制状态。
    try {
      const context = this.envelopeContext();
      if (context && body !== null && body !== undefined) {
        // AAD 材料取自**这条响应自己**：一屏同时挂着十几发请求，用「最近一条发出去的」
        // 会串台 —— 已读上报与列表轮询并发时报的就是「缺少本次请求的信息」。
        const decodeWork = beginActionWork();
        try { body = await openEnvelopeBody(context, body, res.status, String(res.headers?.get?.('x-dsh-proto') || ''), taggedRequest(res), res); }
        finally { endActionPhase('net:decode', decodeWork, traceId); }
      }
      throwIfAborted(signal);
      if (!res.ok) {
        // 「被这台电脑解绑 / 授权到期」要**记住**：宿主回这两个码的意思是这枚凭据以后都不
        // 行了，继续按 30 秒一轮去探它只是把电池和日志刷满。探测循环据此跳过这台设备；
        // 会话本身**不删**，列表行留着让用户自己点删除。
        const control = trustedControlBody(res, body);
        // 首选「已认证来源」的错误码；局域网明文直连（同源、未被重定向）时再退一步读明文正文，
        // 让「已解绑 / 已过期 / 未授权（记录被删、认不出这枚凭据）」在没走 TLS 的本地网也能被认下。
        let code = control && typeof control.error?.code === 'string' ? control.error.code : '';
        if (!code && !observeOnly) {
          const direct = trustedDirectBody(res, body);
          code = direct && typeof direct.error?.code === 'string' ? direct.error.code : '';
        }
        if (!observeOnly && (code === 'device-revoked' || code === 'device-expired') && !this.s.credentialRevokedAt) {
          this.s.credentialRevokedAt = Date.now();
          this.s.credentialRevokedReason = code === 'device-revoked' ? 'revoked' : 'expired';
          this.onSessionChanged?.(this.s);
        } else if (!observeOnly && await recoverRejectedCredential(this.s, code, res.status, signal)) this.onSessionChanged?.(this.s);
        // HTTP 失败态（可能同时携带业务 body）：优先取 body.error，否则按状态码兜底。
        return unwrapResult<T>({ ...(body || {}), ok: false }, res.status);
      }
      const result = unwrapResult<T>((body as any) || { ok: false }, res.status);
      if (!observeOnly && trustedControlBody(res, body) && this.s.credentialRejectStreak) {
        delete this.s.credentialRejectStreak;
        this.onSessionChanged?.(this.s);
      }
      return result;
    } catch (error) { throwIfAborted(signal); recordResponseFailure(res, error); throw error; }
  }
}
