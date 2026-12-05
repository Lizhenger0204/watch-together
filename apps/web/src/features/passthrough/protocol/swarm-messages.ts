/** 種子式散布的 DataChannel 控制訊息（附錄 F §4）。 */
import { z } from "zod";

const uint = z.number().int().nonnegative();
const id = uint.positive();
const time = z.number().finite();
const member = z.string().min(1).max(64);
const track = z.union([z.literal(0), z.literal(1)]);
const pieces = z.tuple([uint, uint]).refine(([a, b]) => a < b && b <= 16);
const rate = z.number().finite().positive();
const segment = { config: uint, index: uint, track };
const grant = { grantId: id, edgeRateBps: rate, expiresAt: time };
const peer = { peer: member, pairId: id };

export const sourceAssignmentSchema = z.union([
  z.object({ from: z.literal("host"), track, pieces }),
  z.object({
    from: member.refine((value) => value !== "host"),
    track,
    pieces,
    ...grant,
    firstAt: time,
  }),
]);

export const hostSwarmMessages = [
  z.object({ type: z.literal("swarmMode"), on: z.boolean() }),
  z.object({ type: z.literal("pairHint"), ...peer }),
  z.object({
    type: z.literal("grant"),
    to: member,
    ...segment,
    ...grant,
    pieces,
  }),
  z.object({ type: z.literal("revoke"), grantId: id }),
  z.object({ type: z.literal("edge"), to: member, edgeRateBps: rate }),
  z.object({
    type: z.literal("rate"),
    config: uint,
    epoch: uint,
    hostRateBps: uint,
    edges: z.array(z.object({ from: member, edgeRateBps: rate })).max(3),
  }),
  z.object({ type: z.literal("drop"), peer: member }),
  z.object({
    type: z.literal("audit"),
    auditId: id,
    ...segment,
    piece: uint.max(15),
  }),
] as const;

export const viewerSwarmMessages = [
  z.object({ type: z.literal("peerOpen"), ...peer }),
  z.object({ type: z.literal("peerClosed"), ...peer }),
  z.object({
    type: z.literal("have"),
    config: uint,
    ranges: z.array(z.tuple([uint, uint]).refine(([a, b]) => a < b)).max(16),
  }),
  z.object({ type: z.literal("granted"), grantId: id }),
  z.object({
    type: z.literal("where"),
    ...segment,
    epoch: uint,
    grantId: id.optional(),
    reason: z.enum(["timeout", "nack", "closed"]),
  }),
  z.object({
    type: z.literal("bad"),
    peer: member,
    grantId: id,
    ...segment,
    piece: uint.max(15),
  }),
  z.object({ type: z.literal("auditNack"), auditId: id }),
  z.object({
    type: z.literal("relay"),
    on: z.boolean(),
    upMbps: time.min(0).max(100),
    reason: z.string().max(32).optional(),
  }),
] as const;

export const grantProgressSchema = z
  .array(
    z.object({
      grantId: id,
      pendingBytes: uint,
      sentBytes: uint,
    }),
  )
  .max(64);

export const cancelSchema = z.object({
  type: z.literal("cancel"),
  reqId: uint,
  drain: z.literal(true).optional(),
});
export const drainedSchema = z.object({
  type: z.literal("drained"),
  reqId: uint,
});

export const swarmControlSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), chunk: uint }),
  z.object({
    type: z.literal("req"),
    reqId: id,
    grantId: id,
    ...segment,
    epoch: uint,
    pieces,
  }),
  cancelSchema.extend({ reqId: id }),
  z.object({ type: z.literal("nack"), reqId: id }),
]);

export type SwarmControl = z.infer<typeof swarmControlSchema>;
export type SourceAssignment = z.infer<typeof sourceAssignmentSchema>;
