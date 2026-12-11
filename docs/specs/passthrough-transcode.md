# P2P 第二層轉碼與選層（passthrough.md §8）

> 第三層的位元率換算與下限見 [quality-levels.md](quality-levels.md)（streaming.md §2）。

## 1. 選層（T-150、BUG-012）

- P2P 一律先試 WebCodecs 轉碼、資料通道與 MSE。選片即分析並試轉，最多等 15 秒；片源分析失敗、收看端不支援 MSE／H.264、轉碼不可用或太慢、連線或預算不足時，改用 WebRTC 即時轉播，並顯示原因。
- 每次套用畫質時核對各 `pt-data` 正在服務與仍在收尾的版本。解析度、FPS、畫質等級或「原片」位元率上限不合規時立即停送、關閉舊頻道並改第三層（試轉中為 `transcode-pending`，其餘為 `room-quality`）。合規的舊頻道在試轉中可送完已開始的小塊。試轉完成後重新選層；已關閉的資料頻道用新 `pt-data`，沿用同一 `pt-ctl`。

## 2. 畫質等級與轉碼目標（T-150、T-151）

- H.264 QP（shared `QUALITY_LEVEL_QP`）：最低 32、標準 26、高 22、超高畫質 18。實際位元率由等級與畫面內容決定。這四級的輸出高度為房間目標與片源高度的較低值，FPS 依下節規則套用。
- 「原片」等級以片源解析度和影格時間轉碼，使用超高畫質 QP 作為起點。以片源所選軌道的壓縮樣本計算平均位元率，扣掉沿用音軌的 fMP4 封裝位元率，得到影像上限，並同時受安全上限約束。把全片的影像位元組預算依原始片段大小與時長分配給各時段。複雜片段可分到較多位元組，所有時段合計仍受片源平均位元率約束。每個輸出影像時段在公布前檢查封裝後大小，超過所分配的預算時提高 QP 或降低 VBR 目標後重轉，耗盡重試後以 `transcode-bitrate` 退回即時轉播。
- 參考位元率採畫質等級在輸出高度下的換算值，用於 `variable` 退路與預估位元率。

## 3. 轉碼管線（`transcode/slot-encoder.ts`、`transcode/codec-setup.ts`）

- **解碼與色彩保留（BUG-014）**：WebCodecs 解碼（優先硬體）→ **直接將解碼器輸出的 `VideoFrame` 交給 `VideoEncoder`**（由編碼器原生處理縮放與 10-bit 轉換，不經 2D `OffscreenCanvas`，避免被強制轉進 sRGB／`iec61966-2-1` 而破壞原片的色域、轉移曲線、矩陣與範圍）。依容器樣本的呈現時間戳計算每段預期格數。解出當段影格時立即選格並同步送進編碼器（段首漏格需對齊時段起點時以 `new VideoFrame(frame, { timestamp, duration })` 淺包覆覆寫時間戳，不經畫布且送出後立即關閉），隨即關閉解碼器的 `VideoFrame`，避免持有整段影格耗盡硬體解碼緩衝。略過段內倒退或重複的時間戳。下一段已輸出的畫面留待該段處理。末尾只送出一次 `flush` 取出仍在解碼器內的影格。
- **容器色彩資訊傳遞（BUG-014）**：
  - 拆檔讀取片源容器的色彩標示（MP4 `stsd` 內的 `colr` `nclx` box、MKV `VideoDecoderConfig.colorSpace`），設定 `VideoDecoder.configure` 時帶入 `colorSpace`（若該組態在目前平台不被接受，退回不帶 `colorSpace` 重探測，不影響既有相容性）。
  - 編碼器輸出 `decoderConfig.colorSpace` 時記錄其 CICP 色彩資訊；若編碼器未回報或欄位缺失（部分硬體編碼器如 Windows MediaFoundation 可能省略 VUI），則以來源解碼影格的 `VideoFrame.colorSpace` 與片源容器色彩資訊補齊。輸出色彩資訊改變時，視同 `decoderConfig` 變更並開新 config。
  - fMP4 `initSegment` 的 `avc1` sample entry 若有任一明確色彩欄位，附帶 ISO/IEC 14496-12 `colr`（`nclx`）box，提供容器層保底色彩標示。
- **解碼完成（BUG-013）**：當段收齊預期格數即可繼續。若已輸出時間戳到達當段終點或更晚的影格，或末尾排空完成，只要當段已有一格即可用收到的影格完成，並把短缺記入 `ptLog`。只要段內至少有一格且確定已完成，漏格比例不另設降層門檻。
- **解碼失敗（BUG-013）**：已輸出後段影格或排空完成而當段仍是 0 格，或餵入樣本後等待 2 秒仍無法確認完成，沿用重試。0 格為 `decoder-no-output`。有部分影格但等不到完成為 `decoder-incomplete`。從入口重開一次，優先用支援的軟體設定，其次用不指定加速設定。兩次皆失敗才退第三層，仍受 15 秒試轉期限限制。診斷字串附上片段表索引（從 0 開始）、收到／預期格數和片源播放時間（秒）。
- **編碼**：`VideoEncoder`（H.264 High，≤ 1080P 用 `avc1.64002a`、更大用 `avc1.640033`，`latencyMode: 'quality'`、`avc: { format: 'avc' }`、`framerate` 為房間 FPS）。依序用 `isConfigSupported` 問下列候選，只留支援的，用第一個；**途中出錯就換下一個從入口重開**：
  1. 硬體 `prefer-hardware`＋`bitrateMode: 'quantizer'`（不帶 `bitrate`，每格 `encode(frame, { keyFrame, avc: { quantizer: QP } })`）；
  2. 硬體＋`bitrateMode: 'variable'`，`bitrate = min(參考位元率, 安全上限)`（硬體不支援 QP 時的退路）；
  3. 軟體 `prefer-software`＋`quantizer`；
  4. 軟體＋`variable`。
  硬體優先於 QP：4K 軟體編碼通常過不了試轉速度門檻，所以硬體 `variable` 排在軟體 `quantizer` 前面。全部不接受時為 `transcode-encoder`。房主串流設定的診斷字串帶加速方式、模式與目前 QP（例如 `enc=hardware quantizer(qp=26)`）。
- **降 FPS**：以片段表起點為零點，各段配額為起訖時間×房間 FPS 向下取整的差。配額為零的段向前借一格，保留每段首格，且任一段末的累計影格數不超過房間 FPS×累計時長。若無法分配首格，改第三層（`transcode-framerate`）。每段依預期格數和配額均勻選格，漏格時仍保留首格、照相同規則就到手的畫面選格。
- **每個時段的第一格強制關鍵影格**，並置於時段起點。段首漏格時由第一張可用畫面覆蓋這段時間。段內漏格沿用前一格的畫面直到下一格或段尾。其餘影格沿用片源時間戳，封裝時會落在同一個 90 kHz 刻度或段尾的影格在編碼前略過。轉碼後的時段與原片片段表相同，音訊直接用原片的段。關鍵影格間距就是時段長度（≤ 2 秒，附錄 B §2）。要的時段不是下一個時，從它所在或之前的入口重新解碼。

## 4. 自動安全上限（T-151）

- **安全上限**（影像，shared `safeTranscodeVideoBps`）= `min(單人份上傳預算, 解析度封頂)`：
  - 單人份上傳預算 = `max(0.5 Mbps, ⌊上傳頻寬 × 0.7 × 0.8 ÷ 1.1⌋ − 原音軌平均位元率)`（passthrough.md §7 的房間預算、裝箱與預留係數）。預設上傳 100 Mbps 時約 51 Mbps。
  - 解析度封頂（避免超過收看者下載頻寬）：≤ 720P 12、≤ 900P 16、≤ 1080P 25、≤ 1440P 38、更高 50 Mbps。
- **`quantizer` 模式**：每轉完一段算該段影像位元率；最近 3 段平均超過上限 × 1.1 時 QP + 2（最高 45），之後最近 3 段平均低於上限 × 0.75 時 QP − 1，不低於等級的 QP。
- **`variable` 模式**：目標位元率本身就不超過上限。
- **單段 4 MiB（附錄 F §3）**：轉完一段封裝後超過 4 MiB 時，`quantizer` 把 QP + 4（`variable` 把目標 × 0.6）從入口重轉這段，最多 3 次；之後的段沿用調整後的值（`quantizer` 再由上面的規則慢慢調回）。仍超過就是 `transcode-error`（診斷 `segment-too-large`）。
- **房主改上傳頻寬**：只更新上限，不重新試轉、不開新 config；`quantizer` 從下一段起套用，`variable` 在下次重開編碼器時套用。

## 5. 預估位元率與實際位元率（T-151）

- **預估位元率**（預算分配、`PeerSource.bitrate`、`config.videoBitrate`）：QP 模式事先不知道位元率，試轉後取 `min(安全上限, max(參考位元率, 試轉實測))`，再加原音軌平均位元率。只用實測會被片頭黑畫面低估。「原片」的參考值受片源平均位元率限制，播放中以局部實測更新預估時只受上傳安全上限約束，讓預算分配與 TURN 閘門能反映尖峰。安全上限取**試轉完成當下**的值（試轉期間房主改了上傳頻寬，就用新上限，不用開始試轉時的舊值）。
- **TURN 閘門只看影像**：經 TURN 的人只有 `PeerSource.videoBitrate`（影像預估）≤ 8 Mbps 才能走第二層（passthrough.md §9、ADR 0007 附錄 H 的 `RELAY_VIDEO_BPS`）。影像＋音軌的合計（`PeerSource.bitrate`）只用在預算分配的預留，不拿來判斷 TURN 閘門。
- **播放中重新估計（審查 P1 修正，2026-12-09）**：試轉的值不能一直沿用（例如 720P 標準試轉得 4 Mbps，之後畫面變難壓、實際 9 Mbps，經 TURN 的人仍留在第二層、配速只有約 4.44 Mbps，緩衝會被吃光）。
  - 每轉完一段，以最近 5 段的實測影像位元率照同一公式重算 `min(安全上限, max(參考位元率, 實測))`；房主改上傳頻寬時也重算。
  - 每次都就地更新 `PeerSource.videoBitrate`／`bitrate`：不開新 config、不重新握手，已送出的 `config.videoBitrate` 不改。
  - **TURN 8 Mbps 是硬上限，每次更新都用新值重查**（第二輪複審：試轉 7.10 → 實測 8.15 Mbps 只差 14.8%，也要立即處理）：經 TURN 的第二層收看者若超過 8 Mbps，改第三層（`config.reason = 'relay'`）。還在準備 init（`path` 階段）的人一樣重查，等完 init、發 config 前也再核對路徑與預估，不會發出閘門已關的第二層 config。
  - **預算重新分配才用 15% 門檻去抖**：與**最後一次實際分配時用的預估**相差 ≥ 15%，或這批有人因 TURN 改層時，直連的人重新跑預算分配（passthrough.md §7），放不下的人照「第二層 → 第三層」降層。
    - 基準只在真的跑了分配時更新：試轉完成的第一次分配、15% 觸發的分配、因 TURN 改層觸發的分配、上傳頻寬變更或收看者進出觸發的分配都算。沒觸發分配的小幅變動**不改基準**，所以連續小幅上升（4.0 → 4.5 → 5.1 Mbps）累積到 ≥ 15% 時一定會重新分配（第三輪複審）。
    - 預估比基準**下降** ≥ 15% 時一樣重新分配，但只影響還在第二層的人（見下一條「只降不升」）。
  - **播放中只降不升（第四輪複審，協調者決定）**：預估更新只會把人往第三層降，不會把已在第三層的人升回第二層。因預算或 TURN 降到第三層的收看者，維持第三層直到下一個**重選點**才重新選層（passthrough.md §7「改設定／換片後重新選層」）：
    - 房主改房間畫質（解析度、FPS、等級）；
    - 房主改上傳頻寬設定（使用者主動恢復的方式）；
    - 換片；
    - 收看者重連或重新進房（新的 `pt-ctl`，從頭選層）。
    房主或收看者跳轉**不是**重選點（沿用 passthrough.md §7「同條件下運行中降層仍不自動升層」）。
  - **已知限制**：經 TURN 的收看者影像預估回落到 8 Mbps 以下，也不會自動升回第二層，直到重選點；因預算降層的人在預估回落後同理。理由：在門檻附近（例如 8.30 ↔ 7.00 Mbps 交替）自動升降會讓同一位收看者反覆在第二、三層之間切換，每次畫面中斷約 0.9 秒；做遲滯的自動升層又要在沒有第二層收看者時另找位元率樣本，邊界更多，所以不做。
  - **同一批更新先降層、再分配一次**：所有經 TURN 而超過上限的人都改層後才分配，不拿還沒降層的人的預留去判斷別人（第二輪複審：上傳 40 Mbps、兩位 TURN＋一位直連時，直連不能被誤降）。
  - 安全上限仍是單人份預算（§4）；多人共用同一份轉碼時，總量由預算分配把關。
- **實際上傳**：房主畫質面板顯示的是全房實際送出位元組（quality-levels.md §4），不是轉碼輸出的媒體位元率。
- 配速照舊用每段實際大小算局部位元率 `b_k`（附錄 C §4），不用預估值。
- 各等級的實測位元率與編碼器（M1）見 [quality-measurements.md](quality-measurements.md)。

## 6. 封裝、試轉與監控

- **封裝**（`transcode/transcode-store.ts`）：timescale 90 kHz、沒有 B 幀（DTS = PTS），時長取相鄰差、最後一格補到時段終點；`avcC`、codec 字串與色彩資訊（`colr` `nclx` box，有明確色彩欄位時寫入）取自編碼器輸出的 `decoderConfig`（缺失欄位由來源補齊）。實作 `PeerStore`，音訊沿用原音軌的 fMP4 封裝。房主公布一段前先把影像轉好（預轉排在收看端實際的 `req` 之後，快取命中直接回傳、同一段只轉一次），所以公布的大小與雜湊就是之後送出的位元組。
- **試轉與監控**（`transcode/manager.ts`）：一種畫質只轉一份，選片即試轉（§1）。等待試轉的收看者最多等 15 秒。試轉先轉一段暖機（含編解碼器初始化，不計速度），再量 3 秒媒體，低於 1.2 倍速不啟用（等著的人改第三層）；**試轉通過後才開始**監控播放中速度（`TranscodeStore.startMonitor`，試轉期間的慢不能用 `transcode-slow` 蓋掉試轉自己的 `transcode-trial-slow`），最近 10 秒低於 1.1 倍速持續 10 秒（同一段的失敗嘗試與成功嘗試一併計時），第二層的人改第三層，並釋放編解碼器。
- **第二層不可用的原因**（`config.reason`；房主成員列表與收看端都顯示，房主串流設定另顯示診斷字串供回報）：`transcode-decoder` 解碼器不支援片源設定、`transcode-decoder-no-output` 重試後仍未輸出當段畫面、`transcode-decoder-incomplete` 重試後仍只有部分畫面且等不到當段完成、`transcode-framerate` 片段表無法在目標 FPS 保留每段首格、`transcode-encoder` H.264 編碼器的候選都不接受（或沒有 `VideoEncoder`）、`transcode-bitrate` 重轉後仍超過「原片」位元率預算、`transcode-error` 轉碼途中出錯（含單段超過 4 MiB）、`transcode-timeout` 試轉 15 秒未完成、`transcode-trial-slow` 試轉低於 1.2 倍速、`transcode-slow` 播放中變慢、`transcode-unavailable` 其他初始化不可用錯誤。
- **降一層**：收看端 `fail`（`mse`、`append`、`quota`）、第 3 次 `quota`、入口估計 > 10 秒、定位 10 秒逾時、全房等待的降層，均改第三層；收看端送 `fail` 後等房主的新 `config`，5 秒沒有下文才自己回第三層。`fail { reason: 'position' }` 照附錄 F §2 直接第三層。
- **Quota 水位**：房主與收看端只在開始使用不同的 `config` 識別時重設 `LEAD_BYTES` 為 80 MiB，房主同時重設 quota 次數。同一 config 重新定位時沿用既有水位與次數。
- **快取**（192 MiB）：滿了先清離最近被要的位置最遠、在 `[E − 30 秒, E + 24 秒]` 以外的段。
- **不可重現**：已公布的段被清出快取後若又被要，房主回 `nack` 並開新的 config（第二層的收看者重新握手），不再當成協定錯誤。編碼器輸出的 `decoderConfig`（SPS／PPS）改變時同樣開新 config，舊的 init 與段不再使用。
- `config.tier = 'transcode'`；`member:status.tier = 'transcode'`；房主成員列表顯示「轉碼」，收看端右上角顯示「轉碼」。
- **即時轉播解析度**（補充 streaming.md §2，使用者 2026-12-09 決定）：P2P 時第三層不論解析度都用 `maintain-resolution`，避免 1080P 降成 720P；ADR 0004 的 ≤ 1080 `maintain-framerate` 只剩轉發模式適用（quality-levels.md §3）。
- **尚未實作**：Windows 硬體在高 QP 時改試軟體編碼（附錄 A §7 的建議）。
