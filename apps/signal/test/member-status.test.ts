import {
  clientMemberStatusMessageSchema,
  clientMessageSchema,
} from "@project/shared";
import { describe, expect, test } from "vitest";
import { onMessage } from "../src/signaling/process";
import { T0, roomWith, sentTo } from "./process-fixture";

// ADR 0007（T-143）：member:status 的選填欄位 tier、driftMs 也轉給房主；其他未知欄位不轉。
describe("member:status 轉送", () => {
  const online = new Set(["host", "a"]);

  test("轉送 tier 與 driftMs，丟掉 MemberStatus 以外的欄位", () => {
    const parsed = clientMemberStatusMessageSchema.parse({
      type: "member:status",
      state: "playing",
      bitrateKbps: 15000,
      tier: "passthrough",
      driftMs: -12.5,
      secret: "不轉",
    });
    const out = onMessage(roomWith(), "a", parsed, online, T0 + 1);
    expect(sentTo(out.effects, "host")).toEqual([
      {
        type: "member:status",
        memberId: "a",
        status: {
          state: "playing",
          bitrateKbps: 15000,
          rttMs: undefined,
          packetLoss: undefined,
          tier: "passthrough",
          driftMs: -12.5,
          reason: undefined,
          retry: undefined,
        },
      },
    ]);
  });

  test("BUG-007：轉送失敗原因 reason 與自動重試次數 retry", () => {
    const parsed = clientMemberStatusMessageSchema.parse({
      type: "member:status",
      state: "failed",
      reason: "no_direct_connection",
      retry: 2,
    });
    const out = onMessage(roomWith(), "a", parsed, online, T0 + 1);
    expect(sentTo(out.effects, "host")).toMatchObject([
      {
        type: "member:status",
        memberId: "a",
        status: { state: "failed", reason: "no_direct_connection", retry: 2 },
      },
    ]);
  });

  test("BUG-007：未知 reason、非整數或超出範圍的 retry 被 schema 擋下", () => {
    for (const extra of [
      { reason: "bogus" },
      { retry: 0 },
      { retry: 11 },
      { retry: 1.5 },
    ]) {
      expect(
        clientMessageSchema.safeParse({
          type: "member:status",
          state: "failed",
          ...extra,
        }).success,
      ).toBe(false);
    }
  });

  test("舊版收看端（沒有新欄位）照舊轉送", () => {
    const out = onMessage(
      roomWith(),
      "a",
      { type: "member:status", state: "buffering" },
      online,
      T0 + 1,
    );
    expect(sentTo(out.effects, "host")).toMatchObject([
      { type: "member:status", status: { state: "buffering" } },
    ]);
  });

  test("不合法的 tier 或超出範圍的 driftMs 被 schema 擋下", () => {
    expect(
      clientMessageSchema.safeParse({
        type: "member:status",
        state: "playing",
        tier: "other",
      }).success,
    ).toBe(false);
    expect(
      clientMessageSchema.safeParse({
        type: "member:status",
        state: "playing",
        driftMs: 1e9,
      }).success,
    ).toBe(false);
  });
});
