# 第二層轉碼的開播前預處理（BUG-016 第三次）

> 補充 [passthrough-transcode.md](passthrough-transcode.md) §1、§3 與 [passthrough-transcode-decode.md](passthrough-transcode-decode.md)「超過 4K 的片源只用硬體解碼」。程式放 `apps/web/src/features/passthrough/preprocess/`。

## 為什麼要預處理

- 房主顯卡在片源尺寸下不能硬體解碼的 H.264（例：3080 在 Chrome 的 H.264 硬解上限 4096×4096，8K H.264 不行），第二層只剩軟體解碼。播放中軟體解碼會和房主 `<video>` 搶 CPU：實測 8K 播放掉到 0.874 倍（每 30 秒落後 3～4 秒）。使用者不接受播放中軟解，也不接受第三層畫質。
- **使用者 2026-12-14 決定**：這種片源在**開播前**先在網頁內轉成 4K H.264，存進 OPFS，第二層改從 4K 版本解碼（硬體）。開播前沒有 `<video>` 在播，CPU 全給解碼。
- 實測（GPT，Chrome 158、7800X3D、3080，90 秒 8K H.264 → 4K H.264，`bug016-test-results/preprocess/report.txt`）：軟體解碼 → 硬體編碼器內部縮放 → 逐 chunk 寫 OPFS，約 **3.37 倍速**，兩小時片約等 36 分鐘；分頁記憶體峰值約 2.8 GB；輸出 4K 經 `prefer-hardware` 解碼驗證通過。HEVC 輸出慢一倍、WebGL 先縮放慢 25%，都不採用。

## 1. 觸發條件

全部成立才預處理，否則照現行流程：

1. 房間為 P2P 模式（第二層只在 P2P 使用）。
2. 片源分析成功（`openSource` 回 `ok`）、影像為 H.264（`SourceModel.video.entry.codec` 為 `avc`）。
3. `VideoDecoder.isConfigSupported` 以片源的 codec 字串、`description`、`codedWidth`／`codedHeight`、`prefer-hardware` 探測**不支援**（實際問瀏覽器，不寫死 4096；能硬解 8K H.264 的顯卡不會觸發）。
4. 同一組設定改用 `prefer-software` 探測**支援**；不支援就照現行回報 `transcode-decoder`，不預處理。

HEVC、AV1 等其他格式，以及硬體能解的 H.264，一律不預處理。

## 2. 處理內容

- **解碼**：`VideoDecoder`、`prefer-software`，設定同上（帶 `colorSpace`，不被接受時退回不帶，比照 passthrough-transcode.md §3）。依解碼順序用 `SourceModel.video.readSlice` 逐塊讀原片樣本，從第一個樣本解到最後一個。
- **編碼**：`VideoEncoder`、**只用 `prefer-hardware`**（不退軟體編碼），`avc1.640033`（High 5.1）、`avc: { format: 'avc' }`、`latencyMode: 'quality'`、`bitrateMode: 'variable'`、`bitrate` = 片源影像位元率夾在 8～50 Mbps、`framerate` = 片源 FPS。輸出尺寸：等比例縮進 3840×2160、寬高取偶數（16:9 片源即 3840×2160）；縮放交給編碼器（解碼影格直接 `encode`，不經 canvas），色彩照 BUG-014 保留原色彩。
- **關鍵影格**：每個片段表（`SourceModel.plan`）影像段的第一格（依呈現時間）`encode(frame, { keyFrame: true })`；其他格不強制。
- **背壓**（照實測設定）：`decodeQueueSize` ≤ 8、`encodeQueueSize` ≤ 8（滿了等 `dequeue`），已解碼尚未送編碼的影格 ≤ 32。
- **寫入**：每個輸出 chunk 依序寫進 OPFS 檔（`navigator.storage.getDirectory()` 下的 `preprocess/` 目錄，檔名用隨機 ID），同時在記憶體記下每格的位移、大小、PTS、是否關鍵影格。寫入失敗（含 `QuotaExceededError`）視為處理失敗。
- 只處理影像；音訊照舊直接用原片的段。

## 3. 轉碼改讀 4K 版本

處理完成後，交給 `TranscodeManager.setSource` 的模型把 `video` 換成「預處理影像軌」，其餘（`timeline`、`plan`、`audio`、`bitrate`、FPS 欄位）沿用原片：

- `samples`：依呈現順序（無 B 幀，解碼順序即呈現順序），`pts` 與 `duration` 等於原片對應影格（同一 timescale）、`dts = pts`，`size`／`key` 取自編碼輸出。
- `entries`：關鍵影格的樣本索引。
- `entry`：取自編碼器輸出的 `decoderConfig`（codec 字串、`avcC`、3840×2160 等輸出尺寸），色彩缺的欄位由原片補齊；`mime` 依此產生。
- `readSlice`：從 OPFS 檔（`getFile()` 的 `Blob.slice`）依記下的位移讀。
- **一致性檢查**：完成時核對輸出格數等於原片影像樣本數，且片段表每個影像段 `[first, first + count)` 內的 PTS 集合與原片相同（原片有 B 幀時段內順序不同、集合必須相同）；任一不符即處理失敗。片段表的索引因此可直接沿用。
- **只有第二層**改讀 4K 版本；房主 `<video>` 播放、第三層擷取、原片直送與診斷中的片源資訊仍用原片。
- 第二層對 4K 版本照現行規則（硬體優先、4K 以下可退軟體等）。「原片」等級的輸出解析度為 4K 版本的尺寸（H.264 硬體編碼同樣上限 4096，8K 原尺寸本來就做不到）。片段預算的「片源影音位元率」仍用原片。

## 4. 房主操作與畫面

- 處理中房主看到「影片處理中 42%（約剩 12 分鐘）」與「取消，改用即時轉播」按鈕。剩餘時間以最近 10 秒的處理速度估算，開始 10 秒內只顯示百分比。
- **處理完成前不能開播**：房主 `<video>` 收到 `play` 時立即 `pause`，提示「影片處理完成後才能播放」。原因：處理中播放會和預處理搶 CPU（正是要避免的卡頓）。
- 處理中房間狀態比照片源分析中（`analyzing`）：收看者不被推到第三層、看到等待畫面。
- **取消**：停止處理、刪檔，這支片改第三層，原因 `transcode-preprocess-cancel`；換片後重新判斷。
- 換片、清除片源、切到轉發模式、離開房間：停止處理並刪檔。
- 處理完成：照現行選片流程試轉（試轉 15 秒期限從完成時起算）。

## 5. 儲存空間

- 開始前用 `navigator.storage.estimate()`：可用空間（`quota − usage`）< 原片影像位元組 × 1.2 就不處理，原因 `transcode-preprocess-quota`，改第三層。
- **不保留**：換片、清除、取消、離開房間時刪檔；`pagehide` 時盡力刪除；網頁啟動時刪掉 `preprocess/` 目錄裡所有殘留檔（上次分頁當掉留下的）。使用者之後要保留再另開任務。

## 6. 失敗與診斷

- 解碼器或編碼器設定不支援、途中回報錯誤、寫入失敗、一致性檢查不符：停止並刪檔，改第三層，原因 `transcode-preprocess`；不重試、不退軟體編碼。
- 新原因碼（`config.reason`，同 passthrough-transcode.md §6 的顯示方式；`reason-label.ts` 補中文）：`transcode-preprocess` 影片預處理失敗、`transcode-preprocess-quota` 瀏覽器儲存空間不足、`transcode-preprocess-cancel` 房主取消影片預處理。
- `ptLog` 記錄開始（原尺寸 → 輸出尺寸、可用空間）、每 10% 進度與速度、完成（耗時、倍速、檔案大小）或失敗原因。房主串流設定的診斷字串在第二層使用 4K 版本時加上 `pre=3840x2160`。

## 7. 測試

- 單元測試（假的 WebCodecs，比照 `slot-encoder.fixtures.ts`）：觸發條件四項各自成立／不成立；段首強制關鍵影格；背壓上限；一致性檢查（格數不符、段內 PTS 集合不符）；寫入失敗與 quota 不足；取消與換片會停止並刪檔；預處理影像軌的 `samples`／`entries`／`readSlice` 正確且片段表索引可直接沿用。
- 真 Chrome 實測（使用者或 GPT）：`D:\video\Yani Neko Ed-Animejanai.mp4` 選片 → 處理進度 → 完成後試轉通過、收看端為「轉碼」、房主播放 1.0 倍。
