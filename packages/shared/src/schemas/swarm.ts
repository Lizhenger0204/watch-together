import { z } from "zod";
import { idSchema, signalDataSchema } from "./common";

// 收看者之間的信令與配對（docs/specs/swarm-signaling.md，ADR 0007 附錄 G）。

const reqId = z.string().min(1).max(64).optional();

/** 伺服器在 `auth` 成功時配發給每條連線的 128 位元隨機值（32 個小寫十六進位字元）。 */
export const connIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
export const pairIdSchema = z.number().int().min(1);
export const liveIdSchema = z.number().int().min(1);

// ── 房主 → 伺服器 ───────────────────────────────────────────

export const swarmModeMessageSchema = z.object({
  type: z.literal("swarm:mode"),
  reqId,
  on: z.boolean(),
});

export const swarmPairMessageSchema = z.object({
  type: z.literal("swarm:pair"),
  reqId,
  a: idSchema,
  aConn: connIdSchema,
  b: idSchema,
  bConn: connIdSchema,
  liveId: liveIdSchema,
});

export const swarmUnpairMessageSchema = z.object({
  type: z.literal("swarm:unpair"),
  reqId,
  a: idSchema,
  b: idSchema,
  pairId: pairIdSchema,
});

// ── 收看者 → 伺服器 ─────────────────────────────────────────

export const swarmHelloMessageSchema = z.object({
  type: z.literal("swarm:hello"),
  version: z.number().int().min(1),
});

export const swarmCheckMessageSchema = z.object({
  type: z.literal("swarm:check"),
});

export const clientPeerSignalMessageSchema = z.object({
  type: z.literal("peer:signal"),
  to: idSchema,
  pairId: pairIdSchema,
  data: signalDataSchema,
});

export const swarmClientMessageSchemas = [
  swarmModeMessageSchema,
  swarmPairMessageSchema,
  swarmUnpairMessageSchema,
  swarmHelloMessageSchema,
  swarmCheckMessageSchema,
  clientPeerSignalMessageSchema,
] as const;

// ── 伺服器 → 收看者 ─────────────────────────────────────────

const pairRef = z.object({ peer: idSchema, pairId: pairIdSchema });

export const swarmPairedMessageSchema = pairRef.extend({
  type: z.literal("swarm:paired"),
});

export const swarmUnpairedMessageSchema = pairRef.extend({
  type: z.literal("swarm:unpaired"),
});

export const swarmValidMessageSchema = z.object({
  type: z.literal("swarm:valid"),
  pairs: z.array(pairRef),
});

export const serverPeerSignalMessageSchema = z.object({
  type: z.literal("peer:signal"),
  from: idSchema,
  pairId: pairIdSchema,
  data: signalDataSchema,
});

export const swarmServerMessageSchemas = [
  swarmPairedMessageSchema,
  swarmUnpairedMessageSchema,
  swarmValidMessageSchema,
  serverPeerSignalMessageSchema,
] as const;
