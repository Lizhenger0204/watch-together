# P2P 轉碼傳輸（ADR 0007 第二層）

> 依 [ADR 0007](../decisions/0007-passthrough-streaming.md)（2026-11-29 已採用）。本檔由 T-141～T-147 依序把附錄的規則搬進來；**未被本規範與 T-150 取代的部分以附錄為準**（附錄 B 協定與封裝、C 同步與選層、F 片段請求、H 經 TURN、I 全房等待）。第三層（現行即時編碼）見 [streaming.md](streaming.md) §1～§9。

## 1. 模組位置

| 位置 | 內容 | 任務 |
| --- | --- | --- |
| `features/transport/peer-link.ts` | 傳輸層掛勾：房主每條連線的 `pt-ctl`／`pt-data`、媒體暫停旗標；收看端的 DataChannel（streaming.md §9「轉碼傳輸掛勾」） | T-141 |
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

見 [passthrough-demux.md](passthrough-demux.md)（原文搬出，條文未改）。

## 4. 已定案的實作選擇（T-141、BUG-005）

- **入口間距**：只要求「開頭 10 秒內有入口」（附錄 B §3「片源在 10 秒內找不到可用入口」）。之後入口之間的間距不擋片源，由附錄 C §3 的估計（> 10 秒降層）處理，避免 x264 預設（keyint 250、23.976 fps ≈ 10.4 秒）整支片被停用。
- **封裝位移 O** 取整數秒，兩軌共用，任何 timescale 都能精確表示。
- **時段邊界** `b_i`：一般續接段取第 i 段起所有影像 sample 的最小 PTS；入口段取該入口 sample 本身的 PTS（讓帶 RASL 前導畫面的 HEVC CRA 與瀏覽器 `buffered` 起點一致）。音訊依 PTS 放進 `[b_i, b_{i+1})`。

## 5. `pt-ctl` 訊息（T-142 起實作；zod schema 在 `features/passthrough/protocol/messages.ts`）

欄位以附錄 B §4、F §4、I 為準，下面列出 T-142 實作的子集與實作上的定案。所有訊息單則 ≤ 16 KiB；`status`、`state`、`ping` 是可替換訊息（控制頻道 `bufferedAmount` > 16 KiB 時只保留最新一份）。

| 方向 | type | 實作上的定案 |
| --- | --- | --- |
| 收看者 → 房主 | `hello` | `{ version, chunk, caps: { mse, h264, platform } }`；`version` = `PASSTHROUGH_VERSION`（目前 3：BUG-016 第三次加入 `config.tier = 'pending'`，舊版收看端解析不了，所以升版；版本不符照舊以 `caps` 改第三層）；`chunk = min(64 KiB, 自己的 sctp.maxMessageSize)` |
| | `probeResult` | `{ config, video, audio }`；有音軌但 `audio = false` 時房主改第三層 |
| | `ready` | `{ config, epoch }`；`epoch` 由收看端配發、遞增；開新 epoch 時**先**送再清緩衝 |
| | `req`／`cancel` | `index = null` 表示 INIT；`pieces = [a, b)`；`reqId` 在同一條連線內遞增 |
| | `status` | 附錄 B §4 欄位；`nextIndex: { video, audio? }`；T-142 的 `readyWaitId` 一律 null（全房等待在 T-143） |
| | `fail` | `reason`：`mse`、`append`、`quota`、`position`（T-144 前第二層不可用，全部改第三層） |
| | `quota`、`streaming`、`ping` | 同附錄 |
| 房主 → 收看者 | `probe` | `{ config, video: MIME, audio?: MIME }` |
| | `config` | `tier: 'transcode'` 時帶 `chunk`、`video`／`audio`（`mime`、`init: { size, pieces }`）、`offset`（整數秒 O）、`start`、`end`、`audioStart`／`audioEnd`、`bitrate`、`frame`、`lastFrame`、`segments`，以及送出影像的 `height`（像素）與 `videoBitrate`（bit/s，第二層是預估值，見 passthrough-transcode.md「預估位元率」；T-148，附錄 H 的收看端提示用）；`tier: 'live'` 時只有 `reason`；`tier: 'pending'`（BUG-016 第三次，`hello.version` 3 起）時只有 `reason`（目前只有 `transcode-preprocess`）：房主正在預處理片源，收看端停用舊的第二層資料、不改接 WebRTC，顯示等待畫面「房主正在處理影片」，等下一則 `config` |
| | `segtable` | `{ config, page, first, segs: [[start, end, flags], …], last }`，每頁最多 300 列 |
| | `seg` | `{ config, index, tracks: [{ track, size, pieces: [sha256…] }] }`；T-142 沒有 `sources`（來源只有房主） |
| | `position` | `{ config, epoch, entry, until, rateHint }`；`entry` 是入口段的**時段序號** |
| | `state` | `{ config, seekId, playing, ended, mediaTime, hostClock, rate, seekTarget, waitId, waitingFor }` |
| | `nack`、`reposition`、`pong` | 同附錄 |

## 6. 第二層的流程與退路（T-150）

- P2P 一律交出傳輸層掛勾、開 `pt-ctl`、分析片源並走第二層。第二層不可用才退第三層並顯示原因。T-150 移除第一層及其開關。
- 房主：`HostSession.passthrough`（`PassthroughHost`）在 P2P 一律分析片源（`resolvePassthroughSource` → `openSource`），每次換片配發新 `config`；每條連線一個 `HostPeerSession`。
- 收看端：`ViewerSession.passthrough`（`PassthroughViewer`）一律接上 P2P 連線；沒收到 `probe` 時維持第三層。`tier = 'transcode'` 時播放器不綁 `srcObject`，`<video>` 交給 MSE。
- 退回第三層（房主清媒體暫停旗標、送 `config { tier: 'live' }`）：hello 5 秒、probe 3 秒、路徑 5 秒、ready 5 秒、定位 10 秒（不計房主暫停與等點擊）逾期；`fail`；協定錯誤；`pt-ctl` 關閉；5 秒沒有 `status`／`ping`；路徑為 `relay`（第二層 ≤ 8 Mbps 例外，見 §9）。收看端在 `pt-ctl` 關閉或 5 秒沒有 `state`／`pong` 時自己改回 `srcObject`。
- BUG-010：多人同時快補時，每路上限再取 60 Mbps 與原上限的較小值；單路保留 100 Mbps 上限，穩態與雙水位照常運作。送出前確認下一則訊框不會讓資料頻道的佇列超過 256 KiB。
- 房主送出資料時，若 `pt-data` 或 `pt-ctl` 的背壓持續兩秒未退，先為這位收看者重建一次 P2P 連線，使兩條 SCTP 頻道都能重新建立。重建沿用房主時鐘、片源和畫質，以 60 Mbps 送出上限從目前播放位置開始追趕。若同一次自動重連後再次卡住，改即時轉播並回報 `data-stalled`。其他收看者仍用各自的連線。
- 速率：依附錄 C §4 條件 1 的雙水位配速（超前量低於下限快速補、中間 1.0 × `b_k`、到上限暫停送）；有預算分配時另受 §7 上限。

## 7. 選層、層級回報與全房等待（T-143）

- **種子式散布**（T-147）預設關閉，由房主在 P2P 串流設定開啟。
- **上傳頻寬與送出配速上限（使用者決定 2026-12-01）**：串流設定中由房主自選（20／50／100／200／500／1000 Mbps，預設 100），儲存在 `localStorage` 的 `passthroughUploadMbps`，重新整理後保留。房間預算 = × 0.7，依附錄 C §5 以 `1.1 × b` 預留並依加入順序放進 `0.8 B`；放不下轉碼的人改第三層（原因 `budget`），經 TURN 的人先扣預留（附錄 H）。換上傳頻寬、有人加入／離開／對齊／改層時重新分配。**送出配速採雙水位（使用者決定 2026-12-02，類似 Twitch，取代「全片平均 × 1.0」與「跟著片子走＋1.05 倍」）**：收看端最新 `status.aheadSeconds` 低於下限 `min(10 秒, LEAD_S)` 時**快速補**（用預算上限送，快速補的人平分其他人沒用到的預算）；介於下限與上限之間依時段局部位元率 `b_k` 的 1.0 倍送；達到上限 `LEAD_S` 時**暫停送**。起播（開播、跳轉、中途加入）通常要先有 4 秒超前量；緩衝位元組上限較小時，照附錄 C §2 依局部位元率下調，最低 1 秒。單條 `pt-data` 100 Mbps 節流上限保留，避免灌爆 Chrome `dcsctp`。開啟種子式散布時，單一收看者來自房主與所有鄰居的總接收也照同一套水位（附錄 D §4）。細則見附錄 C §4 條件 1、§5。
- **層級回報**：收看端每 5 秒的 `member:status` 帶 `tier`（`transcode`／`live`）與 `driftMs`（protocol.md `MemberStatus`）；第二層的 `bitrateKbps` 取 pt-data 的收到速率。伺服器逐欄轉給房主。
- **房主成員列表與降層原因**：在房主本機依引擎的層級與 `reasons` 顯示：
  - `transcode` →「轉碼」（經 TURN 時加前綴「中繼・轉碼 {解析度}」）、`pending` →「轉碼準備中」。
  - `live` →「即時轉播（{原因}）」（經 TURN 時為「中繼・即時轉播 {解析度}（{原因}）」），把引擎的 `reason` 轉成可讀繁體中文（如 `no-source` 片源不支援轉碼、`budget` 房主上傳預算不足、`codec` 裝置不支援片源編碼、`relay` 經中繼伺服器、`entry` 找不到合適關鍵影格、`transcode-*` 轉碼不可用或太慢（細分見 §8）、`timeout-*` 連線或定位逾時、`fail-*` 播放或解碼失敗、`ctl-closed`／`silent` 資料頻道中斷、`data-stalled` 資料頻道重連後仍無法送出、`caps` 瀏覽器不支援、`protocol` 協定錯誤）。當 `reason` 為 `no-source` 且房主本機有具體 `sourceIssue`（或尚未載入片源）時，房主成員列表與串流設定一併呈現具體說明與原因碼。
  - 房主側欄的串流設定顯示片源分析失敗與降層原因。片源分析失敗時附具體說明與原始原因碼。
- **收看端提示**：
  - 轉發模式或未建立 `pt-ctl` 時，右上角不顯示層級標籤。
  - P2P 建立 `pt-ctl` 後，右上角持續顯示「轉碼」或「即時轉播（{原因}）」。
- **改設定／換片後重新選層**：房主在直播中調整房間畫質、調整上傳頻寬或換片時，先前已落到第三層的收看者（排除 `protocol`、`ctl-closed`、`caps` 等連線或裝置本身不可恢復的情況）會清掉舊降層狀態，以新條件重新執行 `probe` 與預算分配（不需重連）；同條件下運行中降層仍不自動升層。
- **全房等待**（附錄 I）：
  - 房主：`RoomWaitController` 收每則合格 `status`，參與者 = 第二層、本次直播對齊過、不在「點擊開始觀看」。開始等待時引擎暫停房主 `<video>`，`state` 帶 `waitId`／`waitingFor`；準備好後自動播放。**T-154 起只等、不降層**：從加入名單起 15 秒仍未準備好的人移出名單（名單空了就繼續播放），60 秒內不能再觸發，自己追趕；5 分鐘內已讓全房為他暫停 2 次的人，再觸發時不暫停全房、不加入名單（被拒絕的觸發不記次數；這條「每 5 分鐘最多 2 次」保留，使用者 2026-12-12 決定）。兩者都留在第二層，不再有 `wait-*` 降層原因（附錄 I §5、§7）。
  - 房主操作：串流設定顯示「等待 XXX 緩衝中…」與「略過並繼續」「保持暫停」；等待中房主按播放＝略過，跳轉＝取消等待且完成後繼續播放。
  - 收看端：名單上的人急件範圍改為 `[E, min(E + 2 秒, end))`；`readyWaitId` 依附錄 I §4 判定（`presentationTime` 晚於界線、每一軌已附加、同位置跳轉的 `seeked` 後備）。畫面左上角顯示「緩衝中，其他人正在等你」或「等待其他人緩衝」。

## 8. 第二層：只轉碼畫面（T-144、BUG-012、T-151、T-152，ADR 0007 D6）

見 [passthrough-transcode.md](passthrough-transcode.md)（從本節搬出，維持單檔上限；含選層、畫質等級與 QP 轉碼、自動安全上限、試轉與監控、不可用原因、快取）。

## 9. 經 TURN（中繼）的上限與提示（T-148，ADR 0007 附錄 H）

- **路徑判定只有一份**：`features/transport/common/rtc.ts` 的 `peerPath(pc, restarting)`（ICE 連通且選中的 pair 兩端都不是 `relay` ⇒ `direct`；任一端 `relay` ⇒ `relay`；ICE restart 中、沒連通或讀不到 ⇒ `unknown`）。房主的TURN 閘門（`HostPeerLink.path()`）、第三層上限與收看端的 `ViewerPeerLink.path()` 都用它。
- **第三層經 TURN 的影像上限**：P2P 傳輸層有 `passthrough` 選項時，某位收看者的路徑判為 `relay`，房主就把他的影像 `maxBitrate` 壓到 `min(房間畫質, 8 Mbps)`（shared 的 `RELAY_MAX_BITRATE`，與第二層的 `RELAY_VIDEO_BPS` 是同一個值）；判為 `direct` 時恢復房間畫質；`unknown`（ICE restart、斷線中）維持上一次的判斷。**第三層保底下限的例外（使用者 2026-12-09 決定）**：經 TURN 時維持這個 8 Mbps 上限，經 TURN 時下限取 `min(解析度下限, 8 Mbps)`：4K 的 9 Mbps 經 TURN 為 8 Mbps，1080P 經 TURN 仍是 3 Mbps（4K ≥ 9 Mbps 只適用直連；quality-levels.md §2）；路徑改變使寫入的下限改變時同一條連線重新協商（TURN → 直連升回 9 Mbps）。換片 `replaceTrack`、`setQuality`、ICE restart 的 offer 都經過同一個套用函式，所以上限不會被覆蓋。T-152 起 P2P 一律有 `passthrough` 選項，因此 P2P 一律套用這個上限（轉發模式不變）。
- **房主成員列表**：路徑為 `relay` 的收看者顯示「中繼・轉碼 {解析度}」或「中繼・即時轉播 {解析度}」。解析度：第二層取轉碼目標高度；第三層取房間畫質的目標高度（「原片」時取片源高度），格式 `1080P`。中繼的判斷只在房主本機。
- **收看端提示**：自己對房主的路徑是 `relay`、而且房主已送過 `config`（第二層或第三層）時，在畫面上方顯示：
  - 第二層：「你的網路無法和房主直接連線，正透過中繼伺服器觀看，畫質改為 {解析度}・{位元率}（轉碼）。」解析度、位元率取 `config` 的 `height`、`videoBitrate`。
  - 第三層：「…畫質改為 {解析度}・上限 {位元率}（即時轉播）。」解析度取 `<video>.videoHeight`（等同 `getStats()` 的 `frameHeight`，還沒有畫面時省略）；位元率是 `min(房間畫質換算表, 8 Mbps)`；房間畫質是「原片」時顯示「上限 8 Mbps」。T-154 起房主端還會套原片百分比上限（quality-levels.md §1），收看端不知道原片位元率，所以一律寫「上限」。
  - 位元率格式 `8 Mbps`（取到小數一位、去掉 `.0`）。路徑變回 `direct` 時提示消失。
- **限制**：`pt-ctl` 從沒開成時，收看端不知道房主的設定，不顯示提示（上限照樣生效）。
