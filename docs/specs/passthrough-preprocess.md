# 第二層轉碼的開播前預處理（BUG-016 第三次）

> 補充 [passthrough-transcode.md](passthrough-transcode.md) §1、§3 與 [passthrough-transcode-decode.md](passthrough-transcode-decode.md)「超過 4K 的片源只用硬體解碼」。程式放 `apps/web/src/features/passthrough/preprocess/`。

## 為什麼要預處理

- 房主顯卡在片源尺寸下不能硬體解碼的 H.264（例：3080 在 Chrome 的 H.264 硬解上限 4096×4096，8K H.264 不行），第二層只剩軟體解碼。播放中軟體解碼會和房主 `<video>` 搶 CPU：實測 8K 播放掉到 0.874 倍（每 30 秒落後 3～4 秒）。使用者不接受播放中軟解，也不接受第三層畫質。
- **使用者 2026-12-14 決定**：這種片源在**開播前**先在網頁內轉成 4K H.264，存進 OPFS，第二層改從 4K 版本解碼（硬體）。開播前沒有 `<video>` 在播，CPU 全給解碼。
- 實測（GPT，Chrome 158、7800X3D、3080，90 秒 8K H.264 → 4K H.264，`bug016-test-results/preprocess/report.txt`）：軟體解碼 → 硬體編碼器內部縮放 → 逐 chunk 寫 OPFS，約 **3.37 倍速**，兩小時片約等 36 分鐘；分頁記憶體峰值約 2.8 GB；輸出 4K 經 `prefer-hardware` 解碼驗證通過。HEVC 輸出慢一倍、WebGL 先縮放慢 25%，都不採用。

## 1. 觸發條件

全部成立才預處理，否則照現行流程：

1. 房間為 P2P 模式（第二層只在 P2P 使用）。
2. 片源分析成功（`openSource` 回 `ok`）、影像為 H.264（`SourceModel.video.entry.format` 為 `avc1`）。
3. `VideoDecoder.isConfigSupported` 以片源的 codec 字串、`description`、`codedWidth`／`codedHeight`、`prefer-hardware` 探測**不支援**（實際問瀏覽器，不寫死 4096；能硬解 8K H.264 的顯卡不會觸發）。
4. 同一組設定改用 `prefer-software` 探測**支援**；不支援就照現行回報 `transcode-decoder`，不預處理。

HEVC、AV1 等其他格式，以及硬體能解的 H.264，一律不預處理。

## 2. 處理內容

- **解碼**：`VideoDecoder`、`prefer-software`，設定同上（帶 `colorSpace`，不被接受時退回不帶，比照 passthrough-transcode.md §3）。依解碼順序用 `SourceModel.video.readSlice` 逐塊讀原片樣本，從第一個樣本解到最後一個。
- **編碼**：`VideoEncoder`、**只用 `prefer-hardware`**（不退軟體編碼），`avc1.640033`（High 5.1）、`avc: { format: 'avc' }`、`latencyMode: 'quality'`、`bitrateMode: 'variable'`、`bitrate` = 片源影像位元率夾在 8～50 Mbps、`framerate` = 片源 FPS。輸出尺寸：等比例縮進 3840×2160、寬高取偶數（16:9 片源即 3840×2160）；縮放交給編碼器（解碼影格直接 `encode`，不經 canvas），色彩照 BUG-014 保留原色彩。
- **關鍵影格**：每個時段 `[rows[k].start, rows[k+1].start)`（`SourceModel.plan.rows`，最後一段到影像終點）內呈現時間最早的那一格 `encode(frame, { keyFrame: true })`；其他格不強制。PTS 早於 `rows[0].start` 的影格不編碼。
- **無進展逾時**：解碼器與編碼器都沒有新輸出、也沒有新樣本可送，持續 10 秒即處理失敗（例：解碼器吃掉樣本卻不吐影格，`decodeQueueSize` 已降但待送影格不歸零）。背壓上限不放寬。
- **背壓**（照實測設定）：`decodeQueueSize` ≤ 8、`encodeQueueSize` ≤ 8（滿了等 `dequeue`），已解碼尚未送編碼的影格 ≤ 32。
- **寫入**：每個輸出 chunk 依序寫進 OPFS 檔（`navigator.storage.getDirectory()` 下的 `preprocess/` 目錄，檔名用隨機 ID），同時在記憶體記下每格的位移、大小、PTS、是否關鍵影格。寫入失敗（含 `QuotaExceededError`）視為處理失敗。
- 只處理影像；音訊照舊直接用原片的段。

## 3. 轉碼改讀 4K 版本

處理完成後，交給 `TranscodeManager.setSource` 的模型把 `video` 換成「預處理影像軌」，其餘（`timeline`、`plan`、`audio`、`bitrate`、FPS 欄位）沿用原片：

- `samples`：依呈現順序（無 B 幀，解碼順序即呈現順序），`pts` 與 `duration` 等於原片對應影格（同一 timescale）、`dts = pts`，`size`／`key` 取自編碼輸出。
- `entries`：關鍵影格的樣本索引。
- **片段表依時間重新對應**：`plan.rows` 與 `plan.audio` 沿用原片；`plan.video` 改成預處理影像軌自己的切片——第 k 段 = PTS 落在 `[rows[k].start, rows[k+1].start)`（最後一段到影像終點）的影格，依呈現順序連續，`first`／`count`／`bytes` 以預處理影像軌計算。原因：原片片段表依**解碼順序**切段，GOP 超過 2 秒或段超過 4 MiB 時會在 GOP 中間切，B 幀重排後同一段的解碼索引範圍與呈現時間範圍不一致，索引不能直接沿用。
- `entry`：取自編碼器輸出的 `decoderConfig`（codec 字串、`avcC`、3840×2160 等輸出尺寸），色彩缺的欄位由原片補齊；`mime` 依此產生。
- `readSlice`：從 OPFS 檔（`getFile()` 的 `Blob.slice`）依記下的位移讀。
- **一致性檢查**（邊處理邊查，任一不符立即處理失敗）：
  - 編碼輸出的 PTS 嚴格遞增（依呈現順序）；
  - 每個時段的第一格實際是關鍵影格（`chunk.type === 'key'`）；
  - 編碼器輸出的 `decoderConfig` 第一份之後若再出現，必須與第一份相同（codec、`avcC` 位元組、尺寸），不支援中途換設定；
  - 完成時每個時段的格數等於原片 PTS 落在同一時段的影像樣本數。
- **只有第二層**改讀 4K 版本；房主 `<video>` 播放、第三層擷取、原片直送與診斷中的片源資訊仍用原片。
- 第二層解碼 4K 版本時照 passthrough-transcode-decode.md 的現行規則，與其他 4K 以下片源相同（硬體優先，途中出錯才依序退軟體；「超過 4K 只用硬體」不適用，因為 4K 版本沒有超過 4K）。「原片」等級的輸出解析度為 4K 版本的尺寸（H.264 硬體編碼同樣上限 4096，8K 原尺寸本來就做不到）。片段預算（「片源影音位元率」與 `sourceSlotByteLimits` 依原始片段大小分配）仍用**原片**的模型與片段表。

## 4. 房主操作與畫面

- 處理中房主看到「影片處理中 42%（約剩 12 分鐘）」與「取消，改用即時轉播」按鈕。剩餘時間以最近 10 秒的處理速度估算，開始 10 秒內只顯示百分比。
- **處理完成前不能開播**：從選片後開始判斷觸發條件起（含探測中），到處理完成、取消或失敗為止，房主 `<video>` 收到 `play` 時立即 `pause`，提示「影片處理完成後才能播放」；「開始直播」按鈕停用，已有的開播意圖（例如換片前已在直播、重連後自動開播）也延到處理結束才執行。選片流程本身需要的靜音探測不受影響。原因：處理中播放會和預處理搶 CPU（正是要避免的卡頓）。
- 已連上的收看者在處理中收到 `config { tier: 'pending', reason: 'transcode-preprocess' }`（passthrough.md §5；`PASSTHROUGH_VERSION` 升為 3）。
- 處理中房間狀態比照片源分析中（`analyzing`）：收看者不被推到第三層、看到等待畫面（文字「房主正在處理影片」）。**已開播後換片**進入預處理時，既有收看者的舊握手、資料頻道與等待 `ready` 的逾時計時器一併停止或清除，連線保留並進入等待，處理結束後重新選層；不可因舊計時器到期而被推到第三層。
- **取消**：停止處理、刪檔，這支片改第三層，原因 `transcode-preprocess-cancel`；換片後重新判斷。取消優先：取消之後任何仍在等待的探測、開檔、寫入或編解碼回呼，不論成功或失敗，一律忽略，不改進度、不改原因碼。
- 換片、清除片源、切到轉發模式、離開房間：停止處理並刪檔。
- 處理完成：照現行選片流程試轉（試轉 15 秒期限從完成時起算）。

## 5. 儲存空間

- 開始前用 `navigator.storage.estimate()`：可用空間（`quota − usage`）< 原片影像位元組 × 1.2 就不處理，原因 `transcode-preprocess-quota`，改第三層。
- **不保留**：換片、清除、取消、離開房間時刪檔。使用者之後要保留再另開任務。
- **開檔失敗回收**：建立檔案後若開啟寫入失敗（例如 `createWritable` 拋 `QuotaExceededError`），刪掉這個半成品再回報失敗。
- **`pagehide`**：比照清除片源——停止處理，停止依賴 4K 版本的試轉與供片，盡力刪檔；之後同一頁面從 bfcache 恢復（`pageshow` 且 `persisted`）時，對目前選的片重新分析與判斷（需要就重新預處理）。事件監聽在選片前就掛好，探測或開檔途中發生也照樣生效。
- **跨分頁保護**：每個預處理檔在使用期間（處理中到刪檔前）以 Web Locks（`navigator.locks.request('preprocess:<檔名>', …)`）持有獨佔鎖。網頁啟動時清理 `preprocess/` 目錄，只刪鎖目前沒人持有的檔案（`ifAvailable: true` 取得得到才刪），不刪別的分頁正在用的檔。

## 6. 失敗與診斷

- 解碼器或編碼器設定不支援、途中回報錯誤、寫入失敗、一致性檢查不符：停止並刪檔，改第三層，原因 `transcode-preprocess`；不重試、不退軟體編碼。
- 新原因碼（`config.reason`，同 passthrough-transcode.md §6 的顯示方式；`reason-label.ts` 補中文）：`transcode-preprocess` 影片預處理失敗、`transcode-preprocess-quota` 瀏覽器儲存空間不足、`transcode-preprocess-cancel` 房主取消影片預處理。
- `ptLog` 記錄開始（原尺寸 → 輸出尺寸、可用空間）、每 10% 進度與速度、完成（耗時、倍速、檔案大小）或失敗原因。房主串流設定的診斷字串（照現行只在第二層不可用時顯示）在使用 4K 版本時加上 `pre=3840x2160`。另外，第二層正在使用 4K 版本時，房主「播放設定」常駐顯示一行「已預處理成 3840×2160（原片 7680×4320）」，讓房主不必看主控台就知道走了預處理。

## 7. 測試

- 單元測試（假的 WebCodecs，比照 `slot-encoder.fixtures.ts`）：觸發條件四項各自成立／不成立；段首強制關鍵影格；背壓上限；一致性檢查（PTS 非遞增、時段首格不是關鍵影格、`decoderConfig` 中途改變、時段格數不符）；無進展 10 秒逾時；寫入失敗、開檔後 `createWritable` 失敗會回收半成品、quota 不足；取消與換片會停止並刪檔，取消後遲到的探測／開檔失敗仍回報取消；`pagehide` 停止並刪檔、`pageshow` 恢復後重新判斷；啟動清理不刪被鎖住的檔；處理中與探測中「開始直播」停用、`play` 被擋；已開播換片時舊收看者不因舊 `ready` 計時器降到第三層；預處理影像軌的 `samples`／`entries`／`readSlice` 正確；**原片 GOP 超過 2 秒（片段表在 GOP 中間切）且有 B 幀**時，依時間重新對應的 `plan.video` 每段首格為關鍵影格、格數與原片同時段相同。等待一律用事件或假時鐘，不用真實時間 sleep（testing.md）。
- 真 Chrome 實測（使用者或 GPT）：`D:\video\Yani Neko Ed-Animejanai.mp4` 選片 → 處理進度 → 完成後試轉通過、收看端為「轉碼」、房主播放 1.0 倍。
