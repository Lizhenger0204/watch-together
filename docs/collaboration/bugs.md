# BUG 清單

> 記錄實測發現的缺陷與行為落差。若修正涉及規格／協定變更，依協作鐵律先更新 `docs/specs/` 與 `packages/shared`，再進實作與補回歸測試。
> 對應看板任務見 [tasks.md](tasks.md)。
> 2026-12-02 起 Gemini 額度不足，BUG-006、007、012 改由 Claude 實作對話接手，審查仍由 Claude 實作對話（`mcp:01b645f4…`）負責。BUG 的協調與合併，2026-12-02～05 由會話「播放器問題修復進度」（`a70a7b45…`）負責；2026-12-09 起由主對話「接手並完成其他待辦任務」（`7dcf472b…`）統一協調。2026-12-13 起播放器 BUG 由對話「修正播放器問題」（`728bc845…`）協調、派工與合併。**2026-12-14 起由新的主對話（`dffcaa0a…`）接任協調者，所有任務與 BUG 的派工、送審、合併與看板更新都由它負責。**

## 總覽

| 編號 | 摘要 | 發現時機 | 對應任務 | 狀態 |
| --- | --- | --- | --- | --- |
| BUG-001 | 房主關掉瀏覽器之後，不會自動退出房間 | 人工實測（GPT 測試期間未顯現） | T-132 | CLOSED（2026-11-26 使用者實測完成） |
| BUG-002 | 退出房間之後，房間若沒人不會自動釋出空房間 | 人工實測（GPT 測試期間未顯現） | T-134 | CLOSED（2026-11-26 使用者實測完成） |
| BUG-003 | 無法播放 HEVC（H.265）影片 | 人工實測（GPT 測試期間未顯現） | T-133、T-138 | CLOSED（根因是片源標頭錯誤；T-138 `8427cab` 起網站會自動修正標頭再播放，2026-11-29 使用者確認完成） |
| BUG-004 | HEVC Main 10 片源開播後，房主分頁崩潰（macOS Chrome，錯誤代碼 5） | 人工實測（使用者回報，Claude 重現） | T-136 | CLOSED（2026-11-27 合併 `aa250bf`，GPT 複驗通過；Windows 實機待 T-113） |
| BUG-005 | 開啟原片直送、4K 約 37 Mbps 片源、房間畫質 25 Mbps，收看端只有約 3.4 Mbps 且明顯馬賽克 | 人工實測（使用者回報，2026-12-01） | Gemini 修正、Claude 審查 | FIXED（2026-12-01 合併 `aae3ff9`，待使用者用原片實測） |
| BUG-006 | 原片約 38 Mbps，收看端卻持續接收約 95 Mbps | 人工實測（使用者回報，2026-12-01） | GPT 實作雙水位（`gpt/BUG-006-dual-watermark`）、Claude Opus 複審 | FIXED（2026-12-05 合併 `2443729`、隨 `03842fb` 上線，待使用者實測） |
| BUG-007 | Windows 房主 P2P 開播，同機無痕視窗看得到，同一個 Wi-Fi 的 Mac 一直「連線中」 | 人工實測（使用者回報，2026-12-01） | Claude 接手實作（`claude/BUG-007-connect-timeout`）、Claude 審查 | FIXED（2026-12-02 合併 `ef18a60` 已上線，待使用者實測） |
| BUG-008 | Windows 房主幾乎所有片源，收看端都顯示「片源不支援原片直送」（`no-source`） | 人工實測（使用者回報，2026-12-01） | Gemini 修正（新對話，分支 `gemini/BUG-008-no-source`）、Claude 審查 | FIXED（2026-12-01 合併 `203060e`，待使用者實測） |
| BUG-009 | Windows 房主即時轉播嚴重掉幀，工作管理員的 NVIDIA「Video Encode」沒有使用量 | 人工實測（使用者回報，2026-12-01） | Claude 診斷；使用者把 Chrome 設成高效能後恢復 | 環境問題，待補說明 |
| BUG-010 | 多人同時收看時，資料通道（第一、二層）卡死而被降到即時轉播（原寫「收看人數一多，原片直送就中斷」，2026-12-10 協調者改寫） | 人工實測（使用者回報，2026-12-01） | 與 T-150 同一分支（GPT 實作、Claude Opus 審查） | FIXED（2026-12-11 合併 `d534209`，待上線與使用者多人實測；Chrome dcsctp 卡住的內部原因未確定，修的是應用層恢復） |
| BUG-011 | 調整畫質時位元率失控：不是約為片源的三倍，就是只剩個位數 Mbps（原片直送開或關都會） | 人工實測（使用者回報，2026-12-01） | 原片直送開：BUG-006＋BUG-012；關：T-151＋T-152 | FIXED（2026-12-09 T-151＋T-152 合併 `38e5f13`，待上線與使用者實測） |
| BUG-012 | 原片直送開啟、房間畫質選 1080P 8 Mbps，收看端卻收到約 69 Mbps | 人工實測（使用者回報，2026-12-02） | Claude 實作（`claude/BUG-010-honor-room-quality`）、Claude 審查 | FIXED（2026-12-05 第五輪 Claude Opus 審查通過，接在 BUG-006 之上合併 `03842fb` 上線，待使用者實測） |
| BUG-013 | Windows（RTX 3080）房主播 4K HEVC（`hev1`）片源、房間畫質 4K 非「原片」等級時，第二層判定「解碼器只輸出部分畫面」，收看者退到即時轉播 | 人工實測（使用者回報，2026-12-09，T-151 上線後） | 第一～三次 GPT 實作、Claude Opus 審查；第四次 Claude Opus 在 Windows 3080 實作、GPT 審查實測 | FIXED（2026-12-13 第四次修正合併 `9937041`：解碼停滯時往後多餵樣本；Windows 3080 原片實測通過，待使用者確認） |
| BUG-014 | 收看端畫面比房主略顯慘白（轉碼與即時轉播兩層都一樣） | 人工實測（使用者回報，2026-12-11；房主 Windows 3080、收看端 Mac） | Gemini 實作（分支 `gemini/BUG-014-color-space`）、Claude Opus 審查（直接互傳） | CLOSED（2026-12-14 使用者實測確認已不偏白；第二層修正 `12f71ec`） |
| BUG-015 | OBS 錄的 MP4（60 fps、B 幀、停止錄影時最後一組 B 幀不完整）無法轉碼，全部收看者退到即時轉播（`edit-video-trims-frame`） | 人工實測（使用者回報，2026-12-13） | Claude Opus 診斷並實作（`claude/BUG-015-edit-tail-tolerance`），使用者決定放寬規格、免審查直接合併 | FIXED（2026-12-13 合併 `cec2cee`：影像 edit 允許片尾裁切 ≤ 1 秒、段長捨入誤差 < 1 個 movie tick；真實片源分析通過，待瀏覽器實測） |
| BUG-016 | 8K H.264 片源（`avc1.4d4028`，等級標錯成 4.0）轉碼時解碼器途中出錯（`transcode-decoder … err=EncodingError`），收看者退到即時轉播 | 人工實測（使用者回報，2026-12-14；房主 Windows 3080） | Claude Opus 寫 spec、Gemini 4 Neon 實作（`Lizhenger0204/gemini-BUG-016-decoder-fallback`）、GPT 6.3 Astra 唯讀審查、GPT 瀏覽器實測 | FIXED（2026-12-14 合併 `5bd08d2`：探測帶片源尺寸，4K 以下解碼途中出錯依序改用下一組設定，超過 4K 只用硬體解碼；2026-12-15 合併 `8072a79`：硬體解不了的 H.264 開播前在網頁端預處理成 4K，再走轉碼；待上線與使用者實測） |
| BUG-017 | 1080p60 片源（`D:\video\2026-09-11 21-10-10.mp4`）轉碼播放開頭約 2 秒內掉 48～60 格 | GPT 瀏覽器實測（2026-12-14，BUG-016 第二輪實測時發現，有無先選 8K 都會發生） | 未派工 | OPEN（與預處理無關，待診斷） |

---

BUG-001～BUG-004 的詳細記錄（含當時的「修正前待確認」）已移到 [archive/bugs-closed-001-004.md](archive/bugs-closed-001-004.md)。

---

## BUG-005：原片直送 4K 收看端只有約 3.4 Mbps

詳細記錄已移到 [archive/bug-005.md](archive/bug-005.md)。注意：當時的決定 1「第二層不可用時改送原片」已被 BUG-012 的決定（2026-12-02）取代。

---

## BUG-006：原片約 38 Mbps，收看端卻持續接收約 95 Mbps

詳細記錄已移到 [archive/bug-006.md](archive/bug-006.md)。最終採雙水位配速（2026-12-05 合併 `2443729`、隨 `03842fb` 上線）；T-150 起已不送原片，配速仍用於第二層。

---

## BUG-007～BUG-009

詳細記錄已移到 [archive/bugs-007-009.md](archive/bugs-007-009.md)。BUG-007、BUG-008 已修正待使用者實測；BUG-009 是環境問題（Chrome 設高效能），待補常見問題說明。

---

## BUG-010～BUG-012

詳細記錄已移到 [archive/bugs-010-012.md](archive/bugs-010-012.md)。三者都已修正上線，待使用者實測。

---

## BUG-013～BUG-014

詳細記錄已移到 [archive/bugs-013-014.md](archive/bugs-013-014.md)。BUG-013 已修正；BUG-014 已由使用者實測確認剔除。

---

## BUG-016：8K H.264 片源轉碼時解碼器出錯

- **狀態**：FIXED（2026-12-14 fast-forward 合併 `5bd08d2`，協調者重跑 `pnpm typecheck && pnpm lint && pnpm test` 全綠）。
- **現象**：使用者 2026-12-14 回報，房主 Windows RTX 3080 播 8K H.264 MP4，診斷 `transcode-decoder avc1.4d4028 7680x4320→1920x1080 dec=hardware enc=hardware quantizer(qp=26) err=EncodingError`。
- **根因**：片源 avcC 把等級標成 4.0，但內容是 7680×4320；探測只帶 codec 字串，Chrome 誤判硬體可解。3080 在 Chrome 的 H.264 硬體解碼上限是 4096×4096（`chrome://gpu`），HEVC／AV1／VP9 才到 8192。
- **修正**：(1) 探測帶 `codedWidth／codedHeight`，此片在探測階段就被拒（診斷變成 `dec=? enc=? err=unsupported-config`）；(2) 4K（4096×2160 像素數）以下的片源，解碼途中出錯依序改用硬體 → 軟體 → 不指定，每組一次、失敗即淘汰；(3) 超過 4K 只用硬體解碼。spec：`passthrough-transcode-decode.md` BUG-016 兩條、`passthrough-transcode.md` §81。
- **使用者決定**：不接受軟體解碼造成的卡頓，選擇「超過 4K 只用硬體」，接受 8K H.264 走第三層。要走轉碼請先轉成 HEVC（`hevc_nvenc`）。（已由下方第三次修正取代：改為開播前預處理成 4K。）
- **實測**（GPT，Chrome 158，`5bd08d2`）：探測即拒、退第三層，房主播放 0.9999 倍速、0／1559 掉格，主控台 0 錯誤。軟體解碼量測（7800X3D）：純解碼 9.43 倍、解碼＋硬體編碼 6.50 倍，但房主 `<video>` 同時播放時只剩 0.874 倍（每 30 秒落後 3～4 秒），不可行。完整結果留在 `C:\Users\User\orca\workspaces\watch-together\bug016-test-results\`（本機，不進版控）。
- **第三次修正（2026-12-15 fast-forward 合併 `8072a79`，協調者重跑全綠：Vitest 142 檔 1253 項、signal 19 檔 244 項）**：使用者要求「超出硬體解碼能力時，先在網頁端把影片處理好再開播」。P2P 模式下 H.264 片源硬體探測（帶尺寸）不可解、軟體可解時，開播前以軟體解碼＋**只用硬體編碼**轉成 3840×2160 以內的 H.264（`avc1.640033`），暫存 OPFS，轉碼改讀 4K 版本；處理中鎖住播放與開播，收看者看到「房主正在處理影片」（`config.tier: 'pending'`，`PASSTHROUGH_VERSION` 升為 3）。預處理檔不保留。spec：`passthrough-preprocess.md`（新）、`passthrough.md` §5、`passthrough-transcode-decode.md`。
- **第三次流程**：Neon 實作 `6a9bf78` → Astra 四輪唯讀審查（`3626294`、`3ac4cd5`、`8072a79` 依序修正）→ GPT 四輪瀏覽器實測。
- **第三次實測**（GPT，Chrome 158，`8072a79`，90 秒 8K 片源）：預處理 28.3 秒（3.19 倍，2 小時片約 36 分鐘），轉碼試轉 `pre=3840x2160 dec=hardware enc=hardware`，雙端播放 32 秒 0／768 掉格、全程轉碼；20%／60% 取消約 5 ms 可操作、OPFS 清空，立即重選可完成；處理中換 4K 片約 1.4 秒可開播；直播中換 8K 時收看者等待約 29 秒後回轉碼；一般 4K H.264、1080P HEVC 無回歸；主控台 0 錯誤。證據：`bug016-test-results\preprocess-e2e{,2,3,4}\`。未測：實際 bfcache 還原、轉發模式、跨機、配額不足。
- **待決／後續**：(a) 使用者考慮拿掉軟體**編碼**退路（尚未選定範圍；預處理本身已只用硬體編碼）；(b) 探測被拒時診斷可顯示 `dec=hardware` 而非 `dec=?`；(c) 雙錯時 `enc=` 標示、更多邊界測試、雙方都用盡時的優先順序寫進 spec（Astra 非阻塞建議）；(d) `host/peer-session.test.ts:43-52` 偶發一次缺 `position`（Astra 判斷固定 flush 後過早送 ready，建議比照第 28 行等 segtable 再送）；(e) 寫入永遠不回覆時，背景清理持鎖保留舊檔直到關分頁（可接受）。
