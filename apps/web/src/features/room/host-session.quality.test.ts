import type { Quality } from "@project/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { SignalDisconnectedError, SignalTimeoutError } from "../../lib/signal";
import { ENCODER_LAG_DURATION_MS } from "./encoder-health";
import { QUALITY_BROADCAST_GRACE_MS } from "./host-session-quality";
import {
  FakeStream,
  Q,
  fakeTrack,
  host,
  readySource,
  roomUpdated,
  setup,
  snapshot,
  viewer,
} from "./host-session.fixtures";

// 畫質連續調整（streaming.md §2）：房主「最後的選擇」優先，房間的廣播延遲、
// 被拒或逾時都要能回到正確的畫質，不靠重開面板。

const at = (level: Quality["level"]): Quality => ({
  ...Q.standard,
  level,
});
const update = (level: Quality["level"]) =>
  `room:update quality=1080/${level}/30`;

afterEach(() => vi.useRealTimers());

describe("房主的畫質請求", () => {
  test("standard→high→ultra→standard、房間廣播都還沒回來：最後的 standard 一定送出，畫面一直顯示最後的選擇，最後套用 standard", async () => {
    const t = setup();
    await t.goLive();
    t.log.length = 0;

    t.session.setQuality(at("high"));
    t.session.setQuality(at("ultra"));
    // 房間（廣播）仍是 standard：原版與「廣播的舊值」比較而被當成沒變更。
    t.session.setQuality(at("standard"));
    expect(t.log).toEqual([
      update("high"),
      update("ultra"),
      update("standard"),
    ]);
    expect(t.session.getView().pendingQuality).toEqual(at("standard"));

    // 三筆都被接受，廣播依序延遲到達：中間的舊廣播不會把畫面拉回去。
    await t.client.ackFirst(update("high"));
    await t.client.ackFirst(update("ultra"));
    await t.client.ackFirst(update("standard"));
    expect(t.session.getView().pendingQuality).toEqual(at("standard"));
    t.client.emit(roomUpdated("p2p", at("high")));
    expect(t.session.getView().pendingQuality).toEqual(at("standard"));
    t.client.emit(roomUpdated("p2p", at("ultra")));
    expect(t.session.getView().pendingQuality).toEqual(at("standard"));
    t.client.emit(roomUpdated("p2p", at("standard")));
    expect(t.session.getView().pendingQuality).toBeNull();
    expect(t.log.at(-1)).toBe("setQuality 1080/8000000/30");
  });

  test("廣播比 ack 早到：ack 時房間已是最後的選擇，直接清掉", async () => {
    const t = setup();
    await t.goLive();
    t.session.setQuality(Q.smooth);
    t.client.emit(roomUpdated("p2p", Q.smooth));
    expect(t.session.getView().pendingQuality).toEqual(Q.smooth);
    await t.client.ack("room:update quality=720/standard/30");
    expect(t.session.getView().pendingQuality).toBeNull();
  });

  test("鎖房等無關的 room:updated 不算畫質確認：先收過一次也不會讓之後的請求提前清掉", async () => {
    const t = setup();
    await t.goLive();
    // 鎖房的廣播先到（畫質仍是房間的 standard）。
    t.client.emit(roomUpdated("p2p", Q.standard));
    t.session.setQuality(at("high"));
    await t.client.ack(update("high"));
    // 畫質廣播還沒到：畫面仍顯示最後的選擇，第二條滑桿才不會拿舊值送出。
    expect(t.session.getView().pendingQuality).toEqual(at("high"));
    // 又來一個不帶畫質變化的廣播（例如重新產生邀請碼）：同樣不清掉。
    t.client.emit(roomUpdated("p2p", Q.standard));
    expect(t.session.getView().pendingQuality).toEqual(at("high"));
    t.client.emit(roomUpdated("p2p", at("high")));
    expect(t.session.getView().pendingQuality).toBeNull();
  });

  test("連續調整時夾雜無關廣播：只有排在隊首的畫質廣播才出列，最後一筆到了才清掉", async () => {
    const t = setup();
    await t.goLive();
    t.session.setQuality(at("high"));
    t.session.setQuality(at("ultra"));
    await t.client.ackFirst(update("high"));
    await t.client.ackFirst(update("ultra"));
    // 房主在兩次調整之間鎖房：廣播帶著當下的畫質（high），不是隊首（先 high 後 ultra）時被忽略。
    t.client.emit(roomUpdated("p2p", at("high")));
    t.client.emit(roomUpdated("p2p", at("high")));
    expect(t.session.getView().pendingQuality).toEqual(at("ultra"));
    t.client.emit(roomUpdated("p2p", at("ultra")));
    expect(t.session.getView().pendingQuality).toBeNull();
  });

  test("最後一筆被房間拒絕：清掉最後的選擇、顯示錯誤，面板回到房間真實的畫質", async () => {
    const t = setup();
    await t.goLive();
    t.session.setQuality(Q.smooth);
    expect(t.session.getView().pendingQuality).toEqual(Q.smooth);
    await t.client.ack(
      "room:update quality=720/standard/30",
      new ApiError("FORBIDDEN"),
    );
    expect(t.session.getView().pendingQuality).toBeNull();
    expect(t.session.getView().error).not.toBeNull();
    // 之後再選同一檔可重新送出。
    t.session.setQuality(Q.smooth);
    expect(t.client.requests).toHaveLength(1);
  });

  test("最後一筆逾時：同樣回到真實畫質；晚到的廣播仍會套用", async () => {
    const t = setup();
    await t.goLive();
    t.session.setQuality(Q.smooth);
    await t.client.ack(
      "room:update quality=720/standard/30",
      new SignalTimeoutError(),
    );
    expect(t.session.getView().pendingQuality).toBeNull();
    t.log.length = 0;
    t.client.emit(roomUpdated("p2p", Q.smooth));
    expect(t.log).toEqual(["setQuality 720/4000000/30"]);
  });

  test("較早的請求被拒絕，不影響仍在等待的最後選擇，也不顯示錯誤", async () => {
    const t = setup();
    await t.goLive();
    t.session.setQuality(at("high"));
    t.session.setQuality(at("ultra"));
    await t.client.ackFirst(update("high"), new ApiError("FORBIDDEN"));
    expect(t.session.getView().pendingQuality).toEqual(at("ultra"));
    expect(t.session.getView().error).toBeNull();
  });

  test("斷線：進行中的請求以斷線結束，不顯示錯誤，面板回到房間畫質", async () => {
    const t = setup();
    await t.goLive();
    t.session.setQuality(Q.smooth);
    await t.client.ack(
      "room:update quality=720/standard/30",
      new SignalDisconnectedError(),
    );
    expect(t.session.getView().pendingQuality).toBeNull();
    expect(t.session.getView().error).toBeNull();
  });

  test("重新驗證（snapshot）使之前的請求作廢，晚到的拒絕不再顯示錯誤", async () => {
    const t = setup();
    await t.goLive();
    t.session.setQuality(Q.smooth);
    t.connect(snapshot());
    expect(t.session.getView().pendingQuality).toBeNull();
    await t.client.ack(
      "room:update quality=720/standard/30",
      new ApiError("FORBIDDEN"),
    );
    expect(t.session.getView().error).toBeNull();
  });

  test("房間接受了卻一直沒有廣播：等一段時間後改回房間的畫質", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.goLive();
    t.session.setQuality(Q.smooth);
    await t.client.ack("room:update quality=720/standard/30");
    expect(t.session.getView().pendingQuality).toEqual(Q.smooth);
    vi.advanceTimersByTime(QUALITY_BROADCAST_GRACE_MS);
    expect(t.session.getView().pendingQuality).toBeNull();
  });
});

describe("房主編碼健康度（streaming.md §2「編碼跟不上」）", () => {
  test("原片 FPS 以片源 track.getSettings().frameRate 為目標，連續 10 秒低於 70% 觸發，換畫質或停播立即清除", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const t = setup();
    const stream = new FakeStream(
      fakeTrack("video", "v1", { height: 2160, frameRate: 60 }),
      fakeTrack("audio", "a1"),
    );
    const transport = await t.goLive(readySource(stream));
    // 切到原片 FPS（maxFramerate = null，依片源 60 FPS → 70% 為 42 FPS）
    t.client.emit(
      roomUpdated("p2p", { height: 2160, level: "high", fps: "source" }),
    );

    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 12_000,
      framesPerSecond: 30,
      qualityLimitationReason: "none",
    });
    vi.advanceTimersByTime(ENCODER_LAG_DURATION_MS - 1);
    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 12_000,
      framesPerSecond: 30,
      qualityLimitationReason: "none",
    });
    expect(t.session.getView().encoderLagging).toBe(false);

    vi.advanceTimersByTime(1);
    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 12_000,
      framesPerSecond: 30,
      qualityLimitationReason: "none",
    });
    expect(t.session.getView().encoderLagging).toBe(true);

    // 換畫質立即清除提示
    t.client.emit(roomUpdated("p2p", Q.standard));
    expect(t.session.getView().encoderLagging).toBe(false);

    // 再次觸發後停播立即清除提示
    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 8_000,
      qualityLimitationReason: "cpu",
    });
    vi.advanceTimersByTime(ENCODER_LAG_DURATION_MS);
    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 8_000,
      qualityLimitationReason: "cpu",
    });
    expect(t.session.getView().encoderLagging).toBe(true);

    t.session.setIntent(false);
    await t.client.ack("stream:status off");
    expect(t.session.getView().encoderLagging).toBe(false);
  });

  test("跟不上的收看者離線後，滿 10 秒自動清除提示", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const t = setup();
    const transport = await t.goLive();

    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 8_000,
      qualityLimitationReason: "cpu",
    });
    vi.advanceTimersByTime(ENCODER_LAG_DURATION_MS);
    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 8_000,
      qualityLimitationReason: "cpu",
    });
    expect(t.session.getView().encoderLagging).toBe(true);

    // v1 離線：沒有其他跟不上的 sender，10 秒後清除
    t.client.emit({
      type: "room:members",
      members: [host, viewer("v1", false)],
    });
    vi.advanceTimersByTime(ENCODER_LAG_DURATION_MS - 1);
    expect(t.session.getView().encoderLagging).toBe(true);
    vi.advanceTimersByTime(1);
    expect(t.session.getView().encoderLagging).toBe(false);
  });

  test("24 FPS 片源設 60 FPS 時以 min(60, 24)=24 為目標：送 24 FPS 不誤報，降到 15 FPS 滿 10 秒才報", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const t = setup();
    const stream = new FakeStream(
      fakeTrack("video", "v1", { height: 2160, frameRate: 24 }),
      fakeTrack("audio", "a1"),
    );
    const transport = await t.goLive(readySource(stream));
    t.client.emit(roomUpdated("p2p", { height: 2160, level: "high", fps: 60 }));

    // 連續超過 10 秒送 24 FPS（若錯拿 60 當目標，24 < 42 會誤報）
    for (
      let elapsed = 0;
      elapsed <= ENCODER_LAG_DURATION_MS;
      elapsed += 2_000
    ) {
      transport.emitStats({
        memberId: "v1",
        bitrateKbps: 20_000,
        framesPerSecond: 24,
        qualityLimitationReason: "none",
      });
      if (elapsed < ENCODER_LAG_DURATION_MS) vi.advanceTimersByTime(2_000);
    }
    expect(t.session.getView().encoderLagging).toBe(false);

    // 掉到 15 FPS（< 24 * 0.7）連續 10 秒後才觸發
    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 12_000,
      framesPerSecond: 15,
      qualityLimitationReason: "none",
    });
    vi.advanceTimersByTime(ENCODER_LAG_DURATION_MS);
    transport.emitStats({
      memberId: "v1",
      bitrateKbps: 12_000,
      framesPerSecond: 15,
      qualityLimitationReason: "none",
    });
    expect(t.session.getView().encoderLagging).toBe(true);
  });
});

describe("T-151／T-152：即時送出位元率與原片直送開關", () => {
  test("P2P 模式下即使原片直送開關關閉，仍交出 passthrough hook，房間畫質帶 allowOriginal: false", async () => {
    const t = setup();
    const targetSpy = vi.spyOn(t.session.passthrough, "setRoomTarget");
    expect(t.session.getView().passthrough).toBe(false);
    const transport = await t.goLive();
    // 開關關閉時仍交出 hook（第二層經 DataChannel 運作），只是不允許送原片。
    expect(transport.options.passthrough).toBeDefined();
    expect(targetSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowOriginal: false, level: "standard" }),
    );
  });

  test("第三層實際上傳：各收看者 outbound-rtp 加總成 actualSendBps，停播後清除", async () => {
    const t = setup();
    const transport = await t.goLive();
    expect(t.session.getView().actualSendBps).toBeNull();
    transport.emitStats({ memberId: "v1", bitrateKbps: 6_500 });
    expect(t.session.getView().actualSendBps).toBe(6_500_000);
    transport.emitStats({ memberId: "v2", bitrateKbps: 8_200 });
    expect(t.session.getView().actualSendBps).toBe(14_700_000);
    // 某位收看者的 RTP 連線失敗（傳輸隨後 removePeer）：不再算進實際上傳。
    transport.emitPeerState({ memberId: "v2", state: "failed" });
    expect(t.session.getView().actualSendBps).toBe(6_500_000);
    t.session.setIntent(false);
    await t.client.ack("stream:status off");
    expect(t.session.getView().actualSendBps).toBeNull();
  });
});
