# DSH compatibility

## 0.2.8

DeepSeek Harness 0.2.2-rc.5 with Node 24.22.3 passed all 29 Media Tools tests on Linux x64, including real Whisper transcription and FFmpeg processing. The package includes `src/restore-instance.mjs` for unattended Whisper and Omni setup. A GPU smoke test ran the published CUDA 13 native binary with the Q4_K_M model and BF16 audio projector and returned a caption for a spoken sentence. The transfer test covers interrupted responses and byte-range validation.

## 0.2.3

Reviewed on November 14, 2026 against DSH **0.2.2-rc.1**, Cordis **4.1.0** and Schemastery **3.19.0**. Dependency declarations and lockfiles target the current host instead of pulling in the older DSH/Cordis API generation.

Updated host constraints and migrated integration dispatch to the current native batch API. Tested audio/video processing, inline image output, cancellation, plugin disposal and MCP SDK discovery with real FFmpeg and Python processing.

DSH 0.2.2 declares Node 24.9 or newer. Compatibility checks cover the existing Node 22.22 installation as well as an isolated Node 24 runtime; the user’s system runtime was not changed. CI uses Node 24. Model servers, CUDA kernels and optional large model downloads are outside this source/API compatibility check; request serialization and scheduler tests use controlled local fixtures where appropriate.

The GitHub update does not replace an already-installed plugin automatically. Update the plugin through DSH to use this release, preserving its saved settings and model profiles.

Packaged FFmpeg/FFprobe paths are used only when executable files exist. Installations that skip npm build scripts can use the system executables instead of failing on a nonexistent packaged binary. CI exercises this path explicitly.
