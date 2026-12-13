# ADR 0007 附錄 B：協定與封裝（T-140）

> **ADR 0007 已採用（2026-11-29）**：由 T-141～T-147 依序搬進正式規格（先改規格與 shared，再改實作）。同步、背壓與選層規則見附錄 C。**第七版起資料改為固定片段表、收看端主動要，不論是否開啟種子式散布**：本附錄哪些條文沿用、哪些被取代，以[附錄 F §1](0007-appendix-f-swarm-protocol.md) 的對應表為準。

## §1 頻道與識別碼

- 只在 **P2P 模式**使用。房主建立每位收看者的 `RTCPeerConnection` 時，在第一次 offer 前開 `pt-ctl`（JSON，可靠有序）。資料頻道 `pt-data`（二進位，可靠有序，`binaryType = 'arraybuffer'`）由房主另開，可在同一連線上替換。
- 識別碼：

  | 識別 | 意義 | 何時更新 |
  | --- | --- | --- |
  | 連線 | 這條 `RTCPeerConnection` 及其頻道 | 重建連線（房主或收看者重連、切模式）。舊連線的頻道全部關閉，回呼以物件身分判斷後忽略 |
  | `config` | 片源＋層級＋封裝組態（MIME、init segment、時間位移） | 換片、換層、第二層換畫質、第二層編碼器 `decoderConfig` 改變、`hvc1` 改為 `hev1` 等。每個 config 有自己的 init segment 與 SourceBuffer 組 |
  | `epoch` | 同一 config 內的定位 | 房主跳轉、對這位收看者重新定位 |
  | `dataId` | 目前有效的 `pt-data`（其 `RTCDataChannel.id`） | 開新的 `pt-data`（附錄 C §4 排空逾時） |

  `config`、`epoch` 為房主配發的遞增整數，在同一連線內不重複。
- **ICE restart**（同一連線）：識別碼不變；收看端重新對時。中斷超過 5 秒才恢復時，房主為這位收看者開新 epoch。
- 版本：`PASSTHROUGH_VERSION = 1`，在 `hello` 中；不一致就走第三層。

## §2 二進位分塊（`pt-data`）

每則 = 16 bytes 標頭＋資料，整則 ≤ `chunk`。`chunk` 由**房主**決定（`min(64 KiB, 房主端 sctp.maxMessageSize)`），放在 `position` 訊息裡；兩端都用這個值計算片段上限 `min(4 MiB, 256 × (chunk − 16))`，收看端不用自己的 `maxMessageSize`（兩端可能不同）。驗收含兩端 `maxMessageSize` 不同的情況。欄位 big-endian：

| 位移 | 長度 | 欄位 | 說明 |
| --- | --- | --- | --- |
| 0 | 1 | `kind` | 1 = init segment，2 = 入口片段，3 = 續接片段，4 = 送完標記（該軌在本 `(config, epoch)` 已送到結尾，`count = 1`、沒有資料） |
| 1 | 1 | `track` | 0 = 影像，1 = 音訊 |
| 2 | 2 | `count` | 這個片段共幾塊，1～256 |
| 4 | 4 | `config` | |
| 8 | 4 | `epoch` | init 也帶當次 epoch（§4 第 5 步） |
| 12 | 2 | `seq` | 片段序號（16 位元，回繞）；同一片段的塊相同 |
| 14 | 2 | `index` | 0 起 |

規則：

- 收看端只接受目前 `dataId` 頻道上、`(config, epoch)` 等於目前已 `ready` 那一組的塊（init 也一樣）；其他一律丟棄，也不計入累計值。**房主只在收到對應的 `ready` 之後才送資料**（§4），所以正常情況不會有資料先於宣告到達。
- 同一片段的塊必須連續、`index` 依序、`count` 不變；`index = count − 1` 即完成。片段未完成就換了 `(kind, track, seq)` → 丟棄未完成部分（房主跳轉時會中途放棄）。
- 片段上限（封裝後，含 `moof`／`mdat`）：**所有片段**都 ≤ `min(4 MiB, 256 × (每則大小 − 16))`，沒有例外；影像片段另限 2 秒。單一 sample 封裝後超過這個值就停用該片源的第一、二層（4K 的單張 I 幀通常遠小於 4 MiB）。
- 收看端的組裝中與待附加資料共用 16 MiB 硬上限。組裝時**逐塊**累計片段大小，超過 `min(4 MiB, 256 × (每則大小 − 16))` 立即判定違規（驗收：剛好等於上限可收、多 1 byte 判違規）。標頭不合法、`count` 超限、`index` 跳號、片段超限、超過硬上限 → 協定錯誤（§7）。

## §3 輸出時間軸

已拆到 [附錄 B §3：輸出時間軸](0007-appendix-b3-timeline.md)（MP4 edit list、MKV DTS 推導、封裝位移、影音共同有效區間、入口）。

## §4 `pt-ctl` 訊息與握手

**握手**（所有期限從房主送出起算）：

1. 頻道開啟 → 收看端 5 秒內送 `hello`。
2. 房主送 `probe { config, video, audio }` → 收看端 3 秒內回 `probeResult`。快速連換片時，只有最後一個 config 的回覆有效。
3. 房主決定層級後送 `config`（欄位以下方訊息表為準；`live` 時沒有 MIME，收看端改用 `srcObject`）。收看端建立 MediaSource 與該 config 的 SourceBuffer。
4. 房主送 `position`（欄位以下方訊息表為準；`entry` = 入口的輸出時間，附錄 C §3；`chunk` 見 §2）。收看端清掉該 config 的緩衝：若 MediaSource 已因 `endOfStream()` 進入 `ended`，先對各 SourceBuffer `remove()`（MediaSource 會回到 `open`），等 `updateend` 後再 `abort()` 重設剖析器（`abort()` 也會重設 append window），**重新套用兩軌的 append window**：影像 `[0, ∞)`、音訊 `[audioStart, audioEnd)`，然後回 `ready { config, epoch, dataId }`。新 config 為 5 秒內，同一 config 的新 epoch 為 3 秒內。
5. 房主收到相符的 `ready` 才開始送這組資料，**每次都先送一份帶當次 `(config, epoch)` 的 init segment**，再送入口片段。重複附加相同的 init 對 MSE 無害；這樣跳轉或換頻道時，送到一半的舊 init 被丟棄也不會漏掉。
6. 收看端失敗時送 `fail { config, reason }`，房主依 `reason` 處理：`mse`（建立 MediaSource／SourceBuffer 失敗）、`append`（附加或解碼失敗）、`quota`（同一 config 第 3 次 quota，附錄 F §2）→ **降一層**（第一層 → 可用的第二層 → 第三層；第二層的 config 不同，可能可行）；`position`（定位握手 3 次沒回應，附錄 F §2）與其他原因 → **直接第三層**。

任一步逾期 → 改第三層（握手失敗不經第二層；一般的「降一層」順序是第一層 → 可用的第二層 → 第三層，附錄 C §3）。換 `pt-data` 也走第 4 步（新的 `dataId`），收看端收到 `position` 後才接受新頻道的資料。

收看端 → 房主：

| type | 內容 |
| --- | --- |
| `hello` | `{ version, caps: { mse: 'mse' \| 'managed' \| 'none', h264: boolean, platform } }` |
| `ping` | `{ t0 }` |
| `probeResult` | `{ config, video: boolean, audio: boolean }` |
| `ready` | `{ config, epoch, dataId }` |
| `fail` | `{ config, reason }` |
| `status` | `{ config, epoch, dataId, presentedTime, aligned, receivedBytes, appendedBytes, aheadBytes, aheadSeconds, buffered: { video, audio }, state: 'awaitingClick' \| 'buffering' \| 'playing' \| 'paused' \| 'stuck', driftMs, seekId, lagMs, readyWaitId, nextIndex: { video, audio } }`；`aligned` 見附錄 C §3，`seekId`、`lagMs`（落後量，≥ 0，沒有有效對時為 null）、`readyWaitId` 見附錄 I；`nextIndex` 是本 epoch 每一軌下一個待附加的時段序號（無聲片沒有 `audio`；附錄 D §4 全房等待重排用）；`buffered` 每軌最多 4 段 `[start, end]`（輸出時間） |
| `quota` | `{ config, epoch }` |
| `streaming` | `{ config, on: boolean, buffered? }` |
| `retry` | `{ config }` |

房主 → 收看端：

| type | 內容 |
| --- | --- |
| `pong` | `{ t0, t1 }` |
| `probe` | `{ config, video, audio }`（候選 MIME，含 codecs；無聲片沒有 `audio`） |
| `config` | `{ config, tier: 'passthrough' \| 'transcode' \| 'live', reason?, video?, audio?, offset, start, end, audioStart?, audioEnd? }`；`start`／`end` 為影音共同有效區間（輸出時間，§3），只用於收看端的緩衝與片尾判定（附錄 C §1「片尾」），不設 `MediaSource.duration`；有音軌時另帶 `audioStart`／`audioEnd`（音訊有效區間，用來設音訊 append window），無音軌時省略 |
| `position` | `{ config, epoch, dataId, entry, chunk }` |
| `state` | `{ config, epoch, playing, ended, mediaTime, hostClock, rate }`；`ended` = 房主 `<video>` 已自然播完 |

- 房主只採用 `(config, epoch, dataId)` 都是目前值的 `status`；累計值的檢查見附錄 C §4。
- **控制頻道背壓**：單則 ≤ 16 KiB。`pt-ctl` 的 `bufferedAmount` > 16 KiB 時，雙方都不再排入可替換的訊息（`status`、例行 `state`、`ping`），只保留最新一份待送；不可替換的訊息（`config`、`position`、`ready`、`fail`、`quota`）照送。
- 速率上限：每個方向每秒 100 則（含恢復後集中送達的量）；收看端送出房主專用 type（或反之）計一次違規，3 次即協定錯誤。

## §5 Sample entry 與 codec 字串

| 片源 | sample entry | 設定 box | codec 字串 |
| --- | --- | --- | --- |
| H.264 | `avc1` | `avcC` | `avc1.PPCCLL`（取自 `avcC`） |
| HEVC | `hvc1` 或 `hev1`（規則見下） | `hvcC` | 前綴與 sample entry 相同 |
| AAC | `mp4a`（OTI 0x40） | `esds` | `mp4a.40.<AOT>` |
| MP3 | `mp4a`（OTI 0x6B） | `esds` | `mp4a.6B` |
| Opus | `Opus` | `dOps` | `opus` |
| FLAC | `fLaC` | `dfLa` | `flac` |

**HEVC 的 `hvc1`／`hev1`**（mediabunny 的 codec 字串一律回報 `hev1`，不能用它判斷）：

- 預設封成 **`hev1`**，樣本內的參數集原樣保留。Chrome、Android、Firefox 收看者用這個 config。
- 收看端只收 `hvc1`（`probeResult` 顯示 `hev1` 不支援、`hvc1` 支援，例如 Safari）時，另開一個 `hvc1` config 給他：封裝時逐樣本檢查，**與 `hvcC` 位元組完全相同**的 VPS／SPS／PPS NAL 從樣本中移除；遇到不同的參數集就無法維持 `hvc1`，該收看者降層。
- MP4 來源本來就是 `hvc1` 時同樣逐樣本檢查（規範上不應有樣本內參數集，有就照上一條處理）。

**T-138**：`features/source/`（GPT）對外提供 T-138 的偵測結果與「按需修補」函式。偵測為「標頭 Main 10、實際 8-bit」時，**不論房主本機是否能直接播**，拆檔器都讀修正後的零複製 Blob（房主本機仍可播原檔）。修補不可用（T-138 的降級條件）時照常送原片；收看端解碼失敗就回 `fail`，該收看者降層。

**第二層輸出**：`VideoEncoder` 設 `avc: { format: 'avc' }`（length-prefixed，與 MP4 樣本格式相同；原型用的 Annex B 只是為了解析 QP）。`avcC` 與 codec 字串取自輸出 metadata 的 `decoderConfig`；`decoderConfig` 中途改變（例如編碼器重設）就開新 config。

**音訊**：選第一條收看端支援的音軌；AC-3／E-AC-3／DTS／TrueHD 不解碼（ADR D5，使用者 2026-11-27 決定先不做）；全部不支援就只送影像並提示。

## §6 房主上傳（P2P，Mbps，穩態 1.0～1.5 倍）

| 片源 | 1 人 | 3 人 | 7 人 |
| --- | --- | --- | --- |
| 1080P 8 Mbps | 8～12 | 24～36 | 56～84 |
| 4K 25 Mbps | 25～38 | 75～113 | 175～263 |
| 4K 40 Mbps | 40～60 | 120～180 | 280～420 |

實際以附錄 C §5 的房間預算分配。

## §7 退路與協定錯誤

| 情況 | 處理 |
| --- | --- |
| `pt-ctl` 10 秒內沒打開、SCTP 被拒 | 該收看者第三層（媒體軌照舊） |
| 握手任一步逾期、`fail { reason: 'position' }` 或未知原因 | 改第三層（附錄 F §2） |
| `fail { reason: 'mse' \| 'append' \| 'quota' }` | 降一層（§4 第 6 步） |
| 版本不符、協定錯誤（§2、§4、附錄 C §4 的累計值檢查） | 關閉 `pt-ctl` 與 `pt-data`，第三層；同一連線不再嘗試 |
| 送出 `position` 後 10 秒仍未對齊（不計房主暫停與 `awaitingClick`，附錄 F §2） | 降一層（附錄 C §3） |
| 收看者被踢、離開、連線結束 | 房主關閉連線與頻道，丟棄該收看者的**連線狀態**；以 `memberId` 計的次數（附錄 I §7、D8 的降層紀錄）保留到本次直播結束 |

## §8 `protocol.md` 變動（各任務搬入）

- `MemberStatus` 加選填欄位（`memberStatusSchema` 是 `z.object`，舊版略過未知欄位；T-149 已升 v3，見 §8）：`tier?: 'passthrough' | 'transcode' | 'live'`、`driftMs?: number`（正值＝收看端超前房主）。
- **伺服器要改**：`apps/signal/src/signaling/process.ts` 目前逐欄重組 `member:status` 再轉給房主，要加上這兩欄。
- **是否升版依向後相容判斷**：`roomInfoSchema` 本身是 `z.object`（舊版略過新欄位），但 `qualitySchema` 是 `strictObject`。單看相容性，加選填欄位不必升版；T-149 已把 `PROTOCOL_VERSION` 升到 3，讓舊分頁 `auth` 時收到 `4400`、重新整理，確保同房的人都用支援原片直送的版本。

- **種子式散布（T-146）**：訊息與條件見附錄 G §6。收看者之間的信令用新的 `peer:signal`（不沿用 `signal`，避免舊版收看端誤收）；`signal` 的「收看者只能送給 host」不變。伺服器不記錄信令內容。`AGENTS.md` 的對應句子在採用時由協調者更新。

## §9 `streaming.md` 變動（各任務搬入）

1. **新增 §10「原片直送」**：ADR D2～D6、本附錄與附錄 C。
2. **§2 畫質**：選「原片」或不低於片源 → 第一層；低於片源 → 第二層；第三層才用 `scaleResolutionDownBy`。畫質面板新增「上傳頻寬」。
3. **§3 P2P**：房主在第一次 offer 前開 `pt-ctl`；第一、二層收看者的媒體暫停規則（附錄 C §5）。
4. **§6 模式切換**：切到轉發時全部第三層、撤銷所有收看者配對；切回 P2P 時重新分配。
5. **§7 收看端播放**：`passthrough`／`transcode` 用 MediaSource（iOS 用 ManagedMediaSource 並設 `disableRemotePlayback = true`），`live` 用 `srcObject`；切換前先清掉另一種來源。「點擊開始觀看」不變。
6. **§8 統計**：`member:status` 帶 `tier`、`driftMs`；第一、二層的 `bitrateKbps` 取 `pt-data` 收到速率。
7. **§9 傳輸層契約**：房主端每位收看者的 DataChannel 掛勾、媒體暫停旗標；收看端暴露 DataChannel。介面在 T-141 由 Claude 與 GPT 協調定案（ADR D10）。
