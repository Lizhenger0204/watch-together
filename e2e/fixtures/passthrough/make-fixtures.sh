#!/bin/sh
# 產生 ADR 0007 附錄 B §3 時間軸驗收素材（T-141）。需要 ffmpeg（含 libx264、libx265）。
# 用法：sh e2e/fixtures/passthrough/make-fixtures.sh
set -eu
cd "$(dirname "$0")"
FF="ffmpeg -hide_banner -loglevel error -y"
src() { echo "-f lavfi -i testsrc2=size=320x180:rate=30:duration=$1"; }
tone() { echo "-f lavfi -i sine=frequency=440:sample_rate=48000:duration=$1"; }

# 1. VFR＋B 幀 H.264：前 1 秒 25 fps、之後 30 fps，每秒一個 IDR。
$FF $(src 3) $(tone 3.17) \
  -vf "setpts='if(lt(N,25),N*0.04,1+(N-25)/30)/TB'" -fps_mode vfr -enc_time_base 1/90000 \
  -c:v libx264 -profile:v high -bf 2 -g 30 -keyint_min 30 -sc_threshold 0 -crf 30 \
  -c:a aac -b:a 64k h264-vfr-bframes-aac.mp4

# 2. open GOP 的 HEVC：只有開頭一個 IDR，之後是帶 RASL 的 CRA。
$FF $(src 3) -c:v libx265 -tag:v hvc1 \
  -x265-params "open-gop=1:keyint=24:min-keyint=24:scenecut=0:bframes=3:log-level=error" -crf 32 \
  hevc-open-gop.mp4

# 3. 帶 RADL 的 HEVC IDR（IDR_W_RADL），closed GOP。
$FF $(src 3) -c:v libx265 -tag:v hvc1 \
  -x265-params "open-gop=0:radl=2:keyint=24:min-keyint=24:scenecut=0:bframes=3:log-level=error" -crf 32 \
  hevc-radl.mp4

# 4. 音訊比影像早結束（容差外，必須停用第一、二層）。
$FF $(src 3) $(tone 2) -map 0:v -map 1:a -c:v libx264 -g 30 -crf 30 -c:a aac -b:a 64k \
  h264-audio-short.mp4

# 5. 有起始空白的音訊 edit（音訊晚 0.5 秒開始）。
$FF $(src 3) -itsoffset 0.5 $(tone 2.5) -map 0:v -map 1:a -c:v libx264 -g 30 -crf 30 -c:a aac -b:a 64k \
  h264-audio-delayed.mp4

# 5b. 可接受的音訊起始空白（ffmpeg 先抵掉 21 ms priming，剩約 9 ms 的空白段，小於一個 AAC frame）：音訊 append window 從 E 開始。
$FF $(src 3) -itsoffset 0.03 $(tone 2.97) -map 0:v -map 1:a -c:v libx264 -g 30 -crf 30 -c:a aac -b:a 64k \
  h264-audio-empty-edit.mp4

# 6. MKV 的 VFR＋B 幀 H.264（DTS 由 PTS 推導）。160×90 低畫質，讓檔案 < 20 KB（pre-commit 只略過 .mp4 等副檔名）。
$FF -f lavfi -i testsrc2=size=160x90:rate=30:duration=3 $(tone 3.17) \
  -vf "setpts='if(lt(N,25),N*0.04,1+(N-25)/30)/TB'" -fps_mode vfr \
  -c:v libx264 -profile:v high -bf 2 -g 30 -keyint_min 30 -sc_threshold 0 -crf 48 \
  -c:a aac -b:a 12k -ac 1 h264-vfr-bframes-aac.mkv


# 7. T-142 E2E：約 30 秒、GOP 2 秒的 H.264＋AAC（< 1 MB），放在 e2e/fixtures/ 給原片直送 E2E。
$FF -f lavfi -i testsrc2=size=320x180:rate=30:duration=30 $(tone 30) \
  -c:v libx264 -profile:v high -bf 2 -g 60 -keyint_min 60 -sc_threshold 0 -crf 34 -pix_fmt yuv420p \
  -c:a aac -b:a 48k -movflags +faststart ../h264-gop2-30s-aac.mp4
ls -l . ../h264-gop2-30s-aac.mp4

# 8. T-144：低複雜度 4K 片源，驗證播放越過前三秒試轉的片段。
$FF -f lavfi -i 'color=c=0x244060:size=3840x2160:rate=12' -f lavfi -i 'sine=frequency=440:sample_rate=48000' \
  -t 8 -vf 'drawbox=x=200:y=200:w=360:h=160:color=white:t=fill' -pix_fmt yuv420p \
  -c:v libx264 -preset ultrafast -threads 4 -g 24 -keyint_min 24 -sc_threshold 0 -bf 0 \
  -c:a aac -b:a 64k -movflags +faststart h264-2160p-8s-aac.mp4

# 9. BUG-005：Open-GOP HEVC（帶 RASL 的 CRA）8 秒 MKV（< 20 KB，過 pre-commit），與三支音訊偏移 MP4（≤ 1 MB）。
$FF -f lavfi -i 'color=c=0x244060:size=160x90:rate=12:duration=8' -f lavfi -i 'sine=frequency=440:sample_rate=16000:duration=8' \
  -c:v libx265 -preset ultrafast -x265-params 'open-gop=1:keyint=24:min-keyint=24:scenecut=0:bframes=3:log-level=error' -crf 44 \
  -c:a aac -ac 1 -b:a 6k hevc-open-gop-8s.mkv
$FF -f lavfi -i 'testsrc2=size=320x180:rate=24:duration=10' -itsoffset 0.05 -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=9.95' \
  -map 0:v -map 1:a -c:v libx265 -tag:v hvc1 -preset ultrafast -x265-params 'open-gop=0:keyint=48:min-keyint=48:scenecut=0:log-level=error' -crf 32 \
  -c:a aac -b:a 48k -movflags +faststart hevc-audio-late-50ms.mp4
$FF -f lavfi -i 'testsrc2=size=320x180:rate=24:duration=10' -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=9.95' \
  -map 0:v -map 1:a -c:v libx265 -tag:v hvc1 -preset ultrafast -x265-params 'open-gop=0:keyint=48:min-keyint=48:scenecut=0:log-level=error' -crf 32 \
  -c:a aac -b:a 48k -movflags +faststart hevc-audio-short-50ms.mp4
$FF -f lavfi -i 'testsrc2=size=320x180:rate=24:duration=10' -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=8' \
  -map 0:v -map 1:a -c:v libx265 -tag:v hvc1 -preset ultrafast -x265-params 'open-gop=0:keyint=48:min-keyint=48:scenecut=0:log-level=error' -crf 32 \
  -c:a aac -b:a 48k -movflags +faststart hevc-audio-short-2s.mp4
