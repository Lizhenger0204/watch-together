# 原片直送：拆檔（passthrough.md §3）

> 從 [passthrough.md](passthrough.md) §3 原文搬出（檔案大小上限），內容未改；引用照舊寫「passthrough.md §3」。

- **MP4／MOV**：自己讀 `moov` 的樣本表（`timeline/mp4-reader.ts`），只解析影像（`vide`）與音訊（`soun`）軌，略過字幕／章節／timecode 等非影音軌，且單條異常音軌不影響其他音軌或無聲播放；樣本資料以 `Blob.slice` 依位置讀取；fragmented MP4 片源不支援（停用第一、二層）。
- **MKV**：用 mediabunny（1.65.2，MPL-2.0）只讀檔頭與軌道設定（不走訪 Cluster、不保留 Cluster 記憶體），搭配單次串流 EBML Cluster 掃描器（`timeline/mkv-reader.ts`）跳過影音 payload 建立每樣本的檔案位移與長度表，支援 `SimpleBlock`／`BlockGroup`、Xiph／Fixed-size／EBML Lacing、任意 `TimestampScale`、`CodecDelay` 與 Header Stripping（`ContentCompAlgo = 3`）；樣本以 `Blob.slice` 隨機讀取，長片與數十 GB 大檔也不常駐整檔記憶體。DTS 依附錄 B §3 以整軌最小固定重排延遲推導。
- **入口判定（不預讀全片 payload）**：片源分析階段直接採用容器標記的關鍵樣本旗標（MP4 `stss`、MKV `SimpleBlock` key flag／無 `ReferenceBlock` 的 `BlockGroup`），不再逐格讀取全片影格資料檢查 NAL，避免長電影分析耗時過久。若容器標記有誤導致某段無法解碼，於實際轉碼（試轉或播放）解碼報錯時再顯示不支援轉碼並退回第三層。
- **位元率估算**：`SourceModel.bitrate` 以實際選用的影像＋音訊樣本總位元組數除以共同有效區間秒數計算，不被 MKV 未選用的多音軌、字幕或附件灌水。
- **影音共同有效區間與入口**：兩軌頭尾差距容忍度為 **1 秒**（附錄 B §3，由音訊 `appendWindow` 裁齊共同區間 `[max(vStart, aStart), min(vEnd, aEnd)]`），超過 1 秒停用第一、二層並顯示原因。HEVC 接受所有 IRAP（NAL 16～21，含帶 RASL 前導畫面的 CRA），入口段時段邊界 `b_i` 取入口 sample 本身的 PTS（影像 `appendWindowStart` 維持 0，由 Chrome MSE／HEVC 解碼器直接略過不可解前導畫面）。
- 驗證不過（edit list 不支援、DTS 不連續、開頭 10 秒內沒有入口、影音頭尾差超過 1 秒、單一 sample 封裝後 > 4 MiB 等）就停用該片源的第一、二層，原因字串見各模組的 `reason`。

## 片源 FPS 的精度

- MP4 用樣本數除以影格時長總和，時長以軌道 tick 計。
- MKV 有奈秒精度的 `DefaultDuration` 時，按呈現順序比對至少三個獨立時間戳（含中間影格），檢查各點相對宣告週期的偏差全距。容許一個容器 tick、轉成樣本 tick 的誤差，以及欄位逐格奈秒取整的誤差。Lacing 推算出的時間戳不當作證據，仍計入影格間隔數。偏差相符後仍須以首尾獨立時間戳計算下述幀率上界。只有上界不超過宣告幀率的 1.001 倍時，才採用該時長的倒數。此時若整數 FPS 的週期與欄位相差至多一奈秒，採該整數 FPS。證據精度不足以確認宣告值時，採用上界。
- MKV 的幀率上界用首尾獨立時間戳間的影格間隔數除以時間差下界。時間差下界為首尾時間差扣除容器量化及樣本 tick 的誤差。時間差無法提供上界時視為未知。
