/**
 * 房主端原片直送引擎：把傳輸層的 link、片源與房主 `<video>` 接起來（docs/specs/passthrough.md）。
 *
 * 房間層在「原片直送（實驗）」開啟時，把 `hook` 交給 `createHostTransport({ passthrough })`；
 * 關閉時不交（傳輸層行為完全不變）。每次換片配發新的 `config`。
 */
import { ptLog } from "../protocol/debug";
import { resolvePassthroughSource } from "../../source/passthrough-source";
import type { HostPassthroughHook, HostPeerLink } from "../../transport";
import type { StateMessage } from "../protocol/messages";
import { HostStateTracker, type HostStateEnv } from "./host-state";
import { HostPeerSession, type PeerSource } from "./peer-session";
import { SegmentStore } from "./segment-store";
import { openSource } from "./source-model";

export type MemberTier = "pending" | "passthrough" | "live";

export interface PassthroughHostView {
  /** 片源分析中。 */
  analyzing: boolean;
  /** 片源不能原片直送的原因（全房走第三層）；null = 可以或沒有片源。 */
  sourceIssue: string | null;
  /** 有音軌但不支援，只送影像（ADR D5）。 */
  audioNotice: string | null;
  /** 每位收看者目前的層級（只在房主本機顯示）。 */
  tiers: Readonly<Record<string, MemberTier>>;
}

const realEnv = (): HostStateEnv & {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  sleep(ms: number): Promise<void>;
} => ({
  now: () => performance.now(),
  hostClock: () => performance.timeOrigin + performance.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

export class PassthroughHost {
  readonly hook: HostPassthroughHook = {
    onPeerLink: (link) => this.addLink(link),
  };
  private sessions = new Map<HostPeerLink, HostPeerSession>();
  private source: PeerSource | null = null;
  private config = 0;
  private tracker: HostStateTracker | null = null;
  private fileToken = 0;
  private view: PassthroughHostView = {
    analyzing: false,
    sourceIssue: null,
    audioNotice: null,
    tiers: {},
  };
  private listeners = new Set<() => void>();

  constructor(private readonly env = realEnv()) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getView = () => this.view;

  private update(patch: Partial<PassthroughHostView>) {
    this.view = { ...this.view, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  attachVideo(video: HTMLVideoElement | null) {
    this.tracker?.destroy();
    this.tracker = video
      ? new HostStateTracker(video, this.env, (state) => this.broadcast(state))
      : null;
    if (this.tracker) this.tracker.config = this.source?.config ?? 0;
  }

  /** 換片（或清除）。分析失敗時全房第三層，原因顯示給房主。 */
  async setFile(file: Blob | null) {
    const token = ++this.fileToken;
    this.source = null;
    if (!file) {
      this.update({ analyzing: false, sourceIssue: null, audioNotice: null });
      this.applySource();
      return;
    }
    this.update({ analyzing: true, sourceIssue: null, audioNotice: null });
    const resolved = await resolvePassthroughSource(file);
    const opened = await openSource(resolved.blob);
    if (token !== this.fileToken) return;
    ptLog("host source", opened.ok ? "ok" : opened.reason);
    if (!opened.ok) {
      this.update({ analyzing: false, sourceIssue: opened.reason });
      this.applySource();
      return;
    }
    this.config++;
    this.source = {
      config: this.config,
      model: opened.model,
      store: new SegmentStore(opened.model),
    };
    if (this.tracker) this.tracker.config = this.config;
    this.update({ analyzing: false, audioNotice: opened.model.audioNotice });
    this.applySource();
  }

  private applySource() {
    for (const session of this.sessions.values())
      session.setSource(this.source);
  }

  private state(): StateMessage | null {
    return this.tracker?.state() ?? null;
  }

  private broadcast(state: StateMessage) {
    for (const session of this.sessions.values()) session.sendState(state);
  }

  private setTier(memberId: string, tier: MemberTier) {
    if (this.view.tiers[memberId] === tier) return;
    this.update({ tiers: { ...this.view.tiers, [memberId]: tier } });
  }

  private addLink(link: HostPeerLink) {
    ptLog("host link", link.memberId, !!this.source, this.view.sourceIssue);
    const session = new HostPeerSession(link, {
      clock: { now: this.env.now, sleep: this.env.sleep },
      setTimeout: this.env.setTimeout,
      clearTimeout: this.env.clearTimeout,
      hostClock: this.env.hostClock,
      state: () => this.state(),
      onTier: (memberId, tier) => this.setTier(memberId, tier),
    });
    this.sessions.set(link, session);
    this.setTier(link.memberId, "pending");
    session.setSource(this.source);
    link.closed.addEventListener(
      "abort",
      () => {
        this.sessions.delete(link);
        if (
          ![...this.sessions.keys()].some((l) => l.memberId === link.memberId)
        ) {
          const { [link.memberId]: _gone, ...rest } = this.view.tiers;
          void _gone;
          this.update({ tiers: rest });
        }
      },
      { once: true },
    );
  }

  destroy() {
    this.fileToken++;
    this.tracker?.destroy();
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.listeners.clear();
  }
}
