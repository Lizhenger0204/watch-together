import { expect, it } from "vitest";
import { neighborPairs } from "./topology";

it.each([0, 1, 2, 3, 4, 5, 6, 7])(
  "keeps %i viewers at degree ≤3 and diameter ≤2",
  (n) => {
    const viewers = Array.from({ length: n }, (_, i) => String(i));
    const neighbors = new Map(viewers.map((id) => [id, new Set<string>()]));
    for (const [a, b] of neighborPairs(viewers)) {
      expect(a).not.toBe(b);
      expect(neighbors.get(a)?.has(b)).toBe(false);
      neighbors.get(a)!.add(b);
      neighbors.get(b)!.add(a);
    }
    for (const [id, peers] of neighbors) {
      expect(peers.size).toBeLessThanOrEqual(3);
      const reachable = new Set([id, ...peers]);
      for (const peer of peers)
        for (const second of neighbors.get(peer)!) reachable.add(second);
      expect(reachable.size).toBe(n);
    }
  },
);
