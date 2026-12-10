# 協定版本紀錄（`PROTOCOL_VERSION`）

從 [protocol.md](protocol.md) 拆出。破壞性變更才升版（protocol.md 開頭）；選填欄位不升版，寫在 protocol.md 的型別註解。

| `PROTOCOL_VERSION` | 內容 |
| --- | --- |
| 1 | 第一版（尚未正式發布）。發布前的修改不升版：ICE 路徑由 `/api/ice` 改為 `/api/rooms/:roomId/ice`（才能驗證是哪個房間的成員）、加入關閉碼表、房主重新連線的流程、連到不存在或已關閉的房間改為接受後以 `4001` 關閉（原本回 HTTP 404）、P2P 信令必填 `data.negotiationId`、條件式加入支援 `existingRoomId` 沿用及 `excludeRoomIds` 防止重複配位、加入可帶 `joinKey` 重試時沿用已配置的席位、換碼 REST 與房主 `RoomInfo` 帶單調遞增的 `inviteCodeVersion`、`Quality` 由三個預設名稱改為解析度／位元率／FPS 三個檔位的物件（T-126；伺服器讀到舊房間存的預設名稱時回到預設畫質）、新增聊天訊息 `chat:send` 與 `chat:message`（T-127；不保留歷史紀錄，每成員每 10 秒限 5 則，長度上限 200 字）、伺服器端心跳逾時 130 秒以 `4410` 關閉並自判定逾時當下起算離線，房主離線滿 100 秒自動移除席位（有收看者則保留房間並提示房主已離開、不再接受新加入，無成員或無人滿 100 秒釋放房間）、新增 `POST /api/rooms/:roomId/leave` 明確退房與成員歸零／無人 100 秒釋放空房規則。 |
| 2 | `Quality` 加入解析度 `1440`／`2160`／`'source'` 與位元率 `25_000_000`／`40_000_000`（T-137，ADR 0004）。舊版客戶端的 `qualitySchema` 無法解析新檔位，會丟掉 `room:snapshot`／`room:updated` 而卡住，因此升版：舊分頁送 `auth { protocolVersion: 1 }` 時伺服器以 `4400` 關閉，客戶端照關閉碼表提示重新整理。伺服器讀取儲存的畫質時仍經 `parseStoredQuality`，無法解析的值回到預設畫質。 |
| 3 | 原片直送與種子式散布（T-141～T-148，ADR 0007）。WebSocket 新增收看者之間的配對與信令 `swarm:*`、`peer:signal`（[swarm-signaling.md](swarm-signaling.md)）、`MemberStatus` 加選填的 `tier`／`driftMs`、`Member` 加 `swarm`；原片直送的 DataChannel 訊息（[passthrough.md](passthrough.md) §5、[swarm-distribution.md](swarm-distribution.md)）的 `config` 加 `height`／`videoBitrate`。欄位多半向後相容；升版是讓舊分頁 `auth` 時收到 `4400`、提示重新整理，確保同房的人都用上支援原片直送的版本（T-149）。 |
| 4 | `Quality` 由 `{ height, bitrate, fps }` 改為 `{ height, level, fps }`（T-151：`level` 為 `'low' \| 'standard' \| 'high' \| 'ultra' \| 'source'`，不再指定 Mbps）。舊版客戶端無法解析新 `Quality`，因此升版以 `4400` 提示重新整理；伺服器讀取舊房間儲存的畫質時經 `parseStoredQuality` 回到預設畫質。**發布說明要提醒**：升到 v4 後，既有房間原本的畫質設定會重設為預設（`1080P`／`標準`／`30`），房主需要重選。 |
| 5 | T-150 移除第一層。`MemberStatus.tier` 與 DataChannel 的 `config.tier` 僅接受 `transcode`、`live`；`pt-ctl` 的 `hello.version` 升至 2。舊分頁以 `4400` 提示重新整理。既有 `Quality` 檔位仍可解析。 |
