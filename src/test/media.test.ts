import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MediaValidationError,
  checkMediaTools,
  extractCoverFromVideo,
  probeAndValidateVideo,
  validateUploadedCover,
} from '../lib/media.js';

function createSyntheticMp4(outPath: string, durationSeconds: number): void {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=navy:s=320x240:r=10:d=${durationSeconds}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      outPath,
    ],
    { stdio: 'pipe' },
  );
}

test('checkMediaTools reports ffmpeg and ffprobe available', async () => {
  const status = await checkMediaTools();
  assert.equal(status.ok, true);
  assert.ok(status.ffmpegVersion?.includes('ffmpeg'));
  assert.ok(status.ffprobeVersion?.includes('ffprobe'));
});

test('probeAndValidateVideo validates real MP4, computes SHA-256, and extracts auto cover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'competitor-media-test-'));
  try {
    const mp4Path = join(dir, 'valid.mp4');
    createSyntheticMp4(mp4Path, 1.5);

    const probed = await probeAndValidateVideo(mp4Path);
    assert.match(probed.sha256, /^[a-f0-9]{64}$/);
    assert.ok(probed.sizeBytes > 0);
    assert.ok(probed.durationMs >= 1400 && probed.durationMs <= 1600);
    assert.equal(probed.durationSeconds, 2);
    assert.equal(probed.width, 320);
    assert.equal(probed.height, 240);

    const cover = await extractCoverFromVideo(mp4Path, probed.durationMs, dir);
    assert.equal(cover.ext, 'jpg');
    assert.equal(cover.contentType, 'image/jpeg');
    assert.equal(cover.generated, true);
    assert.ok(cover.sizeBytes > 0);

    const bytes = await readFile(cover.filePath);
    assert.equal(bytes[0], 0xff);
    assert.equal(bytes[1], 0xd8);

    // Valid uploaded JPEG cover also passes validateUploadedCover
    const validatedCover = await validateUploadedCover(cover.filePath);
    assert.equal(validatedCover.ext, 'jpg');
    assert.equal(validatedCover.generated, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractCoverFromVideo handles sub-1-second videos at 0s', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'competitor-media-short-'));
  try {
    const mp4Path = join(dir, 'short.mp4');
    createSyntheticMp4(mp4Path, 0.4);
    const probed = await probeAndValidateVideo(mp4Path);
    assert.equal(probed.durationSeconds, 1);

    const cover = await extractCoverFromVideo(mp4Path, probed.durationMs, dir);
    assert.equal(cover.ext, 'jpg');
    assert.ok(cover.sizeBytes > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('probeAndValidateVideo rejects >120s MP4 with actual duration message and rejects non-MP4 files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'competitor-media-reject-'));
  try {
    const longMp4 = join(dir, 'too-long.mp4');
    createSyntheticMp4(longMp4, 121);

    await assert.rejects(
      () => probeAndValidateVideo(longMp4),
      (err: unknown) => {
        assert.ok(err instanceof MediaValidationError);
        assert.match(err.message, /121\.00 秒/);
        assert.match(err.message, /120 秒/);
        return true;
      },
    );

    const fakeMp4 = join(dir, 'fake.mp4');
    await writeFile(fakeMp4, 'not a real video file');
    await assert.rejects(() => probeAndValidateVideo(fakeMp4), MediaValidationError);

    // Real WebM/Matroska container renamed to .mp4 must also be rejected
    const mkvPath = join(dir, 'real.mkv');
    execFileSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=5:d=1', '-c:v', 'mpeg4', mkvPath],
      { stdio: 'pipe' },
    );
    await assert.rejects(() => probeAndValidateVideo(mkvPath), MediaValidationError);

    // Fake cover image must be rejected
    const fakeCover = join(dir, 'fake.jpg');
    await writeFile(fakeCover, 'not a jpeg');
    await assert.rejects(() => validateUploadedCover(fakeCover), MediaValidationError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
