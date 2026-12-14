import { describe, expect, it } from "vitest";
import {
  fallbackReasonLabel,
  sourceIssueDetail,
  sourceIssueLabel,
} from "./reason-label";

describe("fallbackReasonLabel", () => {
  it("maps known fallback reasons to Traditional Chinese explanations", () => {
    expect(fallbackReasonLabel("no-source")).toBe("片源不支援轉碼");
    expect(fallbackReasonLabel("budget")).toBe("房主上傳頻寬預算不足");
    expect(fallbackReasonLabel("codec")).toBe("收看端不支援片源編碼");
    expect(fallbackReasonLabel("relay")).toBe("經中繼伺服器連線");
    expect(fallbackReasonLabel("room-quality")).toBe("舊片段超過房間畫質");
    expect(fallbackReasonLabel("transcode-slow")).toBe("播放中轉碼變慢");
    // BUG-012：第二層不能用的各種情況要分得出來。
    expect(fallbackReasonLabel("transcode-trial-slow")).toBe(
      "轉碼試轉速度不足",
    );
    expect(fallbackReasonLabel("transcode-timeout")).toBe("轉碼試轉逾時");
    expect(fallbackReasonLabel("transcode-decoder")).toBe(
      "房主電腦無法解碼片源來轉碼",
    );
    expect(fallbackReasonLabel("transcode-encoder")).toBe(
      "房主電腦的 H.264 編碼器無法使用",
    );
    expect(fallbackReasonLabel("transcode-error")).toBe("轉碼過程出錯");
    expect(fallbackReasonLabel("transcode-preprocess")).toBe("影片預處理失敗");
    expect(fallbackReasonLabel("transcode-preprocess-quota")).toBe(
      "瀏覽器儲存空間不足",
    );
    expect(fallbackReasonLabel("transcode-preprocess-cancel")).toBe(
      "房主取消影片預處理",
    );
    expect(fallbackReasonLabel("transcode-pending")).toBe("轉碼準備中");
    expect(fallbackReasonLabel("transcode-other")).toBe("無法使用轉碼");
    expect(fallbackReasonLabel("timeout-position")).toBe("定位對齊逾時");
    expect(fallbackReasonLabel("fail-append")).toBe("收看端影片附加失敗");
    expect(fallbackReasonLabel("ctl-closed")).toBe("資料頻道中斷");
  });

  it("handles prefixed and unknown fallback reasons gracefully", () => {
    expect(fallbackReasonLabel("protocol-header")).toBe("協定錯誤");
    expect(fallbackReasonLabel("timeout-custom")).toBe("連線或定位逾時");
    expect(fallbackReasonLabel("fail-other")).toBe("播放或解碼失敗");
    expect(fallbackReasonLabel("mystery")).toBe("mystery");
  });
});

describe("sourceIssueLabel", () => {
  it("describes source analysis failures clearly", () => {
    expect(sourceIssueLabel("interval-start-mismatch")).toBe(
      "影音長度或起點差距超過 1 秒",
    );
    expect(sourceIssueLabel("edit-multiple")).toBe("不支援的 edit list");
    expect(sourceIssueLabel("video-codec")).toBe("影片編碼不支援");
    expect(sourceIssueLabel("no-entry-in-10s")).toBe(
      "找不到可以開始播放的關鍵影格",
    );
    expect(sourceIssueLabel("sample-too-large")).toBe(
      "單一影格超過 4 MiB 上限",
    );
    expect(sourceIssueLabel("mkv-reorder-depth")).toBe("時間軸驗證沒通過");
    expect(sourceIssueLabel("no-file")).toBe("尚未選擇影片");
    expect(sourceIssueLabel("mkv-encrypted")).toBe("片源軌道已加密");
    expect(sourceIssueLabel("mkv-content-encoding")).toBe(
      "片源軌道使用不支援的容器壓縮",
    );
    expect(sourceIssueLabel("demux: bad box")).toBe("容器解析失敗");
    expect(sourceIssueDetail("mkv-reorder-depth")).toBe(
      "時間軸驗證沒通過・mkv-reorder-depth",
    );
  });
});
