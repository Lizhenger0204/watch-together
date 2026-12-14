/**
 * 第二層轉碼的編解碼器設定選擇與錯誤分類（docs/specs/passthrough.md §8，BUG-012）。
 *
 * - 解碼：先問硬體，無輸出時優先改支援的軟體設定，再考慮不指定加速。
 * - 編碼（T-151，硬體優先、每格 QP 優先）：硬體 `quantizer` → 硬體 `variable` → 軟體 `quantizer` →
 *   軟體 `variable`（Windows 軟體為 OpenH264），只留 `isConfigSupported` 接受的；
 *   途中出錯（例如 NVENC 工作階段用完）時，呼叫端改下一個候選重開。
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

export class DecoderSlotError extends TranscodeError {
  constructor(
    readonly slot: {
      index: number;
      received: number;
      expected: number;
      from: number;
      to: number;
      completion: "boundary" | "flush" | "timeout";
    },
  ) {
    const reason =
      slot.received > 0 ? "decoder-incomplete" : "decoder-no-output";
    super(reason, reason);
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

/** 允許軟體解碼退路的最大片源像素數（4K DCI；超過只探測硬體解碼，docs/specs/passthrough-transcode-decode.md BUG-016 第二次）。 */
export const SOFTWARE_DECODE_MAX_PIXELS = 4096 * 2160;

export async function pickDecoders(
  api: Probe<VideoDecoderConfig> | undefined,
  base: VideoDecoderConfig,
  hardwareOnly = false,
): Promise<VideoDecoderConfig[]> {
  if (!api) throw new TranscodeError("decoder", "missing-api");
  const candidates: VideoDecoderConfig[] = hardwareOnly
    ? [{ ...base, hardwareAcceleration: "prefer-hardware" }]
    : [
        { ...base, hardwareAcceleration: "prefer-hardware" },
        { ...base, hardwareAcceleration: "prefer-software" },
        { ...base, hardwareAcceleration: "no-preference" },
      ];
  const choices = await supported(api, candidates);
  if (!choices[0]) throw new TranscodeError("decoder", "unsupported-config");
  return choices;
}

/** 位元率控制：`quantizer` 每格指定 QP（T-151），`variable` 是不支援 QP 時的退路。 */
export type BitrateControl = "quantizer" | "variable";

export interface EncoderCandidate {
  mode: BitrateControl;
  config: VideoEncoderConfig;
}

/**
 * 回傳所有支援的編碼候選（見檔頭順序）；呼叫端用第一個，途中出錯再換下一個。
 * `variable` 候選的 `bitrate` 是 VBR 目標；`quantizer` 候選不帶 `bitrate`。
 */
export async function pickEncoders(
  api: Probe<VideoEncoderConfig> | undefined,
  base: Omit<VideoEncoderConfig, "bitrate" | "bitrateMode">,
  bitrate: number,
): Promise<EncoderCandidate[]> {
  if (!api) throw new TranscodeError("encoder", "missing-api");
  const candidates: EncoderCandidate[] = [];
  for (const hardwareAcceleration of [
    "prefer-hardware",
    "prefer-software",
  ] as const)
    candidates.push(
      {
        mode: "quantizer",
        config: { ...base, hardwareAcceleration, bitrateMode: "quantizer" },
      },
      {
        mode: "variable",
        config: {
          ...base,
          hardwareAcceleration,
          bitrate,
          bitrateMode: "variable",
        },
      },
    );
  const ok = new Set(
    await supported(
      api,
      candidates.map((c) => c.config),
    ),
  );
  const choices = candidates.filter((c) => ok.has(c.config));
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
  "segment-too-large",
  "preprocess-storage",
  "preprocess-consistency",
  "preprocess-timeout",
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
