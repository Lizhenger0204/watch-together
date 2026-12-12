import { errorCode, TranscodeError } from "./codec-setup";

const MAX_ENCODER_INPUTS = 8;
const ENCODER_FLUSH_TIMEOUT_MS = 2000;

/** encodeQueueSize 不含底層仍持有的輸入，以上次排空後送出的格數為準。 */
export function encoderDrain(encoder: VideoEncoder) {
  let submitted = 0;
  const flush = () => {
    if (submitted === 0) return;
    submitted = 0;
    return flushWithTimeout(encoder);
  };
  return {
    afterEncode: () => {
      if (++submitted === MAX_ENCODER_INPUTS) return flush();
    },
    flush,
  };
}

async function flushWithTimeout(encoder: VideoEncoder) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      encoder.flush().catch((error: unknown) => {
        throw new TranscodeError("encoder", errorCode(error));
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new TranscodeError("encoder", "flush-timeout")),
          ENCODER_FLUSH_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
