import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execute } from '../src/core.mjs';

const BUNDLED_FFMPEG = '/home/user/.dsh/profiles/web/node_modules/ffmpeg-static/ffmpeg';
const BUNDLED_FFPROBE = '/home/user/.dsh/profiles/web/node_modules/@ffprobe-installer/linux-x64/ffprobe';

test('run_ffmpeg creates lavfi MP4 & probes it via bundled static binaries and attaches output_paths', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-media-ffmpeg-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));

  const config = { ffmpeg: BUNDLED_FFMPEG, ffprobe: BUNDLED_FFPROBE };
  const gen = await execute(
    'run_ffmpeg',
    {
      args: [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=duration=1:size=160x120:rate=15',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        'sparkle.mp4',
      ],
      output_paths: ['sparkle.mp4'],
    },
    { workspace, config },
  );

  assert.equal(gen.result.tool, 'ffmpeg');
  assert.equal(gen.result.exit_code, 0);
  assert.equal(gen.result.output_paths.length, 1);
  assert.equal(gen.result.output_paths[0].path, 'sparkle.mp4');
  assert.equal(gen.result.output_paths[0].mimeType, 'video/mp4');
  assert.ok(gen.result.output_paths[0].bytes > 1000);
  assert.ok(gen.artifacts.some((a) => a.path === 'sparkle.mp4' && a.mimeType === 'video/mp4'));

  const probe = await execute(
    'run_ffmpeg',
    {
      tool: 'ffprobe',
      args: ['-v', 'error', '-show_format', '-of', 'json', 'sparkle.mp4'],
    },
    { workspace, config },
  );
  assert.equal(probe.result.tool, 'ffprobe');
  const parsed = JSON.parse(probe.result.stdout);
  assert.equal(parsed.format.filename, 'sparkle.mp4');
});

test('run_ffmpeg rejects path traversal, absolute paths, network URLs, and protocol_whitelist overrides', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-media-ffmpeg-sec-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const config = { ffmpeg: BUNDLED_FFMPEG, ffprobe: BUNDLED_FFPROBE };

  await assert.rejects(
    execute('run_ffmpeg', { args: ['-i', '../secret.mp4', 'out.mp4'] }, { workspace, config }),
    /Absolute or traversal/,
  );
  await assert.rejects(
    execute('run_ffmpeg', { args: ['-i', '/etc/passwd', 'out.mp4'] }, { workspace, config }),
    /Absolute or traversal/,
  );
  await assert.rejects(
    execute('run_ffmpeg', { args: ['-i', 'https://example.com/a.mp4', 'out.mp4'] }, { workspace, config }),
    /Disallowed URI/,
  );
  await assert.rejects(
    execute('run_ffmpeg', { args: ['-protocol_whitelist', 'http,tcp', '-version'] }, { workspace, config }),
    /protocol_whitelist/,
  );
});
