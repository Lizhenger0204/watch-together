# 交接備註封存（2026-11，第二冊）

> 第一冊 [2026-11-handoffs.md](2026-11-handoffs.md) 已超過單檔大小上限，之後的封存寫在本檔。

### T-138（Gemini 實作、GPT 審查，2026-11-27～29，已合併 `8427cab`）— DONE
1. 做了什麼：ADR 0006。偵測 HEVC 標頭（hvcC／VPS／SPS）標成 Main 10（22 20）但實際 8-bit 的片源，試播失敗後以零複製 Blob 拼接改成 Main（21 60），不重新編碼。支援 mp4（hvc1／hev1、moov 重建）與 mkv（EBML、RFC 8794 CRC-32 驗證與重算、大檔 Cue 探測），含截斷父邊界、VINT 下界、實際檔尾 EOF、探測視窗全子元素驗證；新增 `HEVC_PROFILE_MISMATCH` 診斷指引。主要檔案在 `apps/web/src/features/source/hevc-*.ts`。
2. 介面變動：只改 `features/source/`；無協定或共用型別變動。與 BUG-004 的真 10-bit 不互相誤判。
3. 已知限制：無。2026-11-29 使用者確認完成。
4. 驗證：`pnpm typecheck && pnpm lint && pnpm test` 918 項；`HEVC_REQUIRED=1` Chrome E2E 16/16（source-hevc-profile、source、p2p-hevc-main10）。GPT（gpt-6.2-sol、high）多輪審查，最終複核通過。

### T-133（GPT，2026-11-26，已合併 `057bb5d`、`530efd4`，GPT 審查通過）
1. 做了什麼：試播以媒體時間、影格和擷取軌驗證是否可播放，並保存失敗階段與原生媒體錯誤。
2. 介面變動：片源檢查增加播放與擷取錯誤分類與診斷。
3. 已知限制：在 macOS Chrome 158 驗證四種 HEVC 樣本。待用回報者的原始片源與瀏覽器複驗。
4. 驗證：`pnpm typecheck && pnpm lint && pnpm test` 及 `HEVC_REQUIRED=1 pnpm e2e`。相同停滯回歸測試在修正前重現誤判、修正後通過。

> 2026-11-25 使用者決定（由 Gemini 對話「登記播放器與聊天室功能需求」轉達）：
> - 因 Claude 額度暫時不足，**T-124、T-125、T-126、T-127** 暫時改由 **Gemini** 負責執行（屬 `ownership.md` 的暫時分工調整）。
> - **T-124** 已由 Gemini 對話「登記播放器與聊天室功能需求」與使用者定案並完成合併（`DONE`）；**T-125～T-127** 維持 `TODO`，待使用者指示再開工。
> - T-125 的 `features/source` 例外同樣由 Gemini 主導；跨模組契約與實作仍依既有流程交由 GPT 審查。

### 看板早期派工說明（移自 tasks.md）

可平行的組合：T-101 完成後 → T-102（Claude）∥ T-106（GPT）；T-102 完成後 → T-103、T-105（Claude，依序）∥ T-104（GPT）；T-103 完成後 → T-108、T-112（GPT）。T-115（Claude）可與 T-105／T-114 的審查同時進行；T-114 與 T-115 都合併後 → T-107（GPT）∥ T-109、T-110（Claude）。

> 2026-11-24 使用者決定：T-107 改由 GPT 負責，前提是 Claude 先完成傳輸層共用架構（T-115）。T-110 沿用原生 `<video srcObject>` 與 T-106 的元件。

## 2026-11-29～30 使用者決定（從 tasks.md 移來）

> 2026-11-29 使用者決定（ADR 0007 待決事項）：
> - 緩衝：收看者落後房主 ≤ 5 秒時自己緩衝追趕，不等人；**落後超過 5 秒時全房暫停，等他緩衝完成再一起播**。
> - 應急方案 A（D12）不做：WebRTC 的位元率已拉不高（Windows 實測 boost 無效）。
> - 種子式散布做成房主開關，預設關閉。
> - 收看端採用 hls.js（T-141 先驗證採用門檻，未過就自寫）。
> - 同意三層方向，開始實作。T-141～T-147 由 Claude Opus 實作、GPT 在 Windows 電腦（DESKTOP-1HK724P）做 code review 與腳本化測試；`transport/p2p/`、`features/source/` 的契約改動也由 Claude Opus 實作（暫時分工調整）。原 T-145 刪除。
> - 其餘待決項暫依 ADR 建議（上傳頻寬由房主自選、開啟原片直送時提示收看者會拿到原片資料、授權頁附 mediabunny 原始碼連結、開啟散布後桌面收看者預設幫忙轉送並提示），使用者可再推翻。
> - 2026-11-30：原片直送開關暫預設關閉；T-144 改由 Gemini 審查；T-147 交新的 Claude 會話。
> - 2026-11-30：Claude 額度用完，實作改由 GPT（主帳號）；Windows 無法執行，審查改在 Mac（GPT 第二帳號）。
