/**
 * Codec 字串（附錄 B §5），供 `MediaSource.isTypeSupported` 與 `addSourceBuffer`。
 */
const hex2 = (value: number) => value.toString(16).padStart(2, "0");

/** `avc1.PPCCLL`，取自 `avcC` 第 1～3 byte。 */
export function avcCodecString(avcC: Uint8Array): string {
  if (avcC.byteLength < 4 || avcC[0] !== 1)
    throw new RangeError("avcC 格式錯誤");
  return `avc1.${hex2(avcC[1]!)}${hex2(avcC[2]!)}${hex2(avcC[3]!)}`;
}

/** HEVC 字串（ISO/IEC 14496-15 附錄 E），前綴與 sample entry 相同。 */
export function hevcCodecString(
  hvcC: Uint8Array,
  prefix: "hev1" | "hvc1",
): string {
  if (hvcC.byteLength < 13 || hvcC[0] !== 1)
    throw new RangeError("hvcC 格式錯誤");
  const byte1 = hvcC[1]!;
  const space = ["", "A", "B", "C"][byte1 >> 6]!;
  const tier = byte1 & 0x20 ? "H" : "L";
  const profile = byte1 & 0x1f;
  let compat = 0;
  for (let i = 0; i < 4; i++) compat = (compat << 8) | hvcC[2 + i]!;
  // 相容旗標要位元反轉後以十六進位表示（去掉前導 0）。
  let reversed = 0;
  for (let i = 0; i < 32; i++)
    reversed = (reversed << 1) | ((compat >>> i) & 1);
  const constraints = [...hvcC.subarray(6, 12)];
  while (constraints.length > 0 && constraints.at(-1) === 0) constraints.pop();
  const level = hvcC[12]!;
  const parts = [
    prefix,
    `${space}${profile}`,
    (reversed >>> 0).toString(16).toUpperCase(),
    `${tier}${level}`,
  ];
  for (const c of constraints) parts.push(c.toString(16).toUpperCase());
  return parts.join(".");
}

/** `mp4a.40.<AOT>`，取自 AudioSpecificConfig。 */
export function aacCodecString(asc: Uint8Array): string {
  if (asc.byteLength < 1) throw new RangeError("AudioSpecificConfig 為空");
  let aot = asc[0]! >> 3;
  if (aot === 31) {
    if (asc.byteLength < 2) throw new RangeError("AudioSpecificConfig 太短");
    aot = 32 + (((asc[0]! & 0x07) << 3) | (asc[1]! >> 5));
  }
  return `mp4a.40.${aot}`;
}
