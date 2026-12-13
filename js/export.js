// Offline video export with WebCodecs (via mediabunny): renders every frame and muxes it
// with the original audio into an MP4 (H.264/AAC or Opus) or WebM (VP9/Opus).

import {
  Output, Mp4OutputFormat, WebMOutputFormat, BufferTarget, CanvasSource, AudioBufferSource,
  getFirstEncodableVideoCodec, getFirstEncodableAudioCodec,
} from '../vendor/mediabunny/mediabunny.min.mjs';

export async function exportVideo({ renderer, project, audioBuffer, start = 0, end, onProgress = () => {}, signal }) {
  const S = project.settings;
  const W = S.width - (S.width % 2), H = S.height - (S.height % 2);
  if (typeof VideoEncoder === 'undefined') throw new Error('This browser has no WebCodecs support. Use a recent Chrome, Edge or Safari.');

  let format = new Mp4OutputFormat({ fastStart: 'in-memory' }), ext = 'mp4', mime = 'video/mp4';
  let vcodec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: W, height: H });
  let acodec = audioBuffer ? await getFirstEncodableAudioCodec(['aac', 'opus']) : null;
  if (!vcodec) {
    vcodec = await getFirstEncodableVideoCodec(['vp9', 'vp8', 'av1'], { width: W, height: H });
    format = new WebMOutputFormat(); ext = 'webm'; mime = 'video/webm';
    acodec = audioBuffer ? await getFirstEncodableAudioCodec(['opus', 'vorbis']) : null;
  }
  if (!vcodec) throw new Error('No usable video encoder found in this browser.');

  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const output = new Output({ format, target: new BufferTarget() });
  const video = new CanvasSource(canvas, { codec: vcodec, bitrate: Math.round(W * H * S.fps * 0.12), keyFrameInterval: 2 });
  output.addVideoTrack(video, { frameRate: S.fps });
  let audio = null;
  if (audioBuffer && acodec) { audio = new AudioBufferSource({ codec: acodec, bitrate: 192000 }); output.addAudioTrack(audio); }
  await output.start();

  end = end ?? project.endTime ?? audioBuffer?.duration ?? 10;
  const total = Math.ceil((end - start) * S.fps);
  const scaleBack = { w: S.width, h: S.height };
  for (let f = 0; f < total; f++) {
    if (signal?.aborted) { await output.cancel(); throw new Error('Export cancelled'); }
    const t = start + f / S.fps;
    ctx.setTransform(W / scaleBack.w, 0, 0, H / scaleBack.h, 0, 0);
    renderer.render(ctx, t);
    await video.add(f / S.fps, 1 / S.fps);
    if (f % 15 === 0) onProgress(f / total, `Encoding frame ${f}/${total}`);
  }
  video.close();
  if (audio) {
    onProgress(1, 'Encoding audio…');
    await audio.add(sliceAudio(audioBuffer, start, end));
    audio.close();
  }
  await output.finalize();
  return { blob: new Blob([output.target.buffer], { type: mime }), ext, vcodec, acodec };
}

function sliceAudio(buf, start, end) {
  if (start <= 0 && end >= buf.duration) return buf;
  const sr = buf.sampleRate, a = Math.floor(start * sr), b = Math.min(buf.length, Math.ceil(end * sr));
  const out = new AudioBuffer({ length: Math.max(1, b - a), numberOfChannels: buf.numberOfChannels, sampleRate: sr });
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(a, b), c);
  return out;
}
