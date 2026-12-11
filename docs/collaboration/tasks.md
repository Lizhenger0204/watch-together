# 任務看板

## 規則

- 狀態：`TODO` → `DOING` → `REVIEW` → `DONE`（或 `BLOCKED`）。
- **本檔只在 `main` 上由協調者（主對話，見 ownership.md「對話角色」）修改**。agent 在自己的分支／worktree 裡不要改本檔，避免合併衝突。
- 派工：協調者把任務改為 `DOING` 並 commit 到 `main`，再開 worktree 交給 agent。
- 完成：agent 把交接備註（下面四項）寫在分支最後一個 commit 的訊息內文。協調者合併時把它貼到本檔「交接備註」，狀態改 `REVIEW`；review 通過後改 `DONE`。
  1. 做了什麼（含主要檔案）
  2. 對外介面／訊息有無變動
  3. 已知限制、TODO
  4. 如何驗證（指令或步驟）
- agent 發現需要新任務（缺 spec、需要對方改動）：寫在 commit 訊息或回報給協調者，由協調者新增到看板。
- 任務 `DONE` 後，把它的交接備註與審查紀錄移到 `archive/`（agent 平常不讀），本檔只留進行中的備註與仍有效的決定。
- 新任務編號遞增，不重用。T-001～T-012 屬於已廢棄的 ADR 0001 架構，不再使用。

## 看板（ADR 0002）

已完成的 T-101～T-139 已移到 [archive/tasks-done-t101-t139.md](archive/tasks-done-t101-t139.md)。

| 編號 | 任務 | 負責 | 依賴 | 狀態 |
| --- | --- | --- | --- | --- |
| T-113 | 人工驗收清單（ADR 0002 待驗證項目），做完後交給使用者與朋友實測 | Claude | T-111, T-112, T-122、部署到 Cloudflare | TODO |
| T-140 | 原片直送架構研究（只寫 ADR 0007 與規格草稿、原型實驗，不實作正式功能）：三層傳送＝原片直送（DataChannel＋MSE，收看端同步播放）→ 原片直送＋只轉碼畫面（WebCodecs，音訊原封不動）→ 退回現有 WebRTC 即時編碼；含同步協定、拆檔、流量控制、轉發模式、Windows NVENC 實驗頁。起因：Windows NVENC 1080P 衝不上 8M、4K 軟體編碼掉幀。已合併（`d919ce0`），ADR 0007 已採用；全房等待規則見附錄 I，防呆數值（附錄 I §8）待使用者確認 | Claude Opus（研究、ADR）、GPT（審查） | T-139 | DONE |
| T-141 | ADR 0007 定稿（寫入 2026-11-29 使用者決定、整合 Windows 實測到附錄 A §7）後：跨目錄契約與向後相容掛勾；`passthrough/` 純函式（片段表與請求、時間軸、fMP4、對時與追趕狀態機、入口選擇、預算分配、分框驗證）；hls.js 採用門檻驗證（ADR 0007 D11）。已合併（`4012250`），hls.js 未過門檻改自寫 MSE；GPT 多輪審查、Mac 真 Chrome 複審 42/42 通過，Windows 實機待 T-113 | Claude Opus → GPT（實作）、GPT 第二帳號（審查，Mac） | T-140 | DONE |
| T-142 | 第一層「原片直送」端到端（房主開關，實驗、預設關閉）：片段表、hls.js 或自寫 MSE、同步、跳轉、中途加入、房主重連、TURN 閘門。已合併（`90dbc32`）；MMS 原生、Windows 待 T-113 | GPT（實作）、GPT 第二帳號（審查，Mac） | T-141 | DONE |
| T-143 | 能力回報、房間預算選層、降到第三層、UI 標籤、`member:status` 新欄位、落後 > 5 秒全房等待。已合併（`3517a83`）；開關暫預設關閉（`28c6ccf`） | GPT（實作）、GPT 第二帳號（審查，Mac） | T-142 | DONE |
| T-144 | 第二層：只轉碼畫面（WebCodecs，試速、降層）。已合併（`76e72da`），Gemini Mac 複審通過；Windows 待 T-113 | GPT（實作）、GPT 第二帳號（審查，Mac） | T-143 | DONE |
| T-146 | 收看者之間的信令與配對（`peer:signal`、`swarm:*`，先改 protocol.md 與 shared）。已合併（`72d4abf`） | GPT（實作）、GPT 第二帳號（審查，Mac） | T-142 | DONE |
| T-147 | 種子式散布（房主開關，預設關閉）：房主協調排程、小塊雜湊、邊收邊轉、收看者「幫忙轉送」設定。已合併（`61c5b8e`），Gemini Mac 複審通過；多機 4K／7 人與改走 TURN 撤銷配對待 T-113 | Claude Opus（實作）、Gemini（審查，Mac） | T-142, T-146 | DONE |
| T-148 | 收尾：ADR 0007 附錄 H 收看端中繼提示、房主「中繼・轉碼／即時轉播」標籤，開原片直送時第三層經 TURN 壓到 8 Mbps。已合併（`d57bab4`），Gemini 審查通過；實際 TURN 待 T-113 | Claude Opus（實作）、Gemini（審查，Mac） | T-147 | DONE |
| T-149 | `PROTOCOL_VERSION` 升到 3（使用者決定原片直送為第三版；舊分頁 `4400` 提示重新整理）。已合併（`2ce90ab`） | Claude Opus | T-148 | DONE |
| T-150 | **2026-12-10 使用者決定（取代原內容「T-113 通過後原片直送永遠開啟」）**：使用者實測原片直送播放效果非常差，**拿掉第一層（不再送原檔）**與「原片直送」開關；第二層轉碼（WebCodecs＋資料通道＋MSE）一律啟用，不行才退第三層即時轉播並寫出原因；房間畫質「原片」等級改為**照片源解析度與 FPS 轉碼、最高畫質，位元率不超過原片**。不等 T-113。轉發模式維持現狀。和 BUG-010 同一分支一起做。契約先行：先改 passthrough.md、passthrough-transcode.md、quality-levels.md、streaming.md、shared，再改實作 。**2026-12-11 合併 `d534209`**：Claude Opus 第二輪審查通過（第一輪退回：「原片」把全片平均當每段硬上限，VBR 片源整房退即時轉播；改為依原始片段大小與時長分配全片預算）。協定升 WebSocket v5、資料通道握手 v2。種子式散布也服務第二層，保留；開關改為所有 P2P 房主都看得到（預設關閉）。`main` 上 typecheck／lint／test 全綠、真 Chrome E2E 66 過 5 略過。後續建議：每段重轉 3 次仍超出時全房退第三層（可改只處理該段）；從低等級切「原片」試轉期間先退即時轉播；「原片」第二層忽略解析度／FPS 滑桿但第三層照滑桿；2 秒停滯偵測每連線只重建一次 | GPT（實作，分支 `gpt/T-150-remove-original`）、Claude Opus（審查；兩個對話直接互傳到通過才回報主對話） | BUG-013 | DONE |
| T-151 | 第二層畫質改成「固定解析度＋畫質等級」：房間檔位改為選解析度與畫質等級（WebCodecs 每格指定 QP，硬體編碼優先），不再指定 Mbps；位元率由畫質等級和畫面內容決定，房主即時顯示實際送出的 Mbps；依上傳預算設自動安全上限，避免超過收看者頻寬；第三層保底時把畫質等級換算成對應位元率（使用者 2026-12-01 決定）。**2026-12-02 使用者決定**：畫質等級由低到高為「最低、標準、高、超高畫質」；第三層保底位元率下限為 720P ≥ 1 Mbps、1080P ≥ 3 Mbps、2K（1440P）≥ 6 Mbps、4K ≥ 9 Mbps（WebRTC 只能設上限，下限要實測能否做到，例如 `x-google-min-bitrate`）。開工時機：BUG-006、BUG-012 合併並經使用者實測後。先改 streaming.md、passthrough.md 與 shared 檔位定義 。**2026-12-09 已合併本機 `main`（`38e5f13`）**：GPT 第二帳號第五輪審查通過，`main` 上 typecheck／lint／test 全綠、真 Chrome E2E 65 過 2 略過；協定升 v4（舊分頁收 4400、既有房間畫質回預設）。實際 TURN、Windows NVENC、跨裝置碼率、寬音軌經 TURN 的配速餘裕待 T-113 | Claude Opus（實作，T-151＋T-152 同一分支 `claude/T-151-quality-levels`，接續 Gemini WIP `31600c5`）、GPT 第二帳號（審查） | BUG-006、BUG-008、BUG-012 | DONE |
| T-152 | 路線一：「原片直送」開關**關閉**時不送原片，但照樣走第二層轉碼（WebCodecs＋資料通道＋MSE，畫質照房間的畫質等級），第二層也不行才退到第三層即時轉播；開關**開啟**時維持現行行為（可送原片，房間畫質低於原片時走第二層，見 BUG-012）。目的：關掉原片直送後，畫質不再被 WebRTC 壓到個位數 Mbps（使用者 2026-12-02 決定）。要改 passthrough.md、streaming.md 的選層規則，以及「開關關閉時不開 DataChannel、不分析片源」的現行設計（`use-passthrough-host.ts` 開頭註解）。和 T-151 同一批派工。和 T-150「拿掉開關」的關係待確認：開關拿掉後要改成「允許送原片」設定，還是一律可送原片  **2026-12-09 使用者決定**：(a) 開關開啟時**只有房間畫質選「原片」才送原片**，其他等級一律走第二層；(b) P2P 第三層一律保解析度（ADR 0004 的 1080 以下保幀率只剩轉發模式）；(c) 900P 保底下限 2 Mbps；(d) 經 TURN 中繼時維持 8 Mbps 上限，上限優先於保底下限：TURN 的下限取 `min(解析度下限, 8 Mbps)`，所以 4K ≥ 9 Mbps 只對直連成立（使用者選項原文是「4K 保底 9 Mbps 只適用直連」，協調者 12-09 依此澄清）。第一輪審查（GPT 第二帳號）退回三項：第二層頻寬用片頭試轉值鎖死、面板「實際送出」不是傳輸量、直播中改畫質後第三層下限沒更新；第二輪（`aaf792a`）退回五項邊界問題（TURN 8 Mbps 切換被 15% 門檻漏掉、init 期間跨線、多位 TURN 同批降層誤降直連、面板計入已失敗連線、單路預估與選層條件不一致）；第三、四輪退回後，協調者決定**播放中只降不升**（避免反覆中斷約 0.9 秒），重選點為改畫質、改上傳設定、換片、收看者重連或重新進房，跳轉不重選；第五輪通過，與 T-151 一起合併 `38e5f13`。後續可清：`TranscodeStore.actualBitrate` 只剩測試在讀 | 同 T-151（同一分支 `claude/T-151-quality-levels`） | T-151（同批） | DONE |
| T-153 | 研究（只研究、實測，不實作）：路線二的 VP9／AV1 編碼（使用者 2026-12-02 決定列入考慮；收看裝置大多能解 AV1／VP9）。範圍：第二層 WebCodecs 編 VP9／AV1，再用 MSE 播放（WebM 或 fMP4 AV1），每多一種 codec 房主就多一份編碼，要評估負擔；第三層 WebRTC codec 偏好可逐人協商。能力偵測：收看端以 `MediaSource.isTypeSupported`、`mediaCapabilities.decodingInfo`、`RTCRtpReceiver.getCapabilities` 回報，不支援就回到 H.264。關鍵風險（待實測）：RTX 3080 的 NVENC 沒有 AV1／VP9 編碼，Apple M 系列也沒有，可能只能用 CPU 軟體編碼，4K 即時很可能跑不動。請在 Windows（RTX 3080）與 Mac 上用 `VideoEncoder.isConfigSupported`（hardwareAcceleration）實測。產出：各房主硬體在 1080P／4K 下 VP9／AV1 是硬體或軟體、速度、相同畫質下比 H.264 省多少位元率的對照表，以及自動選用條件的建議（例如房主有硬體 AV1、收看端也能解）。和 T-151、T-152 一起規劃，避免編碼器設定改兩次 | 待定 | — | TODO |

## 交接備註

> 2026-11-29～30 使用者對 ADR 0007 的決定與分工調整，已移到 [archive/2026-11-handoffs-2.md](archive/2026-11-handoffs-2.md)；原片直送與散布開關都預設關閉，T-113 實機驗收通過後再改。


<!-- 格式：
### T-10X（agent，日期）
1. 做了什麼：
2. 介面變動：
3. 已知限制：
4. 驗證方式：
-->
