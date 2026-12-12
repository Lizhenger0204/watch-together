# 規範：串流（選片、編碼、P2P、轉發）

## 1. 影片來源（房主端，`features/source/`）

### 支援格式

使用者約定片源統一為 **H.264 或 H.265（HEVC）影像 + AAC 音訊**。

| 容器 | 支援度 | 處理 |
| --- | --- | --- |
| mp4 / m4v / mov | 正式支援 | 直接播放 |
| mkv | Chrome / Edge 非正式支援，多數 H.264/HEVC + AAC 可播 | 允許選擇，但以下方檢查為準；失敗時提示改用 mp4 |
| 其他 | 不支援 | 檔案選擇器不列出 |

- HEVC 是否能原生播放取決於作業系統、瀏覽器、可用的 HEVC 解碼器與檔案格式，必須以房主電腦的實際試播確認；不可只依平台名稱或 `canPlayType()` 宣告支援。房主仍限桌面 Chrome / Edge，並須能以 `captureStream()` 擷取影音。
- 能力依據：[Chromium 影音支援說明](https://new.chromium.org/audio-video/) 列出 HEVC 的硬體支援條件；[Microsoft Edge 播放排查](https://learn.microsoft.com/en-us/troubleshoot/microsoft-edge/development/video-playback-issues) 說明 Windows Edge 的 HEVC 延伸模組及解碼器路徑限制。這不保證所有 HEVC profile、位元深度與容器都能播放。
- 檔案選擇器 `accept`：`video/mp4,video/quicktime,.mp4,.m4v,.mov,.mkv`。

### 開播前檢查（全部通過才允許開播）

1. 用 `URL.createObjectURL(file)` 載入到 `<video>`，等 `loadedmetadata`，逾時 10 秒視為失敗。
2. `videoWidth > 0 && videoHeight > 0`，否則提示「影像無法解碼（可能是 HEVC 不支援或容器不支援）」。
3. 試播 1 秒（靜音），確認 `captureStream()` 取得 1 條 video track，且至少 1 條 audio track；沒有音軌時提示「音訊無法解碼」，讓房主選擇是否繼續。
4. 檢查結束後回到 0 秒、暫停，取消靜音。

### 本地播放與擷取

- 房主端用**自訂控制列**操作本地 `<video>`（播放、暫停、拖進度、音量）。收看者看到的是擷取後的畫面，不需要額外同步。
- 控制列是房主與收看端共用的圖示元件（`components/player/PlayerControls`，T-125）。每組控制都是選填，依角色決定要顯示哪些：

  | 控制 | 房主 | 收看者 |
  | --- | --- | --- |
  | 播放／暫停、進度條與時間 | ✓ | — |
  | 音量（靜音鍵＋滑桿） | ✓ | ✓ |
  | 畫質（按鈕顯示目前畫質，點開面板調整，§2） | ✓ | — |
  | 彈幕（開關與密度：少／中／多，從右往左飄過播放器容器） | ✓ | ✓ |
  | 聊天室入口（展開／收起聊天側欄） | — | ✓ |
  | 劇院模式（桌面寬度才有：側欄移到影片下方，影片滿寬） | ✓ | — |
  | 全螢幕（對象是播放器容器，控制列與彈幕層一起進全螢幕） | ✓ | ✓ |

  純圖示按鈕都要有 `aria-label` 與 `title`（DESIGN.md §5）。畫質、劇院模式只由房間頁的房主視圖傳入，收看端元件不接受這兩組控制。音量拖到 0 後取消靜音，回到最後的非零音量。
- 彈幕同一軌道依實際文字寬度、目前播放器寬度與滑行速度排程，前後兩則不重疊。**例外**：彈幕已經在畫面上之後播放器才改變寬度（例如退出全螢幕），動畫依進度移動，在途的兩則可能短暫靠近或重疊，這是可接受的取捨。
- AGENTS.md 的「`captureStream()` 只呼叫一次」以**同一次選檔**為單位。T-106 擷取一次，所有連線共用這份片源。換檔時 T-106 釋放舊 track，為新檔案擷取新的 `MediaStream`。Chrome 實測兩次擷取的物件不同，舊的 video track 已是 `ended`。
- 房主端音量：T-106 在 Chrome 158（macOS）實測，`video.volume = 0` 與 `video.muted = true` 都**不影響**擷取出去的音訊（AnalyserNode RMS 幾乎相同），因此房主本地音量直接調 `video.volume`。Windows Edge 列入 T-113 驗收。
- **影片播完時 Chrome 會把擷取的 track 從 stream 移除**，重播時會加入新 track。換檔、`addtrack` 或 `removetrack` 都由 `useLocalSource(onStreamChange)` 通知房間層，後者以 `host.replaceTrack(kind, track | null)` 更新現有傳輸。需要重建傳輸時，再從 T-106 讀取當下的 stream（§9）。
- 房主關閉或重新整理分頁 = 停止直播。分頁在背景時要能繼續推流（實測項目）。

### 送出前把 10-bit 畫面轉成 8-bit（BUG-004）

**原因**：Chrome 158（macOS M1）實測，HEVC Main 10 的畫面經 `captureStream()` 直接交給 `RTCRtpSender` 編碼時，房主分頁會崩潰（錯誤代碼 5）。H.264 或 VP8、有沒有設 `scaleResolutionDownBy`、160×90 或 4K、mp4 或 mkv 都一樣會崩潰。只播放，或只擷取不送出，都不會崩潰。8-bit 片源不受影響。WebRTC 的 H.264／VP8 編碼器本來就只輸出 8-bit，提早轉換不會降低收看端的畫質。

**判斷要不要轉換**：開播前檢查第 3 步的試播期間，T-106 從擷取的 video track 的 **clone** 用 `MediaStreamTrackProcessor` 讀第一張 `VideoFrame`，記下 `format`，再停止這個 clone。

| `VideoFrame.format` | 處理 |
| --- | --- |
| 8-bit 格式：`I420`、`I420A`、`I422`、`I422A`、`I444`、`I444A`、`NV12`、`RGBA`、`RGBX`、`BGRA`、`BGRX` | 直接送出擷取的 track，跟現行相同 |
| 其他，包括 `null`（GPU 不透明畫面；macOS 的 Main 10 就是這種）、`I420P10`、`P010` 等 | 經過轉換再送出 |

格式不明時一律轉換。實測 macOS 的 8-bit HEVC／H.264 是 `NV12`，Main 10 是 `null`。Windows 的結果在 T-113 補測。

**轉換流程**（只在要轉換時建立，每次選檔只建一次）：

1. 擷取的 video track → `MediaStreamTrackProcessor` → 在 `OffscreenCanvas` 上 `drawImage` → `new VideoFrame(canvas, { timestamp })` → `MediaStreamTrackGenerator({ kind: 'video' })`。來源畫面處理完立刻 `close()`。
2. 畫布尺寸：**與原片相同**（`videoWidth`×`videoHeight`，寬高都取偶數），轉換不縮放。縮放一律由傳輸層依 track 高度算 §2 的 `scaleResolutionDownBy`，所以 `2160P`／`原片` 對 10-bit 片源同樣有效，也不會重複縮放（T-137，ADR 0004 D7）。`SourceInfo.height` 仍是原片高度，畫質面板照舊顯示「片源」高度。
3. 送出的 stream 由 T-106 自己組成：generator 的 video track，加上擷取到的 audio track。
4. **播完與重播**：每條擷取的 video track 各自做一次 pipe，最後一段寫進 generator 的 `pipeTo` 要同時設 `preventClose: true` 與 `preventAbort: true`，並帶該次專用的 `AbortSignal`。這樣擷取 track 被移除、該次 pipe 結束時，generator 不會關閉，送出的 video track 物件不變。
   - **不可重疊 pipe**：前一次 pipe 的 promise 還沒 settle（resolve 或 reject）時，writable 仍被鎖住，這時再呼叫 `pipeTo` 會丟出 `TypeError: Cannot pipe to a locked stream`。實測 `<video>` 觸發 `ended` 的當下，舊 pipe 仍鎖著；`removetrack` 觸發時已解鎖。重播加入新的擷取 track 時，T-106 先等舊 pipe settle，再為新 track 建 processor，接回同一個 generator。
   - **提早拆除舊 pipe**：例如新 track 已加入、舊 pipe 還沒結束，就 abort 該次 pipe 的 signal，等它 settle 後再接新的。一定要有 `preventAbort: true`。只設 `preventClose` 時，abort 會一路傳到 generator，使它變成 `ended`，之後無法再接。
   - audio track 的新增與移除，由 T-106 同步到送出的 stream。實測原擷取 stream 的音軌增刪會各觸發一次事件，但由程式呼叫 `addTrack`／`removeTrack` 不會觸發事件，所以 T-106 同步後要自己呼叫 `onStreamChange`，房間層照舊 `replaceTrack`。
5. **換檔或卸載**：abort 進行中的 pipe，停止 generator track 與所有擷取的 track。
6. 瀏覽器沒有 `MediaStreamTrackProcessor`／`MediaStreamTrackGenerator`，又需要轉換時，回 `CAPTURE_UNSUPPORTED`。房主本來就限桌面 Chrome／Edge，兩者都有這兩個 API。

**試播與診斷**：

- 要轉換的片源，**generator 輸出第 1 張畫面**是試播通過的條件之一。在這之前不可進入 `ready`／`warning`，也不可把 stream 交給房間層，否則以 `CAPTURE_FAILED` 失敗（沿用試播的 10 秒逾時）。原因是 generator 寫入第一張畫面前，`getSettings()` 沒有 `height`，傳輸層無法計算縮放；之後尺寸補齊時 track 物件不變，房間層的 `applyTracks()` 也不會重新套用。
- `SourceDiagnostic` 增加 `frameFormat`：`VideoFrame.format` 的值；格式為 `null` 時記成 `"opaque"`；沒讀到畫面時為 `null`。另增加 `converted: boolean`。兩者都顯示在失敗時的「播放診斷」。
- 成功（`ready`）與無音軌警告（`warning`）時，也要在擷取資訊旁顯示 `converted`：有轉換時提示「10-bit 片源，送出前轉為 8-bit」，並附上 `frameFormat`。

**已知限制**：

- 經 canvas 轉換會走一次 YUV → RGB → YUV，大片漸層可能有輕微色階斷層；實測 BT.709 10-bit HEVC 經轉換再走第三層 WebRTC，在 Chrome Compositor 上與房主畫面誤差 `maxΔ ≤ 2`（BUG-014）。
- HDR（PQ／HLG）片會由 Chrome 轉成 SDR，顏色與 HDR 螢幕上的原片不同。
- 房主本機的 `<video>` 仍播放原片，不受轉換影響。

**效能**：在 M1、macOS、Chrome 158 上，以 4K 片源送 1080p、約 30 fps，`maxBitrate` 上限 8 Mbps，實際送出約 6.3～6.9 Mbps，1 位收看者，loopback 接收端也在同一個 Chrome 裡，量測結果如下：

- 轉換本身的同步處理時間：每張畫面平均 0.2～0.3 ms，p95 0.4 ms。
- Chrome 總 CPU（單核 100% 計），兩位審查者共 6 組：

  | 情境 | 範圍 |
  | --- | --- |
  | 直接送 | 41.7～57.2% |
  | 轉換後送 | 49.3～62.3% |

  轉換路徑大約多出 0～15 個百分點，也就是一個核心的 15% 以內。樣本少、波動大，只適用於這個量測條件。

- 4K 畫布（T-137 審查，同一台 M1、Chrome 158，HEVC Main 10 3840×2160 30 fps，畫布 3840×2160，H.264 `maintain-resolution` 30 Mbps）：房主分頁沒有崩潰，收看端 40 秒內維持 3840×2160 @ 29～30；轉換每張畫面平均 0.2 ms、p95 0.3 ms。同片以 1920×1080 畫布送 1080P 時也是平均 0.2 ms。

Windows、多位收看者、實際送滿 8 Mbps、分頁在背景時的表現列入 T-113。

**驗收**：

- E2E（`channel: 'chrome'`）用 `hevc-main10-aac.mp4` 以 P2P 開播，斷言房主分頁沒有崩潰、收看端影格持續前進、診斷為 `converted: true`。這個案例在修正前必須失敗。
- 同一個案例接著播完再重播：送出的 video track 物件不變，收看端影格在重播後繼續前進。
- 缺 HEVC 解碼能力時，照 BUG-003 的規則明示 skip，並遵守 `HEVC_REQUIRED=1`。
- 8-bit 片源沿用既有案例，並斷言 `converted: false`。
- 單元測試涵蓋格式判斷與畫布尺寸計算（純函式）。

### HEVC 標頭矛盾偵測與零複製自動修正（T-138，ADR 0006）

**問題**：部分壓制或轉檔工具（如 `animejanai` + `hevc_nvenc`）產生的 8-bit HEVC 影片，其容器設定（MP4 `hvcC`／MKV `CodecPrivate`）與 VPS／SPS 的 `profile_tier_level` 誤標為 **Main 10**（`general_profile_idc = 2`），但實際位元深度是 **8-bit**（`bit_depth_luma_minus8 = 0`、`bit_depth_chroma_minus8 = 0`）。Windows D3D11 硬體解碼器會拒絕此矛盾組態（`PIPELINE_ERROR_DECODE: GetVideoDecoderConfigCount failed (0x80070057)`）；macOS VideoToolbox 較寬鬆可直接播，且首幀 `VideoFrame.format` 為 `NV12`。

**與 BUG-004 互不誤判**：不可只依 `general_profile_idc === 2` 判斷是否為 10-bit。真正的 Main 10 片源（`bit_depth = 10`）走既有 BUG-004 流程；標頭矛盾片（`profile_idc = 2` 且實際 8-bit）不得被當成真 10-bit 送去轉 8-bit。

**檔頭偵測（選檔時以 `File.slice()` 只讀檔頭，不載入整支檔案）**：

1. **支援容器**：
   - MP4／M4V／MOV：走訪頂層 box（支援 64-bit box size 與檔尾 `moov`），讀 `moov/trak/mdia/minf/stbl/stsd` → `hvc1`／`hev1` → `hvcC`。
   - MKV：解析 EBML `Tracks`（支援 `SeekHead` 指向檔尾的 `Tracks`），找 `CodecID === "V_MPEGH/ISO/HEVC"` 的 `CodecPrivate`，並排除帶有 `ContentEncodings` 壓縮或加密的軌道。
2. **嚴格安全邊界（全部符合才認定為可修補的標頭矛盾 `mismatchMain10On8Bit`）**：
   - `HEVCDecoderConfigurationRecord` 的 `general_profile_space === 0`、`general_profile_idc === 2`、`bitDepthLumaMinus8 === 0`、`bitDepthChromaMinus8 === 0`、`chromaFormat === 1`（4:2:0）。
   - 解析 `hvcC`／`CodecPrivate` 內**全部** SPS（NAL type 33，經 EBSP→RBSP 去除防偽零位元組 `0x00 0x00 0x03`；若容器設定缺少 SPS 則再讀第一個關鍵幀的 in-band SPS），確認全部 SPS 皆為 `general_profile_space === 0`、`general_profile_idc === 2`、`chroma_format_idc === 1`、`bit_depth_luma_minus8 === 0`、`bit_depth_chroma_minus8 === 0`，且無 sub-layer 宣告 Main 10 profile。
3. **關鍵幀抽查**：檢查第一個關鍵幀開頭（有索引時一併抽查第二個／中段關鍵幀）是否含 in-band VPS（32）／SPS（33）。

**試播、零複製自動修正與降級診斷**：

1. **試播前不擋下**：照既有流程先以原檔進行開播前試播（macOS 等可播平台直接進入 `ready`／`warning`，`converted: false`）。
2. **失敗時自動零複製修補重試（不重新編碼、不複製整檔）**：
   - 當原生試播失敗（`VIDEO_UNDECODABLE` 或 `PLAYBACK_FAILED`）且偵測為 `mismatchMain10On8Bit` 時，自動嘗試零複製修補：
     - 將 `hvcC`／`CodecPrivate` 標頭與其中的 VPS／SPS 的 `general_profile_idc` 由 `2` 改為 `1`（Main）、`general_profile_compatibility_flags` 開啟 Main 相容位（`b1 | 0x40`，常見 `0x20000000 → 0x60000000`）。
     - 每個改寫後的 VPS／SPS NALU 均須經 **EBSP → RBSP → 改寫 → RBSP → EBSP** 並執行嚴格往返斷言（只改變目標 profile／相容旗標位元組、無非法 `00 00 00/01/02/03`）。
     - 若改寫後長度不變，直接以 `new Blob([file.slice(0, start), patched, file.slice(end)])` 原地零複製拼接：
       - **MP4 `hvc1`**：依 ISO/IEC 14496-15 參數集僅存於 `hvcC`，抽查無異常 in-band 時原地修補 `hvcC`；若為 **`hev1`** 或檢出 in-band 參數集，則須為非分段 MP4 且依 `stsz`/`stsc`/`stco`/`co64` 完整走訪並等長修補全部樣本（總樣本數超過安全上限或分段 MP4 則降級）。
       - **MKV ≤ 4 MB**：無論抽查是否命中，一律完整走訪全部 Cluster（含 RFC 8794 §6.2 未知長度 Cluster 終止）與所有視訊 block，對每份參數集套用相同安全條件並驗證原 EBML `CRC-32` 後同步重算受影響的 `CRC-32`。
       - **MKV > 4 MB**：因 Matroska 無 `hvc1`/`hev1` 區隔且多 GB 全檔掃描耗時過長（ADR 0006 §4 實測 34 GB 需 75 秒、15 部實片皆為 0 in-band），採多點關鍵幀抽查（首個 Cluster 與 25%/50%/75%/末段 Cues）：若抽查檢出 in-band VPS／SPS 或 lacing 則保守降級；若抽查全數乾淨，則執行僅修補標頭（`CodecPrivate` 與驗證後重算之 `TrackEntry`/`Tracks` `CRC-32`）的盡力零複製修補。
     - 若 MP4 `hvcC` 改寫後長度變動：僅支援非分段且無須掃描樣本的 `hvc1` MP4，保留各箱原始 8/16-byte 標頭長度重建 `moov`（僅替換選中 `hvcC` 並逐筆更新 `stco`／`co64` offset）再與原檔 `mdat` 零複製拼接；分段 MP4（含 `mvex`/`moof`/`sidx`/`mfra`）一律拒絕變長重建並降級。
     - 若遇到無法安全原地修補的情況（如分段 MP4 變長、無完整樣本表或樣本數過多的 `hev1` MP4、大於 4 MB 且檢出 in-band 的 MKV、MKV 改寫變長或原 `CRC-32` 已損毀／無法安全更新、任一後段 VPS／SPS 違反嚴格安全條件、EPB 往返斷言失敗），拒絕硬改並記錄拒改原因，直接降級至下方診斷。
   - 產生修補後的 `Blob` 後，先釋放原試播的 Object URL 並清理舊擷取 stream（沿用既有 `retireCapturedStream()` 與試播／10-bit 轉換流程，不另寫一份），再以修補後的 Object URL 重試一次開播前檢查。換檔或卸載時撤銷所有已建立的 Object URL。
   - 重試通過時進入 `ready`／`warning`，附加 `headerFixed: true`，於介面擷取資訊旁標註「已自動修正 HEVC 標頭（Main 10 → Main，8-bit）」，且仍由首幀 `VideoFrame.format` 決定 `converted`（8-bit 為 `false`）。
3. **無法修補或重試仍失敗（`HEVC_PROFILE_MISMATCH`）**：
   - `SourceCheckCode` 新增 `"HEVC_PROFILE_MISMATCH"`；`SourceDiagnostic` 新增 `hevcProfile`（含宣告的 profile、實際位元深度、是否為標頭矛盾、自動修正狀態與拒改原因）。
   - 介面明確提示「這支影片的 HEVC 標頭有誤（標成 Main 10／10-bit，實際畫面是 8-bit），瀏覽器硬體解碼器拒絕這種矛盾設定」，不得只顯示「影像無法解碼」。
   - 提供一鍵複製的 FFmpeg 轉檔指令（NVIDIA GPU `hevc_nvenc` 與 CPU `libx265`，音訊 `-c:a copy`），並於 `docs/guides/deploy.md` 同步記錄。

## 2. 編碼與畫質（`features/transport/common/`）

### 畫質（三條分段滑桿，T-126、T-151）

房主點控制列的「畫質」按鈕（文字顯示目前解析度，例如 `1080P`），在彈出面板用三條分段滑桿調整，放開即套用：

| 滑桿 | 檔位 | 說明 |
| --- | --- | --- |
| 解析度 | `720P`／`900P`／`1080P`／`1440P`／`2160P`／`原片` | 目標高度。**不超過片源**：高於片源高度的數字檔位停用；房間設定比片源高時以片源高度送出（不放大）。`原片` **永遠可選**，不縮放 |
| 畫質等級 | `最低`／`標準`／`高`／`超高畫質`／`原片` | `low`／`standard`／`high`／`ultra`／`source`。不再指定 Mbps：第二層轉碼依畫質等級決定每格 QP（`32`／`26`／`22`／`18`），實際位元率由畫質等級與畫面內容決定，**以等級上限＝原片影音位元率的 30%／45%／60%／80%（與解析度換算表取較小值，T-154，quality-levels.md §1）為目標，做不到時盡力而為（passthrough-transcode.md §2）**。P2P 先試第二層轉碼。「原片」等級依片源解析度與 FPS 採最高畫質轉碼，位元率盡量不超過片源（T-150；T-154 起同樣盡力而為，passthrough-transcode.md §2）。第三層依解析度、畫質等級與原片百分比換算位元率 |
| FPS | `24`／`30`／`60`／`原片` | `maxFramerate`；`原片` 不設上限，沿用片源幀率 |

- 預設 `1080P`、`標準`（`standard`）、`30`（`DEFAULT_QUALITY`）。高畫質由房主自己選（ADR 0004、T-151）。
- 房間只記住**檔位**（protocol.md 的 `Quality`）。實際編碼參數由房主端 `resolveQuality(quality, sourceBitrate, sourceHeight?)` 算出 `EncodingTarget { targetHeight | null, maxBitrate, minBitrate, maxFramerate | null }` 再交給第三層傳輸層。`targetHeight: null` 代表「原片」解析度（不縮放）；**不可**在房間層先換成片源高度，否則換片時傳輸層會拿新 track 的高度配舊的目標高度（§9）。
- **第三層保底位元率換算、下限與上傳顯示（T-151）**：見 [quality-levels.md](quality-levels.md)（從本節搬出）。重點：
  - 依實際送出高度級距與畫質等級換算第三層 `maxBitrate`（T-154 起再套原片百分比上限，與保底衝突時百分比優先、下限壓到上限，使用者 2026-12-12 決定，quality-levels.md §1）；保底下限 720P ≥ 1、900P ≥ 2、1080P ≥ 3、2K ≥ 6、4K ≥ 9 Mbps，以本機 answer SDP 的 `x-google-min-bitrate` 實作。
  - **經 TURN 的例外**：經 TURN 的收看者維持 8 Mbps 上限，經 TURN 時下限取 `min(解析度下限, 8 Mbps)`：4K 的 9 Mbps 經 TURN 為 8 Mbps，1080P 經 TURN 仍是 3 Mbps（4K ≥ 9 Mbps 只適用直連）；直連↔TURN 改變時重新協商。
  - P2P 直播中下限改變時在同一條連線重新協商；轉發（WHIP）不能重新協商，下限停在開播時的值（已知限制）。
  - 畫質面板「實際上傳」是全房實際送出位元組（第二層 `pt-data` 3 秒時間窗＋第三層 `outbound-rtp` 加總）；開播前的總上傳提醒用單路預估 × 人數。
- 調整時房主送 `room:update { quality }`，收到 `room:updated` 後對現有傳輸 `setQuality(encodingTarget)`（`setParameters`，不重建連線）。開播、停播、切換傳送方式或斷線同步中暫時停用畫質面板。
- **連續調整以「最後的選擇」為準**（`host-session-quality.ts`）：每次放開滑桿都與「最後的選擇」比較（不是與廣播來的舊值比較）後送出；面板保留最後的選擇，直到依序收到相符的畫質廣播，且最後一筆請求已獲伺服器接受。鎖房或換邀請碼等無關廣播不影響尚未確認的選擇。最後一筆請求被拒絕或逾時時，面板顯示房間目前的畫質，並回報錯誤。重新驗證、斷線或等待畫質廣播逾 10 秒也會清除尚未確認的選擇。
- **滑桿位置就是房間設定的檔位，不因片源而被夾住。** 房間設定不因片源而被改寫：片源 1000P、設定 1080P 時，解析度滑桿停在 1080P、右上角顯示實際送出的「1000P（片源）」，可選檔位只有 720P／900P，往左拉到 900P 就是一次可提交的變更；高於片源的檔位淡化且拉過去會被夾回。片源只有 720P 以上、900P 以下時只有 720P 可選，一樣能從 1080P 設定直接選到 720P。
- 解析度 `原片`：滑桿右上角與控制列按鈕顯示實際送出的片源高度，格式 `原片（1608P）`；片源未知時只顯示 `原片`。寬銀幕 4K 片（3840×1608）的 `2160P` 是停用的，要送全解析度就選 `原片`。
- 畫質等級 `原片`：原片位元率已知時滑桿右上角可附上估計值，格式 `原片（約 23.4 Mbps）`；其餘四級顯示「最低／標準／高／超高畫質」，原片位元率已知時附上百分比與**影音合計的目標值**（T-154，quality-levels.md §1 `levelBitrateCap`，不扣音軌，依目前解析度檔位的實際送出高度），格式 `標準（原片 45%・約 4.5 Mbps）`。不寫「上限」：片源壓縮效率太高時第二層可能做不到（passthrough-transcode.md §2「盡力而為」）。P2P 時面板另顯示一行說明：「原片」為「原片等級依片源的解析度與 FPS 轉碼，位元率盡量不超過片源。」，其他等級為「轉碼以原片位元率的 {百分比} 為目標（並受解析度上限約束）。」
- 收看者不顯示畫質控制。
- **縮放與降級策略**（`videoEncodingPolicy(sourceHeight, targetHeight)`，ADR 0004 D3）：
  - `scaleResolutionDownBy = max(1, 片源高度 / 目標高度)`；`targetHeight` 為 null（原片）或片源高度未知時為 1。4K 片源選 1080P 以下時一定要縮放，否則會以 4K 編碼。
  - **實際送出高度**（`sentVideoHeight`）= `min(片源高度, 目標高度)`，原片時為片源高度。**> 1080 時 `degradationPreference = 'maintain-resolution'`**（頻寬或 CPU 不夠時掉幀，不降解析度，收看端從第一格起就是所選解析度），≤ 1080 維持 `'maintain-framerate'`。換片、補回 video track 或 `setQuality` 時都依當下的片源高度重算。**例外（使用者 2026-12-09 決定）**：P2P 傳輸層有轉碼傳輸掛勾時（T-152 起 P2P 一律有）不論高度都用 `'maintain-resolution'`，第三層是第二層的退路，要照房間解析度送；本條的 ≤ 1080 `maintain-framerate` 只剩轉發模式適用。審查建議維持舊規則，使用者決定改（quality-levels.md §3）。
  - 實測：`maintain-framerate` 下選 4K，Chrome 的頻寬估計約 30 秒才爬到 30 Mbps，這段期間只送 1440P；頻寬不足時會一直停在 1440P，和面板顯示不一致（ADR 0004 實測 2）。
- `videoTrack.contentHint = 'motion'`。
- Codec 偏好：**H.264 優先**（收看端 Android 硬體解碼最普遍），其次 VP8。用 `RTCRtpTransceiver.setCodecPreferences` 設定。高畫質也不改用 VP9／AV1（Chrome 為軟體編碼，CPU 是硬體 H.264 的 3～5 倍）或 H.265（收看端不一定能解）。
  - **第三層色彩表現與瀏覽器原生限制（BUG-014）**：第三層將 8-bit 擷取軌直接交由瀏覽器 `RTCRtpSender` 編碼，JavaScript 無法控制 WebRTC 編碼器輸出的 VUI、色彩矩陣或範圍轉換。macOS Chrome 真實 Compositor 截圖實測：BT.709（H.264／HEVC、limited／full、4K→1080P 縮放）走預設 H.264 硬體路徑誤差 `maxΔ ≤ 6`（軟體 `42e0xx` `maxΔ ≤ 1`）；但非 BT.709 片源與部分編碼器存在原生限制——H.264 硬體編碼 BT.601（`smpte170m`）色偏達 `maxΔ ≈ 25–30`（Safari 模式軟體編碼為 `0–2`）、BT.2020 誤差約 `11–15`、VP8 中灰偏移約 `11`；Windows MediaFoundation／NVENC 亦可能因驅動與 VUI 省略導致色彩範圍或轉移曲線偏差。因此色彩還原以第二層轉碼（passthrough-transcode.md §3）為主，第三層僅作保底。
  - **H.264 profile 排序（T-139）**：在 H.264 內進一步固定排序為 `packetization-mode=1` 優先——**Baseline `4200xx`（`packetization-mode=1`）→ Constrained Baseline `42e0xx`（`packetization-mode=1`）→ 其餘 `packetization-mode=1` 或未指定 fmtp 的 H.264 → 其餘 H.264（例如 `packetization-mode=0`）→ VP8 → 其餘 video codec（保留相對順序）**。原因是 macOS Chrome 的硬體編碼器 `VideoToolbox` 只宣告 `42001f`／`4d001f`／`6400xx`，`42e01f` 會退回軟體 `OpenH264`；搭配 §3 的 P2P SDP 相容映射，確保 Chrome 與 Safari 收看者都走同一條硬體編碼路徑、1080P 下位元率與畫質一致，且單人 4K（含 Safari）能維持硬體編碼 4K30（多位收看者 4K 時表現與雙 Chrome 同受硬體編碼上限約束，見 ADR 0004 §3）。

### 高畫質提示（實際送出高度 > 1080，房主端）

只提示，不強制、不自動改檔位（ADR 0004 D5）。

1. **靜態提示**（畫質面板，實際送出高度 > 1080 時顯示）：「高畫質需要房主電腦有硬體編碼。P2P 每位收看者各編碼一次，建議改用『轉發』。」P2P 模式且在線收看者 ≥ 2 人時以警告樣式顯示。
2. **畫質提示**：實際送出高度 > 1440（`HIGH_RESOLUTION_HINT_ABOVE_HEIGHT`）且畫質等級為 `low`（最低）時，面板提示「4K 建議使用「標準」以上畫質」。
3. **編碼跟不上**（直播中、依 §8 房主統計）：任一 video sender **連續 10 秒**符合下列任一條件，就在畫質按鈕旁與面板內提示「房主電腦編碼跟不上，建議調低解析度或改用轉發」：
   - `qualityLimitationReason === 'cpu'`；
   - 送出 FPS 低於目標的 70%。目標 = `min(maxFramerate, 片源 FPS)`，片源 FPS 取 `track.getSettings().frameRate`；只量得到其中一個就用那一個（原片 FPS 的 `maxFramerate` 為 null），兩者都量不到就不判斷這條。片源只有 24 FPS、設定 60 時目標是 24，不可拿 60 比較而誤報。
   條件連續 10 秒不成立、停播或換畫質時清除提示。只看 video；P2P 有多位收看者時任一人符合即算。
- 不能用 `getStats()` 的 `encoderImplementation` 或 `mediaCapabilities.encodingInfo()` 判斷是否為硬體編碼：前者只在頁面有鏡頭／麥克風權限時才提供，後者在 M1 硬體 H.264 上仍回 `powerEfficient: false`（ADR 0004 實測 1）。
- 音訊：Opus，`maxBitrate` 128 kbps，關閉 `echoCancellation` / `noiseSuppression` / `autoGainControl`（這些是給麥克風用的）。

### 頻寬估計：音訊不參與 transport-cc（T-139）

房主在**本機**套用對端 answer（P2P 每一份 answer，含 ICE restart 與重新協商；轉發的 WHIP answer）前，先以 `withoutAudioTransportCc(sdp)`（`common/answer-tuning.ts`）拿掉 audio m-section 的 `a=rtcp-fb:* transport-cc` 與 transport-wide-cc 標頭擴充。只改房主自己 `setRemoteDescription` 的字串，不送給任何人；video 段、收看端與伺服器都不變。

- **原因**（ADR 0005）：影音同在一條 BUNDLE 連線、音訊也帶 transport-cc 時，Chrome 158 的頻寬估計約每 5 秒下降 15～25%（沒有遺失、沒有 NACK）。App 實測 1080P／15 Mbps 約 30 秒才到上限，之後又掉回 10～11 Mbps；4K／25 Mbps 約 45 秒才到。拿掉後估計單調爬升：15 Mbps 約 21 秒、25 Mbps 約 31 秒達標並維持。
- 音訊仍以 Opus、上限 128 kbps 送出，只是不計入 transport-cc 的頻寬估計。
- T-139 時未採用 `x-google-start-bitrate`（App 實際設定下估計本來就從約 5.5 Mbps 起跳，加了沒有差別）。T-151 起為了第三層保底下限，與 `x-google-min-bitrate` 一起寫入（見上方「第三層下限實作」）；實測主要效果是開頭幾秒不再從接近 0 起跳。

### Safari 模式（房主本機開關，T-139）

畫質面板內的開關，名稱就叫「Safari 模式」，附一行說明「改用軟體編碼，部分畫面細節較多但較吃 CPU；4K 會明顯掉幀」。預設關閉，只有房主看得到，**只在房主本機生效**：不送 `room:update`、不進 `protocol.md`／`packages/shared`，重新整理頁面後回到關閉。

- **開啟時**：房主對**所有收看者**（P2P 每一條連線、轉發的單一上傳）都改用目前 Safari 收看端那條編碼路徑——H.264 Constrained Baseline `42e0xx`。實作是 `preferredVideoCodecs(codecs, { safariMode: true })`：只把 `42e0xx`（`packetization-mode=1`）與 `4200xx`（`packetization-mode=1`）的先後對調，其餘排序不變。Constrained Baseline 排第一時 §3 的 `4200LL→42e0LL` 映射自然不會發生。
- **關閉時**：回到 §2 的預設排序（Baseline `4200xx` 優先 → macOS Chrome 走硬體 `VideoToolbox`）。
- **各平台的實際編碼器**：
  - macOS Chrome：`42e01f` 由軟體 `OpenH264` 編碼，`42001f` 由硬體 `VideoToolbox` 編碼（T-139 實測，ADR 0005）。
  - Windows Chrome／Edge：Chromium 的硬體編碼器（MediaFoundation，GPU 驅動提供 NVENC／QuickSync／AMF）同樣以 `4200xx` 宣告 H.264 Baseline，`42e0xx` 由內建 `OpenH264` 處理，預期與 macOS 相同（開啟＝軟體編碼）。**本機無法實測，列入 T-113**；若 Windows 上 `42e0xx` 也是硬體編碼，開關只換 profile，不會改變畫質與 CPU。
- **差在哪、代價**（M1 實測，ADR 0005）：位元率由片源決定，兩條路徑在同一畫質設定下送出的位元率幾乎相同（實拍片都吃滿 8／15 Mbps；動畫兩者都只用到約 6.3／9 Mbps）。差別在同樣位元率下 OpenH264 的 QP 較低（好壓的畫面約低 2～5），細節略多；難壓的實拍片兩者相同。代價是 CPU：1080P 單人約多 10～30 個百分點，兩位收看者約 1.6～2 倍；4K 單人只剩約 10 fps（`cpu` 受限）。選 1440P 以上時沿用上方「編碼跟不上」提示（§2 第 3 點），不另做提示。
- **切換對現有連線立即生效，不重建 `captureStream()`、不換 track、不打斷播放**：
  - **P2P**：房主在同一條 `RTCPeerConnection`、同一組 transceiver 上重新 `setCodecPreferences` 後送新的 offer（新的 `negotiationId`，**不** ICE restart），沿用 §3 的協商代次、answer 15 秒期限與 ICE 規則；逾時一樣以 `PEER_FAILED` 結束該成員。還在等 answer 的成員，套用 answer 後若模式已變，再協商一次；切回原值則不必再協商。**ICE 不通時不另外協商**：§3 的 5 秒斷線期限跟著同一條 PC 走（不綁協商代次），到期就照常 ICE restart，restart 的 offer 本來就依當下模式排 codec；ICE 自己恢復時才補協商。重新協商期間斷線期限到期、還在等 answer 時，先不蓋掉該 offer，套用 answer 後立刻 ICE restart。重新協商不計入 ICE restart 次數，房主不回報 `connecting`。收看端在**已連通**的同一條連線收到新 offer 時不回報 `connecting`，新 answer 送出前 ICE 仍連通（含 `connected`↔`completed`）就維持 `playing`；真正斷線時照常回報 `connecting`。
  - **轉發**：WHIP 不能重新協商（§4）。房主以 `RTCRtpEncodingParameters.codec`（`setParameters`）在 SFU 已協商的 video codec 間切換，選法同樣是 `preferredVideoCodecs(已協商, { safariMode })` 的第一個（`selectNegotiatedVideoCodec`）。只在切換過後才指定 `codec`，預設路徑不碰它。每次切換都比對「這次要的 codec」與 `setParameters` 後讀回的 codec。SFU 的 answer 沒有協商 `42e0xx`、瀏覽器拒絕或不支援 `codec` 參數（讀不回來或讀回的不是這次要的）時，以 `TRACK_ERROR`「轉發連線無法立即切換 Safari 模式，下次開播時套用」回報，設定保留到下一次 WHIP 發布。每次切換配發遞增序號，還沒完成又被新的切換取代時（包括「開→關→開」回到同一個值），舊的那次不回報，由最新的那次判斷。只有確實寫入（讀得回 `codec`）才算指定過 codec；開啟被拒絕後再關閉，原本的協商結果仍有效，不再寫入也不回報。WHIP 回應前切換的，套用 answer 後再選。
  - 停播、切模式、房主重新連線而重建傳輸時，新的傳輸以建立當下的設定為準（`HostTransportOptions.safariMode`）。
- 切換時清除「編碼跟不上」的累計時間（換了編碼器）。

### P2P 總頻寬保護

- 一般 3 位收看者，上限 7 位。
- **開播前**（尚未開播或等待收看者）：預估總上傳量 = 單路預估（`perViewerUploadEstimate`，見 quality-levels.md §4）× 收看人數；超過 60 Mbps 時提示房主調低畫質或改用「轉發」模式，但不強制。
- **直播中**：各路的層可能不同，每路成本不同，不再用人數相乘、側欄與房間頁都不顯示預估；畫質面板顯示全房「實際上傳」（quality-levels.md §4）。
- 轉發模式只上傳一路、只編碼一次，與人數無關。Cloudflare Realtime 文件沒有寫單一 track 的位元率或解析度上限；計費只算 Cloudflare 送出的流量（4K 25 Mbps 約每位收看者每小時 11 GB）。見 ADR 0004 實測 4。

### 實作位置

- 編碼參數、codec 偏好：`features/transport/common/encoding.ts`（`applyVideoEncoding`、`applyAudioEncoding`、`applyCodecPreferences`、`preferredVideoCodecs`／`preferredAudioCodecs`、`selectNegotiatedVideoCodec`、`browserCodecCapabilities`／`browserReceiverCodecCapabilities`）與 `features/transport/common/h264-sdp.ts`（`mapH264BaselineOffer`、`restoreH264BaselineAnswer`）、`features/transport/common/answer-tuning.ts`（`withoutAudioTransportCc`、`withVideoBitrateFloor`）。縮放與降級策略的純函式在 shared 的 `videoEncodingPolicy`／`sentVideoHeight`，p2p／relay 都經由 `applyVideoEncoding` 套用。
- 總頻寬預估：`features/transport/common/stats.ts`（`estimateTotalUploadBitrate`、`shouldWarnTotalUpload`）；單路預估 `features/room/room-state.ts`（`perViewerUploadEstimate`、`uploadHint`）。實際上傳：`features/passthrough/host/send-meter.ts`（第一、二層）、`features/room/sender-stats.ts`（第三層）。
- 畫質檔位、預設值與解析：`packages/shared/src/quality.ts`（`DEFAULT_QUALITY`、`QUALITY_LEVEL_QP`、`resolveQuality`、`minBitrateForHeight`、`bitrateForLevel`、`transcodeQualityLevel`、`estimateSourceBitrate`、`videoEncodingPolicy`、`sentVideoHeight`、`MAINTAIN_RESOLUTION_ABOVE_HEIGHT`、`HIGH_RESOLUTION_HINT_ABOVE_HEIGHT`）；檔位常數與 schema 在 `schemas/common.ts`（`RESOLUTION_STEPS`、`QUALITY_LEVELS`、`TRANSCODE_QUALITY_LEVELS`、`FRAMERATE_STEPS`、`qualitySchema`）。

## 3. P2P 模式（`features/transport/p2p/`）

### 拓撲

房主與每位收看者各一條 `RTCPeerConnection`（mesh）。收看者之間不連線。

### 建立流程（房主主動發起）

1. 房主的 `start()` 裝好 `onPeerRequest`、`onSignal` 並記住目前各 kind 的 track（可為 null）與畫質即 resolve。此時即使房內沒有收看者，也可以宣布開播。
2. 開播時，伺服器對每位在線收看者送 `peer:request { memberId }` 給房主。直播中有收看者驗證成功時，伺服器也會為這位成員送出請求。
3. 房主收到請求後，先登記該成員這次的 `negotiationId` 再建連。**首次 offer 前，video、audio 各保留一個 sendonly transceiver**。每個 kind 用 `addTransceiver(track ?? kind, { direction: 'sendonly' })` 建立。缺軌時 `sender.track` 為 null，之後以同一個 sender 的 `replaceTrack` 補上。例如無聲片換有聲片時，沿用原本協商好的 audio transceiver。
4. 房主在兩個 transceiver 設定 codec 偏好，套用最新 tracks、畫質與縮放（§2），再 `createOffer()` → `setLocalDescription(offer)` → 送 `signal { to: memberId, data: { type: 'offer', negotiationId, sdp } }`。
   - **跨瀏覽器 H.264 profile 相容映射（T-139）**：Safari／WebKit 接收端只宣告 `640c1f` 與 `42e01f`，會拒絕 macOS Chrome 硬體 `VideoToolbox` 排第一位的 `42001f` 而退回 `42e01f`（軟體 `OpenH264`），造成同網路下 Chrome 與 Safari 編碼器與位元率明顯分歧（預設 1080P 約差 2 倍、4K 下 Safari 則退回軟體編碼受 CPU 限制）。因此房主 `setLocalDescription(offer)` 維持原始 offer 不變；送出信令前，若 video 區段首個 H.264 payload type 為 `packetization-mode=1` 的 Baseline（`profile-level-id=4200LL`），僅把該 payload type 的 `a=fmtp` 映射為 Constrained Baseline（`42e0LL`）送出，並隨當次協商代次記下該 payload type。收到同代次的 answer 後，於 `setRemoteDescription(answer)` 前，僅將該 payload type 的 `42e0YY` 還原為 `4200YY`（保留對端回傳的 level `YY`），其餘 payload type（含原生 `42e01f` 備援或 VP8）不動。ICE restart 的新協商代次同理套用；收看端維持標準協商、不改 SDP。WebRTC Baseline 編碼不輸出 B-frame／FMO／ASO，實測 WebKit 27.2 對 Chrome `VideoToolbox` 串流在 1080P 與單人 4K（2160P@30）皆零掉格解碼；多位收看者同時 4K（含 Safari＋Chrome）時，兩路皆走硬體編碼，表現與雙 Chrome 4K 相同（M1 約 19 fps、`cpu` 受限，見 ADR 0004 §3）。
5. 收看者記下房主及 offer 的 `negotiationId`，依序 `setRemoteDescription(offer)` → `createAnswer()` → `setLocalDescription(answer)`，再回 `signal { to: hostId, data: { type: 'answer', negotiationId, sdp } }`。房主依下列規則比對後才套用 answer。
6. 雙方用 `signal { to, data: { type: 'ice', negotiationId, candidate } }` 交換 trickle ICE，包括 `candidate: null`。連通後收看者的房間層依 `onState` 回報 `member:status { state: 'playing' }`（§8）。

### 協商識別與 ICE

1. 房主在處理 `peer:request` 或開始 ICE restart 時，立即以 `crypto.randomUUID()` 為這份 offer 配發新識別，按收看者的 `memberId` 保存。隨機值讓停播重開或換分頁後的新 offer 也能獨立配發識別，無須跨 transport 保存計數器。同一成員再觸發 `peer:request` 時關閉舊連線再建新的。ICE restart 則沿用該連線與 transceiver。
2. 雙方回傳本機 ICE 時，帶上產生該 candidate 的本機 SDP 所對應的 offer 識別。房主先在同一條 WebSocket 送出 offer，再依序送出為它收集的 ICE，讓收看者先知道新識別。若 restart 前後的本機事件重疊，以 candidate 的 `usernameFragment` 對應本機 SDP 的 `a=ice-ufrag`。缺 ufrag 的事件（含 `null`）只有在能確定屬於哪次收集時才送出。
3. 收看者收到房主的 offer 時，在第一個 `await` 前登記 `(from, negotiationId)`。answer 和本機 candidate 都原樣帶回該 offer 的識別。收到房主的 ICE 時先核對這一對值。沒有當次 offer 或值不符就靜默丟棄。
4. 房主收到 answer 或 ICE 時，先用 `from` 找到該收看者，再逐字比對其目前的 `negotiationId`。查無連線或識別不符時靜默丟棄，保留當次計時與佇列。只對仍在等待的相符 answer 呼叫一次 `setRemoteDescription(answer)`，只讓相符 ICE 進入下一步。
5. **ICE 可能早於 answer，或在套用 offer 期間到達。** 雙方依 `(from, negotiationId)` 暫存相符的 ICE，直到當次 `setRemoteDescription` 成功，再依到達順序呼叫 `addIceCandidate`。restart 時連線上可能還留著舊 SDP。candidate 若有 ufrag，要再核對當次遠端 SDP 對應媒體的 `a=ice-ufrag`，不符就丟棄。`candidate: null` 也依訊息上的識別排隊，只結束該次 ICE 收集。

換代、移除成員、停播或銷毀 transport 時，作廢舊識別，清除其 ICE 佇列、answer／重試計時與統計取樣器。在途的取 ICE、SDP、track、統計與事件回呼，在操作 RTC、送信令或回報狀態前，都要再核對所屬連線及識別。

**驗收（收看者沿用同一條 WebSocket）**

房主送出 offer A，延後交付 answer A。停播再開播後，房主對同一成員送出 offer B，接著才交付 answer A 與 A 的 `candidate: null`。新連線應維持 `have-local-offer`，兩則舊訊息都不觸發 RTC 呼叫，也不取消 B 的 answer 計時。交付 answer B 後，只套用 B 一次，連線進入 `stable`。

### 失敗與重連

- `iceConnectionState` 持續 `disconnected` 超過 5 秒，或進入 `failed` 時，房主以 `createOffer({ iceRestart: true })` 重啟 ICE。**同一次斷線最多 3 次 restart**，依序嘗試。計數跨這次斷線的協商代次保留，回到 `connected`（或直接到 `completed`）才歸零。重建的全新連線從零開始。
- **每位成員同時只等一份 answer**。首次從收到 `peer:request` 起算 15 秒，每次 restart 從送出該次 offer 起算 15 秒。期限內未收到相符的 answer 就結束這條連線。
- answer 逾時或 3 次 restart 後仍無法恢復時，房主只在本機透過 `onPeerState` 發出 `{ memberId, state: 'failed' }`，透過 `onError` 回報帶 `memberId` 的 `PEER_FAILED`，並呼叫 `removePeer(memberId)`。
- 房主踢人、或從 `room:members` 看到成員消失／`online: false` 時，房間層也呼叫冪等的 `removePeer(memberId)`，關閉連線並作廢該成員的協商代次。
- `member:status` 一律由**收看者的房間層**回報該收看者自己的狀態。伺服器會以 `FORBIDDEN` 拒絕房主送出的 `member:status`。
- **房主成員列表（BUG-007）**：依收看者回報的 `member:status` 顯示每位收看者的 `state`，失敗時附上 `reason`（例如「無法直連」），自動重試時附上 `retry`（「即將重試」「重試中」）。房主端不另外合併本機傳輸的狀態。

**收看者連線逾時、失敗原因與自動重試（P2P，BUG-007）**

收看者不可無限停在「連線中」。正式站只有 STUN、沒有 TURN 是刻意的輕量用法，提示文字只描述網路狀況，**不可寫「請設定 TURN」**。ICE API 不變（`{ iceServers }`）；收看端以這次取得的清單有沒有 `turn:`／`turns:` 網址判斷有沒有 TURN。

1. **傳輸層（`p2p/viewer.ts`）**：
   - 送出 answer 後 ICE 還沒連通（不是 `connected`／`completed`），就開始 `ICE_CONNECT_TIMEOUT_MS`（15 秒）計時。每份新 offer（含 ICE restart）送出 answer 後重新計時；連通、換掉或關閉這次協商時取消。在已連通的同一條連線上重新協商（Safari 模式）不計時。
   - 逾時：關閉這條連線，狀態轉 `failed`，以 `PEER_FAILED` 回報。
   - `iceConnectionState` 進入 `failed`：狀態轉 `failed`，以 `PEER_FAILED` 回報，但保留連線，房主的 ICE restart 仍可救回；救回後照常回到 `playing`。
   - 這兩種錯誤帶 `TransportError.reason`：沒有 TURN 時為 `no_direct_connection`，訊息為「無法和房主直接連線。收看端若連的是房主電腦開的熱點，或雙方的網路限制直連，就可能發生。」；有 TURN 時為 `ice_failed`，訊息為「無法建立影音連線，可能是網路限制或連線不穩。」
2. **房間層（`features/room/viewer-session.ts`）**：
   - 等不到首份 offer（下一段）的錯誤帶 `reason: 'no_offer'`。
   - P2P 傳輸回報錯誤、啟動失敗或等不到 offer 時，顯示原因並**自動重試**，最多 3 次，分別等 2、5、10 秒。重試的做法與手動「重新連線」相同（換新的 WebSocket，讓房主收到新的 `peer:request`）。等待期間不拆掉 ICE `failed` 的傳輸；若因房主的 ICE restart 回到 `playing`，就取消這次重試。
   - 重試次數跨 WebSocket 保留（由 `use-room` 持有），在 `playing`、手動「重新連線」、停播或切換模式時歸零。3 次都失敗就停在失敗畫面，等收看者手動重試。
   - 「重新連線」按鈕在失敗、等待重試、重試中都顯示，按下立即重試並把次數歸零。
   - `member:status` 在 `failed` 與重試中的 `connecting` 帶最近一次失敗的 `reason`（無法分類的錯誤不帶）；自動重試期間另帶 `retry`（第幾次，1 起算）：`failed` 加 `retry` 表示等待重試，`connecting` 加 `retry` 表示重試中。次數用完後只帶 `reason`。其他狀態兩者都不帶。狀態、原因或次數一變就立刻回報（§8）。
3. 轉發模式不自動重試，行為不變。

**收看者等待第一份 offer（P2P）**

- 房間層以本次 `room:snapshot` 的 `stream.live` 為 true 或開播廣播 `stream:status { live: true, title, startedAt }` 確認直播。確認直播且 `await viewer.start()` 已完成信令訂閱後，才開始等待首份 offer 的計時，建議 20 秒。更新片名等重複開播廣播不重設計時。
- 收到當次房主的第一份 offer 就取消計時。若訂閱就緒前已緩衝該 offer，直接交付，不啟動計時。停播、切換模式、換 WebSocket、`stop()` 或 `destroy()` 都取消舊計時。
- 逾時仍無 offer 時，房間層銷毀該次傳輸，將收看狀態設為 `failed`，以 `PEER_FAILED` 顯示「重新連線」。按下後依下列流程取得新的 `peer:request`。

**收看者手動重連（P2P）**

1. 收看者按「重新連線」時，房間層先 `old.destroy()`，移除舊 transport 的訂閱、遠端 tracks 和計時。將舊 WebSocket 退役並關閉，避免舊回呼再觸發重連。
2. 建立**新的 WebSocket**，先在房間層掛上 snapshot 與信令接收器，緩衝這條連線的 offer／ICE。再用原成員身分送第一則 `auth`。已驗證的 socket 再送 `auth` 會得到 `BAD_REQUEST`。
3. 伺服器回 `room:snapshot`。若為 P2P、正在直播且房主在線，驗證成功也會觸發給房主的 `peer:request`。房主據此作廢舊代次、重新發 offer。收看端依 §6「已經開播才加入的收看者」準備新傳輸後，依序交付緩衝的信令。網路斷線後重新驗證沿用此流程。房主重連則依 §6「房主重新連線」處理。

### 實作注意事項（`features/transport/p2p/`，GPT）

以下都是踩過的坑（見 AGENTS.md「影片與 WebRTC」），GPT 實作 p2p/ 時照做，不要猜：

1. **codec 優先 H.264**：`addTransceiver` 之後用 `common/encoding.ts` 的 `applyCodecPreferences(transceiver, options.getCodecCapabilities(transceiver.kind))`（H.264 → VP8），音訊只送 Opus。capabilities 由注入的 `getCodecCapabilities` 提供（預設 `browserCodecCapabilities`），測試可注入假的。收看端（尤其 Android）不一定能解 HEVC；房主端解碼後已重新編碼，送出要選 H.264。
2. **4K 要縮放**：`applyVideoEncoding()` 依 §2 的 `videoEncodingPolicy` 設 `scaleResolutionDownBy` 與 `degradationPreference`（`targetHeight` 為 null 時不縮放）。4K 片源選 1080P 以下卻不縮放，會以 4K 編碼，頻寬和 CPU 爆掉。
3. **片源**：T-106 負責擷取與停止 capture track。換片與重播更新各 kind 的 sender，晚加入的成員也要取得最新 tracks、畫質與縮放（§1、§9）。
4. **音訊不要開 `echoCancellation`／`noiseSuppression`／`autoGainControl`**：那是給麥克風用的，會修壞電影音效。captureStream 的軌道預設就是關的；`applyAudioEncoding()` 只設 maxBitrate，不要再動這三個。
5. **每次建連線前取 ICE**：`common/ice.ts` 的 `fetchIceServers(roomId, token)`（或注入的 `options.fetchIceServers`）。TURN 憑證短效，不要快取。
6. **信令格式**：`RtcPeerConnection` adapter（`common/rtc.ts`）將 candidate 正規化成 `{ candidate: string, ... }`（非空）或結束標記 `null`，offer／answer 的 `sdp` 保證為非空 string。P2P 傳輸組成 `SignalData` 時加上所屬 offer 的 `negotiationId`。
7. **統計**：每 2 秒透過 `onStats` 回報，資料來源與缺值規則見 §8。
8. **單元測試用 fake**：`RTCPeerConnection` 一律透過 `common/rtc.ts` 介面，測試用 `common/rtc-fake.ts` 的 `createFakePeerConnectionFactory()` 注入，不依賴真實瀏覽器（testing.md）。

## 4. 轉發模式（`features/transport/relay/` + `apps/signal/src/relay/`）

- 房主：`POST /api/rooms/:roomId/whip`，body 為 SDP offer（`Content-Type: application/sdp`），回應 `201` + SDP answer + `Location` header（資源 URL）。停止時 `DELETE` 該 `Location`。
- 收看者：`POST /api/rooms/:roomId/whep`，流程相同。建立 video／audio 的 `recvonly` transceiver 後，以接收端能力（未注入 `getCodecCapabilities` 時取 `RTCRtpReceiver.getCapabilities(kind)`）套用 `applyCodecPreferences`，讓 WHEP offer 同樣優先 H.264（其次 VP8）、音訊只留 Opus；若收看端瀏覽器不支援 `setCodecPreferences` 或拒絕該清單，則靜默降級沿用瀏覽器預設 codec 順序，不中斷建連（T-139）。
- **WHIP 與 WHEP 每次建連都只送一份 HTTP offer**。T-109 先 `setLocalDescription(offer)`，再 `await pc.waitForIceGatheringComplete(2000)`。
  若 `iceGatheringState` 已是 `complete` 就立即 resolve，否則等到 `complete` 或 2 秒上限。兩種情況都重新讀取唯讀的 `pc.localDescription`，將整份 `pc.localDescription.sdp` 作為 POST body，包含截至當時收集到的 candidates。
  若這次啟動已取消，或沒有有效的 local offer，就不送 POST。協定只提供 POST、DELETE，不支援 trickle PATCH。
- **同一房間、同一房主的 WHIP 建立與刪除必須依序完成**。T-109 要跨 transport 實例協調停播、重開、切模式與重連。停止時若舊 POST 仍在途，要等回應。舊發布一旦取得 `201` 的 `Location` 就依該 URL 執行 DELETE，包含停止後才收到回應、或套用 answer 失敗的情形。
  舊 POST 明確未建立資源，或舊發布的 DELETE 成功後，才可送下一次 WHIP POST。刪除失敗要保留待清理資源，後續建立須等待清理完成。
- `destroy()` 之後停止 UI 事件，晚到的成功回應仍要完成資源清理（WHEP 亦同）。上述序列由同一客戶端維持。跨分頁接手等情境若需要伺服器辨識發布世代，另開任務。
- apps/signal 負責呼叫 Cloudflare Realtime API 建立 session、發布或拉取 track，並把房主發布的 track 名稱存在 RoomDO。實作參考 Cloudflare 官方 `realtime-examples/whip-whep-server`，先確認其授權條款。
- P2P 模式下 WHIP、WHEP 都回 `409 STREAM_NOT_LIVE`。轉發切回 P2P 時，伺服器撤下當前發布並清理全部發布與訂閱，以免舊連線繼續傳輸。
- 新 WHIP 成功登記時，伺服器取代舊發布，關閉舊發布與連到它的 WHEP tracks。上游要求額外協商時回 `503 RELAY_UNAVAILABLE`，並關閉已知已建立的 tracks。這些清理失敗時也由房間的清理待辦重試。
- 房主未開播時，收看者的 WHEP 請求回 `409 STREAM_NOT_LIVE`，收看者等待開播廣播 `stream:status { live: true, title, startedAt }` 再請求。
- WHIP / WHEP 請求一律帶 `Authorization: Bearer <token>`，並驗證角色（WHIP 只限房主）。
- 在 Realtime 開好 session 後，若 RoomDO 拒絕登記（例如房間剛好關閉），伺服器立刻關掉這些 tracks。關不掉時，交給 RoomDO 記成清理待辦，由 alarm 重試關閉（重試規則同 room-and-invite.md 的關房清理），不能丟著不管。

## 5. ICE 設定（`apps/signal/src/ice/`）

- `GET /api/rooms/:roomId/ice` 回傳 `{ iceServers }`，客戶端在**每次建立連線前**取得（TURN 憑證有時效）。前端用 `features/transport/common/ice.ts` 的 `fetchIceServers(roomId, token)`。
- STUN：`stun:stun.cloudflare.com:3478`，再加一個中國大陸可用的 STUN（候選如 `stun:stun.miwifi.com:3478`，上線前實測）。**不可只用 Google STUN**。
- TURN：Cloudflare TURN 短效憑證（TTL 4 小時），由伺服器用 API 產生，金鑰存在 Workers secrets，不可出現在前端程式碼。回傳前過濾掉 port 53 的位址（瀏覽器會擋）。
- 轉發模式同樣使用這份 ICE 設定。

## 6. 模式切換

- 只有房主可切換：`room:update { mode: 'p2p' | 'relay' }`，伺服器廣播 `room:updated`。
- **傳輸物件的 `mode` 是建立時固定的**：切換 = 拆掉舊傳輸、建立新傳輸，不是改欄位。
  由**房間層（hook）**協調，傳輸只負責建立、傳送、銷毀。

### 直播中切模式（避免漏掉 `peer:request`）

房間若仍在直播就切到 P2P，伺服器會在 `room:updated` 後立即對房主發出 `peer:request`。房間層依下列順序切換，期間 UI 顯示「切換中」。`title` 為目前片名（去掉副檔名，符合 shared 的 `TITLE_MAX_LENGTH`），`startedAt` 由伺服器提供。

**房主**

1. 送 `stream:status { live: false, title: null, reqId }`，等待**同一 reqId** 的 `ack { reqId, ok: true }`，或本次停播後收到的廣播 `stream:status { live: false, title: null, startedAt: null }`。若停播失敗或逾時而尚未確認，停在這一步。
2. 確認停播後，停止舊傳輸，再送 `room:update { mode }`。收到目標模式的 `room:updated` 後，呼叫 `old.destroy()`。**等待 `room:updated` 有期限（10 秒）**，期限內沒收到就視為失敗。
3. 仍有片源及開播意圖時，以 **T-106 當下最新的 stream** 與目前畫質建立新 host transport。等 `start()` resolve（P2P 訂閱與 tracks／畫質就緒，relay 為 WHIP 201 且已套用 answer）。
4. 送 `stream:status { live: true, title }`。伺服器廣播 `stream:status { live: true, title, startedAt }`，並在 P2P 模式下為在線收看者發出 `peer:request`。若已換片，使用新片名。

**收看者**

1. 收到停播廣播 `stream:status { live: false, title: null, startedAt: null }` 時停止舊傳輸，關閉連線。轉發模式也須清理 WHEP。
2. 收到變更模式的 `room:updated` 時，銷毀舊 transport，依新模式建立 viewer transport。P2P 可立即 `await start()`，房間層在訂閱就緒前先緩衝新模式的信令，之後依序交付。
3. Relay 等開播廣播 `stream:status { live: true, title, startedAt }` 再 `start()` 拉取 WHEP。

### 切模式失敗的保守處理（房主房間層）

以下情況審查認可，實作照做，不要另想一套：

- **第 2 步失敗（依原因區分三種情況）**：
  - **`room:update` 明確被拒**（伺服器回 `ack { ok: false, code }`）：伺服器確定仍在原模式。銷毀舊傳輸、顯示可讀錯誤，依開播意圖用**原模式**重建（不能直接用新模式重建）。
  - **等待 `room:updated` 逾時或 `room:update` 請求逾時（結果不明）**：伺服器可能已切換也可能未切換，不可直接用原模式或新模式重建。銷毀舊傳輸、顯示可讀錯誤，**維持「直播暫停中」（`waiting`，保留開播意圖，不立即重建）**，並呼叫 `SignalClient.resync()` 關閉目前 WebSocket、建立新連線重新驗證；收到新的 `room:snapshot` 後，依 snapshot 的伺服器模式自動重建開播（若期間取消開播意圖或片源未就緒，照「房主重新連線」／`room:snapshot` 既定規則處理）。
  - **連線中斷**（`SignalDisconnectedError`）：維持既有行為，銷毀舊傳輸、保留開播意圖，等自動重連重新驗證並收到新的 `room:snapshot` 後，依 snapshot 的伺服器模式重建。
- **開播途中模式被改**（`room:update` 與開播同時進行，收到 `room:updated` 時手上還有舊傳輸）：照本節「先停再開」停播後重建，**不再送一次 `room:update`**（伺服器已經是新模式）。
- 切模式第 1 步停播失敗或逾時：停在原模式，不送 `room:update`、不停舊傳輸；若期間房主已按停止，重讀意圖繼續停播。

### 房主重新連線（protocol.md「房主重新連線」）

1. 房主在新 WebSocket 上驗證成功。若先前仍在直播，伺服器先改為未開播，對其他在線成員送 `stream:status { live: false, title: null, startedAt: null }`，讓收看者停止舊傳輸。
2. 伺服器回房主 `room:snapshot`，其中 `stream` 為 `{ live: false, title: null, startedAt: null }`。房主房間層銷毀既有 transport。被 `4000` 取代的舊分頁也要銷毀其 transport，結束該次連線。
3. 接手的房主若仍有可播放的片源與開播意圖，就用 T-106 **最新 stream**、snapshot 的模式與畫質建立新 transport。`await start()` 成功後才送 `stream:status { live: true, title }`。若片源已隨重新整理而釋放，維持未開播。
4. 伺服器廣播 `stream:status { live: true, title, startedAt }`。收看者收到後啟動該模式的傳輸。P2P 模式下，伺服器對每位在線收看者各送一則 `peer:request` 給已訂閱的房主，收看端的房間層照常緩衝直到新訂閱就緒。

### 已經開播才加入的收看者

- 在送 `auth` 前先備妥房間層的接收器，緩衝這條 WebSocket 上先到的信令。以 `room:snapshot` 的 `room.mode` 與 `stream.live` 決定如何建立 viewer transport。
- 若 `stream.live` 為 true，直接 `await start()`。P2P 在 `onSignal` 就緒後依序交付該次連線的 offer／ICE，relay 立即送 WHEP。這份 snapshot 就是開播依據。若為 false，保持等待，收到開播廣播再接收。切模式、停播或換 socket 時作廢舊信令，避免交給下一次傳輸。

## 7. 收看端播放（`features/player/`）

- `<video autoplay playsinline>`，`srcObject = remoteStream`。
- **`remoteStream` 是固定的 `MediaStream`**：每個 viewer transport 建立時就 new 一個，
  T-110 只要綁一次 `srcObject`。傳輸在 `ontrack` 用 **`event.track`** 加進 remoteStream
  （不要依賴 `event.streams`，Chrome 上 sendonly transceiver 的 `event.streams` 是空的）。
  只有在停播、`stop()`／`destroy()`，或以新連線取代舊連線時才移除舊 track。
  **同一條連線做 ICE restart 時保留 track**：Chrome 在 restart 後不會再發 `ontrack`，
  原 receiver track 仍是 live；若此時清空，連線回到 `connected` 後播放器也沒有 track。
- 瀏覽器的自動播放政策會擋有聲音的自動播放：進房顯示「點擊開始觀看」覆蓋層，點擊後才 `play()`。`play()` 被拒時恢復覆蓋層。
- 狀態提示：等待房主開播、連線中、播放中、緩衝中、連線失敗（提供「重新連線」按鈕）。
- 收看者不能暫停或拖進度，控制列只有音量、彈幕（開關與密度）、聊天室入口與全螢幕（見 §1 的表）。

## 8. 連線統計

- 每 2 秒用 `common/stats.ts` 的 `StatsSampler(getStats, direction)` 取樣。房主方向 `"send"` 讀 `outbound-rtp.bytesSent`，收看者方向 `"receive"` 讀 `inbound-rtp.bytesReceived`。碼率依同一 RTP id 算相鄰兩次的位元組差，再加總影音。
- `rttMs` 取 `transport.selectedCandidatePairId` 指向的 candidate-pair 的 `currentRoundTripTime`，由秒換算成毫秒。缺少 ID、找不到對應的 pair 或沒有 RTT，就**省略欄位**。其他 succeeded pair 的 RTT 不代表這條連線。
- 房主的 `packetLoss` 取自對端回報的 `remote-inbound-rtp`（`fractionLost` 或足以計算遺失率的封包統計）。收看者以本地 `inbound-rtp` 的 `packetsLost` 與 `packetsReceived` 計算。負的 `packetsLost` 夾到 0，遺失率夾在 0～1。缺少該方向的資料或無法計算就省略欄位。有資料且算出 0 時保留 0。
- **房主方向另外回報 video 編碼狀態**（§2「編碼跟不上」用，只在房主本機使用，**不送進 `member:status`**）：取 video `outbound-rtp` 的 `frameHeight`、`framesPerSecond`、`qualityLimitationReason`（`'none' | 'cpu' | 'bandwidth' | 'other'`）。同一 sender 有多個 video `outbound-rtp` 時取 `frameHeight` 最大者。欄位缺值就省略。收看者方向不提供這三個欄位。
- **收看者的房間層**每 5 秒以 `member:status` 送自己的 `state` 與有值的統計欄位。伺服器只轉給房主，供成員列表顯示。

## 9. 傳輸層契約（`features/transport/`）

> 這節是定案契約，實作型別在 `features/transport/index.ts`（介面）與 `common/`（共用實作）。
> 分工：`index.ts` 介面、`common/`、`relay/` 歸 Claude；`p2p/` 歸 GPT。

### 兩個工廠

```ts
createHostTransport({ stream, signal, mode, quality, safariMode?, roomId, token }): HostTransport
createViewerTransport({ signal, mode, roomId, token }): ViewerTransport
```

- 可注入：`fetchIceServers`（預設 `common/ice.ts`）、`createPeerConnection`（預設瀏覽器
  adapter）、`getCodecCapabilities`（預設 `browserCodecCapabilities`）。
- `token` 是 `hostToken`／`memberToken`（機密，不可寫進 log）。
- `quality` 是已解析的 `EncodingTarget`（§2），不是房間的 `Quality` 檔位；房間層負責 `resolveQuality()`，傳輸層不認識「原片」。
- `start()` resolve 才代表就緒。P2P 房主已訂閱 `onPeerRequest` 與 `onSignal` 並記住當前 tracks、畫質，收看者已訂閱 `onSignal`。即使尚無 peer，兩端的 `start()` 都能完成。Relay 則須 WHIP／WHEP 回 201 且已套用 answer。只有房主的房間層會在 `await start()` 後，確認仍是當次開播才送 `stream:status { live: true, title }`。
- `stop()` 停止但保留物件（可再 start），`destroy()` 釋放連線、監聽與計時，之後不可用。兩者均冪等。`destroy()` 後不得再觸發狀態、統計或錯誤事件，仍須處理晚到的 `Location` 並完成 §4 的資源清理。

### 片源、track 所有權與畫質

- T-106 擁有並負責停止 capture tracks，以及 10-bit 轉換用的 generator track（§1）。`HostTransport.stream` 是建立該 transport 時傳入的 stream 引用。每次重建都從 T-106 取得當下的 stream，避免換片後又把已結束的舊 tracks 傳給下一個 transport。
- 房間層從 `useLocalSource(onStreamChange)` 取得最新 stream，按 video、audio 分別呼叫 `host.replaceTrack(kind, track | null)`。沒有 stream 或該 kind 沒有可用的 track 就傳 null，保留 sender 等待補軌。停播另用 `stop()`。
- 即使當時沒有 peer，傳輸也要記下最新的 tracks 與畫質。換片或補回 video 時依該 track 的高度重算 §2 的縮放。既有及稍後才建立的 sender 都套用最新 tracks、畫質與縮放。
- `setQuality` 先記住最新設定，再逐一套用到現有的 video sender。連續設定以最新值為準，後加入的成員也用該值。某個成員失敗時透過 `onError` 回報帶該 `memberId` 的 `TRACK_ERROR`（relay 的單一上傳沒有 memberId），繼續處理其餘成員，保留已成功的設定。該次所有 sender 處理完後，若有失敗，Promise 以第一個錯誤 reject。

### `signal`：傳輸層需要的最小介面（不依賴 lib/signal.ts）

```ts
interface TransportSignal {
  sendSignal(to: string, data: SignalData): boolean; // false = 送出失敗
  onSignal(handler: (message: { from: string; data: SignalData }) => void): () => void;
  onPeerRequest(handler: (request: { memberId: string }) => void): () => void;
}
```

- `onPeerRequest` 只在房主端有用。T-115 不依賴 T-105；GPT 寫 p2p/ 可用 fake signal 測試。
- `sendSignal` 回 `false` 時（WebSocket 未連線等），adapter 要把它轉成 `SIGNAL_ERROR`。

### `HostTransport`（房主）回傳物件

| 成員 | 型別 | 說明 |
| --- | --- | --- |
| `mode` | `Mode` | 建立時固定，切換 = 重建 |
| `stream` | `MediaStream` | 建立時傳入的 T-106 stream |
| `start()` | `Promise<void>` | P2P 訂閱與 tracks／畫質就緒，或 WHIP 201 且已套用 answer |
| `stop()` / `destroy()` | `void` | 冪等，保留來源 tracks。WHIP 清理與後續發布依 §4 排序 |
| `replaceTrack(kind, track)` | `void` | 換片／track 異動（`track=null` = 暫時沒有該 kind） |
| `setQuality(target: EncodingTarget)` | `Promise<void>` | 記住最新編碼目標，逐人套用，個別失敗回報 `TRACK_ERROR` |
| `removePeer(memberId)` | `void` | 冪等，關閉該成員連線並作廢其協商代次（§3） |
| `setSafariMode(on)` | `void` | §2「Safari 模式」：記住設定，P2P 對現有連線重新協商，轉發改 `encodings[].codec`；失敗走 `onError` |
| `onState(handler)` | `HostTransportState = "idle" \| "live" \| "error"` | 整體狀態 |
| `onPeerState(handler)` | `{ memberId, state: MemberState }` | 每位收看者的**本地**連線狀態（P2P；relay 不觸發） |
| `onStats(handler)` | `TransportStats & { memberId? }` | P2P 每 2 秒每位收看者；relay 回報單一上傳統計 |
| `onError(handler)` | `TransportError` | 錯誤，`memberId` 指出是哪位收看者 |

### `ViewerTransport`（收看者）回傳物件

| 成員 | 型別 | 說明 |
| --- | --- | --- |
| `mode` | `Mode` | 建立時固定 |
| `remoteStream` | `MediaStream` | 建立時就 new 的固定 MediaStream；用 ontrack 的 `event.track` 加 track |
| `start()` | `Promise<void>` | relay：WHEP 201 + answer 後 resolve；p2p：訂閱就緒後 resolve |
| `stop()` / `destroy()` | `void` | 冪等；stop 移除 remoteStream 舊 track |
| `onState(handler)` | `ViewerTransportState = MemberState` | `waiting`／`connecting`／`playing`／`failed`（`buffering` 由播放器回報） |
| `onStats(handler)` | `TransportStats` | 每 2 秒（方向 `"receive"`） |
| `onError(handler)` | `TransportError` | 錯誤 |

### 共用型別

```ts
type TransportStats = {
  bitrateKbps: number;
  rttMs?: number;
  packetLoss?: number; // 0–1
  // 以下只在房主方向（"send"）提供，來源見 §8；收看者不送進 member:status（T-137）。
  frameHeight?: number;
  framesPerSecond?: number;
  qualityLimitationReason?: "none" | "cpu" | "bandwidth" | "other";
};
type TransportErrorCode =
  | "ICE_UNAVAILABLE" | "SIGNAL_ERROR" | "PEER_FAILED" | "TRACK_ERROR"
  | "RELAY_FAILED" | "STREAM_NOT_LIVE" | "RELAY_UNAVAILABLE";
class TransportError extends Error { code; message; memberId?; cause? }
```

- `STREAM_NOT_LIVE`：收看者 WHEP 回 409，回到 `waiting`（不是致命錯誤）。
- `RELAY_UNAVAILABLE`：轉發服務回 503，提示停用轉發。若要在使用者選之前就停用轉發選項，
  需要伺服器提供能力旗標（另開任務）。

### 狀態轉換

**房主整體（`HostTransportState`）**

| 狀態 | 進入 | 離開 |
| --- | --- | --- |
| `idle` | 建立後、或 `stop()` | `start()` resolve → `live` |
| `live` | `start()` resolve | `stop()` → `idle`，致命錯誤 → `error`，`destroy()` 結束事件 |
| `error` | 整體傳輸無法繼續（例如 WHIP 建立失敗） | `destroy()` 後重建 |

**房主逐人連線（`onPeerState`，transport 層的本地判斷）**

| 狀態 | 進入 | 離開 |
| --- | --- | --- |
| `connecting` | 收到 `peer:request` 或開始 ICE restart | 套用當次 answer 且 ICE 連通 → `playing`，最終失敗 → `failed` |
| `playing` | ICE 連通，斷線重試計數歸零 | `disconnected` 超過 5 秒或 `failed` → restart（`connecting`），`removePeer` → 移除 |
| `failed` | 首次或 restart 等 answer 逾 15 秒，或同一次斷線 3 次 restart 仍失敗 | 本地發出 `onPeerState`、`onError`（`PEER_FAILED`），再 `removePeer` |

**收看者（`ViewerTransportState`，transport 層）**

| 狀態 | 進入 | 離開 |
| --- | --- | --- |
| `waiting` | 建立後、或 `stop()`；WHEP 回 409 | `start()` → `connecting` |
| `connecting` | `start()` 建連中 | ICE 連通 → `playing`；失敗 → `failed` |
| `playing` | ICE 連通 | `stop()` → `waiting`，ICE 斷線 → `connecting` |
| `failed` | 連線失敗、無法自動恢復 | 房間層手動重連，P2P 依 §3 重建並在新 WebSocket 驗證，relay 在直播時重新拉取 WHEP |

- `playing` 表示連線已通。**播放器（T-110）**偵測 `<video>` 播放停滯後回報 `buffering`，由收看者的房間層併入每 5 秒送出的 `member:status`。
- P2P 等待第一份 offer 的 `failed` 由房間層依 §3 計時並回報給 UI 與 `member:status`。房間層可同時觀察直播狀態、信令訂閱與已緩衝的 offer。

### 生命週期與誰協調

- **傳輸層**只負責建立／傳送／統計／銷毀，不碰 React、不碰 `member:status`／`stream:status`。
- **房間層（hook）**協調建立／銷毀傳輸、模式切換與重連，並將 `TransportSignal` 接到 SignalClient。收看者把自己的 `onState`／`onStats` 轉成 `member:status`。開播、停播的 `stream:status` 由房主送出。

### 房主房間層的廣播與錯誤處理（保守判斷）

以下情況審查認可，實作照做：

- **收到不是自己要求的 `stream:status { live: false }` 廣播**、手上又有傳輸時：拆掉傳輸，依開播意圖重新開播（伺服器可能是被另一分頁接手或主動改為未開播）。
- **傳輸 `onState` 為 `error`**（整體無法繼續）：取消開播意圖並送 `stream:status { live: false }`，讓收看者停止舊連線；顯示可讀錯誤。
- **個別收看者的 `PEER_FAILED` 不顯示給房主**：由傳輸自己 `removePeer` 清理。個別失敗不影響 `room:members` 的 `online`。

### 轉碼傳輸掛勾（T-141，ADR 0007 D10）

兩個工廠各多一個選填的 `passthrough` 選項（型別在 `features/transport/peer-link.ts`）。**省略時行為與先前完全相同**：不開 DataChannel、不呼叫掛勾。轉發模式忽略它。

```ts
createHostTransport({ ..., passthrough?: { onPeerLink(link: HostPeerLink): void } })
createViewerTransport({ ..., passthrough?: { onPeerLink(link: ViewerPeerLink): void } })
```

| 成員 | 說明 |
| --- | --- |
| `HostPeerLink.memberId`、`control` | 每條 `RTCPeerConnection` 一個 link；`control` 是**第一次 offer 前**建立的 `pt-ctl`（可靠有序），所以 SDP 帶 `m=application` |
| `HostPeerLink.openData()` | 在同一連線上開新的 `pt-data`（可靠有序、`binaryType = 'arraybuffer'`），換頻道不必重新協商 |
| `HostPeerLink.recoverDataChannels()` | 第二層的送出佇列無進展時，房主以正常 P2P offer 取代舊連線，每次既有收看連線可自動重建一次（BUG-010）。回傳是否已開始重建 |
| `HostPeerLink.setMediaPaused(paused)`、`mediaPaused` | 媒體暫停旗標（ADR 0007 附錄 C §5）：`true` 時兩個 sender `replaceTrack(null)`；之後換片、播完重播、`setQuality`、ICE restart、Safari 模式重新協商都維持 null；`false` 時恢復當下的 track 與編碼參數。不重新協商。兩軌在同一次操作裡更新，同一個值的重複呼叫等同一次結果；任一軌失敗時 reject 並走 `onError`（`TRACK_ERROR`），旗標保持新值但記為未套用，再以同一個值呼叫會重試 |
| `ViewerPeerLink.hostId`、`onDataChannel(handler)` | 收看端每條連線一個 link；`onDataChannel` 先重播已收到的頻道，再通知新到的（頻道 `binaryType` 已設為 `arraybuffer`） |
| `sctpMaxMessageSize`、`getStats()` | 兩端都有：SCTP 單則上限（尚未協商為 null）；`getStats()` 只用來記錄 |
| `HostPeerLink.path()`、`onPathChange(handler)` | TURN 閘門（附錄 H）：讀承載 DataChannel 的 ICE transport 的 `getSelectedCandidatePair()`；ICE 連通且兩端都不是 `relay` ⇒ `direct`，讀不到或 ICE restart 中 ⇒ `unknown`。ICE 狀態改變、`selectedcandidatepairchange`、房主建立 restart offer 時通知 |
| `closed: AbortSignal` | 連線關閉或被新連線取代時 abort。ICE restart、Safari 模式重新協商沿用同一個 link |

- 新連線的 `mediaPaused` 一律從 `false` 開始（第三層有畫面），由轉碼傳輸層在握手成功後才設 `true`；`pt-ctl` 斷線或逾時時轉碼傳輸層設回 `false`（附錄 F §2）。
- `RtcPeerConnection` 介面因此多了 `createDataChannel`、`ondatachannel`、`sctpMaxMessageSize`、`selectedCandidatePairTypes()`、`onSelectedCandidatePairChange()`；fake 在 `common/data-channel-fake.ts`（`FakeRtcDataChannel`、`linkFakeChannels`）與 `rtc-fake.ts`（`dataChannels`、`fireDataChannel`）。

### 匯出位置（p2p/ 與 relay/ 的交付）

| 檔案 | 匯出 | 負責 |
| --- | --- | --- |
| `features/transport/p2p/index.ts` | `createP2PHostTransport: CreateHostTransport`、`createP2PViewerTransport: CreateViewerTransport` | GPT |
| `features/transport/relay/index.ts` | `createRelayHostTransport: CreateHostTransport`、`createRelayViewerTransport: CreateViewerTransport` | Claude |
| `features/transport/index.ts` | 型別與介面（本檔）；dispatcher `createHostTransport`／`createViewerTransport`（依 `mode` 選 p2p/ 或 relay/）。T-109 交付前，`relay` 模式同步丟出 `RELAY_UNAVAILABLE` | Claude |

### `RTCPeerConnection` 介面與 fake

- 傳輸層一律透過 `common/rtc.ts` 的 `RtcPeerConnection` 介面與瀏覽器 adapter，不直接用
  原生 `RTCPeerConnection`。adapter 記下 kind、正規化 candidate 與 sdp（保證非空 string）。
- 單次 HTTP offer（§4）透過同一介面讀取唯讀的 `RtcPeerConnection.localDescription`（`RtcSessionDescription | null`），並以 `waitForIceGatheringComplete(timeoutMs: number): Promise<void>` 有界等待。瀏覽器 adapter 與 fake 都提供這兩個入口。
- 單元測試用 `common/rtc-fake.ts` 的 `createFakePeerConnectionFactory()` 注入
  （testing.md），不依賴真實瀏覽器。

## 10. P2P 轉碼傳輸（ADR 0007，第二層）

規格見 [passthrough.md](passthrough.md)（由 T-141～T-147 依序從 ADR 0007 附錄搬入；未被 T-150 取代的部分以附錄為準）。本檔 §1～§9 描述的是第三層（即時編碼）。
