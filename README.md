# dsh-media-tools

Two independent DSH/Cordis plugins, agent skills, a CLI and a stdio MCP server, with included on-demand Omni listening and native temporal video backends. The old Local AI v2 application does not need to run.

| Plugin | Selectable tools |
| --- | --- |
| Audio | `analyze_audio`, `edit_audio`, `convert_audio`, `transcribe_audio`, `listen_audio` |
| Video | `probe_video`, `convert_video`, `analyze_video`, `run_ffmpeg` |

Bundled static `ffmpeg` and `ffprobe` binaries are exposed directly through **`run_ffmpeg`** (both in the DSH plugin and in the bundled MCP server / CLI), confined to the active workspace with protocol whitelisting and optional `output_paths` artifact attachment — so no system `ffmpeg` installation is required. Audio analysis returns inline waveform/FFT/spectrogram and waterfall plots, measured digital levels, and numerical spectrum data. Editing creates a new WAV. Conversion supports audio extraction plus WAV/FLAC/MP3/M4A/OGG and MP4/WebM/GIF. CPU Whisper supplies timestamped speech. Omni supplies fallible sound descriptions. Native video preserves temporal frames, aligned audio and engine evidence.

## Find existing media models

To restore Whisper Small and the Qwen3 Omni captioner together, run this command from the installed plugin directory.

```sh
node src/restore-instance.mjs --models-root "/path/to/Models"
```

It downloads missing files, verifies their pinned hashes, saves both model bindings, and installs the private audio decoder and Linux x64 CUDA 13 Omni runtime. The weights go under `Models/dsh-media-tools`. The shared DSH model downloader uses the same layout. Set `DSH_MEDIA_CONFIG` to choose a different settings file or pass `--models-only` to save the weights and bindings independently of runtime setup. The command prints its verified paths as JSON.

Open **Settings → Media Tools**, choose the parent folder containing your model assets and select **Scan folder and subfolders**. Review and save detected Whisper and Qwen3 Omni selections. **Download models from Hugging Face** offers both pinned sets and lets you use them after verification. The runtime panel shows which processing features are available. For native temporal video or Omni inference, also provision the standalone backend in the [backend guide](docs/standalone-backends.md).

## Install in DSH

In **Plugins → Add plugin**, paste `https://github.com/averyjohnkucan-arch/dsh-media-tools`. Verified with DeepSeek Harness `0.2.2-rc.4` and Node.js 24.9 or newer. If DSH asks for build approval, allow `ffmpeg-static` and the `@ffprobe-installer` package for your platform, then continue in the same dialog. The FFmpeg download can take a minute.

The bundle adds separate **Media Audio** and **Media Video** components. Set up the Python and model backends below for tools that require them.

## Standalone runtime and skill setup

```bash
git clone https://github.com/averyjohnkucan-arch/dsh-media-tools.git
cd dsh-media-tools
npm ci
node src/install.mjs --setup-python \
  --include-backends --local-ai '/path/to/Local AI version 2'
```

This installs both skills into `~/.agents/skills`, copies the runtime into a versioned directory under `~/.local/share/dsh-media-tools`, and configures `~/.config/dsh-media/config.json`. It uses V2 **once as an import source**, copies native executables into its own cache, and reuses the model store. The old V2 application and inference companion can stay stopped. On Linux, an available standalone Python distribution is also imported into package-owned storage when no `--python` is specified. Moving the plugin checkout does not break the installed skills.

FFmpeg and FFprobe binaries install automatically through pinned npm dependencies. Python 3.12 with venv/pip and an NVIDIA driver are host prerequisites. Setup installs the CUDA user-space runtime libraries. The native executable bundle currently targets Linux x64/CUDA 13; Windows/macOS GPU execution is not qualified. CPU tools use the platform FFmpeg dependencies where available.

For a fresh machine with separately selected models, replace `--local-ai` with `--backend-config /path/to/backend-models.json`. Setup downloads and SHA256-verifies this repo's versioned native runtime asset. Model weights are large and remain separate: Omni plus its projector is about 21 GB; native video may need considerably more. See [standalone backend setup](docs/standalone-backends.md).

For CPU tools only, omit `--include-backends` and `--local-ai`; configure `--whisper-model /path/to/faster-whisper-model` for speech. Existing unowned or locally edited skills are preserved; upgrades stop before replacing them. Previous runtime releases remain for rollback. `node src/install.mjs --uninstall` removes only owned, unchanged skills and preserves models, config and workspace outputs.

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

**Video watching modes (`analyze_video`):** Both paths sample at **`2 fps`** by default and never silently drop frame rate on longer clips — instead, longer videos break cleanly into consecutive `2 fps` chunks (`chunking.has_more` and `chunking.next_start_seconds`) with aligned per-chunk Whisper audio. By default (`mode: "auto"`), `analyze_video` checks whether the active model advertises native GPU video support (such as Muse Glimmer 1.5, Qwen4-35B-A3B, Qwen3.8-Flash-Next, or Qwen3.8-27B via `dsh-basalt`) and passes the video clip directly to the model's native video encoder (up to 5 min / 600 frames on Muse Glimmer or 6.4 min / 768 frames on Qwen4 per chunk) without unloading the active LLM. On models that do not advertise native video (such as DeepSeek V4.1 Flash), `analyze_video` automatically falls back to the universal CPU pipeline (timestamped frames packed adaptively into individual frames up to 12, `2×2` sheets 13–48, `3×3` sheets 49–144, or `4×4` sheets 145–288, up to 2 min / 240 frames per chunk by default, plus CPU Whisper speech). Explicit `mode: "native"` and `mode: "universal"` overrides (and a default selector in **Settings → Media Tools**) allow apples-to-apples A/B benchmarking.

Numerical audio segments are at most 120 seconds and 25 million channel-samples. Input size is at most 2 GiB. CPU transcription and conversions/edits are bounded to two hours; conversions default to the first 30 seconds. Numerical levels are dBFS, not calibrated SPL. Whisper likelihoods are not correctness percentages. Omni captions can hallucinate; compare descriptions with measured evidence.

## Development and provenance

Run `npm ci && npm test` with the pinned Python requirements; `DSH_MEDIA_PYTHON` selects the interpreter. Optional live inference checks are separate from the normal CPU/MCP/Cordis suite. See [validation](docs/validation.md), [advanced backends](docs/backends.md), [source provenance](provenance.json) and [third-party notices](THIRD_PARTY_NOTICES.md).

The portable CPU runner enforces path checks, not an OS sandbox. The included Linux GPU backend runs owned processes with per-job scratch, bounded inputs and cancellation. Native executable assets and vendored Strata/llama components keep their licenses. Private settings, credentials, chat histories, recordings and model weights are not checked into this repository.

## Recommended models and exact identities

Run `npm run models -- list` to inspect the configured Omni, Whisper and native-video model identities and exact hashes/revisions. To fetch a complete pinned set, run `npm run models -- download omni-captioner /absolute/model/storage` or use `whisper-small`. The command resumes partial files, verifies content, prints progress and writes `download-receipt.json`. Configure the resulting paths using the standalone backend setup instructions above. Model download does not launch inference or change private settings. Native video additionally requires a compatible complete checkpoint, projector and prepared runtime pack; a projector alone is insufficient.
