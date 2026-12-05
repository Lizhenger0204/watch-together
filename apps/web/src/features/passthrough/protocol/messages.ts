/**
 * `pt-ctl` 訊息（ADR 0007 附錄 B §4、F §4；docs/specs/passthrough.md §5）。瀏覽器對瀏覽器，
 * 伺服器看不到，所以放在這裡而不是 packages/shared。單則 ≤ 16 KiB。
 */
import { z } from "zod";
import {
  cancelSchema,
  grantProgressSchema,
  hostSwarmMessages,
  sourceAssignmentSchema,
  viewerSwarmMessages,
} from "./swarm-messages";
import { MAX_INIT_BYTES } from "./constants";

const uint = z.number().int().nonnegative();
const time = z.number().finite();
const track = z.union([z.literal(0), z.literal(1)]);
const range = z.tuple([uint, uint]);
const ranges = z.array(z.tuple([time, time])).max(4);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

// ── 收看者 → 房主 ─────────────────────────────────────────

export const helloSchema = z.object({
  type: z.literal("hello"),
  version: uint,
  chunk: uint,
  caps: z.object({
    mse: z.enum(["mse", "managed", "none"]),
    h264: z.boolean(),
    platform: z.string().max(64),
  }),
});
export const pingSchema = z.object({ type: z.literal("ping"), t0: time });
export const probeResultSchema = z.object({
  type: z.literal("probeResult"),
  config: uint,
  video: z.boolean(),
  audio: z.boolean(),
});
export const readySchema = z.object({
  type: z.literal("ready"),
  config: uint,
  epoch: uint,
});
export const dataReadySchema = z.object({
  type: z.literal("dataReady"),
  dataId: uint,
});
export const failSchema = z.object({
  type: z.literal("fail"),
  config: uint,
  reason: z.string().max(32),
});
export const statusSchema = z.object({
  type: z.literal("status"),
  config: uint,
  epoch: uint,
  presentedTime: time,
  aligned: z.boolean(),
  reservedBytes: uint,
  receivedBytes: uint,
  appendedBytes: uint,
  aheadBytes: uint,
  aheadSeconds: time,
  need: z
    .object({ from: time, to: time, initBytes: uint.max(2 * MAX_INIT_BYTES) })
    .refine(({ from, to }) => from < to)
    .optional(),
  buffered: z.object({ video: ranges, audio: ranges }),
  state: z.enum(["awaitingClick", "buffering", "playing", "paused", "stuck"]),
  driftMs: time.nullable(),
  seekId: uint,
  lagMs: time.nullable(),
  readyWaitId: uint.nullable(),
  /** 本 epoch 每一軌下一個待附加的時段（附錄 B §4、D §4）。 */
  nextIndex: z.object({ video: uint, audio: uint.optional() }).optional(),
  grants: grantProgressSchema.optional(),
});
export const reqSchema = z.object({
  type: z.literal("req"),
  reqId: uint,
  config: uint,
  epoch: uint,
  /** null = INIT。 */
  index: uint.nullable(),
  track,
  pieces: range,
});
export const quotaSchema = z.object({
  type: z.literal("quota"),
  config: uint,
  epoch: uint,
});
export const streamingSchema = z.object({
  type: z.literal("streaming"),
  config: uint,
  on: z.boolean(),
});

export const viewerMessageSchema = z.discriminatedUnion("type", [
  helloSchema,
  pingSchema,
  probeResultSchema,
  readySchema,
  dataReadySchema,
  failSchema,
  statusSchema,
  reqSchema,
  cancelSchema,
  quotaSchema,
  streamingSchema,
  ...viewerSwarmMessages,
]);
export type ViewerMessage = z.infer<typeof viewerMessageSchema>;

// ── 房主 → 收看者 ─────────────────────────────────────────

const trackConfig = z.object({
  /** `MediaSource.isTypeSupported` 用的 MIME（含 codecs）。 */
  mime: z.string().max(128),
  init: z.object({ size: uint, pieces: z.array(sha256).max(4) }),
});

export const pongSchema = z.object({
  type: z.literal("pong"),
  t0: time,
  t1: time,
});
export const probeSchema = z.object({
  type: z.literal("probe"),
  config: uint,
  video: z.string().max(128),
  audio: z.string().max(128).optional(),
});
export const configSchema = z.object({
  type: z.literal("config"),
  config: uint,
  tier: z.enum(["passthrough", "transcode", "live"]),
  reason: z.string().max(64).optional(),
  chunk: uint.optional(),
  video: trackConfig.optional(),
  audio: trackConfig.optional(),
  /** 送出影像的高度（像素）與影像位元率（bit/s）：收看端的中繼提示用（附錄 H）。 */
  height: uint.optional(),
  videoBitrate: uint.optional(),
  /** 封裝位移 O（整數秒）。 */
  offset: uint.optional(),
  start: time.optional(),
  end: time.optional(),
  audioStart: time.optional(),
  audioEnd: time.optional(),
  /** 片源平均位元率（bit/s），收看端算 LEAD_S。 */
  bitrate: uint.optional(),
  /** 影像一格的長度（秒）。 */
  frame: time.optional(),
  /** 最後一個有效影格的呈現時間（秒，輸出時間軸）。 */
  lastFrame: time.optional(),
  segments: uint.optional(),
});
export const segtableSchema = z.object({
  type: z.literal("segtable"),
  config: uint,
  page: uint,
  /** 這一頁第一列的時段序號。 */
  first: uint,
  segs: z.array(z.tuple([time, time, uint])).max(300),
  last: z.boolean(),
});
export const segSchema = z.object({
  type: z.literal("seg"),
  config: uint,
  index: uint,
  tracks: z
    .array(z.object({ track, size: uint, pieces: z.array(sha256).max(16) }))
    .max(2),
  sources: z.array(sourceAssignmentSchema).max(32).optional(),
});
export const positionSchema = z.object({
  type: z.literal("position"),
  config: uint,
  epoch: uint,
  entry: uint,
  until: time,
  rateHint: uint,
});
export const stateSchema = z.object({
  type: z.literal("state"),
  config: uint,
  seekId: uint,
  playing: z.boolean(),
  ended: z.boolean(),
  mediaTime: time,
  hostClock: time,
  rate: z.number().positive().max(16),
  seekTarget: time,
  waitId: uint.nullable(),
  waitingFor: z.array(z.string().max(64)).max(16),
});
export const nackSchema = z.object({ type: z.literal("nack"), reqId: uint });
export const repositionSchema = z.object({
  type: z.literal("reposition"),
  config: uint,
});
export const dataSwitchSchema = z.object({
  type: z.literal("dataSwitch"),
  dataId: uint,
});

export const hostMessageSchema = z.discriminatedUnion("type", [
  pongSchema,
  probeSchema,
  configSchema,
  segtableSchema,
  segSchema,
  positionSchema,
  stateSchema,
  nackSchema,
  repositionSchema,
  dataSwitchSchema,
  ...hostSwarmMessages,
]);
export type HostMessage = z.infer<typeof hostMessageSchema>;
export type ConfigMessage = z.infer<typeof configSchema>;
export type StatusMessage = z.infer<typeof statusSchema>;
export type StateMessage = z.infer<typeof stateSchema>;

/** 可替換的訊息：控制頻道背壓時只保留最新一份（附錄 B §4）。 */
export const REPLACEABLE = new Set(["status", "state", "ping", "have"]);

export function parseMessage<T>(schema: z.ZodType<T>, data: unknown): T | null {
  if (typeof data !== "string" || data.length > 16 * 1024) return null;
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const result = schema.safeParse(json);
  return result.success ? result.data : null;
}
