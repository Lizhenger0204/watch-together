# 畫質等級換算、第三層保底下限與上傳顯示（T-151、T-154）

> 從 [streaming.md](streaming.md) §2 搬出（單檔上限），其他文件引用時照舊寫「streaming.md §2」。第二層（WebCodecs 轉碼）的等級與 QP 見 [passthrough-transcode.md](passthrough-transcode.md)；量測數字見 [quality-measurements.md](quality-measurements.md)。

## 1. 畫質等級 = 原片位元率的百分比（T-154，使用者 2026-12-12 決定）

使用者發現直播時轉碼位元率會高於原片，畫質等級改以原片位元率為基準（shared `QUALITY_LEVEL_SOURCE_SHARE`）：

| 等級 | 原片 | 超高畫質（ultra） | 高（high） | 標準（standard） | 最低（low） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 原片位元率的 | 100% | 80% | 60% | 45% | 30% |

- **百分比套在影音合計**（第 1 輪審查修正）：使用者要的是「實際送出量 ≤ 原片 × 百分比」，送出的是影像＋音軌，所以百分比乘的是原片的**影音合計**位元率；音軌不能按比例縮，從影像扣掉。
- **等級目標（影音合計）** = `min(原片影音位元率 × 百分比, 下方換算表在實際送出高度的值)`。取較小值，所以 4K 高位元率原片縮到 720P 時不會反而太高。**換算表在第二層也當影音合計用**（第 2 輪審查：720P＋5.1 音軌 0.75 Mbps 時，若換算表只限影像，影音會多出整條音軌）。
- **第二層影像上限**（shared `levelBitrateCap(height, level, sourceBps, audioBps)`，bps）= 等級目標 − 音軌位元率，至少 1 bps。「原片」等級不查換算表（T-150：照片源解析度與 FPS，目標是影音合計盡量不超過原片，= 100% − 音軌）。音軌本身就超過等級目標時影像上限只剩 1 bps，必然做不到。第二層是**目標、不是保證**：片源壓縮效率太高時照 passthrough-transcode.md §2「盡力而為」，實際送出可能明顯超出（「原片」也一樣；方案 D，使用者 2026-12-12 決定：只有 QP 51 仍超出的段可以超支）。
- **原片位元率與音軌**依層級取不同的量測（量不到時見下一條）：
  - **第二層**：原片 = 所選影音軌壓縮樣本的平均位元率；音軌 = 沿用音軌的 fMP4 封裝位元率（passthrough-transcode.md §2）。
  - **第三層**：原片 = 選檔時以 `檔案大小 × 8 ÷ 片長` 估計（含音軌，`estimateSourceBitrate`），最高 50 Mbps（`SOURCE_BITRATE_MAX`）；音軌 = 第三層 Opus 上限 `AUDIO_MAX_BITRATE`（128 kbps）。
  - **畫質面板、開播前預估**：用選檔估計，顯示**等級目標（影音合計）**，即 `levelBitrateCap(…)` 不帶音軌參數（房主端拆檔前就要顯示）。
- **量不到原片位元率時的後備**：四個百分比等級**不套百分比，只用換算表**（等同 T-151 的值）；「原片」等級照舊用 15 Mbps（`SOURCE_BITRATE_FALLBACK`）。不另外假設一個原片值去乘百分比，避免假設值比真正原片還高或還低。第二層的影像位元率由拆檔結果計算，選得到片源就一定量得到；只有片長為 0 或非有限值時才走後備。
- 換片時依新片重新計算（不只「原片」等級，四個百分比等級也一樣），套用流程同「房主改房間畫質」（passthrough-transcode.md §1、§5 的重選點）。

### 換算表（解析度上限、第三層保底下限）

依實際送出高度的級距與畫質等級換算。T-154 起這張表是各等級的**解析度上限**，與原片百分比取較小值（上方）；第二層 `variable` 退路的參考位元率與第三層 `maxBitrate` 都用取完較小值的等級上限：

| 解析度級距 | 保底下限（`minBitrate`） | `最低`（low） | `標準`（standard） | `高`（high） | `超高畫質`（ultra） |
| --- | ---: | ---: | ---: | ---: | ---: |
| ≤ 720P | 1 Mbps | 2 Mbps | 4 Mbps | 6 Mbps | 10 Mbps |
| 721–900P | 2 Mbps | 3 Mbps | 6 Mbps | 9 Mbps | 14 Mbps |
| 901–1080P | 3 Mbps | 4 Mbps | 8 Mbps | 12 Mbps | 20 Mbps |
| 1081–1440P（2K） | 6 Mbps | 7 Mbps | 12 Mbps | 20 Mbps | 30 Mbps |
| > 1440P（4K） | 9 Mbps | 12 Mbps | 20 Mbps | 32 Mbps | 45 Mbps |

- 下限 720P ≥ 1、1080P ≥ 3、2K ≥ 6、4K ≥ 9 Mbps 是使用者 2026-12-02 的決定；**900P ≥ 2 Mbps 是使用者 2026-12-09 的決定**（原先依像素數內插得到同一個值）。
- **第三層 `maxBitrate`**（shared `resolveQuality`，T-154）：
  - `level === 'source'`（原片 = 100%）：`min(50 Mbps, max(原片 − 128 kbps, 300 kbps))`（`SOURCE_BITRATE_MAX` 是「原片」等級原本的上限，當作它的換算表；協調者 2026-12-12 裁定）；量不到原片位元率時用 15 Mbps（`SOURCE_BITRATE_FALLBACK`）。T-154 前為 `max(保底, 原片)`。
  - 其他等級：`min(換算表, max(原片 × 百分比 − 128 kbps, 300 kbps))`。第三層的換算表照 T-151 仍是**影像編碼**上限（音訊另以 Opus 送出、最多 128 kbps，與 T-151 起的 E2E／中繼提示一致）；百分比套影音合計，所以扣 128 kbps。**不再以保底下限墊高**（方案 B，見下一條）。
  - 經 TURN 時再取 `min(…, 8 Mbps)`（§2，上限優先於下限，不變）。
- **百分比與保底下限衝突：百分比優先（方案 B，使用者 2026-12-12 決定）**：四個百分比等級的第三層上限就是上方的等級上限，**保底下限取 `min(保底, 上限)`**，做法同經 TURN 的 8 Mbps「上限優先於下限」（shared `relayEncodingTarget`）。例如 1080P、原片 2.5 Mbps、選「標準」：上限 = 1.125 Mbps − 128 kbps = 997 kbps，保底 3 Mbps 壓到 997 kbps。第三層一定不超過原片 × 百分比；代價是低位元率片源在第三層可能比較糊（WebRTC 即時編碼的壓縮效率比原片差）。
  - **影像上限至少 300 kbps**（`LEVEL_MIN_VIDEO_BITRATE`，技術下限）：原片 × 百分比（「原片」為 100%）扣掉 128 kbps 後不到 300 kbps（極低位元率片源，例如 E2E 的 90P 約 0.2 Mbps 測試片）時用 300 kbps，免得 WebRTC 停送畫面；這種片源第三層會超過原片 × 百分比，與第二層「QP 51 仍超出的段可以超支」同理（協調者 2026-12-12 依實測決定，沿用使用者 D 的原則）。
    - 實測（真 Chrome、Mac VideoToolbox，`p2p-passthrough-live-downgrade`「編碼器不可用」：4K 靜態色塊片降到 1080P，只改這個下限）：100 kbps 連續兩次畫面不動（`framesAdvanced: false`），200、300、500 kbps 都正常前進。
    - 已知限制：只量過 1080P；4K 等更高解析度在 300 kbps 是否仍有畫面未實測。
    - **依實際送出高度分級（T-155，協調者 2026-12-14 依 T-154 審查實測裁定）**：技術下限改為 shared `levelMinVideoBitrate(height)`，取代固定的 `LEVEL_MIN_VIDEO_BITRATE`：**≤ 1080P 300 kbps、1081–1440P 450 kbps、> 1440P 600 kbps**。依據：T-154 審查實測 0.17 Mbps 的 4K 片在第三層 4K 送出時，300 kbps 幾乎不動、600 kbps 正常。1440P 的 450 kbps 依像素比例內插，T-155 要實測（真 Chrome，同上方法）；若 450 kbps 畫面不動就改 600 kbps 並回報。高度用第三層**實際送出高度**（與換算表同一個高度）；「原片」等級用片源高度。上方公式中的 300 kbps 一律改讀這個函式。
  - **「原片」等級也一樣**（協調者 2026-12-12 裁定：原片就是 100%，使用者本意是送出量不超過片源）：保底取 `min(保底, 上限)`，不再 `max(保底, 原片)`。例如 4K、原片 5 Mbps：上限與下限都是 4.872 Mbps（原本 9 Mbps）。
  - 寫進 answer SDP 的下限（§2）本來就取 `min(minBitrate, maxBitrate)`，所以實作上 `resolveQuality` 的 `minBitrate` 與 SDP 下限一致；房主換等級使壓過的下限改變時，照 §2「直播中下限跟著改」重新協商（P2P）。
  - 曾評估的 A（保底優先，`max(保底, 等級上限)`）與 C（保底優先但不超過原片 100%）未採用。
  - 第二層不受這條影響：第二層沒有保底下限，以等級上限為片段預算；片源壓縮效率太高、怎樣都做不到時的處理（方案 D「盡力而為」，使用者 2026-12-12 決定）見 passthrough-transcode.md §2。

## 2. 第三層保底下限

- **實作（本機 answer SDP 調整）**：WebRTC `RTCRtpEncodingParameters` 沒有標準 `minBitrate` 欄位。房主在套用對端 answer（P2P 與 WHIP）前，以 `withVideoBitrateFloor(sdp, { minBitrateBps, maxBitrateBps })`（`common/answer-tuning.ts`）在本機 answer 的 video codec `a=fmtp` 寫入 Chrome 支援的兩個值（單位 kbps）：
  - `x-google-min-bitrate` = `min(minBitrate, maxBitrate)`；
  - `x-google-start-bitrate` = `min(max(minBitrate × 1.25, minBitrate), maxBitrate)`。
  只改房主本機 `setRemoteDescription`，不送給任何人。下限依**套用 answer 當下** video track 的實際送出高度計算。
- **經 TURN 的例外（使用者 2026-12-09 決定）**：P2P 經 TURN 的收看者維持影像上限 8 Mbps（passthrough.md §9 `RELAY_MAX_BITRATE`），**經 TURN 時下限取 `min(解析度下限, 8 Mbps)`：4K 的 9 Mbps 經 TURN 為 8 Mbps，1080P 經 TURN 仍是 3 Mbps**（4K ≥ 9 Mbps 只適用直連；協調者 2026-12-09 決議的寫法）。路徑在直連與 TURN 之間改變、使寫入的下限改變時重新協商（見下一條），TURN → 直連時升回 9 Mbps。轉發模式不受此例外影響（照轉發的上限）。
- **等級上限低於保底時（T-154 方案 B）**：五個等級（含「原片」）的上限可能因原片位元率低而低於解析度保底，這時寫入的下限 = 上限（§1），與經 TURN 的處理相同。
- **直播中下限跟著改（P2P，審查 P2 修正）**：房主每次套用 answer 時記下寫入的下限。之後換畫質（`setQuality`）、換片或補回 video track，或某位收看者的路徑在直連與 TURN 之間改變，使寫入的下限值改變時（例如 1080P → 原片（4K 片源），3000 → 9000 kbps），就在**同一條連線、同一組 transceiver** 上重新協商一次，新的 answer 寫入新的下限。流程與 Safari 模式切換相同（§2「Safari 模式」）：新的 `negotiationId`、不 ICE restart、不換 track、房主不回報 `connecting`；還在等 answer 或 ICE 不通時先不協商，套用 answer 後或 ICE 連通時再判斷。只改上限（同一級距換等級）不重新協商，上限照舊由 `setParameters` 套用。
- **限制**：
  - 此為 Chrome／libwebrtc 專有參數，只在套用 answer 時生效。
  - **轉發模式（WHIP）不能重新協商**（§4），下限停在開播時的值，直播中換畫質只改 `maxBitrate`。由低解析度換到高解析度時下限偏低（例如 1080P → 4K 仍是 3 Mbps）；換到低解析度時舊下限不會撐住新上限（實測 libwebrtc 以 `maxBitrate` 為準）。這是已知限制，下次開播時套用。
  - 它設的是頻寬估計與編碼目標的下限，不是編碼器輸出：畫面好壓時硬體編碼器本來就送不滿目標，網路頻寬不足或硬體編碼器保守（如 Windows NVENC D3D12）時也無法保證。
- **實測結論**（數字見 [quality-measurements.md](quality-measurements.md)）：1080P 3 Mbps 下限從第 1 秒起做到（`targetBitrate`）；**4K 9 Mbps 下限開頭約 10 秒做不到**（起跳約 4.5 Mbps），之後可維持；直播中降畫質時以新的 `maxBitrate` 為準，舊下限不會撐住位元率。

## 3. 縮放與降級策略的 P2P 例外（使用者 2026-12-09 決定）

P2P 的第三層**不論解析度一律** `degradationPreference = 'maintain-resolution'`：第三層是第二層的退路，要照房間解析度送（T-152 起 P2P 傳輸層一律有轉碼傳輸掛勾）。ADR 0004 D3 的「實際送出高度 ≤ 1080 用 `maintain-framerate`」**只剩轉發模式適用**。審查建議維持 ADR 0004 的舊規則，使用者決定改為上述做法。

## 4. 實際上傳與上傳提示（審查 P2 修正）

- **實際上傳（畫質面板「實際上傳」，直播中）**：全房房主最近幾秒**實際交出去的位元組**換成 Mbps，不是媒體位元率：
  - 第二層：房主每次把一個訊框交給 `pt-data`（`RTCDataChannel.send`）就累加它的位元組數（含訊框標頭；`DataSender` 的 `onWire` → 環境的 `countSent` → `host/send-meter.ts` 的 `SendMeter.count`），每秒取樣全房累計值的差額，取最近 3 秒時間窗換成 Mbps。暫停、停在上水位或沒有要送的段時就是 0。
    - 計數在**交給 channel 的當下**記，不靠取樣時去讀各送出器：兩次取樣之間開啟、送出又關閉的 channel，以及一段送到一半就關閉的 channel，已交出的位元組都會算到；每個訊框只記一次，不會重複（第三輪複審）。
    - 有收看者連線、建立每秒取樣計時器的當下就建立基準（`SendMeter.start`），第一個 tick 就回報這 1 秒交出的位元組；不會因為第一位收看者在第一個 tick 前送完就停而一直顯示 0（第四輪複審）。
    - 沒有任何收看者連線時停止取樣並歸零（`SendMeter.reset`），顯示回到「開播後依畫面與等級自動決定」。
  - 第三層：各收看者（P2P）或單一上傳（轉發）`outbound-rtp` 最近一次取樣的位元率加總（`room/sender-stats.ts`）。沒在送時是 0。統計跟著連線生命週期：某位收看者的 RTP 連線失敗（傳輸回報 `peerState: failed`、隨後 removePeer）或離開房間時清掉他的那筆。
  - 兩者相加顯示。還沒有任何連線時顯示「開播後依畫面與等級自動決定」。
- **單路預估（開播前的總上傳提醒，§2「P2P 總頻寬保護」）**：只用房間設定與片源分析結果換算，不用量測值（`HostSession.uploadEstimate` → `perViewerUploadEstimate`）：
  - 第二層按房間等級的**等級上限**（§1 `levelBitrateCap`：`min(原片 × 百分比, 換算表在實際送出高度的值)`，原片位元率用選檔估計）預估。「原片」以片源高度換算超高畫質，並受原片平均位元率約束。轉發模式依即時轉播編碼目標預估。
  開播前所有收看者偏好同一層，所以全房預估 = 單路預估 × 收看人數。**只在開播前（尚未開播、等待收看者）顯示**，播放設定側欄與房間頁的提醒都一樣；**直播中**各路的層可能不同（混合第二、三層時每路成本不同），不再用人數相乘、不顯示預估，只看上面的「實際上傳」。

## 5. 尚未驗證（T-113）

以下只在 macOS 本機（VideoToolbox、兩分頁直連）量過，**還沒驗證**，列入 T-113 的實機測試範圍：

- Windows 房主的 NVENC（第二層 WebCodecs 與第三層即時編碼）：QP 與位元率對應、試轉倍速、`targetBitrate` 下限是否做得到。
- 真正經過 TURN 轉送（`relay` candidate）的第二層配速與 8 Mbps 閘門、第三層 TURN 下限 `min(解析度下限, 8 Mbps)`。
- 跨裝置（不同機器、不同網路）時第三層實際的 `targetBitrate` 與實際送出位元率，以及畫質面板「實際上傳」與網路實際流量是否一致。
- 寬音軌素材經 TURN 的第二層：TURN 分配呼叫目前不帶 `audioBps`（`host/engine-allocation.ts`、`budget/allocate.ts`），影像預估接近 8 Mbps 時音軌可能壓縮配速餘裕（第四輪複審建議，待測）。

## 6. 播放中只降不升

第二層的預估位元率在播放中更新時只會讓人降層，不會自動升回（passthrough-transcode.md §5「播放中只降不升」）。被降到第三層的收看者要等重選點：房主改房間畫質、改上傳頻寬設定、換片，或收看者重連／重新進房。房主想讓降層的人回到第二層，可以改變上傳頻寬設定（選同一個值不算變更）。
