/**
 * P2P 轉碼的診斷紀錄：只有 `globalThis.__PT_DEBUG__ === true`（E2E 以 addInitScript 設定）時才輸出。
 * 內容只有訊息類型、階段與退回原因，不含 token、SDP、candidate 或 IP。
 */
export function ptLog(...parts: unknown[]) {
  if ((globalThis as { __PT_DEBUG__?: boolean }).__PT_DEBUG__ === true)
    console.info("[pt]", ...parts);
}
