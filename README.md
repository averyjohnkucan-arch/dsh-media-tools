# dsh-media-tools

Two independent DSH/Cordis plugins, agent skills, a CLI and a stdio MCP server, with NVIDIA Audio Flamingo Next Captioner (BF16) for timestamped sound/music/SFX listening, CPU Whisper for speech transcription, and 2 fps native/universal video analysis.

| Plugin | Selectable tools |
| --- | --- |
| Audio | `analyze_audio`, `edit_audio`, `convert_audio`, `transcribe_audio`, `listen_audio` |
| Video | `probe_video`, `convert_video`, `analyze_video`, `run_ffmpeg` |

Bundled static `ffmpeg` and `ffprobe` binaries are exposed directly through **`run_ffmpeg`** (both in the DSH plugin and in the bundled MCP server / CLI), confined to the active workspace with protocol whitelisting and optional `output_paths` artifact attachment — so no system `ffmpeg` installation is required. Audio analysis returns inline waveform/FFT/spectrogram and waterfall plots, measured digital levels, and numerical spectrum data. Editing creates a new WAV. Conversion supports audio extraction plus WAV/FLAC/MP3/M4A/OGG and MP4/WebM/GIF. CPU Whisper supplies timestamped speech. NVIDIA Audio Flamingo Next Captioner supplies timestamped sound/music/SFX descriptions. `analyze_video` runs Audio Flamingo Next automatically interleaved with every audio-bearing 2 fps video chunk.

## Find existing media models

To restore Whisper Small and NVIDIA Audio Flamingo Next Captioner together, run this command from the installed plugin directory.

```sh
node src/restore-instance.mjs --models-root "/path/to/Models"
```

It downloads missing files, verifies their pinned hashes, saves both model bindings, and configures the private audio decoder and Audio Flamingo Next captioner runtime. The weights go under `Models/dsh-media-tools`. The shared DSH model downloader uses the same layout. Set `DSH_MEDIA_CONFIG` to choose a different settings file or pass `--models-only` to save the weights and bindings independently of runtime setup. The command prints its verified paths as JSON.

Open **Settings → Media Tools**, choose the parent folder containing your model assets and select **Scan folder and subfolders**. Review and save detected Whisper and Audio Flamingo Next selections. **Download models from Hugging Face** offers both pinned sets and lets you use them after verification. The runtime panel shows which processing features are available.

## Install in DSH

In **Plugins → Add plugin**, paste `https://github.com/averyjohnkucan-arch/dsh-media-tools`. Verified with DeepSeek Harness `0.2.2-rc.4` and Node.js 24.9 or newer. If DSH asks for build approval, allow `ffmpeg-static` and the `@ffprobe-installer` package for your platform, then continue in the same dialog. The FFmpeg download can take a minute.

The bundle adds separate **Media Audio** and **Media Video** components. Set up the Python and model backends below for tools that require them.

## Standalone runtime and skill setup

```bash
git clone https://github.com/averyjohnkucan-arch/dsh-media-tools.git
cd dsh-media-tools
npm ci
node src/install.mjs --setup-python \
  --include-backends --af-next-model /path/to/audio-flamingo-next-captioner-hf \
  --whisper-model /path/to/whisper-small
```

This installs both skills into `~/.agents/skills`, copies the runtime into a versioned directory under `~/.local/share/dsh-media-tools`, and configures `~/.config/dsh-media/config.json`. Moving the plugin checkout does not break the installed skills.

FFmpeg and FFprobe binaries install automatically through pinned npm dependencies. Python 3.12 with venv/pip, PyTorch (CUDA 13), `transformers` (`MusicFlamingoForConditionalGeneration`), and an NVIDIA GPU (`>= 16.5 GiB` free VRAM) are host prerequisites for GPU Audio Flamingo Next captioning. CPU tools (`analyze_audio`, `transcribe_audio`, `convert_*`, `edit_audio`, `run_ffmpeg`) run on CPU with the platform FFmpeg dependencies.

Model weights remain separate: NVIDIA Audio Flamingo Next Captioner (BF16) is ~15.4 GiB and Whisper Small (CTranslate2 int8) is ~463 MiB.

For CPU tools only, omit `--include-backends` and `--af-next-model`; configure `--whisper-model /path/to/faster-whisper-model` for speech. Existing unowned or locally edited skills are preserved; upgrades stop before replacing them. Previous runtime releases remain for rollback. `node src/install.mjs --uninstall` removes only owned, unchanged skills and preserves models, config and workspace outputs.

## DSH

The package inserts `dsh-media-audio` and `dsh-media-video` as independently switchable plugins. They use DSH tool registration, attachments, prompt sections and Cordis lifecycle cleanup; no host source patch is needed. Disabling either cancels its owned work and removes its registrations. It never deletes generated files or models. Individual inserts are also in `audio.patch.yml` and `video.patch.yml`.

Where installed, DSH's `modelScheduler` service handles GPU admission so managed models can unload before media inference and resume afterward. The workers also hold a package-owned lock and refuse to collide with an unrelated GPU owner. MCP clients cannot control another application's private scheduler: unload an unrelated resident model before standalone GPU inference.

Do not register duplicate tool names through both the direct plugins and MCP in one DSH profile. The installer does not modify a live DSH profile or reload DSH.

## MCP

The installer prints the runtime path. Add this server to your MCP client:

```json
{
  "mcpServers": {
    "dsh-media": {
      "command": "node",
      "args": ["/installed/runtime/src/mcp.mjs", "--workspace", "/authorized/workspace"]
    }
  }
}
```

The official MCP SDK server exposes all nine tools (including `run_ffmpeg` for bundled static `ffmpeg` / `ffprobe`) and returns plot image blocks, saved files and report JSON. Select tools normally in your client. Audio playback uses returned WAV paths where the client supports it. Allow a long tool timeout for GPU jobs. For Codex, the setup syntax is documented in [official MCP configuration](https://learn.chatgpt.com/docs/extend/mcp).

## CLI

```bash
node src/cli.mjs doctor
node src/cli.mjs analyze_audio --workspace /path/to/workspace \
  --args '{"source_path":"recording.mp3","duration_seconds":30,"fft_size":8192}'
node src/cli.mjs listen_audio --workspace /path/to/workspace \
  --args '{"source_path":"recording.mp3"}'
node src/cli.mjs analyze_video --workspace /path/to/workspace \
  --args '{"source_path":"clip.mp4","question":"Describe the events in timestamp order."}'
```

CLI/MCP paths are relative to the explicitly authorized workspace. DSH can use the latest single media upload or an attachment ID. Outputs are unique `.dsh-media` directories; originals stay unchanged. See [conversion recipes](docs/conversion.md).

**Video watching modes (`analyze_video`) & parallel interleaved audio (`listen_audio`):** Both video paths sample at **`2 fps`** by default, break longer videos cleanly into consecutive `2 fps` chunks (`chunking.has_more` and `chunking.next_start_seconds`), and **automatically run `listen_audio`** — executing **NVIDIA Audio Flamingo Next Captioner (GPU, BF16, 30s windows)** and **CPU Whisper (`int8`)** **simultaneously in parallel** — interleaved with every audio-bearing video chunk (`include_audio: true` by default). In **Universal** mode, timestamped audio captions + Whisper speech are interleaved directly before each contact sheet image block; in **Native** mode, the chronological audio-caption + speech timeline is attached alongside the native video `FileBlock`. Standalone `listen_audio` uses the same parallel Audio Flamingo Next + CPU Whisper pipeline, while `transcribe_audio` stays strictly CPU Whisper-only (zero GPU usage). Explicit `mode: "native"` and `mode: "universal"` overrides (and a default selector in **Settings → Media Tools**) allow apples-to-apples A/B benchmarking.

Numerical audio segments are at most 120 seconds and 25 million channel-samples. Input size is at most 2 GiB. CPU transcription and conversions/edits are bounded to two hours; conversions default to the first 30 seconds. Numerical levels are dBFS, not calibrated SPL. Whisper likelihoods are not correctness percentages. Generative audio captions can hallucinate; compare descriptions with measured evidence.

## Development and provenance

Run `npm ci && npm test` with the pinned Python requirements; `DSH_MEDIA_PYTHON` selects the interpreter. Optional live inference checks are separate from the normal CPU/MCP/Cordis suite. See [validation](docs/validation.md), [advanced backends](docs/backends.md), [source provenance](provenance.json) and [third-party notices](THIRD_PARTY_NOTICES.md).

The portable CPU runner enforces path checks, not an OS sandbox. The included Linux GPU backend runs owned processes with per-job scratch, bounded inputs and cancellation. Native executable assets and vendored Strata/llama components keep their licenses. Private settings, credentials, chat histories, recordings and model weights are not checked into this repository.

## Recommended models and exact identities

Run `npm run models -- list` to inspect the configured Audio Flamingo Next and Whisper model identities and exact hashes/revisions. To fetch a complete pinned set, run `npm run models -- download audio-flamingo-next /absolute/model/storage` or `whisper-small`. The command resumes partial files, verifies content, prints progress and writes `download-receipt.json`. Model download does not launch inference or change private settings.
