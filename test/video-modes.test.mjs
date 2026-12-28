import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Context} from '@deepseek-ai/cordis';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import {apply as installNativeExecutor} from '@deepseek-ai/dsh-tool-executor-native';
import {createScope} from '@deepseek-ai/dsh-scope';
import {executeOne} from './execute-one.js';
import * as video from '../src/video-plugin.mjs';
import {run} from '../src/process.mjs';
import {loadConfig} from '../src/config.mjs';
import {createSetupActions} from '../src/setup-settings.mjs';
import {
  extractToolNativeVideos,
  injectNativeVideoParts,
} from '../../dsh-basalt/lib/video.js';

const cfg = await loadConfig({
  python: process.env.DSH_MEDIA_PYTHON || 'python3',
  whisperModel: undefined,
  backend: undefined,
  localAIV2Root: undefined,
});

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-media-video-modes-'));
test.after(async () => fs.rm(workspace, {recursive: true, force: true}));

// Generate a synthetic 3-second MP4 with moving color test pattern + 440Hz tone (100% CPU).
const clipPath = path.join(workspace, 'sample.mp4');
await run(cfg.ffmpeg, [
  '-nostdin', '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=320x240:rate=15',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
  '-shortest', clipPath,
]);

function makeEnv({provider = 'basalt', model = 'glimmer', basaltCaps, inputModalities = ['text', 'image']} = {}) {
  const ctx = new Context();
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx);
  installNativeExecutor(ctx);

  const savedFiles = new Map();
  let seq = 0;
  const attachmentStore = {
    async saveImage(a) {
      const id = `sha256:img-${++seq}-${a.name}`;
      return {attachmentId: id, name: a.name, mediaType: a.mediaType, bytes: a.data.length};
    },
    async saveFile(a) {
      const id = `sha256:file-${++seq}-${a.name}`;
      const storePath = path.join(workspace, `_store_${seq}_${a.name}`);
      await fs.writeFile(storePath, a.data);
      savedFiles.set(id, storePath);
      return {attachmentId: id, name: a.name, bytes: a.data.length};
    },
    fileHostPath(ref) {
      return savedFiles.get(ref.attachmentId);
    },
    async *readFileStream(ref) {
      const p = savedFiles.get(ref.attachmentId);
      if (!p) throw Error('missing stored file');
      yield await fs.readFile(p);
    },
  };
  ctx.provide('attachments', attachmentStore);

  let schedulerAcquireCalls = 0;
  ctx.provide('modelScheduler', {
    async acquire() {
      schedulerAcquireCalls++;
      throw Error('modelScheduler.acquire must NOT be called for native/universal analyze_video');
    },
    async unload() {},
  });

  ctx.provide('llm', {
    async resolveModelInfo(p, m) {
      return {provider: p, id: m, name: m, inputModalities};
    },
  });

  if (basaltCaps) {
    ctx.provide('basalt', {
      getModelCapabilities(id) {
        return basaltCaps[id];
      },
      supportsNativeVideo(id) {
        return Boolean(basaltCaps[id]?.nativeVideo?.supported);
      },
    });
  }

  const agent = {
    id: 'test-agent',
    model: {current: () => ({provider, model})},
    session: {
      id: 'test-session',
      header: {cwd: workspace},
      snapshotEvents: () => [],
    },
  };
  agent.ctx = createScope(ctx, agent).ctx;

  return {
    ctx,
    agent,
    attachmentStore,
    getSchedulerCalls: () => schedulerAcquireCalls,
  };
}

const BASALT_CAPS = {
  glimmer: {
    provider: 'basalt',
    model: 'glimmer',
    vision: true,
    nativeVideo: {
      supported: true,
      architecture: 'museglimmer',
      defaultFps: 2,
      maxFrames: 600,
      maxBytes: 1024 ** 3,
      supportsTimestampOffset: true,
      supportsAudio: false,
      encoder: 'basalt-native-gpu',
    },
  },
  deepseek: {
    provider: 'basalt',
    model: 'deepseek',
    vision: true,
    nativeVideo: {
      supported: false,
      architecture: 'deepseek41',
      reason: 'Model architecture "deepseek41" does not support native video input',
    },
  },
};

test('auto mode selects native video input on Muse Glimmer and wires cleanly into dsh-basalt payload', async () => {
  const {ctx, agent, attachmentStore, getSchedulerCalls} = makeEnv({
    model: 'glimmer',
    basaltCaps: BASALT_CAPS,
  });
  try {
    await ctx.plugin(video, cfg);
    const res = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {source_path: 'sample.mp4', question: 'What happens in the video?'},
      agent,
      callId: 'call_native_1',
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, false, JSON.stringify(res));
    assert.equal(getSchedulerCalls(), 0);
    assert.equal(res.value.result.mode, 'native-video-input');
    assert.equal(res.value.images.length, 0);

    const nv = res.value.result.native_video;
    assert.ok(nv.attachment_id, 'attachment_id must be bound');
    assert.equal(nv.fps, 2);
    assert.equal(nv.max_frames, 600);
    assert.equal(nv.timestamp_offset, 0);

    // Verify matching FileBlock exists in rendered ContentBlocks
    const fileBlock = res.content.find(
      (b) => b.type === 'file' && b.attachment?.attachmentId === nv.attachment_id,
    );
    assert.ok(fileBlock, 'rendered tool content must include matching FileBlock');

    // End-to-end handoff into dsh-basalt's extractToolNativeVideos + injectNativeVideoParts
    const dshMessages = [
      {role: 'tool', toolCallId: 'call_native_1', content: res.content},
    ];
    const extracted = await extractToolNativeVideos(dshMessages, attachmentStore, {
      maxFramesCap: 600,
    });
    assert.equal(extracted.size, 1);
    const wire = injectNativeVideoParts(
      {
        model: 'glimmer',
        messages: [{role: 'tool', tool_call_id: 'call_native_1', content: res.content[0].text}],
      },
      extracted,
    );
    assert.ok(Array.isArray(wire.messages[0].content));
    const videoPart = wire.messages[0].content.find((p) => p.type === 'video_url');
    assert.ok(videoPart);
    assert.equal(videoPart.video_url.url, attachmentStore.fileHostPath(fileBlock.attachment));
    assert.equal(videoPart.video_url.fps, 2);
    assert.equal(videoPart.video_url.max_frames, 600);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('auto mode falls back to universal timestamped frames + audio on DeepSeek V4.1', async () => {
  const {ctx, agent, getSchedulerCalls} = makeEnv({
    model: 'deepseek',
    basaltCaps: BASALT_CAPS,
  });
  try {
    await ctx.plugin(video, cfg);
    const res = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {source_path: 'sample.mp4', question: 'Describe the colors and motion.'},
      agent,
      callId: 'call_universal_1',
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, false, JSON.stringify(res));
    assert.equal(getSchedulerCalls(), 0);
    assert.equal(res.value.result.mode, 'universal-frames-audio');
    assert.equal(res.value.result.native_video, undefined);
    assert.match(res.value.result.fallback_reason, /deepseek41/i);
    assert.ok(res.value.images.length >= 2, 'should attach timestamped frame images');
    assert.equal(
      res.content.filter((b) => b.type === 'image').length,
      res.value.images.length,
    );
  } finally {
    await ctx.fiber.dispose();
  }
});

test('explicit mode="universal" overrides native video on Muse Glimmer for A/B benchmarking', async () => {
  const {ctx, agent} = makeEnv({model: 'glimmer', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, cfg);
    const res = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'sample.mp4',
        question: 'Benchmark universal path',
        mode: 'universal',
        max_frames: 6,
      },
      agent,
      callId: 'call_bench_universal',
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, false, JSON.stringify(res));
    assert.equal(res.value.result.mode, 'universal-frames-audio');
    assert.equal(res.value.result.requested_mode, 'universal');
    assert.ok(res.value.images.length >= 1 && res.value.images.length <= 6);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('explicit mode="native" refuses clearly on DeepSeek V4.1', async () => {
  const {ctx, agent} = makeEnv({model: 'deepseek', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, cfg);
    const res = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'sample.mp4',
        question: 'Force native on DeepSeek',
        mode: 'native',
      },
      agent,
      callId: 'call_force_native_ds',
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, true);
    assert.match(JSON.stringify(res), /does not advertise native video input/i);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('segment trimming sets timestamp_offset in native mode and bounded timestamps in universal mode', async () => {
  const {ctx, agent} = makeEnv({model: 'glimmer', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, cfg);
    const nativeRes = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'sample.mp4',
        question: 'Inspect middle segment',
        mode: 'native',
        start_seconds: 1,
        duration_seconds: 1.5,
      },
      agent,
      callId: 'call_trim_native',
      signal: new AbortController().signal,
    });
    assert.equal(nativeRes.isError, false, JSON.stringify(nativeRes));
    assert.equal(nativeRes.value.result.segment.trimmed, true);
    assert.equal(nativeRes.value.result.native_video.timestamp_offset, 1);

    const uniRes = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'sample.mp4',
        question: 'Inspect middle segment universal',
        mode: 'universal',
        start_seconds: 1,
        duration_seconds: 1.5,
        max_frames: 4,
      },
      agent,
      callId: 'call_trim_universal',
      signal: new AbortController().signal,
    });
    assert.equal(uniRes.isError, false, JSON.stringify(uniRes));
    const ts = uniRes.value.result.sampling.timestamps;
    assert.ok(ts.length >= 1);
    for (const t of ts) {
      assert.ok(t >= 0.9 && t <= 2.6, `timestamp ${t} outside [1.0, 2.5]`);
    }
  } finally {
    await ctx.fiber.dispose();
  }
});

test('universal auto layout packs >12 frames into 2x2 contact sheets (<=12 images)', async () => {
  const {ctx, agent} = makeEnv({model: 'deepseek', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, cfg);
    const res = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'sample.mp4',
        question: 'Dense frame inspection',
        mode: 'universal',
        fps: 8,
        max_frames: 20,
        layout: 'auto',
      },
      agent,
      callId: 'call_grid_20',
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, false, JSON.stringify(res));
    assert.equal(res.value.result.sampling.layout, 'grid');
    assert.ok(res.value.result.sampling.frame_count >= 16 && res.value.result.sampling.frame_count <= 20);
    assert.ok(res.value.images.length >= 4 && res.value.images.length <= 5);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('saveVideoMode settings action persists valid modes and rejects invalid modes', async () => {
  const tmpCfg = path.join(workspace, 'settings-video-mode.json');
  const prev = process.env.DSH_MEDIA_CONFIG;
  process.env.DSH_MEDIA_CONFIG = tmpCfg;
  const actions = createSetupActions(new AbortController().signal);
  try {
    const saved = await actions('saveVideoMode', {mode: 'universal'});
    assert.deepEqual(saved, {saved: true, videoAnalysisMode: 'universal'});
    const status = await actions('status');
    assert.equal(status.videoAnalysisMode, 'universal');
    assert.equal(status.checks.universal_video.ok, true);

    await assert.rejects(
      () => actions('saveVideoMode', {mode: 'bogus'}),
      /Invalid video analysis mode/i,
    );
    await actions('saveVideoMode', {mode: 'auto'});
  } finally {
    actions.dispose();
    if (prev === undefined) delete process.env.DSH_MEDIA_CONFIG;
    else process.env.DSH_MEDIA_CONFIG = prev;
  }
});

// Generate a 30-second clip for 2 fps default, 3x3 grid, and chunking tests (100% CPU).
const longClipPath = path.join(workspace, 'long30.mp4');
await run(cfg.ffmpeg, [
  '-nostdin', '-v', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=duration=30:size=320x180:rate=10',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  longClipPath,
]);

test('universal mode defaults to 2 fps and packs 60 frames into 3x3 contact sheets', async () => {
  const {ctx, agent} = makeEnv({model: 'deepseek', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, cfg);
    const res = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'long30.mp4',
        question: 'Inspect 30s clip at default 2 fps',
        mode: 'universal',
      },
      agent,
      callId: 'call_uni_30s_default',
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, false, JSON.stringify(res));
    const r = res.value.result;
    assert.equal(r.sampling.requested_fps, 2);
    assert.equal(r.sampling.frame_count, 60);
    assert.equal(r.sampling.layout, 'grid');
    assert.equal(r.sampling.grid, '3x3');
    assert.equal(res.value.images.length, 7);
    assert.equal(r.chunking.has_more, false);
    assert.equal(r.chunking.next_start_seconds, null);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('universal mode chunks longer videos at 2 fps instead of lowering frame rate', async () => {
  const {ctx, agent} = makeEnv({model: 'deepseek', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, cfg);
    const chunk1 = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'long30.mp4',
        question: 'Chunk 1 of 30s clip',
        mode: 'universal',
        max_frames: 24,
      },
      agent,
      callId: 'call_uni_chunk_1',
      signal: new AbortController().signal,
    });
    assert.equal(chunk1.isError, false, JSON.stringify(chunk1));
    const r1 = chunk1.value.result;
    assert.equal(r1.segment.start_seconds, 0);
    assert.equal(r1.segment.end_seconds, 12);
    assert.equal(r1.sampling.frame_count, 24);
    assert.ok(r1.sampling.effective_fps >= 1.9, `expected ~2 fps, got ${r1.sampling.effective_fps}`);
    assert.equal(r1.chunking.window_capped, true);
    assert.equal(r1.chunking.has_more, true);
    assert.equal(r1.chunking.next_start_seconds, 12);
    assert.equal(r1.chunking.chunk_index, 1);
    assert.equal(r1.chunking.total_chunks, 3);

    const chunk2 = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'long30.mp4',
        question: 'Chunk 2 of 30s clip',
        mode: 'universal',
        start_seconds: 12,
        max_frames: 24,
      },
      agent,
      callId: 'call_uni_chunk_2',
      signal: new AbortController().signal,
    });
    assert.equal(chunk2.isError, false, JSON.stringify(chunk2));
    const r2 = chunk2.value.result;
    assert.equal(r2.segment.start_seconds, 12);
    assert.equal(r2.segment.end_seconds, 24);
    assert.equal(r2.chunking.chunk_index, 2);
    assert.equal(r2.chunking.next_start_seconds, 24);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('native mode chunks longer videos at 2 fps with timestamp_offset instead of lowering fps', async () => {
  const {ctx, agent} = makeEnv({model: 'glimmer', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, cfg);
    const chunk1 = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'long30.mp4',
        question: 'Native chunk 1',
        mode: 'native',
        max_frames: 20,
      },
      agent,
      callId: 'call_nat_chunk_1',
      signal: new AbortController().signal,
    });
    assert.equal(chunk1.isError, false, JSON.stringify(chunk1));
    const r1 = chunk1.value.result;
    assert.equal(r1.native_video.fps, 2);
    assert.equal(r1.segment.duration_seconds, 10);
    assert.equal(r1.segment.trimmed, true);
    assert.equal(r1.chunking.window_capped, true);
    assert.equal(r1.chunking.has_more, true);
    assert.equal(r1.chunking.next_start_seconds, 10);
    assert.equal(r1.chunking.total_chunks, 3);

    const chunk2 = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {
        source_path: 'long30.mp4',
        question: 'Native chunk 2',
        mode: 'native',
        start_seconds: 10,
        max_frames: 20,
      },
      agent,
      callId: 'call_nat_chunk_2',
      signal: new AbortController().signal,
    });
    assert.equal(chunk2.isError, false, JSON.stringify(chunk2));
    const r2 = chunk2.value.result;
    assert.equal(r2.native_video.timestamp_offset, 10);
    assert.equal(r2.native_video.fps, 2);
    assert.equal(r2.chunking.chunk_index, 2);
    assert.equal(r2.chunking.next_start_seconds, 20);
  } finally {
    await ctx.fiber.dispose();
  }
});

// Mock listen_audio command backend for testing automatic interleaved audio captions in analyze_video (100% CPU).
const mockListenScript = path.join(workspace, 'mock-listen.mjs');
await fs.writeFile(mockListenScript, `
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const req = JSON.parse(raw);
const start = req.start_seconds ?? 0;
const dur = req.duration_seconds ?? 3;
const out = {
  duration_seconds: 3,
  captioner_engine: 'af-next',
  models: { speech: 'faster-whisper-small-cpu-int8', sound: 'Audio-Flamingo-Next-Captioner-BF16' },
  sound_events: [
    { start_seconds: start, end_seconds: start + Math.min(1.5, dur), caption: 'A clear 440Hz electronic test tone rings out.' },
    { start_seconds: start + 1.5, end_seconds: start + dur, caption: 'Sustained steady hum continues.' },
  ],
  speech: [
    { start: start + 0.5, end: start + 1.4, text: 'Test audio check.' },
  ],
  text: 'Mock AF-Next audio captions',
  seconds: 0.12,
};
process.stdout.write(JSON.stringify(out));
`);

test('analyze_video automatically runs listen_audio and interleaves audio captions before each image in universal mode', async () => {
  const {ctx, agent} = makeEnv({model: 'deepseek', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, {
      ...cfg,
      backends: {listen_audio: {command: process.execPath, args: [mockListenScript]}},
    });
    const res = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {source_path: 'sample.mp4', question: 'What happens visually and audibly?', mode: 'universal'},
      agent,
      callId: 'call_interleaved_uni',
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, false, JSON.stringify(res));
    const r = res.value.result;
    assert.equal(r.audio.status, 'listen-audio+whisper');
    assert.equal(r.audio.caption_status, 'ok');
    assert.equal(r.audio.captioner_engine, 'af-next');
    assert.equal(r.audio.sound_events.length, 2);
    assert.equal(r.audio.transcript.length, 1);
    assert.ok(r.audio.interleaved_timeline.length === res.value.images.length);

    // Verify rendered content interleaves a text block directly before each image block
    const imgIndices = res.content.map((b, i) => (b.type === 'image' ? i : -1)).filter((i) => i >= 0);
    assert.ok(imgIndices.length >= 2);
    for (const idx of imgIndices) {
      assert.equal(res.content[idx - 1]?.type, 'text', `expected interleaved audio text directly before image at index ${idx}`);
      assert.match(res.content[idx - 1].text, /Audio:/);
    }
  } finally {
    await ctx.fiber.dispose();
  }
});

test('analyze_video automatically attaches chronological listen_audio timeline in native mode while preserving dsh-basalt handoff', async () => {
  const {ctx, agent, attachmentStore} = makeEnv({model: 'glimmer', basaltCaps: BASALT_CAPS});
  try {
    await ctx.plugin(video, {
      ...cfg,
      backends: {listen_audio: {command: process.execPath, args: [mockListenScript]}},
    });
    const res = await executeOne(ctx, {
      name: 'analyze_video',
      arguments: {source_path: 'sample.mp4', question: 'What happens visually and audibly?', mode: 'native'},
      agent,
      callId: 'call_interleaved_nat',
      signal: new AbortController().signal,
    });
    assert.equal(res.isError, false, JSON.stringify(res));
    const r = res.value.result;
    assert.equal(r.audio.status, 'listen-audio+whisper');
    assert.equal(r.audio.sound_events.length, 2);
    assert.ok(r.audio.interleaved_timeline.length >= 1);

    const timelineBlock = res.content.find((b) => b.type === 'text' && b.text.includes('TIMELINE AUDIO CAPTIONS & SPEECH'));
    assert.ok(timelineBlock, 'native mode must render TIMELINE AUDIO CAPTIONS & SPEECH block');
    assert.match(timelineBlock.text, /440Hz electronic test tone/);
    assert.match(timelineBlock.text, /Test audio check/);

    // Verify dsh-basalt native video handoff still succeeds cleanly
    const extracted = await extractToolNativeVideos(
      [{role: 'tool', toolCallId: 'call_interleaved_nat', content: res.content}],
      attachmentStore,
      {maxFramesCap: 600},
    );
    assert.equal(extracted.size, 1);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('transcribe_audio remains strictly CPU Whisper-only and refuses when whisperModel is unset', async () => {
  const {execute} = await import('../src/core.mjs');
  await assert.rejects(
    () => execute('transcribe_audio', {source_path: 'sample.mp4'}, {
      workspace,
      config: {...cfg, whisperModel: undefined, backends: {listen_audio: {command: process.execPath, args: [mockListenScript]}}},
    }),
    /CPU Whisper-only/i,
  );
});
