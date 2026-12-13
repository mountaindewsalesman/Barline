// Offline video export with WebCodecs (via mediabunny): renders every frame and muxes it
// with the original audio into an MP4 (H.264/AAC or Opus) or WebM (VP9/Opus).

import {
  Output, Mp4OutputFormat, WebMOutputFormat, BufferTarget, StreamTarget, CanvasSource, AudioBufferSource,
  getFirstEncodableVideoCodec, getFirstEncodableAudioCodec,
} from '../vendor/mediabunny/mediabunny.min.mjs';

// Picks the container and codecs this browser can encode: MP4 (H.264/HEVC/VP9/AV1 + AAC/Opus), else WebM.
export async function chooseFormat(project, withAudio = true) {
  const S = project.settings;
  const W = S.width - (S.width % 2), H = S.height - (S.height % 2);
  if (typeof VideoEncoder === 'undefined') throw new Error('This browser has no WebCodecs support. Use a recent Chrome, Edge or Safari.');
  let vcodec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: W, height: H });
  if (vcodec) return { container: 'mp4', ext: 'mp4', mime: 'video/mp4', vcodec, acodec: withAudio ? await getFirstEncodableAudioCodec(['aac', 'opus']) : null, W, H };
  vcodec = await getFirstEncodableVideoCodec(['vp9', 'vp8', 'av1'], { width: W, height: H });
  if (!vcodec) throw new Error('No usable video encoder found in this browser.');
  return { container: 'webm', ext: 'webm', mime: 'video/webm', vcodec, acodec: withAudio ? await getFirstEncodableAudioCodec(['opus', 'vorbis']) : null, W, H };
}

// fileHandle (optional, from showSaveFilePicker): stream straight to disk, so memory use does not
// grow with the length of the piece. Without it the whole file is built in memory and returned as a Blob.
export async function exportVideo({ renderer, project, audioBuffer, start = 0, end, onProgress = () => {}, signal, fileHandle = null }) {
  const S = project.settings;
  const F = await chooseFormat(project, !!audioBuffer);
  const { W, H, vcodec, acodec, ext, mime } = F;
  let target, writable = null;
  if (fileHandle) { writable = await fileHandle.createWritable(); target = new StreamTarget(writable, { chunked: true }); }
  else target = new BufferTarget();
  const format = F.container === 'mp4' ? new Mp4OutputFormat({ fastStart: fileHandle ? false : 'in-memory' }) : new WebMOutputFormat();

  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const output = new Output({ format, target });
  const video = new CanvasSource(canvas, { codec: vcodec, bitrate: Math.round(W * H * S.fps * 0.12), keyFrameInterval: 2 });
  output.addVideoTrack(video, { frameRate: S.fps });
  let audio = null;
  if (audioBuffer && acodec) { audio = new AudioBufferSource({ codec: acodec, bitrate: 192000 }); output.addAudioTrack(audio); }
  await output.start();

  end = end ?? project.endTime ?? audioBuffer?.duration ?? 10;
  const total = Math.ceil((end - start) * S.fps);
  const scaleBack = { w: S.width, h: S.height };
  for (let f = 0; f < total; f++) {
    if (signal?.aborted) { await output.cancel(); if (writable) try { await writable.close(); } catch { } throw new Error('Export cancelled'); }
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
  if (writable) { try { await writable.close(); } catch { /* already closed by the target */ } return { blob: null, file: await fileHandle.getFile(), ext, vcodec, acodec }; }
  return { blob: new Blob([output.target.buffer], { type: mime }), ext, vcodec, acodec };
}

function sliceAudio(buf, start, end) {
  if (start <= 0 && end >= buf.duration) return buf;
  const sr = buf.sampleRate, a = Math.floor(start * sr), b = Math.min(buf.length, Math.ceil(end * sr));
  const out = new AudioBuffer({ length: Math.max(1, b - a), numberOfChannels: buf.numberOfChannels, sampleRate: sr });
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(a, b), c);
  return out;
}
