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
| BUG-016 | 8K H.264 片源（`avc1.4d4028`，等級標錯成 4.0）轉碼時解碼器途中出錯（`transcode-decoder … err=EncodingError`），收看者退到即時轉播 | 人工實測（使用者回報，2026-12-14；房主 Windows 3080） | Claude Opus 寫 spec、Gemini 4 Neon 實作（`Lizhenger0204/gemini-BUG-016-decoder-fallback`）、GPT 6.3 Astra 唯讀審查、GPT 瀏覽器實測 | FIXED（2026-12-14 合併 `5bd08d2`：探測帶片源尺寸，4K 以下解碼途中出錯依序改用下一組設定，超過 4K 只用硬體解碼；此 8K H.264 片源仍走第三層，待上線與使用者實測） |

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

## BUG-013：Windows 4K HEVC 第二層「解碼器只輸出部分畫面」

- **狀態**：FIXED（見總覽）
- **發現來源**：使用者實測回報（2026-12-09，T-151＋T-152 上線 `7fc8dd9` 後），房主為 Windows RTX 3080。
- **現象**：房主開關區顯示「轉碼無法使用（房主的解碼器只輸出部分畫面）：需要轉碼的收看者改用即時轉播，畫質照房間設定。」診斷原文：`transcode-decoder-incomplete hev1.1.6.H150.90 3840x2160→3840x2160 dec=any enc=hardware quantizer(qp=18) err=decoder-incomplete`。
- **背景**：T-151＋T-152 決定 (a) 起只有等級「原片」才送原片，所以 4K 片源選 4K 非「原片」等級時一定走第二層 4K→4K 轉碼。
- **協調者線索（未驗證）**：`transcode/slot-encoder.ts` 的 `waitDecodedPast`／`flushDecoder` 等解碼輸出只等 `DECODE_TIMEOUT_MS = 2000`，有輸出但沒過下一段首格就判 `decoder-incomplete`，換解碼設定重試一次仍失敗即放棄。可能是 4K HEVC 硬體解碼太慢、解碼器囤幀（重排序／`hev1` 參數集在位元流內）超過已餵入的範圍，或 D3D11／D3D12 解碼的行為與 Mac 不同。和 BUG-012 末尾「Windows 上 4K→1080P 的第二層不能用或太慢」可能同源。
- **暫時做法**：要原畫質就選「原片」等級（直接送原片，不轉碼）。
- **待補資料**：房間畫質等級、改選「原片」後是否正常、Chrome 版本。
- **根因（GPT 在 RTX 3080 實機確認，Claude Opus 審查同意）**：舊版 `slot-encoder.ts` 把整段解碼影格持有到下一段才釋放，耗盡硬體解碼器的輸出影格池（D3D11 約 10 格），送 42 格只出 10 格、佇列卡 26，等 2 秒後判 `decoder-incomplete`。不是硬體太慢。審查用自製 4K open-GOP 片在 Mac 的 `main` 上也重現（4K→4K `transcode-timeout`、4K→1080P `decoder-incomplete`）。
- **修正（`0262589`，合併 `31e7462`）**：新增 `transcode/slot-decoder.ts`，當段影格在 output 回呼內逐格縮放、送編碼並立即 `close()`；段內格數依 PTS 核對。Windows 實測 `hev1`／`hvc1` 4K→4K、4K→1080P 共 8 次都播第二層，試轉 4K 約 4.3 倍速、1080P 約 8 倍速。`main` 上 typecheck／lint／test 全綠，完整真 Chrome E2E 64 過、4 略過，`p2p-playback`「自然播完後重播」偶發 1 次，單獨重跑 3/3 通過。
- **審查建議（不擋合併，可另開任務）**：(1) Mac VT 第一次硬體解 HEVC 第 0 段要約 2.3 秒，必被 2 秒上限誤判後改 `dec=any`，4K 試轉只剩約 1.3 倍速（`main` 既有問題），建議改成「2 秒內沒有新輸出」才算逾時；(2) 段內格數改為必須完全相符，劣質 remux 片會退第三層；(3) 補一支小的 1080P 長 GOP open-GOP HEVC fixture，讓 CI 不必靠 `BUG013_HEVC_FILE`。
- **2026-12-11 重測仍出現（已第二次修正）**：3080、已重新整理到最新版，同一支片、房間 1080P，試轉通過（6.97 倍速）後**播一段時間**才出現。診斷：`transcode-decoder-incomplete hev1.1.6.H150.90 3840x2160→1920x1080 dec=any enc=hardware quantizer(qp=32) speed=6.97x err=decoder-incomplete`。協調者推論：`slot-decoder.ts` 的 `decode()` 要求段內收到的格數與依容器 PTS 算出的 `count` 完全相符，只要收到下一段的影格（`buffered.length > 0`）而本段還沒收齊就立刻判定不完整；片源某處若有解碼器不輸出的影格（錯誤隱藏丟格、不輸出的圖片、PTS 重複或與輸出時間戳不一致），就會讓全房退第三層（審查建議 (2) 預告的風險）。使用者暫不提供片子。

- **2026-12-11 第二次修正（`9d5470b`，GPT 實作、Claude Opus 第二輪通過）**：解碼輸出越過本段或排空、且本段至少 1 格就以收到的影格完成該段，0 格或逾時才重試、退層；診斷字串加 `slot=… frames=收到/預期 t=… end=boundary|flush|timeout`。自製 `pic_output_flag=0` 片在舊版第 3 段判 `decoder-incomplete`、新版通過；3080 原片的實際漏格原因仍未確認。`main` 上 typecheck／lint／test 全綠、真 Chrome E2E 67 過 5 略過。審查建議：漏格比例未設門檻（解碼器長期只吐少數格時不會退層）；2 秒逾時仍從送完樣本起算（Mac VT 第 0 段誤判）。

- **2026-12-13 第三次重測仍出現**：上線 `12215f8` 後，3080、1080P「標準」，試轉 13.32 倍速通過，播放中出現 `transcode-decoder-incomplete … quantizer(qp=27) speed=13.32x err=decoder-incomplete slot=22 frames=19/20 t=19.978-20.812s end=timeout`。這次是**逾時**（不是漏格）：本段收到 19／20 格後 2 秒內解碼器再無輸出、也沒越過段界。協調者推論：BUG-014（`12f71ec`）改成解碼影格直送 `VideoEncoder`，`encoder.encode()` 內部 clone 影格，編碼佇列持有解碼器影格（審查在 Mac 量到 25～28 格），而 `slot-encoder.ts` 只在整段收齊後才 `encoder.flush()`，沒有任何背壓；3080 D3D11 影格池約 10 格，於是解碼器等編碼器釋放、編碼器等整段收齊，形成 BUG-013 第一次的同型死結。BUG-014 審查建議 1 已預告。

- **2026-12-13 第三次修正（`9d8d6f9`，合併 `b233a9f`，GPT 實作、Claude Opus 第一輪通過）**：每送出 8 格 flush 編碼器、解碼停滯 50 ms 先 flush，編碼器持有的解碼影格 ≤ 8 格（< 3080 約 10 格的池）。模擬 10 格池：舊版 `slot=0 frames=10/60 end=timeout`，新版 10／5 格池都轉完整片。Mac 段內 flush 不改輸出，4K→1080P 試轉約 -9%（仍約 4.8 倍），色彩差值 0。待驗：Windows MF／NVENC 在 drain 後是否插入 IDR（若有，位元率會暴增並重轉到 QP 51）；可輸出影格 < 8 的 GPU 每批停 50 ms。

- **2026-12-13 第三次修正後重測仍出現**：使用者在 3080 重測（線上 `9c9ee1f`），報錯與修正前一字不差：`speed=11.99x … slot=22 frames=19/20 t=19.978-20.812s end=timeout`（倍速約 -9% 證明新版已執行）。同一段同一格、換解碼設定也一樣，判斷是片源內容決定的，第三次修正的影格池假設不是觸發點。
- **根因（Claude Opus 在 3080 實機確認，GPT 獨立重現）**：原片《FX 戰士久留美》OP 的第 23 段因 4 MiB 上限只剩 1 個樣本（#499，GOP 最後一個 P 格），下一個樣本 #500 是 IDR。`SlotDecoder` 只餵到下一段結尾、只有片尾才 `flush`；HEVC 重排序深度 2，D3D11 解碼器留住第 22 段最後一格（20.771 秒），佇列 0、沒有被持有的影格，多餵 #500 或 flush 才輸出。RASL 假設排除；Mac VideoToolbox 輸出較積極所以沒重現。
- **第四次修正（`e665cdf`＋`eb43a1e`，合併 `9937041`，Claude Opus 實作、GPT 第二輪通過）**：當段未收齊、也還沒輸出後段影格時，解碼停滯 50 ms 先排空編碼器再往後多餵（每批 8 個、最多比下一段結尾多 32 個樣本）；到上限仍卡且佇列空才片中 `flush`，之後從關鍵影格接續或退回最近入口重餵，片中 flush 2 秒未完成按逾時重試；逾時改從最後一次進展起算。規格拆出 `docs/specs/passthrough-transcode-decode.md`。新增 `slot-decoder.test.ts` 與 `e2e/fixtures/hevc-lone-tail.mkv`（舊版皆失敗）。3080 原片：1080P／4K 各 109/109 段、1080P「標準」真房間連播 11 分鐘＋多次短測全程轉碼；試轉倍速與 `main` 相同；**MF／NVENC 段內 flush 不會插入 IDR**（第三次修正待驗項結案）。Windows E2E 的 6 個失敗（160×90 HEVC 不能硬解、live-downgrade 的 `C:\C:\` 路徑）在 `main` 上同樣失敗。
- **審查建議（不擋合併）**：編碼器排空與片中 flush 重疊時，flush 約 2.1 秒才完成仍可能以成功收尾（不會送出不合法影格，只是不嚴守 2 秒）；片中 flush 接續與卡住兩條路只在假解碼器驗過；Mac 第 0 段約 2.3 秒誤判逾時的舊問題未處理；Windows 上 live-downgrade E2E 的路徑錯誤可另案修。

---

## BUG-014：收看端畫面略顯慘白

- **狀態**：CLOSED（2026-12-14 使用者實測確認已不偏白，剔除；第三層原列「無根因」不再追）。2026-12-11 使用者在 3080 同一螢幕並排仍偏白，確認是程式問題，使用者判斷是色彩空間；Gemini 實作、Claude Opus 審查
- **現象**：使用者 2026-12-11 回報，收看端畫面比房主略顯慘白；第二層「轉碼」與第三層「即時轉播」都一樣。房主 Windows RTX 3080，收看端 Mac；片源是 BUG-013 那支 4K HEVC（8-bit Main），其他片還沒試。
- **協調者判斷**：兩層都偏白，而且是兩台不同螢幕比較，第一步要排除螢幕與色彩設定差異（Mac 顯示器色域與 gamma、NVIDIA 控制台「輸出動態範圍：有限／完整」）。已請使用者：(1) 在 3080 同一台開收看分頁與房主並排比；(2) 在 Mac 本機直接播原片與收看端並排比。同螢幕仍偏白才是程式問題。
- **若確認是程式問題，可能方向（未驗證）**：色彩範圍（limited／full）或色彩矩陣（BT.601／709）標示不一致。第二層 `slot-encoder.ts` 把解碼影格 `drawImage` 到 2D canvas 再 `new VideoFrame(canvas)` 送編碼，整條路沒有指定 `colorSpace`；兩層都偏白則要看 Windows 房主 `<video>` 擷取或解碼端的範圍處理。
- **2026-12-12 修正（`d72a82a`，合併 `12f71ec`）**：第二層不經 2D canvas，解碼 `VideoFrame` 直送 `VideoEncoder`，拆檔讀容器色彩標示傳給解碼器，fMP4 附 `colr nclx`。根因（Mac 驗證）：舊版經 canvas 後 VUI 被標成 `transfer=13`（sRGB），合成器中灰 139→128；修正後 11 個案例差 0，試轉倍速反而變快。**未驗證**：Windows 上的偏白（Mac 上 `main` 是中間調變暗、第三層幾乎無偏差）；第三層 Windows 偏白無根因；編碼佇列在 Mac 最多持有 25～28 格解碼影格，可能耗盡 3080 D3D11 影格池（約 10 格），使用者選擇直接上線實測。

## BUG-016：8K H.264 片源轉碼時解碼器出錯

- **狀態**：FIXED（2026-12-14 fast-forward 合併 `5bd08d2`，協調者重跑 `pnpm typecheck && pnpm lint && pnpm test` 全綠）。
- **現象**：使用者 2026-12-14 回報，房主 Windows RTX 3080 播 8K H.264 MP4，診斷 `transcode-decoder avc1.4d4028 7680x4320→1920x1080 dec=hardware enc=hardware quantizer(qp=26) err=EncodingError`。
- **根因**：片源 avcC 把等級標成 4.0，但內容是 7680×4320；探測只帶 codec 字串，Chrome 誤判硬體可解。3080 在 Chrome 的 H.264 硬體解碼上限是 4096×4096（`chrome://gpu`），HEVC／AV1／VP9 才到 8192。
- **修正**：(1) 探測帶 `codedWidth／codedHeight`，此片在探測階段就被拒（診斷變成 `dec=? enc=? err=unsupported-config`）；(2) 4K（4096×2160 像素數）以下的片源，解碼途中出錯依序改用硬體 → 軟體 → 不指定，每組一次、失敗即淘汰；(3) 超過 4K 只用硬體解碼。spec：`passthrough-transcode-decode.md` BUG-016 兩條、`passthrough-transcode.md` §81。
- **使用者決定**：不接受軟體解碼造成的卡頓，選擇「超過 4K 只用硬體」，接受 8K H.264 走第三層。要走轉碼請先轉成 HEVC（`hevc_nvenc`）。
- **實測**（GPT，Chrome 158，`5bd08d2`）：探測即拒、退第三層，房主播放 0.9999 倍速、0／1559 掉格，主控台 0 錯誤。軟體解碼量測（7800X3D）：純解碼 9.43 倍、解碼＋硬體編碼 6.50 倍，但房主 `<video>` 同時播放時只剩 0.874 倍（每 30 秒落後 3～4 秒），不可行。完整結果留在 `C:\Users\User\orca\workspaces\watch-together\bug016-test-results\`（本機，不進版控）。
- **待決／後續**：(a) 使用者考慮拿掉軟體**編碼**退路（尚未選定範圍）；(b) 探測被拒時診斷可顯示 `dec=hardware` 而非 `dec=?`；(c) 雙錯時 `enc=` 標示、更多邊界測試、雙方都用盡時的優先順序寫進 spec（Astra 非阻塞建議）。
