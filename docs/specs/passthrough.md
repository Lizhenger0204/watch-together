# 原片直送（ADR 0007 第一、二層）

> 依 [ADR 0007](../decisions/0007-passthrough-streaming.md)（2026-11-29 已採用）。本檔由 T-141～T-147 依序把附錄的規則搬進來；**尚未搬入的部分以附錄為準**（附錄 B 協定與封裝、C 同步與選層、F 片段請求、H 經 TURN、I 全房等待）。第三層（現行即時編碼）見 [streaming.md](streaming.md) §1～§9。

## 1. 模組位置

| 位置 | 內容 | 任務 |
| --- | --- | --- |
| `features/transport/peer-link.ts` | 傳輸層掛勾：房主每條連線的 `pt-ctl`／`pt-data`、媒體暫停旗標；收看端的 DataChannel（streaming.md §9「原片直送掛勾」） | T-141 |
| `features/source/passthrough-source.ts` | `resolvePassthroughSource(file)`：拆檔器要讀的 Blob（T-138「標頭 Main 10、實際 8-bit」時一律讀零複製修正版，修補不可用時讀原檔並附原因） | T-141 |
| `features/passthrough/protocol/` | 常數、資料頻道分框與組裝（附錄 F §3） | T-141 |
| `features/passthrough/timeline/` | MP4 樣本表讀取（`stts`／`ctts`／`elst`）、MKV DTS 推導、入口、共同有效區間、封裝位移（附錄 B §3） | T-141 |
| `features/passthrough/fmp4/` | 確定性 fMP4 封裝：分軌 init、`moof`＋`mdat`、sample entry、codec 字串（附錄 B §5） | T-141 |
| `features/passthrough/segment/` | 片段表切段、片段封裝與小塊 SHA-256（附錄 F §3） | T-141 |
| `features/passthrough/sync/` | 對時、畫面時間、應在時間（附錄 C §1）；播放狀態機（C §2）；入口估計（C §3）；全房等待（附錄 I） | T-141 |
| `features/passthrough/budget/` | 房間預算分配（C §5） | T-141 |
| `features/passthrough/request/` | 收看端請求規劃與房主服務檢查（附錄 F §2） | T-141 |

`features/passthrough/` 是純 TS，不 import React，也不直接碰 `RTCPeerConnection`（只透過上面的 link）。

## 2. 收看端 MSE 管理

**自寫**，不用 hls.js：T-141 驗證 hls.js 1.7.4 未通過附錄 E §2 的採用門檻（不設定 append window、自行改 `timestampOffset`、quota 與空洞處理會與附錄 C、F 衝突）。照附錄 B、C、F 實作（T-142）。

## 3. 拆檔

- **MP4／MOV**：自己讀 `moov` 的樣本表（`timeline/mp4-reader.ts`），樣本資料以 `Blob.slice` 依位置讀取；fragmented MP4 片源不支援（停用第一、二層）。
- **MKV**：用 mediabunny（1.65.2，MPL-2.0）取區塊時間與資料，DTS 依附錄 B §3 推導。
- 驗證不過（edit list 不支援、DTS 不連續、開頭 10 秒內沒有入口、影音頭尾差超過一個 audio frame、單一 sample 封裝後 > 4 MiB 等）就停用該片源的第一、二層，原因字串見各模組的 `reason`。

## 4. 已定案的實作選擇（T-141）

- **入口間距**：只要求「開頭 10 秒內有入口」（附錄 B §3「片源在 10 秒內找不到可用入口」）。之後入口之間的間距不擋片源，由附錄 C §3 的估計（> 10 秒降層）處理，避免 x264 預設（keyint 250、23.976 fps ≈ 10.4 秒）整支片被停用。
- **封裝位移 O** 取整數秒，兩軌共用，任何 timescale 都能精確表示。
- **時段邊界** `b_i` = 第 i 段起所有影像 sample 的最小 PTS；音訊依 PTS 放進 `[b_i, b_{i+1})`。

## 5. `pt-ctl` 訊息（T-142 起實作；zod schema 在 `features/passthrough/protocol/messages.ts`）

欄位以附錄 B §4、F §4、I 為準，下面列出 T-142 實作的子集與實作上的定案。所有訊息單則 ≤ 16 KiB；`status`、`state`、`ping` 是可替換訊息（控制頻道 `bufferedAmount` > 16 KiB 時只保留最新一份）。

| 方向 | type | 實作上的定案 |
| --- | --- | --- |
| 收看者 → 房主 | `hello` | `{ version, chunk, caps: { mse, h264, platform } }`；`chunk = min(64 KiB, 自己的 sctp.maxMessageSize)` |
| | `probeResult` | `{ config, video, audio }`；有音軌但 `audio = false` 時房主改第三層 |
| | `ready` | `{ config, epoch }`；`epoch` 由收看端配發、遞增；開新 epoch 時**先**送再清緩衝 |
| | `req`／`cancel` | `index = null` 表示 INIT；`pieces = [a, b)`；`reqId` 在同一條連線內遞增 |
| | `status` | 附錄 B §4 欄位；`nextIndex: { video, audio? }`；T-142 的 `readyWaitId` 一律 null（全房等待在 T-143） |
| | `fail` | `reason`：`mse`、`append`、`quota`、`position`（T-144 前第二層不可用，全部改第三層） |
| | `quota`、`streaming`、`ping` | 同附錄 |
| 房主 → 收看者 | `probe` | `{ config, video: MIME, audio?: MIME }` |
| | `config` | `tier: 'passthrough'`／`'transcode'` 時帶 `chunk`、`video`／`audio`（`mime`、`init: { size, pieces }`）、`offset`（整數秒 O）、`start`、`end`、`audioStart`／`audioEnd`、`bitrate`、`frame`、`lastFrame`、`segments`，以及送出影像的 `height`（像素）與 `videoBitrate`（bit/s，第二層是編碼目標；T-148，附錄 H 的收看端提示用）；`tier: 'live'` 時只有 `reason` |
| | `segtable` | `{ config, page, first, segs: [[start, end, flags], …], last }`，每頁最多 300 列 |
| | `seg` | `{ config, index, tracks: [{ track, size, pieces: [sha256…] }] }`；T-142 沒有 `sources`（來源只有房主） |
| | `position` | `{ config, epoch, entry, until, rateHint }`；`entry` 是入口段的**時段序號** |
| | `state` | `{ config, seekId, playing, ended, mediaTime, hostClock, rate, seekTarget, waitId, waitingFor }` |
| | `nack`、`reposition`、`pong` | 同附錄 |

## 6. 第一層的流程與退路（T-142）

- 房主開關「原片直送（實驗）」在 `StreamSettings`，只在 P2P、沒有直播傳輸時可切換；開啟時提示收看者會拿到原片壓縮資料。
- 房主：`HostSession.passthrough`（`PassthroughHost`）分析片源（`resolvePassthroughSource` → `openSource`），每次換片配發新 `config`；每條連線一個 `HostPeerSession`。
- 收看端：`ViewerSession.passthrough`（`PassthroughViewer`）一律接上 P2P 連線；房主沒開時不會送 `probe`，維持第三層。`tier = 'passthrough'` 時播放器不綁 `srcObject`，`<video>` 交給 MSE。
- 退回第三層（房主清媒體暫停旗標、送 `config { tier: 'live' }`）：hello 5 秒、probe 3 秒、路徑 5 秒、ready 5 秒、定位 10 秒（不計房主暫停與等點擊）逾期；`fail`；協定錯誤；`pt-ctl` 關閉；5 秒沒有 `status`／`ping`；路徑為 `relay`。收看端在 `pt-ctl` 關閉或 5 秒沒有 `state`／`pong` 時自己改回 `srcObject`。
- 速率（T-143 前沒有房間預算）：未對齊時 `max(8 Mbps, 6 b)`，對齊後 `max(8 Mbps, 1.5 b)`。

## 7. 選層、層級回報與全房等待（T-143）

- **開關預設關閉**：房主「原片直送（實驗）」記住上次的選擇（`localStorage` 的 `passthrough`），沒存過時關閉（使用者 2026-11-30 決定；T-113 Windows／iOS 實機驗收通過後再改為預設開啟，見 ADR 0007 D11）。散布（T-147）也預設關閉。
- **上傳頻寬**：開關下方由房主自選（20／50／100／200／500／1000 Mbps，預設 100）。房間預算 = × 0.7，依附錄 C §5 依加入順序分配；放不下原片的人改第三層（原因 `budget`）。經 TURN 的人先扣預留（附錄 H）。換上傳頻寬、有人加入／離開／對齊／改層時重新分配。第二層在 T-144 前不可用。
- **層級回報**：收看端每 5 秒的 `member:status` 帶 `tier`（`passthrough`／`live`）與 `driftMs`（protocol.md `MemberStatus`）；第一層的 `bitrateKbps` 取 pt-data 的收到速率。伺服器逐欄轉給房主。
- **房主成員列表**：在房主本機依引擎的層級顯示「原片直送」「即時轉播」「中繼・即時轉播」（經 TURN）。中繼的判斷只在本機，不送伺服器。
- **收看端提示**：右上角顯示「原片直送」；從原片降到即時轉播時顯示「已改用即時轉播」5 秒。
- **全房等待**（附錄 I）：
  - 房主：`RoomWaitController` 收每則合格 `status`，參與者 = 第一層、本次直播對齊過、不在「點擊開始觀看」。開始等待時引擎暫停房主 `<video>`，`state` 帶 `waitId`／`waitingFor`；準備好後自動播放。逾時或第 3 次觸發的人改第三層（原因 `wait-wait-timeout`／`wait-repeat`）。
  - 房主操作：開關區塊顯示「等待 XXX 緩衝中…」與「略過並繼續」「保持暫停」；等待中房主按播放＝略過，跳轉＝取消等待且完成後繼續播放。
  - 收看端：名單上的人急件範圍改為 `[E, min(E + 2 秒, end))`；`readyWaitId` 依附錄 I §4 判定（`presentationTime` 晚於界線、每一軌已附加、同位置跳轉的 `seeked` 後備）。畫面左上角顯示「緩衝中，其他人正在等你」或「等待其他人緩衝」。
- **尚未實作**：「重試原片」（D8，同一人 5 分鐘一次）。

## 8. 第二層：只轉碼畫面（T-144，ADR 0007 D6）

- **何時用**：房間畫質低於片源（解析度較低，或位元率 < 片源 × 0.9）時全房第二層；收看端解不了原片的影像但 `hello.caps.h264` 為真時改第二層；預算放不下原片但放得下轉碼時降到第二層（附錄 C §5）。
- **轉碼**（`transcode/slot-encoder.ts`）：WebCodecs 解碼（偏好硬體）→ `OffscreenCanvas` 縮放（兼 10-bit 轉 8-bit）→ `VideoEncoder`（H.264 High，`latencyMode: 'quality'`、`bitrateMode: 'variable'`、`avc: { format: 'avc' }`）。時間戳沿用來源；**每個時段的第一格強制關鍵影格**，所以轉碼後的時段與原片片段表相同，音訊直接用原片的段。要的時段不是下一個時，從它所在或之前的入口重新解碼。
- **封裝**（`transcode/transcode-store.ts`）：timescale 90 kHz、沒有 B 幀（DTS = PTS），時長取相鄰差、最後一格補到時段終點；`avcC` 與 codec 字串取自編碼器輸出的 `decoderConfig`。介面與原片的 `SegmentStore` 相同（`PeerStore`）。房主公布一段前先把影像轉好（預轉排在收看端實際的 `req` 之後，快取命中直接回傳、同一段只轉一次），所以公布的大小與雜湊就是之後送出的位元組。
- **試轉與監控**（`transcode/manager.ts`）：一種畫質只轉一份，**需要時才試轉**：房間畫質低於片源時一選片就試；否則等到有收看者要降到第二層（解不了原片、預算放不下、或下面的降一層）才試，試轉期間這些人先等（最多 15 秒），不推到第三層。房間畫質是「原片」時，第二層的目標改為 1080P、≤ 8 Mbps（附錄 H 的上限），不用原片解析度與位元率。試轉 3 秒媒體，低於 1.2 倍速不啟用（等著的人改第三層）；播放中最近 10 秒低於 1.1 倍速持續 10 秒，第二層的人改第三層，並釋放編解碼器。
- **降一層**：收看端 `fail`（`mse`、`append`、`quota`）、第 3 次 `quota`、入口估計 > 10 秒、定位 10 秒逾時、全房等待的降層，都照「第一層 → 可用的第二層 → 第三層」；收看端送 `fail` 後等房主的新 `config`，5 秒沒有下文才自己回第三層。`fail { reason: 'position' }` 照附錄 F §2 直接第三層。
- **快取**（192 MiB）：滿了先清離最近被要的位置最遠、在 `[E − 30 秒, E + 24 秒]` 以外的段。
- **不可重現**：已公布的段被清出快取後若又被要，房主回 `nack` 並開新的 config（第二層的收看者重新握手），不再當成協定錯誤。編碼器輸出的 `decoderConfig`（SPS／PPS）改變時同樣開新 config，舊的 init 與段不再使用。
- `config.tier = 'transcode'`；`member:status.tier = 'transcode'`；房主成員列表顯示「轉碼」，收看端右上角顯示「轉碼」。
- **尚未實作**：Windows 硬體在高 QP 時改試軟體編碼（附錄 A §7 的建議）。

## 9. 經 TURN（中繼）的上限與提示（T-148，ADR 0007 附錄 H）

- **路徑判定只有一份**：`features/transport/common/path.ts` 的 `peerPath(pc, restarting)`（ICE 連通且選中的 pair 兩端都不是 `relay` ⇒ `direct`；任一端 `relay` ⇒ `relay`；ICE restart 中、沒連通或讀不到 ⇒ `unknown`）。房主的原片閘門（`HostPeerLink.path()`）、第三層上限與收看端的 `ViewerPeerLink.path()` 都用它。
- **第三層經 TURN 的影像上限**：房主開「原片直送」時（傳輸層有 `passthrough` 選項），某位收看者的路徑判為 `relay`，房主就把他的影像 `maxBitrate` 壓到 `min(房間畫質, 8 Mbps)`（shared 的 `RELAY_MAX_BITRATE`，與第二層的 `RELAY_VIDEO_BPS` 是同一個值）；判為 `direct` 時恢復房間畫質；`unknown`（ICE restart、斷線中）維持上一次的判斷。換片 `replaceTrack`、`setQuality`、ICE restart 的 offer 都經過同一個套用函式，所以上限不會被覆蓋。原片直送關閉時傳輸層行為不變（附錄 H：第三層的現行行為不變）。
- **房主成員列表**：路徑為 `relay` 的收看者顯示「中繼・轉碼 {解析度}」或「中繼・即時轉播 {解析度}」。解析度：第二層取轉碼目標高度；第三層取房間畫質的目標高度（「原片」時取片源高度），格式 `1080P`。中繼的判斷只在房主本機。
- **收看端提示**：自己對房主的路徑是 `relay`、而且房主已送過 `config`（第二層或第三層）時，在畫面上方顯示：
  - 第二層：「你的網路無法和房主直接連線，正透過中繼伺服器觀看，畫質改為 {解析度}・{位元率}（轉碼）。」解析度、位元率取 `config` 的 `height`、`videoBitrate`。
  - 第三層：「…畫質改為 {解析度}・{位元率}（即時轉播）。」解析度取 `<video>.videoHeight`（等同 `getStats()` 的 `frameHeight`，還沒有畫面時省略）；位元率是 `min(房間畫質, 8 Mbps)` 的目標值；房間畫質是「原片」時顯示「上限 8 Mbps」。
  - 位元率格式 `8 Mbps`（取到小數一位、去掉 `.0`）。路徑變回 `direct` 時提示消失。
- **限制**：房主開了原片直送但 `pt-ctl` 從沒開成時，收看端不知道房主的設定，不顯示提示（上限照樣生效）。
