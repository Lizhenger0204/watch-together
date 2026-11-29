# 交接備註封存（2026-11，第二冊）

> 第一冊 [2026-11-handoffs.md](2026-11-handoffs.md) 已超過單檔大小上限，之後的封存寫在本檔。

### T-138（Gemini 實作、GPT 審查，2026-11-27～29，已合併 `8427cab`）— DONE
1. 做了什麼：ADR 0006。偵測 HEVC 標頭（hvcC／VPS／SPS）標成 Main 10（22 20）但實際 8-bit 的片源，試播失敗後以零複製 Blob 拼接改成 Main（21 60），不重新編碼。支援 mp4（hvc1／hev1、moov 重建）與 mkv（EBML、RFC 8794 CRC-32 驗證與重算、大檔 Cue 探測），含截斷父邊界、VINT 下界、實際檔尾 EOF、探測視窗全子元素驗證；新增 `HEVC_PROFILE_MISMATCH` 診斷指引。主要檔案在 `apps/web/src/features/source/hevc-*.ts`。
2. 介面變動：只改 `features/source/`；無協定或共用型別變動。與 BUG-004 的真 10-bit 不互相誤判。
3. 已知限制：無。2026-11-29 使用者確認完成。
4. 驗證：`pnpm typecheck && pnpm lint && pnpm test` 918 項；`HEVC_REQUIRED=1` Chrome E2E 16/16（source-hevc-profile、source、p2p-hevc-main10）。GPT（gpt-6.2-sol、high）多輪審查，最終複核通過。
