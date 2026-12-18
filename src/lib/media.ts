import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MAX_VIDEO_BYTES = 50_000_000;
export const MAX_COVER_BYTES = 10_000_000;
export const MAX_VIDEO_DURATION_MS = 120_000;

export class MediaValidationError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'MediaValidationError';
  }
}

export interface ProbedVideo {
  filePath: string;
  sizeBytes: number;
  sha256: string;
  durationMs: number;
  durationSeconds: number;
  width?: number;
  height?: number;
}

export interface ValidatedCover {
  filePath: string;
  ext: 'jpg' | 'png' | 'webp';
  contentType: 'image/jpeg' | 'image/png' | 'image/webp';
  sizeBytes: number;
  generated: boolean;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  duration?: string;
  width?: number;
  height?: number;
  disposition?: {
    attached_pic?: number;
  };
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    tags?: Record<string, string>;
  };
  streams?: FfprobeStream[];
}

export async function checkMediaTools(): Promise<{ ok: boolean; ffmpegVersion?: string; ffprobeVersion?: string; error?: string }> {
  try {
    const [ffmpegOut, ffprobeOut] = await Promise.all([
      execFileAsync('ffmpeg', ['-version'], { timeout: 5000 }),
      execFileAsync('ffprobe', ['-version'], { timeout: 5000 }),
    ]);
    return {
      ok: true,
      ffmpegVersion: ffmpegOut.stdout.split('\n')[0]?.trim(),
      ffprobeVersion: ffprobeOut.stdout.split('\n')[0]?.trim(),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'ffmpeg/ffprobe unavailable',
    };
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function readMagicBytes(filePath: string, length: number): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function runFfprobe(filePath: string): Promise<FfprobeOutput> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
    );
    return JSON.parse(stdout) as FfprobeOutput;
  } catch {
    throw new MediaValidationError('无法解析媒体文件，请确认文件未损坏且格式正确');
  }
}

/**
 * Validates that a file is a real MP4 container with a unique video stream,
 * size in [1, 50_000_000], and duration in [1ms, 120_000ms].
 */
export async function probeAndValidateVideo(filePath: string, precomputedSha256?: string): Promise<ProbedVideo> {
  const info = await stat(filePath);
  if (info.size < 1) {
    throw new MediaValidationError('视频文件为空');
  }
  if (info.size > MAX_VIDEO_BYTES) {
    throw new MediaValidationError(`视频大小不能超过 ${MAX_VIDEO_BYTES.toLocaleString('en-US')} 字节（50 MB）`, 413);
  }

  // Check ISO BMFF ftyp header to quickly reject disguised files or MOV without mp4 ftyp
  const header = await readMagicBytes(filePath, 16);
  const hasFtyp = header.length >= 12 && header.subarray(4, 8).toString('ascii') === 'ftyp';
  const majorBrandHeader = header.length >= 12 ? header.subarray(8, 12).toString('ascii') : '';
  if (!hasFtyp || majorBrandHeader === 'qt  ') {
    throw new MediaValidationError('仅支持真实 MP4 视频文件（未检测到有效 MP4 容器头）');
  }

  const probe = await runFfprobe(filePath);
  const formatNames = (probe.format?.format_name ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const majorBrand = probe.format?.tags?.major_brand?.trim();

  if (!formatNames.includes('mp4') || majorBrand === 'qt') {
    throw new MediaValidationError('仅支持真实 MP4 容器格式的视频文件');
  }

  const streams = probe.streams ?? [];
  const videoStreams = streams.filter((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  if (videoStreams.length !== 1) {
    throw new MediaValidationError(`视频必须包含且仅包含 1 条视频流（当前检测到 ${videoStreams.length} 条）`);
  }

  const videoStream = videoStreams[0];
  const rawDurationSec = Number(probe.format?.duration ?? videoStream.duration);
  if (!Number.isFinite(rawDurationSec) || rawDurationSec <= 0) {
    throw new MediaValidationError('无法读取视频有效时长，请使用标准 MP4 重新封装后上传');
  }

  const durationMs = Math.round(rawDurationSec * 1000);
  if (durationMs < 1) {
    throw new MediaValidationError('视频时长过短（不足 1 毫秒）');
  }
  if (durationMs > MAX_VIDEO_DURATION_MS) {
    const actualSeconds = (durationMs / 1000).toFixed(2);
    throw new MediaValidationError(
      `视频实测时长为 ${actualSeconds} 秒，超过 120 秒上限（避免反解失败），请裁剪至 120 秒以内后重试`,
    );
  }

  const durationSeconds = Math.min(120, Math.max(1, Math.ceil(durationMs / 1000)));
  const sha256 = precomputedSha256 ?? (await computeFileSha256(filePath));

  return {
    filePath,
    sizeBytes: info.size,
    sha256,
    durationMs,
    durationSeconds,
    width: videoStream.width,
    height: videoStream.height,
  };
}

function detectImageTypeFromMagic(header: Buffer): { ext: 'jpg' | 'png' | 'webp'; contentType: 'image/jpeg' | 'image/png' | 'image/webp' } | null {
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { ext: 'jpg', contentType: 'image/jpeg' };
  }
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return { ext: 'png', contentType: 'image/png' };
  }
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', contentType: 'image/webp' };
  }
  return null;
}

export async function validateUploadedCover(filePath: string): Promise<ValidatedCover> {
  const info = await stat(filePath);
  if (info.size < 1) {
    throw new MediaValidationError('封面图片为空');
  }
  if (info.size > MAX_COVER_BYTES) {
    throw new MediaValidationError('封面图片不能超过 10 MB', 413);
  }

  const header = await readMagicBytes(filePath, 16);
  const detected = detectImageTypeFromMagic(header);
  if (!detected) {
    throw new MediaValidationError('封面图片仅支持 JPG、PNG 或 WebP 格式');
  }

  const probe = await runFfprobe(filePath);
  const imageStreams = (probe.streams ?? []).filter((s) => s.codec_type === 'video');
  if (imageStreams.length < 1 || !imageStreams[0].width || !imageStreams[0].height) {
    throw new MediaValidationError('封面图片无法正常解码，请检查图片完整性');
  }

  return {
    filePath,
    ext: detected.ext,
    contentType: detected.contentType,
    sizeBytes: info.size,
    generated: false,
  };
}

/**
 * Automatically captures a high-quality JPEG cover from the video at 1s (or 0s if < 1s).
 */
export async function extractCoverFromVideo(videoPath: string, durationMs: number, outputDir: string): Promise<ValidatedCover> {
  const coverPath = join(outputDir, 'cover.jpg');
  const seekSeconds = durationMs >= 1000 ? '1' : '0';

  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-ss', seekSeconds, '-i', videoPath, '-frames:v', '1', '-q:v', '2', coverPath],
      { timeout: 15_000 },
    );
  } catch {
    throw new MediaValidationError('自动截取视频封面失败，请尝试手动上传 JPG/PNG/WebP 封面', 500);
  }

  const info = await stat(coverPath);
  if (info.size < 1) {
    throw new MediaValidationError('自动截取的视频封面为空', 500);
  }

  return {
    filePath: coverPath,
    ext: 'jpg',
    contentType: 'image/jpeg',
    sizeBytes: info.size,
    generated: true,
  };
}

/**
 * Streams an incoming Readable directly to disk with strict byte cap and streaming SHA-256.
 */
export async function streamToTempFileWithLimit(
  stream: NodeJS.ReadableStream,
  targetPath: string,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<{ sizeBytes: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const out = createWriteStream(targetPath, { mode: 0o600 });
    let sizeBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      if ('destroy' in stream && typeof stream.destroy === 'function') {
        stream.destroy();
      }
      out.destroy();
      reject(err);
    };

    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      sizeBytes += chunk.length;
      if (sizeBytes > maxBytes) {
        fail(new MediaValidationError(tooLargeMessage, 413));
        return;
      }
      hash.update(chunk);
    });

    stream.on('limit', () => {
      fail(new MediaValidationError(tooLargeMessage, 413));
    });

    stream.on('error', (err: Error) => fail(err));
    out.on('error', (err: Error) => fail(err));
    out.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve({ sizeBytes, sha256: hash.digest('hex') });
    });

    stream.pipe(out);
  });
}
