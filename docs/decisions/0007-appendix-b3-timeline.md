# ADR 0007 附錄 B §3：輸出時間軸

> 從 [附錄 B](0007-appendix-b-spec-draft.md) 拆出（2026-12-13，BUG-015 放寬 edit list 時檔案超過大小上限）。其他文件寫「附錄 B §3」都指這份。

## 輸出時間軸

**定義**：輸出時間軸 = 房主 `<video>` 的呈現時間軸（套用 edit list 之後）。收看端 `currentTime` 與房主 `currentTime` 直接可比。

- **MP4／MOV**：從 `stts`／`ctts` 取每個 sample 的來源 DTS、CTS 與 duration。只支援下列 edit list，其他（多段、`media_rate ≠ 1`、中間空白段）該片源停用第一、二層：
  - 沒有 edit list：`偏移 M = 0`；
  - 一段 media edit（`media_time = M`、長度 `U`），前面可有一段起始空白（長 `E`）：`輸出 PTS = CTS − M + E`、`輸出 DTS = DTS − M + E`。**影像 edit 只接受「平移，加上片尾少量裁切」**：影像 edit 的起點必須等於第一個入口的 PTS（以 track timescale 精確比較；起點之前只能有該入口的前導畫面，而前導畫面的入口本來就不用）；edit 終點之後只允許裁掉**片尾**，且裁掉的長度 `max(PTS + duration) − edit 終點` **≤ 1 秒**；否則停用該片源的第一、二層（`edit-video-trims-frame`／`edit-video-trims-tail`）。片尾被裁的畫面照樣封裝送出（影像不設 `appendWindowEnd`，B 參照的 P 仍可解碼），影像有效區間終點取 edit 終點（見下方「影音共同有效區間」），收看端跟著房主的呈現時間走，不會播到 edit 之後。例如每格 40 ms、解碼順序 `I(0) → P(80) → B(40)`、edit 終點 80 ms：P 落在 edit 之後，屬片尾裁切，接受。（2026-12-13 使用者決定放寬，BUG-015：OBS 錄影在一組 B 幀中途停止，最後一格 P 的呈現結束超過以解碼長度寫成的 edit 終點，原本「不可裁掉任何畫面」會讓這類錄影全部退到第三層。）**段長的捨入誤差**：`segment_duration` 以 movie timescale 記錄（常見 1000，即毫秒），60 fps 等格長無法整除，muxer 寫入時會進位或捨去；邊界比較允許**小於 1 個 movie tick** 的誤差（音訊見下方「音訊 priming 與裁切」）。影像 SourceBuffer 的 `appendWindowEnd` 不設（`Infinity`）。音訊只可裁掉開頭的 priming 與結尾不足一個 audio frame 的部分（見下方「音訊 priming 與裁切」）；容許段長捨入誤差：edit 終點超出最後一個音訊 sample 的結束不到 1 個 movie tick 時，終點收回到 sample 結束；片尾裁切判定改為「< 1 個 audio frame ＋ 1 個 movie tick」。影音有效區間不一致（例如影像 30 秒、音訊 edit 在 28 秒結束）時停用第一、二層，規則見下方「影音共同有效區間」。
  - 影像與音訊各自依自己的 edit 計算。mediabunny 的 `packet.timestamp` 應等於輸出 PTS，T-141 以單元測試核對兩者，不一致時以本節為準。
- **MKV**：容器只有 PTS（區塊時間，支援 Xiph／Fixed-size／EBML Lacing 展開與任意 `TimestampScale`／`CodecDelay`），視為輸出 PTS。DTS 推導：依解碼順序第 i 個 sample 的 `DTS_i = 全軌 PTS 由小到大排序後的第 i 個值 − D`。重排深度上限 16；`D` = 使全軌所有 sample 都滿足 `DTS ≤ PTS` 的最小值（固定常數，避免前 5 個 GOP 片頭無 B 幀而正片出現 B 幀時誤判）。可接受條件（每個片段都檢查）：沒有重複 PTS（否則會出現零長度 sample）、`DTS_i ≤ PTS_i`、`DTS_i + duration_i = DTS_{i+1}`（誤差 ≤ 1 ms，含跨片段的最後一個與下一段第一個）、重排深度 ≤ 16。不符合就停用該片源的第一、二層。
- **封裝時間與位移**：`O = max(0, −全片最小輸出 DTS)`，取 timescale 的整數。**封裝時間 = 輸出時間 + O**，寫進 `tfdt`（解碼時間）；`trun` 的 composition offset = `PTS − DTS`（O 互相抵銷）。收看端每個 SourceBuffer 設 `timestampOffset = −O`；`appendWindowStart`／`appendWindowEnd` 一律以**輸出時間**表示（不含 O）。
- **影音共同有效區間** `[start, end)`：影像為第一個入口的輸出 PTS 到最後一個影像 sample 的呈現結束（MP4 有 edit 終點時取兩者較小值）；音訊為套用 edit（或無 edit 時全部 sample）後的有效範圍。**所有片源**（MP4 有沒有 edit、MKV）都檢查：兩軌頭尾各差 **≤ 1 秒**（2026-12-01 放寬，原為 1 個 audio frame；理由：24 fps 單影格 41.7 ms 已超過 48 kHz AAC 單幀 21.3 ms，且真實 MKV 常見數十至數百毫秒的 priming／片尾裁切差；1 秒涵蓋實務偏移又可擋下少軌或音訊過早中斷的片源），否則停用第一、二層（`interval-start-mismatch`／`interval-end-mismatch`）。共同起點 `start = max(影像起點, 音訊起點)`（無音軌時取影像起點），共同終點 `end = min(影像終點, 音訊終點)`，放在 `config`（§4）。
- **音訊 priming 與裁切**：音訊 SourceBuffer 的 `appendWindowStart = max(0, start)`、`appendWindowEnd = end`（裁掉頭尾超出共同區間與 AAC priming 的部分；`config` 仍以 `audioStart`／`audioEnd` 傳送裁切邊界）；跨過窗邊的 sample 由瀏覽器裁切（Chrome 支援部分裁切；平台實測無法保留時降層）。與房主 `<video>` 的行為一致。
- **入口**：H.264 只用 IDR（NAL 5，open GOP 的非 IDR I 幀不當入口）。**HEVC 接受所有 IRAP（NAL 16～21，含帶 RASL／RADL 前導畫面的 CRA、BLA、IDR）**（2026-12-01 macOS 真 Chrome 158／VideoToolbox MSE 實測驗證：三支含 3 張 RASL 前導畫面的 8-bit／10-bit HEVC MKV，維持影像 `appendWindowStart = 0`、保留前導畫面原樣封裝，從 CRA 入口起附加時 Chrome MSE／HEVC 解碼器直接濾掉不可解前導畫面，`buffered` 乾淨從入口 PTS 連續到終點、無掉格，同時保持連續跨 CRA 播放與片段雜湊確定性；Windows D3D11 與 Android 行為待 T-113 實機驗證，若平台附加或解碼失敗由收看端送 `fail` 降層）。片段表對入口段的起點 `b_i` 取入口 sample 本身的輸出 PTS（不取其前導畫面的較早 PTS），確保 `entryReady` 與 `buffered` 起點一致。片源在 10 秒內找不到可用入口就停用第一、二層。
- **不用 `appendWindowStart` 裁影像**：MSE 丟棄視窗外的畫面時會設「需要隨機進入點」，連後面有效的畫面也一起丟掉（2026-12-01 實測證實：對 CRA 設 `appendWindowStart = entryPts` 會把整個 GOP 丟掉、僅剩 1 格）。因此影像 SourceBuffer 的 `appendWindowStart` 一律為 0、`appendWindowEnd` 不設。
- **續接片段**：GOP 內的後續 sample，不必以關鍵影格開頭。音訊片段約 1 秒，每個都可當入口。
- **驗收**：單元測試與真 Chrome 實測涵蓋 VFR＋B 幀、open GOP HEVC（CRA 中途加入與跳轉）、AAC priming、音訊晚 50 ms／短 50 ms／超過 1 秒三種區間差、edit list MP4 與片尾跳轉。
