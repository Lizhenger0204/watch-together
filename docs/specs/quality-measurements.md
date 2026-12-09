# 實測：畫質等級與第三層保底（T-151）

> 規則在 [quality-levels.md](quality-levels.md)（streaming.md §2）與 [passthrough-transcode.md](passthrough-transcode.md)；本檔只記錄量測數字，換機器或換 Chrome 版本要重量。
> 重量方法：`e2e/p2p-quality-measure.spec.ts`（設 `T151_MEASURE_FILES` 才會跑，素材不 commit）。

## 環境與片源

- Apple M1、macOS、Chrome 158、本機兩分頁（loopback），每秒取房主 `outbound-rtp`。
- 1080P 片源：1920×1080、24 fps、H.264＋AAC、約 7.2 Mbps，動態圖卡（好壓），循環成 60 秒。
- 4K 片源：3840×2160、24 fps、H.264＋AAC、約 19.1 Mbps，同一內容放大成 4K。
- 好壓的內容位元率會偏低；實拍、雜訊多的片同一 QP 會高很多，數字只適合比較等級之間的差距。

## 第二層（WebCodecs，固定 QP）

編碼器支援（`isConfigSupported`）：硬體 `quantizer` 可、硬體 `variable` 可、**軟體 `quantizer` 不支援**、軟體 `variable` 可。四個等級實際都用**硬體＋quantizer**。數字是 12 段（約 24 秒）的影像位元率。

| 片源 | 最低（QP 32） | 標準（QP 26） | 高（QP 22） | 超高畫質（QP 18） | 試轉倍速 | 連續轉碼倍速 |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| 1080P | 2.13 Mbps | 3.62 Mbps | 5.62 Mbps | 8.08 Mbps | 約 5.4× | 約 7.3× |
| 4K | 5.28 Mbps | 8.61 Mbps | 13.40 Mbps | 19.12 Mbps | 約 1.6× | 約 2.55× |

- 每降 4 QP 位元率約 1.5 倍，等級之間差距明顯。
- 4K 試轉約 1.6×，高於啟用門檻 1.2×，但餘裕不大；較慢的機器 4K 可能試轉不過而改第三層。

## 第三層（即時編碼）保底下限

條件：房間解析度「原片」、開關關閉、房主沒有 `VideoEncoder`（第二層不可用）、40 秒。

- 1080P（動態圖卡，好壓）：`targetBitrate` 從第 1 秒起 ≥ 3.3 Mbps，下限有做到；實際送出穩態平均 最低 3.66／標準 6.86／高 9.31／超高畫質 10.35 Mbps，「最低」個別秒可低到 2.6 Mbps（編碼器送不滿目標，不是頻寬）。拿掉下限的對照組前 5 秒平均 0.7 Mbps，有下限 2.31 Mbps。
- 4K：有下限時第 1 秒即約 4.2～4.5 Mbps，**約 10 秒後 `targetBitrate` 才 ≥ 9 Mbps**，此後穩態不低於 9.25 Mbps；實際送出穩態平均 最低 9.5／標準 13.38／高 16.04／超高畫質 16.24 Mbps（`bandwidth` 限制間歇出現，個別秒可低到約 5 Mbps）。拿掉下限的對照組前 8 秒幾乎沒有送出（0～0.4 Mbps），穩態目標低到 4.26 Mbps。**結論：4K 9 Mbps 下限在開頭約 10 秒內做不到**（`x-google-start-bitrate` 沒有讓起跳超過約 4.5 Mbps），之後目標可維持。
- 直播中由「原片／超高畫質」降到「720P／最低」（`maxBitrate` 2 Mbps）：1080P 與 4K 片源降後實際送出都約 1.9 Mbps、720P，舊的 3／9 Mbps 下限**不會**把位元率撐在新上限之上（libwebrtc 以 `maxBitrate` 為準）。

- 第三層的 `encoderImplementation` 在本機量測中讀不到（Chrome 只在頁面正在擷取鏡頭／麥克風時才提供，streaming.md §2），硬體或軟體無法由統計判斷；依 §2 的 H.264 profile 排序，macOS 走 `42001f` 硬體 VideoToolbox。

## 尚未驗證

上面的數字都是 macOS 本機（VideoToolbox、同一台機器兩分頁直連）量的。Windows NVENC、真正經過 TURN 轉送、跨裝置時實際的 `targetBitrate` 與送出位元率**都還沒驗證**，列入 T-113（quality-levels.md §5）。

## 本機量測注意

- **VPN 開著時本機兩分頁可能連不上**：Chrome 沒有鏡頭／麥克風權限時只用預設路由介面（例如 VPN 的 `utun`）收集 candidate，連自己都打不通。量測或跑 E2E 時給 context `permissions: ['camera', 'microphone']`，Chrome 才會列出所有網卡。
