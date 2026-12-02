/**
 * 第二層轉碼的編解碼器設定選擇與錯誤分類（docs/specs/passthrough.md §8，BUG-012）。
 *
 * - 解碼：先問硬體，無輸出時優先改支援的軟體設定，再考慮不指定加速。
 * - 編碼：先問 `prefer-hardware`，不支援改 `prefer-software`（Windows 為 OpenH264）；
 *   硬體在途中出錯（例如 NVENC 工作階段用完）時，呼叫端改下一個候選重開。
 * - 錯誤分成解碼器、編碼器與其他，讓房主與收看端看得出是哪一種情況。
 * - 診斷只帶允許清單中的固定代碼，
 *   不帶錯誤訊息原文：訊息可能含檔名或其他自由字串。
 */

export type TranscodeFailureKind =
  | "decoder"
  | "decoder-no-output"
  | "decoder-incomplete"
  | "encoder"
  | "error"
  | "framerate";

export class TranscodeError extends Error {
  constructor(
    readonly kind: TranscodeFailureKind,
    /** 固定代碼（見檔頭），也當 `message`。 */
    readonly code: string,
  ) {
    super(code);
  }
}

/** 失敗原因碼（`config.reason`）：`transcode-decoder`、`transcode-encoder`、`transcode-error`。 */
export function failureReason(error: unknown): string {
  if (error instanceof TranscodeError) return `transcode-${error.kind}`;
  return "transcode-error";
}

export type Acceleration = "hardware" | "software" | "any";

const ACCEL: Record<HardwareAcceleration, Acceleration> = {
  "prefer-hardware": "hardware",
  "prefer-software": "software",
  "no-preference": "any",
};

export function accelName(value: HardwareAcceleration | undefined) {
  return value ? ACCEL[value] : null;
}

type Probe<C> = {
  isConfigSupported?: (config: C) => Promise<{ supported?: boolean }>;
};

/** 依序問 `isConfigSupported`，回傳支援的設定（沒有這個 API 時全部視為支援，交給 configure 判斷）。 */
async function supported<C>(api: Probe<C>, configs: C[]): Promise<C[]> {
  if (typeof api.isConfigSupported !== "function") return configs;
  const out: C[] = [];
  for (const config of configs) {
    const ok = await api.isConfigSupported(config).then(
      (r) => r.supported === true,
      () => false,
    );
    if (ok) out.push(config);
  }
  return out;
}

export async function pickDecoders(
  api: Probe<VideoDecoderConfig> | undefined,
  base: VideoDecoderConfig,
): Promise<VideoDecoderConfig[]> {
  if (!api) throw new TranscodeError("decoder", "missing-api");
  const choices = await supported(api, [
    { ...base, hardwareAcceleration: "prefer-hardware" },
    { ...base, hardwareAcceleration: "prefer-software" },
    { ...base, hardwareAcceleration: "no-preference" },
  ]);
  if (!choices[0]) throw new TranscodeError("decoder", "unsupported-config");
  return choices;
}

/** 回傳所有支援的編碼設定（硬體在前）；呼叫端用第一個，途中出錯再換下一個。 */
export async function pickEncoders(
  api: Probe<VideoEncoderConfig> | undefined,
  base: VideoEncoderConfig,
): Promise<VideoEncoderConfig[]> {
  if (!api) throw new TranscodeError("encoder", "missing-api");
  const choices = await supported(api, [
    { ...base, hardwareAcceleration: "prefer-hardware" },
    { ...base, hardwareAcceleration: "prefer-software" },
  ]);
  if (!choices[0]) throw new TranscodeError("encoder", "unsupported-config");
  return choices;
}

const DIAGNOSTIC_CODES = new Set([
  "missing-api",
  "unsupported-config",
  "no-video",
  "decoder-no-output",
  "decoder-incomplete",
  "slot-frame-budget",
  "AbortError",
  "DataError",
  "EncodingError",
  "InvalidStateError",
  "NotSupportedError",
  "OperationError",
  "QuotaExceededError",
  "RangeError",
  "ReferenceError",
  "SecurityError",
  "TypeError",
]);

/** 內部代碼和標準錯誤名稱同樣經過允許清單，供兩端診斷與記錄使用。 */
export function errorCode(error: unknown): string {
  const code =
    error instanceof TranscodeError
      ? error.code
      : (error as { name?: unknown } | null)?.name;
  return typeof code === "string" && DIAGNOSTIC_CODES.has(code)
    ? code
    : "Error";
}
