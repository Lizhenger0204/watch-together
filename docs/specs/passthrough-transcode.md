# 原片直送：第二層轉碼與選層（passthrough.md §8）

> 從 [passthrough.md](passthrough.md) §8 搬出（單檔上限）。含 T-144、BUG-012、T-151、T-152；其他文件引用時照舊寫「passthrough.md §8」。第三層的位元率換算與下限見 [quality-levels.md](quality-levels.md)（streaming.md §2）。

## 1. 選層（BUG-012、T-152）

- **房間畫質**＝解析度、畫質等級、FPS 三個檔位（protocol.md `Quality`），加上房主本機的「原片直送」開關。
- **可送原片（第一層）的條件**：開關開啟，**且**畫質等級為「原片」，**且**解析度為「原片」或不低於片源，**且** FPS 為「原片」或不低於片源。任一條不成立就是「房間畫質低於原片」，先試全房第二層，第二層不可用才退第三層。
  - **使用者 2026-12-09 決定**：原片算最高一級畫質等級，「最低／標準／高／超高畫質」一律低於原片，**不和片源位元率比較**（推翻先前「片源位元率不高於等級換算位元率就直送原片」的做法）。
  - **片源 FPS**：MKV 用影格間隔數除以首尾呈現時間差。數字 FPS 檔位只有在可信數值或幀率上界不超過檔位時才允許直送，精度不足先試第二層。能確認為 23.976 FPS 的片源可用 24 FPS 直送。精度與比較方式見[拆檔規格](passthrough-demux.md#片源-fps-的精度)。
- **「原片直送」開關關閉時（T-152 路線一，使用者 2026-12-02 決定）**：絕不送原片，但 P2P 照樣開 `pt-ctl`、分析片源、走第二層（WebCodecs＋資料通道＋MSE），畫質照房間的解析度與畫質等級（等級「原片」以「超高畫質」轉）；片源不能拆檔、收看端不能用 MSE／H.264、第二層不可用或太慢、預算放不下時才退第三層。開關名稱、預設關閉、只能在沒有直播傳輸時切換的語意不變（T-150 未決）。
- **房間畫質一定遵守（BUG-012，取代 BUG-005）**：房間畫質低於原片時絕不送原片，試第二層最多等 15 秒。每次套用畫質時核對各 `pt-data` 正在服務的 config 與仍在收尾的小塊：送出的版本解析度、FPS 或畫質任一項高於房間畫質就是超規（原片依上一條判斷，開關關閉時原片一律超規；轉碼版本比畫質等級，開關關閉時房間的「原片」等級算「超高畫質」），立即停送、關閉舊頻道並改第三層（試轉中為 `transcode-pending`，其餘為 `room-quality`「舊片段超過房間畫質」）；合規的舊頻道在換片試轉中保留，送完已開始的小塊再接新 config。第三層照房間畫質送，兩端顯示原因。分析與試轉完成後重選；已關閉的資料頻道用新 `pt-data`，沿用同一 `pt-ctl`。
- **個別降到第二層**（可送原片時）：收看端解不了原片影像但支援 H.264、預算放不下原片但放得下轉碼（附錄 C §5），或下面「降一層」的情況。能力或預算不足仍照第一、二、三層順序降層。

## 2. 畫質等級與轉碼目標（T-151）

- **畫質等級對應的 QP**（shared `QUALITY_LEVEL_QP`，H.264，數字越小畫質越高）：最低 `low` 32、標準 `standard` 26、高 `high` 22、超高畫質 `ultra` 18。實際位元率由等級與畫面內容決定。
- **全房第二層**（§1 房間畫質低於原片或開關關閉）：輸出高度 = `min(房間解析度, 片源高度)`（「原片」解析度＝片源高度，不放大）；等級 = 房間等級（「原片」→「超高畫質」）；FPS 照房間（見 §3 降 FPS）。
- **降階目標**（可送原片、只有個別收看者降到第二層；此時房間等級一定是「原片」）：`min(1080, 片源高度)`、等級「高」，安全上限另壓在 8 Mbps 以內（附錄 H 的 `RELAY_MAX_BITRATE`，經 TURN 的人也能共用同一份），FPS 不降。
- **參考位元率**：等級在輸出高度下的第三層位元率（streaming.md §2 換算表），用在 `variable` 退路與預估位元率（§5）。

## 3. 轉碼管線（`transcode/slot-encoder.ts`、`transcode/codec-setup.ts`）

- **解碼**：WebCodecs 解碼（優先硬體；逾期仍未解碼跨過該段結尾時從入口重開一次，優先用支援的軟體設定，其次用不指定加速設定；仍受 15 秒試轉期限限制）→ `OffscreenCanvas` 縮放（兼 10-bit 轉 8-bit）。
- **編碼**：`VideoEncoder`（H.264 High，≤ 1080P 用 `avc1.64002a`、更大用 `avc1.640033`，`latencyMode: 'quality'`、`avc: { format: 'avc' }`、`framerate` 為房間 FPS）。依序用 `isConfigSupported` 問下列候選，只留支援的，用第一個；**途中出錯就換下一個從入口重開**：
  1. 硬體 `prefer-hardware`＋`bitrateMode: 'quantizer'`（不帶 `bitrate`，每格 `encode(frame, { keyFrame, avc: { quantizer: QP } })`）；
  2. 硬體＋`bitrateMode: 'variable'`，`bitrate = min(參考位元率, 安全上限)`（硬體不支援 QP 時的退路）；
  3. 軟體 `prefer-software`＋`quantizer`；
  4. 軟體＋`variable`。
  硬體優先於 QP：4K 軟體編碼通常過不了試轉速度門檻，所以硬體 `variable` 排在軟體 `quantizer` 前面。全部不接受時為 `transcode-encoder`。房主開關區的診斷字串帶加速方式、模式與目前 QP（例如 `enc=hardware quantizer(qp=26)`）。
- **降 FPS**：以片段表起點為零點，各段配額為起訖時間×房間 FPS 向下取整的差。配額為零的段向前借一格，保留每段首格，且任一段末的累計影格數不超過房間 FPS×累計時長。若無法分配首格，改第三層（`transcode-framerate`）。每段按配額均勻選用已解碼影格。
- **每個時段的第一格強制關鍵影格**，所以轉碼後的時段與原片片段表相同，音訊直接用原片的段；關鍵影格間距就是時段長度（≤ 2 秒，附錄 B §2）。時間戳沿用來源。要的時段不是下一個時，從它所在或之前的入口重新解碼。

## 4. 自動安全上限（T-151）

- **安全上限**（影像，shared `safeTranscodeVideoBps`）= `min(單人份上傳預算, 解析度封頂)`：
  - 單人份上傳預算 = `max(0.5 Mbps, ⌊上傳頻寬 × 0.7 × 0.8 ÷ 1.1⌋ − 原音軌平均位元率)`（passthrough.md §7 的房間預算、裝箱與預留係數）。預設上傳 100 Mbps 時約 51 Mbps。
  - 解析度封頂（避免超過收看者下載頻寬）：≤ 720P 12、≤ 900P 16、≤ 1080P 25、≤ 1440P 38、更高 50 Mbps。
- **`quantizer` 模式**：每轉完一段算該段影像位元率；最近 3 段平均超過上限 × 1.1 時 QP + 2（最高 45），之後最近 3 段平均低於上限 × 0.75 時 QP − 1，不低於等級的 QP。
- **`variable` 模式**：目標位元率本身就不超過上限。
- **單段 4 MiB（附錄 F §3）**：轉完一段封裝後超過 4 MiB 時，`quantizer` 把 QP + 4（`variable` 把目標 × 0.6）從入口重轉這段，最多 3 次；之後的段沿用調整後的值（`quantizer` 再由上面的規則慢慢調回）。仍超過就是 `transcode-error`（診斷 `segment-too-large`）。
- **房主改上傳頻寬**：只更新上限，不重新試轉、不開新 config；`quantizer` 從下一段起套用，`variable` 在下次重開編碼器時套用。

## 5. 預估位元率與實際位元率（T-151）

- **預估位元率**（預算分配、`PeerSource.bitrate`、`config.videoBitrate`）：QP 模式事先不知道位元率，試轉後取 `min(安全上限, max(參考位元率, 試轉實測))`，再加原音軌平均位元率。只用實測會被片頭黑畫面低估。經 TURN 的人只有這個值 ≤ 8 Mbps 才能走第二層（passthrough.md §9）。
- **播放中重新估計（審查 P1 修正，2026-12-09）**：試轉的值不能一直沿用（例如 720P 標準試轉得 4 Mbps，之後畫面變難壓、實際 9 Mbps，經 TURN 的人仍留在第二層、配速只有約 4.44 Mbps，緩衝會被吃光）。
  - 每轉完一段，以最近 5 段的實測影像位元率照同一公式重算 `min(安全上限, max(參考位元率, 實測))`；房主改上傳頻寬時也重算。
  - 每次都就地更新 `PeerSource.videoBitrate`／`bitrate`：不開新 config、不重新握手，已送出的 `config.videoBitrate` 不改。
  - **TURN 8 Mbps 是硬上限，每次更新都用新值重查**（第二輪複審：試轉 7.10 → 實測 8.15 Mbps 只差 14.8%，也要立即處理）：經 TURN 的第二層收看者若超過 8 Mbps，改第三層（`config.reason = 'relay'`）。還在準備 init（`path` 階段）的人一樣重查，等完 init、發 config 前也再核對路徑與預估，不會發出閘門已關的第二層 config。
  - **預算重新分配才用 15% 門檻去抖**：與上次分配時的值相差 ≥ 15%，或這批有人因 TURN 改層時，直連的人重新跑預算分配（passthrough.md §7），放不下的人照「第二層 → 第三層」降層。
  - **同一批更新先降層、再分配一次**：所有經 TURN 而超過上限的人都改層後才分配，不拿還沒降層的人的預留去判斷別人（第二輪複審：上傳 40 Mbps、兩位 TURN＋一位直連時，直連不能被誤降）。
  - 安全上限仍是單人份預算（§4）；多人共用同一份轉碼時，總量由預算分配把關。
- **實際上傳**：房主畫質面板顯示的是全房實際送出位元組（quality-levels.md §4），不是轉碼輸出的媒體位元率。
- 配速照舊用每段實際大小算局部位元率 `b_k`（附錄 C §4），不用預估值。
- 各等級的實測位元率與編碼器（M1）見 [quality-measurements.md](quality-measurements.md)。

## 6. 封裝、試轉與監控

- **封裝**（`transcode/transcode-store.ts`）：timescale 90 kHz、沒有 B 幀（DTS = PTS），時長取相鄰差、最後一格補到時段終點；`avcC` 與 codec 字串取自編碼器輸出的 `decoderConfig`。介面與原片的 `SegmentStore` 相同（`PeerStore`）。房主公布一段前先把影像轉好（預轉排在收看端實際的 `req` 之後，快取命中直接回傳、同一段只轉一次），所以公布的大小與雜湊就是之後送出的位元組。
- **試轉與監控**（`transcode/manager.ts`）：一種畫質只轉一份，**需要時才試轉**：全房第二層（§1）時一選片就試；否則等到有收看者要降到第二層才試，試轉期間這些人先等（最多 15 秒），不推到第三層。試轉先轉一段暖機（含編解碼器初始化，不計速度），再量 3 秒媒體，低於 1.2 倍速不啟用（等著的人改第三層）；**試轉通過後才開始**監控播放中速度（`TranscodeStore.startMonitor`，試轉期間的慢不能用 `transcode-slow` 蓋掉試轉自己的 `transcode-trial-slow`），最近 10 秒低於 1.1 倍速持續 10 秒（同一段的失敗嘗試與成功嘗試一併計時），第二層的人改第三層，並釋放編解碼器。
- **第二層不可用的原因**（`config.reason`；房主成員列表與收看端都顯示，房主開關區另顯示診斷字串供回報）：`transcode-decoder` 解碼器不支援片源設定、`transcode-decoder-no-output` 解碼器重試後仍未輸出畫面、`transcode-decoder-incomplete` 重試後仍只有部分畫面、`transcode-framerate` 片段表無法在目標 FPS 保留每段首格、`transcode-encoder` H.264 編碼器的候選都不接受（或沒有 `VideoEncoder`）、`transcode-error` 轉碼途中出錯（含單段超過 4 MiB）、`transcode-timeout` 試轉 15 秒未完成、`transcode-trial-slow` 試轉低於 1.2 倍速、`transcode-slow` 播放中變慢、`transcode-unavailable` 其他（如沒有 `OffscreenCanvas`）。
- **降一層**：收看端 `fail`（`mse`、`append`、`quota`）、第 3 次 `quota`、入口估計 > 10 秒、定位 10 秒逾時、全房等待的降層，都照「第一層 → 可用的第二層 → 第三層」；收看端送 `fail` 後等房主的新 `config`，5 秒沒有下文才自己回第三層。`fail { reason: 'position' }` 照附錄 F §2 直接第三層。
- **Quota 水位**：房主與收看端只在開始使用不同的 `config` 識別時重設 `LEAD_BYTES` 為 80 MiB，房主同時重設 quota 次數。同一 config 重新定位或重試原片時沿用既有水位與次數。
- **快取**（192 MiB）：滿了先清離最近被要的位置最遠、在 `[E − 30 秒, E + 24 秒]` 以外的段。
- **不可重現**：已公布的段被清出快取後若又被要，房主回 `nack` 並開新的 config（第二層的收看者重新握手），不再當成協定錯誤。編碼器輸出的 `decoderConfig`（SPS／PPS）改變時同樣開新 config，舊的 init 與段不再使用。
- `config.tier = 'transcode'`；`member:status.tier = 'transcode'`；房主成員列表顯示「轉碼」，收看端右上角顯示「轉碼」。
- **即時轉播解析度**（補充 streaming.md §2，使用者 2026-12-09 決定）：P2P 時第三層不論解析度都用 `maintain-resolution`，避免 1080P 降成 720P（T-152 起不論開關）；ADR 0004 的 ≤ 1080 `maintain-framerate` 只剩轉發模式適用（quality-levels.md §3）。
- **尚未實作**：Windows 硬體在高 QP 時改試軟體編碼（附錄 A §7 的建議）。
