# BUG 清單

> 記錄實測發現的缺陷與行為落差。若修正涉及規格／協定變更，依協作鐵律先更新 `docs/specs/` 與 `packages/shared`，再進實作與補回歸測試。
> 對應看板任務見 [tasks.md](tasks.md)。

## 總覽

| 編號 | 摘要 | 發現時機 | 對應任務 | 狀態 |
| --- | --- | --- | --- | --- |
| BUG-001 | 房主關掉瀏覽器之後，不會自動退出房間 | 人工實測（GPT 測試期間未顯現） | T-132 | CLOSED（2026-11-26 使用者實測完成） |
| BUG-002 | 退出房間之後，房間若沒人不會自動釋出空房間 | 人工實測（GPT 測試期間未顯現） | T-134 | CLOSED（2026-11-26 使用者實測完成） |
| BUG-003 | 無法播放 HEVC（H.265）影片 | 人工實測（GPT 測試期間未顯現） | T-133、T-138 | CLOSED（根因是片源標頭錯誤；T-138 `8427cab` 起網站會自動修正標頭再播放，2026-11-29 使用者確認完成） |
| BUG-004 | HEVC Main 10 片源開播後，房主分頁崩潰（macOS Chrome，錯誤代碼 5） | 人工實測（使用者回報，Claude 重現） | T-136 | CLOSED（2026-11-27 合併 `aa250bf`，GPT 複驗通過；Windows 實機待 T-113） |
| BUG-005 | 開啟原片直送、4K 約 37 Mbps 片源、房間畫質 25 Mbps，收看端只有約 3.4 Mbps 且明顯馬賽克 | 人工實測（使用者回報，2026-12-01） | Gemini 修正、Claude 審查 | FIXED（2026-12-01 合併 `aae3ff9`，待使用者用原片實測） |
| BUG-006 | 原片約 38 Mbps，收看端卻持續接收約 95 Mbps | 人工實測（使用者回報，2026-12-01） | Gemini 修正、Claude 審查 | OPEN |
| BUG-007 | Windows 房主 P2P 開播，同機無痕視窗看得到，同一個 Wi-Fi 的 Mac 一直「連線中」 | 人工實測（使用者回報，2026-12-01） | Gemini 修正、Claude 審查 | OPEN |

---

## BUG-001：房主關掉瀏覽器之後，不會自動退出房間

- **狀態**：CLOSED（已合進 `main` `64d7e2d`..`00b6d73`；2026-11-26 使用者實測完成）
- **發現來源**：使用者實測回報（GPT 測試期間並未顯現）
- **現象**：房主直接關掉瀏覽器後，不會自動退出房間；重新開啟仍保留房主身份，房間與房主席位也不會因此結束。
- **修正前的行為與可能成因**：
  1. 現行規格（`docs/specs/room-and-invite.md`）採「房主斷線不轉移、房間繼續存在」，且憑證寫在 `localStorage`（`room:<roomId>:token`），關閉瀏覽器後不會清除。
  2. 伺服器端 `onDisconnect()`（`apps/signal/src/signaling/process.ts`）在房主斷線時僅更新 `lastSeenAt` 並將直播狀態改為未開播，沒有自動退房或關房流程；`RoomDO`（`apps/signal/src/runtime/workers/room-do.ts`）目前尚未開放 `host_closed` 的主動關房路徑。
  3. 前端「離開房間」（`apps/web/src/pages/RoomPage.tsx`）僅撤銷本分頁開播意圖並導回首頁，未通知伺服器退出房間或移除身份。
  4. 伺服器端目前未對 WebSocket 心跳逾時做主動清理；若直接關閉瀏覽器時未送出 close frame，伺服器甚至可能不會即時察覺房主已離線。
- **為何 GPT 測試期間未顯現**：
  - 現有單元測試與 E2E（`apps/signal/test/`、`e2e/`）皆依原 spec 驗證「斷線後保留身份並重連恢復」，未涵蓋「關閉真實瀏覽器後自動退房」的驗收案例。

---

## BUG-002：退出房間之後，房間若沒人不會自動釋出空房間

- **狀態**：CLOSED（已合進 `main` `37d8bfd`..`fc2151d`；2026-11-26 使用者實測完成）
- **發現來源**：使用者實測回報（GPT 測試期間並未顯現）
- **現象**：成員（含房主）退出房間後，即使房間內已經沒有人，空房間不會自動釋出。
- **修正前的行為與可能成因**：
  1. 現行生命週期設定（`apps/signal/src/config.ts`、`apps/signal/wrangler.toml`）在最後一人離線後會等待 **30 分鐘**（`ROOM_IDLE_TTL_MS = 1800000`）才觸發 `RoomDO.alarm()` 關房並釋放邀請碼，而非無人時即時釋出。
  2. 前端點「離開房間」（`apps/web/src/pages/RoomPage.tsx`）只是前端 `navigate("/")` 斷開 WebSocket，伺服器無法區分「主動退房」與「暫時斷線／重新整理」，因此不會移除成員席位或立刻關閉空房。
  3. 若疊加 BUG-001（瀏覽器直接關閉導致 WebSocket 未觸發 `webSocketClose`），`onlineAfter.size` 不會歸零、`idleSince` 不會啟動，空房間會一路留到 24 小時上限（`ROOM_MAX_AGE_MS`）。
- **為何 GPT 測試期間未顯現**：
  - 既有測試（如 `apps/signal/test/room.test.ts`）只驗證 `closeAt` 等於 `idleSince + 30 分鐘`，E2E 也未驗證「所有人退出房間後，空房間與邀請碼是否立即釋出」。

---

## BUG-003：無法播放 HEVC（H.265）影片

- **狀態**：CLOSED（2026-11-27 使用者決定結案）。
- **根因**：使用者的片源（`animejanai` + `hevc_nvenc` 產生）HEVC 標頭（hvcC／VPS／SPS）宣告 **Main 10**，實際畫面是 **8-bit `yuv420p`**。Windows 的 D3D11 硬體解碼器拒絕這種矛盾設定（`0x80070057`）；macOS 較寬鬆可播。與 MKV 容器無關。
- **處理**：網站現有的試播會擋下並顯示診斷，不會進入開播。片源用使用者另做的 Windows 工具 `HevcFixerGui`（把 3 處 profile 標記改回 Main，不重新編碼）修正後，Windows Chrome 可播。瀏覽器內自動修正列為之後的可選改進。
- **Windows 實測診斷**（2026-11-26 使用者提供）：
  - 片源：4K mkv 片源。
  - 診斷：失敗階段為「靜音試播」；影像 3840 × 2160；已解碼影格 0；readyState 4；擷取影像軌 1、音軌 1。
  - 錯誤：`PIPELINE_ERROR_DECODE: GetVideoDecoderConfigCount failed: 參數錯誤。 (0x80070057)`。
  - 顯示卡：RTX 3080 12G LHR，硬體支援 HEVC Main／Main 10 解碼。
  - 判斷：容器已成功解析，是 Chrome 向 D3D11 硬體解碼器要的設定被拒絕，原因不明。
  - 待補：
    - `chrome://gpu` 的 HEVC 解碼項目；
    - `chrome://media-internals` 的錯誤紀錄；
    - 原片的 MediaInfo（profile、位元深度、色彩取樣、HDR／Dolby Vision）；
    - 對照測試：原片以 `-c copy` 轉成 mp4 後是否還會出錯，以及 4K Main 8／Main 10 的 mp4／mkv 測試檔（`/Users/lizheng/.t3/projects/bug004-evidence/media/`）。
- **已驗證**：四種 HEVC 樣本在 macOS Chrome 158 均能解碼、擷取並播放。停用原生 HEVC 解碼時會顯示失敗診斷。macOS 上使用者的原始片源也可播放。
- **發現來源**：使用者實測回報（GPT 測試期間並未顯現）
- **現象**：房主選取 HEVC（H.265）影片後無法正常播放（檢查失敗或無法解碼）。
- **修正前的行為與可能成因**：
  1. 房主端片源檢查（`apps/web/src/features/source/use-local-source.ts`、`browser-source.ts`）直接以 `<video src={objectURL}>` 載入，再呼叫 `captureStream()` 與靜音試播 1 秒（`probePlayback`）；若 `loadedmetadata` 觸發 `error`、`videoWidth <= 0`、`play()` 拒絕或 `captureStream()` 取不到恰好 1 條 video track，一律歸類為 `VIDEO_UNDECODABLE`。
  2. 瀏覽器對 HEVC 原生播放有嚴格限制：Windows Chrome／Edge 需系統硬體解碼與 HEVC 延伸模組；此外 `.mkv` 容器封裝、`hev1`（非 `hvc1`）codec tag、或 10-bit（Main 10 / HDR）HEVC 在部分平台與 Chrome 版本常無法透過 `<video>` 直接解碼，或出現有聲無影（`videoWidth === 0`）。
  3. 現行錯誤處理會把實際的 `video.error`（code / message）與失敗階段統一吞成單一 `VIDEO_UNDECODABLE`，缺乏診斷資訊以分辨是作業系統／瀏覽器環境不支援、容器封裝問題（如 MKV / `hev1`），還是 `captureStream()` 試播流程本身出錯。
- **為何 GPT 測試期間未顯現**：
  - `e2e/source.spec.ts`（第 81–108 行）雖然有載入 `e2e/fixtures/hevc-aac.mp4`，但斷言寫成 `/檢查通過|影像無法解碼/`，**就算 HEVC 完全無法解碼也會直接判 PASS**；且 fixture 僅有單一簡單 mp4 樣本，未涵蓋實測常見的 HEVC 容器／位元深度（10-bit、MKV、`hev1`）與不同平台解碼環境。

---

## BUG-004：HEVC Main 10 片源開播後，房主分頁崩潰

- **狀態**：CLOSED（2026-11-27）。T-136 合併 `aa250bf`（`f9604d5`、`cb22069`），GPT 第二輪複驗通過。Windows 實機、多位收看者、背景分頁列入 T-113 人工驗收。
- **發現來源**：使用者在 macOS 播放 Main 10 時，Chrome 分頁閃退，顯示錯誤代碼 5。Claude 以 Playwright 真 Chrome 重現，GPT 以獨立腳本驗證（共 41 個情境）。
- **現象與原因**：
  - HEVC Main 10 的畫面經 `captureStream()` 直接交給 WebRTC 編碼時，房主分頁崩潰。
  - H.264 或 VP8、有沒有 `scaleResolutionDownBy`、160×90 或 4K、mp4 或 mkv 都會崩潰。只播放，或只擷取不送出，都不會崩潰；8-bit 正常。
  - 首幀的 `VideoFrame.format`：8-bit 為 `NV12`，Main 10 為 `null`。看起來是 Chrome 本身的 bug。
- **修法**：首幀格式不是已知的 8-bit 格式時，先經 `MediaStreamTrackProcessor` → `OffscreenCanvas`（原片尺寸，縮放交給 `scaleResolutionDownBy`，ADR 0004 D7）→ `MediaStreamTrackGenerator` 轉成 8-bit 再送出。實測不會崩潰，轉換大約多用一個核心的 0～15%。
- **第一輪審查退回的阻擋項（已於 `cb22069` 修正）**（既有問題，基底也能重現）：同一個 `<video>` 每次 `captureStream()` 產生的 stream，在之後換片時都會被 Chrome 再加入新的影音 track。現行清理只停止當下的 track，舊 stream 上的新 track 一直是 `live`，換越多片累積越多。規格 §1 第 5 點要求停止所有擷取的 track。
- **為何 BUG-003 測試期間未顯現**：BUG-003 的 E2E 只驗證選檔、試播、擷取（`?demo=source`），沒有接上 WebRTC 送出。
- **不在此範圍**：Windows 的 `PIPELINE_ERROR_DECODE: GetVideoDecoderConfigCount failed (0x80070057)` 是解碼階段就失敗，屬 BUG-003。

---

## 修正前待確認（契約先行）

在修改實作前，需先確認預期規格並更新 `docs/specs/room-and-invite.md`、`docs/specs/protocol.md` 與 `docs/specs/streaming.md`：

1. **關閉瀏覽器 vs. 重新整理（BUG-001）**：房主單純按 F5 重新整理是否仍需保留房主身份，或是改用 `sessionStorage`／短寬限期（搭配心跳／`pagehide`）區分「重整」與「關閉瀏覽器」？
2. **主動退出房間語意（BUG-001／BUG-002）**：點「離開房間」是否應送出明確退房請求、移除席位並清除憑證？房主退出時是要關閉整個房間（`host_closed`），還是僅在房內無人時釋出？
3. **空房間釋出時機（BUG-002）**：全員退出／離線後是要立即釋出，還是設定較短的空房緩衝時間（例如數十秒內無人回房即關房並釋放邀請碼）？
4. **HEVC 播放排查與支援策略（BUG-003）**：需先確認實測失敗的環境（作業系統、瀏覽器版本）與片源格式（`.mp4` / `.mkv`、8-bit / 10-bit、`hvc1` / `hev1`、實際失敗訊息），再決定修正方向（例如補齊失敗階段與解碼能力診斷、支援 MKV／`hev1` 解封裝或 WebCodecs 方案，或調整開播前檢查流程）。

---

## BUG-005：開啟原片直送後，4K 收看端只有約 3.4 Mbps、畫面馬賽克

- **狀態**：FIXED（2026-12-01 合併 `aae3ff9`，Claude 複審通過，協調者在 main 跑真 Chrome P2P E2E 22/22 通過；待使用者用原片實測）
- **發現來源**：使用者實測回報（2026-12-01）
- **現象**：房主開啟「原片直送（實驗）」，片源 4K、約 37 Mbps，房間畫質選 25 Mbps，兩位收看者。房主端看到收看端約 3.4 Mbps，畫面明顯馬賽克，和原片落差很大。
- **初步判斷（協調者，未驗證）**：
  1. 第一層送的是原片，不會有馬賽克。3.4 Mbps 正好是 ADR 0005 量到的 Mac 硬體即時編碼數值，所以這位收看者很可能其實在第三層（即時轉播）。
  2. 預算：上傳頻寬預設 100 Mbps，`B = 70`，可放 `0.8B = 56` Mbps。第一層每人預留 `1.1 × 37 ≈ 40.7` Mbps，只放得下一人；第二人改放第二層（轉碼 25 Mbps＋音軌，預留約 28 Mbps），也超過上限，結果落到第三層（原因 `budget`）。
  3. 其他可能原因：片源無法原片直送（拆檔、入口間距、音軌）、收看端無法解碼（HEVC）、經 TURN、本機的 Tailscale 影響路徑判定。
  4. 另一個問題：第三層 4K 只有 3.4 Mbps 時，畫質本身就不能接受。
- **待補資料**：房主成員列表上兩位收看者的層級標籤、房主選的上傳頻寬、片源 codec 與容器、收看端瀏覽器與裝置。
- **補充實測（使用者）**：上傳頻寬 500 Mbps、一般網路（非 Tailscale）、片源 HEVC MKV；收看端顯示「即時轉播」約 2.2 Mbps。因此原因不是預算。
- **最可能根因（Claude 線索，待 Gemini 確認）**：房間 25 Mbps < 片源 37 × 0.9，`belowSource()` 成立，`preferred()` 只給第二層；4K 轉 4K 試轉低於 1.2 倍速，失敗後全房掉到第三層。即使預算放得下原片也不送。
- **使用者決定（2026-12-01）**：
  1. 第二層不可用、試轉失敗或變慢時，若預算放得下且收看者能解原片，改送原片，不掉第三層。這需要改 passthrough.md §8。
  2. 第三層不自動降解析度。
  3. 落到第三層時，房主端要顯示原因。- **使用者更正（2026-12-01）**：25 Mbps 是事後為了測試才改的，不是起因。房間畫質用原片／40 Mbps 時，一樣落到即時轉播。所以上面的 `belowSource()` 線索只能解釋 25 Mbps 的情況，要當獨立事件重新找根因。使用者的三項決定照樣有效。- **根因（Gemini 實測，2026-12-01）**：開關確實有接上（正式建置下 `pt-ctl` 有建立）。查到多個會讓收看者落到第三層的問題：
  1. 兩端都沒有顯示原因：房主端沒讀 `view.reasons`；收看端只有「從第一層降下來」時才會提示。`uploadBps` 沒有持久化，重新整理後回到 100 Mbps。
  2. `mkvReader` 用 PTS 查封包，在 4K B-frame MKV 會讀錯，`packageSeg` 又把錯誤吞掉，收看端卡住到逾時。
  3. `commonInterval()` 只容許約 21 ms 的影音起訖差，真實 MKV 很容易失敗，結果整支片停用。
  4. Open-GOP HEVC 只剩一個入口；HEVC 逐格隨機讀檔，分析很慢。
  5. `HostPeerSession` 一進入 `live` 就永遠鎖住，之後改畫質、改上傳也回不去。
  6. 4K 轉 4K 只有 1.3～1.6 倍速，第二層失敗就直接掉第三層；bitrate 把未選用的音軌也算進去。
- **使用者決定（2026-12-01，續）**：影音起訖放寬並自動裁齊；Open-GOP HEVC 這次一併支援，但 Chrome MSE 實測不穩定就先停下來回報；上面查到的問題全部修正。- **修正（`552a1a8`..`aae3ff9`）**：上面 6 項全部修正。另外補上兩項：
  - 單條 `pt-data` 配速上限 100 Mbps，並取消冷啟動爆量。之前上傳設 500 Mbps 時，SCTP 會停頓 9 秒以上，連帶卡死 `pt-ctl`，兩端判定 `silent` 後掉到第三層。
  - 修正換片分析期間被誤判「預算不足」的競態。
- **待 T-113 驗證**：Open-GOP 在 Windows／Android 上能否正常播放；真實網路下 100 Mbps 單通道上限的效果。

---

## BUG-006：原片約 38 Mbps，收看端卻持續接收約 95 Mbps

- **狀態**：OPEN
- **發現來源**：使用者實測回報（2026-12-01，BUG-005 合併後）
- **現象**：原片直送，片源約 38 Mbps，收看端顯示接收約 95 Mbps，**整段播放一直維持在高位**，不是只有開頭或跳轉後。
- **協調者線索（未驗證）**：95 Mbps 接近 `sender.ts` 的 `MAX_CHANNEL_RATE_BPS = 100 Mbps`。照附錄 C §4，超前量只有 `min(20 秒, 80 MiB)`，補滿後應降回原片速率，所以「持續 95」代表超前限制沒擋住，或同一段被重複請求／重送（例如 MSE 逐出後重抓、epoch 重來、散布重複），或收看端顯示的數字把別的流量也算進去。
- **初步根因（Gemini 實測中，2026-12-01）**：配速倍率 `paceSteady 1.5`、`paceCatchup 6`（`allocate.ts`），收看端 `aligned` 判定常為 false 而持續以追趕倍率送（6×38 被 100 Mbps 上限截在約 95）。40 Mbps 測試片實測：開頭約 95、之後約 60 Mbps。
- **使用者決定（2026-12-01）**：**嚴格不超過原片位元率**，開頭與跳轉後也一樣；使用者接受開頭等待較久。需要改 passthrough.md 的配速規則。

## BUG-007：Windows 房主 P2P 開播，同一個 Wi-Fi 的 Mac 一直「連線中」

- **狀態**：OPEN
- **發現來源**：使用者實測回報（2026-12-01）
- **現象**：Windows 電腦當房主、P2P 模式開播。同一台電腦開無痕視窗可以收看；同一個 Wi-Fi 下的 Mac 收看端進得了房，但一直顯示「連線中」，沒有畫面。
- **協調者線索（未驗證）**：同機能看、跨機不行，像是 ICE 失敗：Chrome 的 mDNS（`.local`）主機候選在 Windows 上可能解析不到（防火牆或「公用網路」設定檔擋 UDP／mDNS）、路由器不支援 hairpin，或正式環境 TURN 沒有生效。另外，ICE 失敗時收看端無限顯示「連線中」、沒有原因，本身也是缺陷。
- **查證（協調者，2026-12-01）**：正式 Worker `remote-sync-player-signal-production` 的 secrets 是空的，**沒有設定 TURN 和 Realtime**。ICE API 只回 STUN，主機候選不通時（mDNS 解析失敗、路由器 AP 隔離）就沒有退路。使用者確認 Windows 網路設定檔是「私人網路」。修正分兩部分：使用者依 `docs/guides/deploy.md` §5～6 設定 TURN；程式端補上連線逾時、原因、重試，以及「伺服器沒有 TURN」的提示（Gemini）。
- **使用者補充（2026-12-01）**：舊版不用 TURN 金鑰也能連；Mac 與 PC 之間「繞了一個網路」（疑似家中兩層路由器／雙重 NAT）。使用者希望維持免金鑰的輕量用法。**協調者判斷**：跨不同家用網路時 STUN 打洞多半能通，所以舊版沒問題；同一戶內兩層路由器時，`.local` 名稱跨不過第二台路由器，打洞又要靠主路由器支援 hairpin，沒有 TURN 就會失敗。待使用者做兩項對照測試：關掉原片直送、Mac 改連手機熱點或與 PC 同一台路由器。如果關掉原片直送也連不上，就排除程式退步。
- **使用者更正（2026-12-01）**：Mac 連的是**房主 Windows 自己開的行動熱點**（ICS），用來模擬不同網路，不是兩層家用路由器；使用者不接受為此改路由器設定。**協調者判斷**：Mac 的流量要先經過 Windows 的 NAT，屬於特殊網路結構。Windows 熱點的虛擬網卡常被歸為「公用／未識別網路」，防火牆可能擋下 Chrome 在這張網卡上的 UDP 與 mDNS；改走外網位址又要上游路由器支援 hairpin。這不能代表「朋友在別處收看」的情境。建議改用手機的行動網路熱點或其他地點模擬，同時用關掉原片直送的測試排除程式退步。
- **對照實測（使用者，2026-12-01）**：Mac 改接和 Windows 同一台路由器後，兩邊都能收看，**排除程式退步**，根因是「收看端連房主熱點」的網路結構。剩下的修正：連不上時顯示原因並重試，且不要求設定 TURN。同場另外發現：收看端顯示「片源不支援原片直送」（`no-source`，房主片源分析失敗），即時轉播明顯掉幀，待查。

