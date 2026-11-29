/**
 * 收看端原片直送引擎：把傳輸層的 link 與播放器的 `<video>` 接起來。
 *
 * 房間層在建立 P2P 收看傳輸時交 `hook`（收看端一律接；房主沒開原片直送時不會送 `probe`，
 * 收看端維持第三層）。`tier === 'passthrough'` 時播放器不設 `srcObject`，交給 MSE。
 */
import { ptLog } from "../protocol/debug";
import type { ViewerPassthroughHook, ViewerPeerLink } from "../../transport";
import { ViewerLinkSession, type ViewerTier } from "./link-session";

export class PassthroughViewer {
  readonly hook: ViewerPassthroughHook = {
    onPeerLink: (link) => this.addLink(link),
  };
  private session: ViewerLinkSession | null = null;
  private video: HTMLVideoElement | null = null;
  private armed = false;
  private tier: ViewerTier = "pending";
  private listeners = new Set<() => void>();
  onBlocked: (() => void) | null = null;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 第一層時為 `passthrough`；其他（含尚未決定）播放器用 `srcObject`。 */
  getTier = () => this.tier;

  private setTier(tier: ViewerTier) {
    if (tier === this.tier) return;
    this.tier = tier;
    for (const listener of [...this.listeners]) listener();
  }

  private addLink(link: ViewerPeerLink) {
    ptLog("viewer link");
    this.session?.destroy();
    this.setTier("pending");
    const session = new ViewerLinkSession(link, {
      video: () => this.video,
      armed: () => this.armed,
      onTier: (tier) => {
        if (this.session === session) this.setTier(tier);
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
        this.setTier("pending");
      },
      { once: true },
    );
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
    this.listeners.clear();
  }
}
