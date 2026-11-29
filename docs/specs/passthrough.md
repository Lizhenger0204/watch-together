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
