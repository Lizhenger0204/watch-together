# 規範：收看者之間的信令與配對（T-146）

> 依 [ADR 0007 附錄 G](../decisions/0007-appendix-g-swarm-signaling.md)（2026-11-29 已採用）。本檔是 [protocol.md](protocol.md) 的一部分：訊息 schema 在 `packages/shared` 的 `schemas/swarm.ts`，伺服器純邏輯在 `apps/signal/src/signaling/swarm.ts`。種子式散布本身（排程、轉送、提示）是 T-147，不在本檔。

## 1. 規則

- 既有 `signal` **不變**：收看者只能送給房主。收看者之間的信令一律用獨立的 `peer:signal`，舊版收看端不會把它當成房主的 offer。
- **只有房主登記、伺服器確認有效的配對**，才轉送收看者之間的信令。IP 規則與可驗收的承諾見附錄 G §4：伺服器只把 SDP／candidate 交給已驗證、當下對這個房間與目標連線有授權的成員。
- 伺服器不記錄 `peer:signal.data`，錯誤訊息與關閉原因也不帶 SDP、candidate 或 IP。

## 2. 連線 ID 與能力宣告

- **`connId`**：每條 WebSocket 在 `auth` 成功時，由伺服器配發 128 位元隨機值（32 個小寫十六進位字元），和 `memberId` 一起寫進休眠 attachment。一條已驗證的連線一個，不重複使用；重連就是新的 `connId`。`connId` 不是憑證。
- **`swarm:hello { version }`**：新版收看端在 `auth` 成功後送出（目前 `version: 1`）。伺服器記在這條連線的 attachment，接著對房主送一次 `room:members`。沒宣告的連線（舊版）不會被配對，也永遠收不到 `peer:signal`。房主送的 `swarm:hello` 忽略。
- **房主收到的成員資訊**（`room:snapshot`、`room:members`）：每位**在線收看者**多兩個欄位 `connId`（目前那條連線）與 `swarm`（那條連線是否宣告過 `swarm:hello`）。收看者收到的成員資訊沒有這兩個欄位。

## 3. 直播世代 `liveId`

- 房間狀態記 `liveSeq`（只增不減）。只在「未開播 → 開播」的 `stream:status` 被接受時配發 `liveId = liveSeq + 1`；直播中更新片名等 `live: true` 的訊息**不**換世代。
- 直播中的 `StreamInfo` 帶 `liveId`（`stream:status` 廣播與 `room:snapshot` 都有）；開播的 `ack` 也帶 `liveId`。停播、房主斷線或重新連線後 `StreamInfo` 回到未開播，沒有 `liveId`。
- 世代改變時，在同一筆交易撤銷所有舊配對（每筆配對都記下它的 `liveId`）。

## 4. 配對狀態

`RoomState.swarm = { on, nextPairId, pairs: [{ pairId, a, aConn, b, bConn, liveId }] }`，在既有的 `changes` 佇列內讀寫，與席位同一筆交易提交。`pairId` 是房內遞增的正整數，不重複使用。

**配對有效**（轉送 `peer:signal`、回 `swarm:valid` 都用這同一個判斷）：`swarm.on`、`mode` 是 `p2p`、正在直播、配對的 `liveId` 等於目前的 `liveId`、`a`／`b` 都還是本房的收看者、兩人**此刻**的連線就是登記的 `aConn`／`bConn`（都在線，也都宣告過 `swarm:hello`）。

**撤銷（reconcile）**：每次房間狀態要提交時，伺服器用「提交後的狀態＋提交後仍在的連線」重新檢查所有配對，不再有效的在同一筆交易刪除，提交後送 `swarm:unpaired { peer, pairId }` 給雙方仍在線的登記連線。所以以下情況都和觸發的變更同一筆交易撤銷：踢出、離開、任何原因的斷線（正常關閉、錯誤、心跳逾時 `4410`、被新連線取代 `4000`）、房主重新連線、停播、換直播世代、關閉模式、切到轉發。不在 P2P 直播中時 `swarm.on` 一律改為 `false`；之後重新開播，房主要再送 `swarm:mode { on: true }`。Durable Object 建立（含休眠喚醒）時也用現存的休眠連線做一次同樣的檢查。

## 5. 訊息

### 房主 → 伺服器（只有房主能送，其他人回 `FORBIDDEN`）

| type | payload | 處理 |
| --- | --- | --- |
| `swarm:mode` | `{ on: boolean, reqId? }` | `on: true` 只在 P2P 直播中接受，否則回 `ack { ok: false, code: 'STREAM_NOT_LIVE' }`。`on: false` 撤銷全部配對。 |
| `swarm:pair` | `{ a, aConn, b, bConn, liveId, reqId? }` | 見下。 |
| `swarm:unpair` | `{ a, b, pairId, reqId? }` | `pairId` 等於這兩人目前那一對才撤銷，否則不動（避免延遲的撤銷取消新配對）；兩種情況都回 `ack { ok: true }`。 |

`swarm:pair` 在佇列內檢查：模式已開、P2P 且正在直播、`liveId` 等於目前的直播世代、`a ≠ b`、兩人都是本房在線的收看者、此刻的連線就是 `aConn`／`bConn` 且都宣告過 `swarm:hello`。任一不符回 `ack { ok: false, code: 'BAD_REQUEST' }`、不建立配對（延遲到達的舊指令因此不會生效）。通過時，同兩人已有的舊配對一併撤銷（舊的送 `swarm:unpaired`），新配對**先提交**，再回房主 `ack { ok: true, pairId }`，再對雙方送 `swarm:paired { peer, pairId }`。

### 收看者 → 伺服器

| type | payload | 處理 |
| --- | --- | --- |
| `swarm:hello` | `{ version }` | §2。 |
| `swarm:check` | `{}` | 回 `swarm:valid { pairs: [{ peer, pairId }] }`：這條連線此刻有效的全部配對（§4 的判斷）。 |
| `peer:signal` | `{ to, pairId, data: SignalData }` | 實際送出前確認：配對存在、`pairId` 相符、送方是配對的一方而且是用登記的那條連線送的、配對有效（§4）。通過就送 `peer:signal { from, pairId, data }` 到對方**登記的那條連線**。 |

`peer:signal` 只要授權不通過（對方不存在、不在線、沒配對、`pairId` 過期、`connId` 不符、沒宣告 `swarm:hello`、模式已關、不在直播），一律回 `error { code: 'FORBIDDEN', message: '不能傳送信令給這位成員' }`，同一句訊息、不透露原因。格式錯誤照通用規則回 `BAD_REQUEST`。房主送 `peer:signal`、`swarm:check` 也回 `FORBIDDEN`。

### 伺服器 → 收看者

`swarm:paired { peer, pairId }`、`swarm:unpaired { peer, pairId }`、`swarm:valid { pairs }`、`peer:signal { from, pairId, data }` 都只送到配對紀錄裡那條 `connId` 的 WebSocket，不是「這位成員目前的任一連線」。

## 6. 收看端的責任（T-147 實作）

附錄 G §3 第 5、7 點：`memberId` 較小的一方發 offer，3 秒、8 秒沒收到 answer 就重送同一份；收看端只接受與目前配對相符的 `pairId`；收到不認得 `pairId` 的 `peer:signal` 立刻送 `swarm:check`（這則先暫存 2 秒），另外每 30 秒、以及 `pt-ctl` 或 WebSocket 恢復時也送；依 `swarm:valid` 關閉不在清單裡的連線、建立清單裡還沒建立的；自己的 WebSocket 一重連就關閉所有收看者之間的連線。收看者之間只用 STUN，不給 TURN。
