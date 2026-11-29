import { expectedTime, type HostState } from "../sync/display-time";
import type { MseSink } from "./mse-sink";

/** MMS 恢復時依房主的應在時間重新定位（附錄 F §2）。 */
export function canResumeStreaming(
  sink: Pick<MseSink, "covers"> | null,
  state: HostState | null,
  localClock: number,
  offset: number | undefined,
): boolean {
  if (!sink || !state || offset === undefined) return false;
  const E = expectedTime(state, localClock, offset);
  return sink.covers(E, E + 0.05);
}
