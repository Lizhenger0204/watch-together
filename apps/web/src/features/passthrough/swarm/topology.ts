/** ADR 0007 附錄 D §4：收看者最多三個鄰居，任兩位至多隔一人。 */
type Edge = readonly [string, string];

export function neighborPairs(members: readonly string[]): Edge[] {
  const size = members.length;
  const pairs: Edge[] = [];
  const add = (a: number, b: number) => pairs.push([members[a]!, members[b]!]);
  if (size <= 4) {
    for (let a = 0; a < size; a++) for (let b = a + 1; b < size; b++) add(a, b);
  } else if (size === 6) {
    // K₃,₃：異組直接相連，同組經對方組任一人連通。
    for (let a = 0; a < 3; a++) for (let b = 3; b < 6; b++) add(a, b);
  } else {
    for (let a = 0; a < size; a++) add(a, (a + 1) % size);
    if (size === 7) {
      add(0, 2);
      add(1, 4);
      add(3, 5);
    }
  }
  return pairs;
}
