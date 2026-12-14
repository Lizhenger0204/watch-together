/** P2P 收看端轉碼引擎，透過 MSE 播放並同步房主。 */
import { ptLog } from "../protocol/debug";
import type { ViewerPassthroughHook, ViewerPeerLink } from "../../transport";
import { ViewerLinkSession, type ViewerTier } from "./link-session";
import type { ViewerSwarm } from "../swarm/viewer";

/** 經 TURN（中繼）觀看時的提示資料（ADR 0007 附錄 H）；只在本機使用。 */
export type RelayInfo =
  | { tier: "transcode"; height?: number; videoBitrate?: number }
  | { tier: "live" };

export class PassthroughViewer {
  readonly hook: ViewerPassthroughHook = {
    onPeerLink: (link) => this.addLink(link),
  };
  private session: ViewerLinkSession | null = null;
  private video: HTMLVideoElement | null = null;
  private armed = false;
  private tier: ViewerTier = "pending";
  private liveReason: string | null = null;
  private pendingReason: string | null = null;
  private link: ViewerPeerLink | null = null;
  private relay: RelayInfo | null = null;
  private listeners = new Set<() => void>();
  onBlocked: (() => void) | null = null;
  /** 自己的 memberId（判斷全房等待名單 `state.waitingFor` 有沒有自己）。 */
  selfId: string | null = null;
  swarm?: ViewerSwarm;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 第二層以 MSE 播放，其餘由播放器接 WebRTC track（P2P 等待預處理期間除外）。 */
  getTier = () => this.tier;
  /** 落到第三層的原因。 */
  getLiveReason = () => this.liveReason;
  /** 等待中的原因（例如 `transcode-preprocess`）。 */
  getPendingReason = () => this.pendingReason;
  /** 目前是否掛著 P2P 資料通道連線（與轉發模式區分）。 */
  hasLink = () => this.link !== null;
  /** 自己到房主的路徑是 relay 且在第二、三層時的提示資料；否則 null。 */
  getRelay = () => this.relay;

  private setTier(tier: ViewerTier, reason?: string): boolean {
    const nextReason = tier === "live" ? (reason ?? null) : null;
    const nextPending = tier === "pending" ? (reason ?? null) : null;
    if (
      tier === this.tier &&
      tier !== "transcode" &&
      this.liveReason === nextReason &&
      this.pendingReason === nextPending
    )
      return false;
    this.tier = tier;
    this.liveReason = nextReason;
    this.pendingReason = nextPending;
    this.refreshRelay();
    this.notify();
    return true;
  }

  private notify() {
    for (const listener of [...this.listeners]) listener();
  }

  /** 路徑判定與房主的原片閘門同一份（`ViewerPeerLink.path()`）。 */
  private refreshRelay() {
    const config = this.session?.config;
    let next: RelayInfo | null = null;
    if (this.link?.path() === "relay") {
      if (this.tier === "live") next = { tier: "live" };
      else if (this.tier === "transcode" && config?.tier === "transcode")
        next = {
          tier: "transcode",
          ...(config.height ? { height: config.height } : {}),
          ...(config.videoBitrate ? { videoBitrate: config.videoBitrate } : {}),
        };
    }
    const old = this.relay;
    const same =
      old === next ||
      (old !== null &&
        next !== null &&
        old.tier === next.tier &&
        (old.tier === "live" ||
          (next.tier === "transcode" &&
            old.height === next.height &&
            old.videoBitrate === next.videoBitrate)));
    if (same) return false;
    this.relay = next;
    return true;
  }

  private addLink(link: ViewerPeerLink) {
    ptLog("viewer link");
    this.session?.destroy();
    const linkChanged = this.link !== link;
    this.link = link;
    link.onPathChange(() => {
      if (this.link === link && this.refreshRelay()) this.notify();
    });
    const notified = this.setTier("pending");
    if (!notified && (linkChanged || this.refreshRelay())) this.notify();
    const session = new ViewerLinkSession(link, {
      video: () => this.video,
      armed: () => this.armed,
      selfId: () => this.selfId,
      swarm: this.swarm,
      onTier: (tier, reason) => {
        if (this.session === session) this.setTier(tier, reason);
      },
      onBlocked: () => {
        this.armed = false;
        this.onBlocked?.();
      },
    });
    this.session = session;
    link.closed.addEventListener(
      "abort",
      () => {
        if (this.session !== session) return;
        this.session = null;
        this.link = null;
        const didNotify = this.setTier("pending");
        if (!didNotify) {
          this.refreshRelay();
          this.notify();
        }
      },
      { once: true },
    );
  }

  private lastBytes = 0;
  private lastAt = 0;

  /**
   * member:status 的轉碼欄位（protocol.md MemberStatus）：`tier`、`driftMs`，第二層時
   * `bitrateKbps` 改取 pt-data 的收到速率。
   */
  report(now = performance.now()): {
    tier?: "transcode" | "live";
    driftMs?: number;
    bitrateKbps?: number;
  } {
    if (this.tier === "pending") return {};
    if (this.tier === "live") return { tier: "live" };
    const stats = this.session?.stats();
    const out: {
      tier: "transcode";
      driftMs?: number;
      bitrateKbps?: number;
    } = {
      tier: "transcode",
    };
    if (stats?.driftMs !== null && stats?.driftMs !== undefined)
      out.driftMs = Math.max(
        -600_000,
        Math.min(600_000, Math.round(stats.driftMs)),
      );
    if (stats) {
      const seconds = (now - this.lastAt) / 1000;
      if (
        this.lastAt > 0 &&
        seconds > 0 &&
        stats.receivedBytes >= this.lastBytes
      )
        out.bitrateKbps = Math.round(
          ((stats.receivedBytes - this.lastBytes) * 8) / 1000 / seconds,
        );
      this.lastBytes = stats.receivedBytes;
      this.lastAt = now;
    }
    return out;
  }

  /** 全房等待提示（附錄 I §4）：`self` = 自己在名單上。 */
  waitNotice(): "self" | "others" | null {
    return this.session?.waitNotice() ?? null;
  }

  /** 播放器掛上或換掉 `<video>`。 */
  attachVideo(video: HTMLVideoElement | null) {
    if (this.video === video) return;
    this.video = video;
    this.session?.attachVideo();
  }

  /** 使用者按了「開始觀看」（取得播放權限）或回到覆蓋層。 */
  setArmed(armed: boolean) {
    this.armed = armed;
    this.session?.setArmed(armed);
  }

  destroy() {
    this.session?.destroy();
    this.session = null;
    this.link = null;
    this.listeners.clear();
  }
}
