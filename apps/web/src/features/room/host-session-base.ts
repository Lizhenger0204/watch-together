import {
  resolveQuality,
  type EncodingTarget,
  type Mode,
  type Quality,
} from "@project/shared";
import { SignalTimeoutError } from "../../lib/signal";
import {
  passthroughPreference,
  passthroughUploadPreference,
  swarmPreference,
} from "../../lib/storage";
import { PassthroughHost } from "../passthrough/host/engine";
import type { RoomTarget } from "../passthrough/host/source-quality";
import {
  type CreateHostTransport,
  type HostTransport,
  type TransportSignal,
  type TransportStats,
} from "../transport";
import { targetFramerate } from "./encoder-health";
import { perViewerUploadEstimate } from "./room-state";
import type {
  HostSessionOptions,
  HostSource,
  Op,
  Tracks,
} from "./host-session-types";
import type { SenderStats } from "./sender-stats";
import type { TitleSync } from "./host-session-title";
import type { SessionTimers } from "./viewer-session";

/** 切模式第 2 步：等 `room:updated` 廣播的期限（§6）。 */
export const MODE_UPDATED_TIMEOUT_MS = 10_000;

/**
 * HostSession 的抽象基類，把兩個「送出請求／建立傳輸」的功能抽出來：
 * - confirmStop／confirmMode：送 stream:status／room:update，等 ack 或廣播，含逾時與到期語意。
 *   直播中的片名更新在 host-session-title.ts。
 * - build：依目前狀態建立 host transport 並接上信令與狀態回呼。
 * 這些方法會改動 session 狀態，因此狀態欄位宣告為 abstract，由 HostSession 提供。
 */
export abstract class HostSessionBase {
  protected abstract source: HostSource;
  protected abstract generation: number;
  protected abstract serverLive: boolean;
  protected abstract titles: TitleSync;
  protected abstract stopWaiter: (() => void) | null;
  protected abstract modeWaiter: {
    mode: Mode;
    resolve: () => void;
    reject: (error: unknown) => void;
  } | null;
  protected abstract modeTimer: unknown;
  protected abstract options: HostSessionOptions;
  protected abstract timers: SessionTimers;
  protected abstract mode: Mode;
  protected abstract quality: Quality;
  /** 最後一次交給傳輸的編碼目標（建立傳輸或 setQuality 時更新）。 */
  protected abstract appliedTarget: EncodingTarget | null;
  protected abstract closed: boolean;
  protected abstract destroyed: boolean;
  protected abstract op: Op | null;
  /** 開播流程中 start() 已完成的傳輸世代：之後在等停播或 live:true 的確認。 */
  protected abstract readyGeneration: number | null;
  /** 已送出的 live:true 次數；`stopCovers` 記錄最近一次送出的停播涵蓋到第幾次開播。 */
  protected abstract liveSends: number;
  protected abstract stopCovers: number;
  protected abstract signalHandler:
    Parameters<TransportSignal["onSignal"]>[0] | null;
  protected abstract peerHandler:
    Parameters<TransportSignal["onPeerRequest"]>[0] | null;
  protected abstract createTransport: CreateHostTransport;
  protected abstract transport: HostTransport | null;
  /** 目前交給傳輸的影音軌。 */
  protected abstract applied: Tracks;
  /** 第三層各 sender 的統計（「編碼跟不上」與實際上傳，sender-stats.ts）。 */
  protected abstract readonly encoderHealth: SenderStats;
  /** Safari 模式（streaming.md §2）：只在房主本機，建立傳輸時帶入，切換時套用到現有傳輸。 */
  protected safariMode = false;
  protected passthroughOn = passthroughPreference.get();
  /** 原片直送引擎（docs/specs/passthrough.md）；房間頁把房主 `<video>` 與片源檔交給它。 */
  readonly passthrough = (() => {
    const engine = new PassthroughHost();
    engine.setUploadBps(passthroughUploadPreference.get() * 1e6);
    return engine;
  })();

  protected abstract publish(): void;
  protected abstract showError(error: unknown): void;
  protected abstract failLive(duringStart?: boolean): void;

  protected resetEncoderHealth(): void {
    this.encoderHealth.reset();
  }

  protected handleStats(stats: TransportStats & { memberId?: string }) {
    if (!this.serverLive || !this.transport) return;
    const maxFramerate =
      this.appliedTarget?.maxFramerate ?? this.encodingTarget().maxFramerate;
    const sourceFps = this.applied.video?.getSettings?.().frameRate;
    this.encoderHealth.observe(
      stats.memberId ?? "relay",
      stats,
      targetFramerate(maxFramerate, sourceFps),
    );
  }

  /**
   * 切換 Safari 模式（streaming.md §2）：不送 room:update，不重建傳輸；現有傳輸自行重新協商。
   * 編碼器換了，「編碼跟不上」的累計時間也重新計算。
   */
  setSafariMode(on: boolean): void {
    if (this.destroyed || this.safariMode === on) return;
    this.safariMode = on;
    this.resetEncoderHealth();
    this.transport?.setSafariMode(on);
    this.publish();
  }

  /**
   * 原片直送（實驗）開關：pt-ctl 要在第一次 offer 前建立，所以只在沒有直播傳輸時切換，
   * 下一次開播（或切模式重建傳輸）才生效。
   */
  setPassthrough(on: boolean): void {
    if (this.destroyed || this.transport || this.passthroughOn === on) return;
    this.passthroughOn = on;
    passthroughPreference.set(on);
    this.publish();
  }

  /** 房主調整原片直送的上傳頻寬（bit/s），同步存進 localStorage。 */
  setPassthroughUploadBps(bps: number): void {
    if (this.destroyed || !(bps > 0)) return;
    passthroughUploadPreference.set(Math.round(bps / 1e6));
    this.passthrough.setUploadBps(bps);
  }

  /**
   * 種子式散布（T-147）：把房主的 `swarm:*` 請求與伺服器事件接到散布引擎（附錄 G）。
   * 開關記住上次的選擇，預設關閉；直播中也能切換（伺服器只在 P2P 直播中接受）。
   */
  protected connectSwarm(): () => void {
    const { client } = this.options;
    const swarm = this.passthrough.swarm;
    swarm.setOptedIn(swarmPreference.get());
    const request = client.requestWithAck?.bind(client);
    this.passthrough.setSwarmRequest(request ?? null);
    const offMessage = client.onMessage((message) => swarm.signal(message));
    const offState = client.onState((state) => {
      if (state.status !== "open") swarm.disconnected();
    });
    return () => {
      offMessage();
      offState();
      this.passthrough.setSwarmRequest(null);
    };
  }

  /** 房主切換「收看者互相轉送」。 */
  setSwarm(on: boolean): void {
    if (this.destroyed) return;
    swarmPreference.set(on);
    this.passthrough.swarm.setOptedIn(on);
  }

  /**
   * 原片直送引擎的房間畫質（passthrough-transcode.md §1）：解析後的目標加上畫質等級與開關。
   * 開關只能在沒有直播傳輸時切換，下一次建立傳輸時隨這裡生效。
   */
  protected roomTarget(target: EncodingTarget): RoomTarget {
    return {
      ...target,
      level: this.quality.level,
      allowOriginal: this.passthroughOn,
    };
  }

  /** 開播前每位收看者的預估上傳（bps，quality-levels.md §4；是否送原片與選層同一個判斷）。 */
  uploadEstimate(): number {
    return perViewerUploadEstimate(
      this.roomTarget(this.encodingTarget()),
      this.passthrough.sourceVideo,
      this.source.bitrate,
      this.source.height ?? null,
    );
  }

  /** 目前畫質檔位依片源解析出的編碼目標（streaming.md §2）。 */
  protected encodingTarget(): EncodingTarget {
    return resolveQuality(
      this.quality,
      this.source.bitrate,
      this.source.height ?? null,
    );
  }

  /**
   * 送停播；同一 reqId 的 ack 或之後的 live:false 廣播先到者為確認。
   * 開始停播就讓還沒確認的片名請求作廢。ack 晚到（已由廣播確認、或已被重新驗證作廢）時
   * 不寫入 serverLive：那時伺服器可能已經重新開播。
   */
  protected confirmStop(): Promise<void> {
    this.titles.invalidate();
    return new Promise((resolve, reject) => {
      let settled = false;
      const onBroadcast = () => settle(resolve);
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (this.stopWaiter === onBroadcast) this.stopWaiter = null;
        fn();
      };
      this.stopWaiter = onBroadcast;
      this.stopCovers = this.liveSends;
      this.options.client
        .request({ type: "stream:status", live: false, title: null })
        .then(
          () => {
            if (!settled && this.stopWaiter === onBroadcast) {
              this.serverLive = false;
              this.titles.server = null;
            }
            settle(resolve);
          },
          (error: unknown) => settle(() => reject(error)),
        );
    });
  }

  /** 送 room:update { mode }，收到該模式的 room:updated 才 resolve；超過期限以 SignalTimeoutError reject。 */
  protected confirmMode(target: Mode): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter = { mode: target, resolve, reject };
      this.modeWaiter = waiter;
      this.modeTimer = this.timers.setTimeout(() => {
        if (this.modeWaiter !== waiter) return;
        this.modeWaiter = null;
        this.modeTimer = null;
        reject(new SignalTimeoutError());
      }, MODE_UPDATED_TIMEOUT_MS);
      this.options.client
        .request({ type: "room:update", mode: target })
        .catch((error: unknown) => {
          if (this.modeWaiter !== waiter) return;
          this.modeWaiter = null;
          this.timers.clearTimeout(this.modeTimer);
          this.modeTimer = null;
          reject(error);
        });
    });
  }

  /** 依目前狀態建立 host transport，接上信令轉送與狀態／錯誤回呼。 */
  protected build(gen: number): HostTransport {
    const current = () =>
      gen === this.generation && !this.destroyed && !this.closed;
    const signal: TransportSignal = {
      sendSignal: (to, data) =>
        current() && this.options.client.send({ type: "signal", to, data }),
      onSignal: (handler) => {
        if (current()) this.signalHandler = handler;
        return () => {
          if (this.signalHandler === handler) this.signalHandler = null;
        };
      },
      onPeerRequest: (handler) => {
        if (current()) this.peerHandler = handler;
        return () => {
          if (this.peerHandler === handler) this.peerHandler = null;
        };
      },
    };
    const transport = this.createTransport({
      stream: this.source.stream!,
      signal,
      mode: this.mode,
      quality: (this.appliedTarget = this.encodingTarget()),
      safariMode: this.safariMode,
      // T-152：P2P 模式一律建立 DataChannel，開關關閉時走第二層轉碼而不送原片。
      passthrough: this.mode === "p2p" ? this.passthrough.hook : undefined,
      roomId: this.options.roomId,
      token: this.options.token,
    });
    this.passthrough.setRoomTarget(this.roomTarget(this.appliedTarget));
    transport.onStats((stats) => {
      if (current()) this.handleStats(stats);
    });
    // 某位收看者的 RTP 連線失敗（傳輸隨後 removePeer）：統計跟著連線生命週期清掉，不再算進實際上傳。
    transport.onPeerState(({ memberId, state }) => {
      if (current() && state === "failed")
        this.encoderHealth.removeSender(memberId);
    });
    transport.onError((error) => {
      // 個別收看者的連線失敗由傳輸自己 removePeer；只顯示畫質套用失敗。
      if (current() && error.code === "TRACK_ERROR") this.showError(error);
    });
    transport.onState((state) => {
      if (state !== "error" || !current()) return;
      if (this.op !== "starting") this.failLive();
      // 傳輸已就緒、等開播確認時失敗：撤回這次開播。start() 還沒完成時交給它的 reject。
      else if (this.readyGeneration === gen) this.failLive(true);
    });
    return transport;
  }
}
