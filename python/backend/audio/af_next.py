"""NVIDIA Audio Flamingo Next Captioner (BF16) on-demand GPU worker."""
from __future__ import annotations

import gc
import json
import os
import re
import time
import wave
from pathlib import Path

CONFIG = json.loads(os.environ['DSH_MEDIA_BACKEND_CONFIG'])
JOB = Path(os.environ['PROD_MEDIA_JOB']).resolve(strict=True)

_TAG_RE = re.compile(r'<t>\s*(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*</t>\s*')


def parse_timestamped_events(caption: str, window_offset: float, window_duration: float) -> list[dict]:
    """Parse AF-Next <t>start-end</t> tags into clean, clamped absolute-time events."""
    matches = list(_TAG_RE.finditer(caption))
    if not matches:
        text = caption.strip()
        if not text:
            return []
        return [{
            'start_seconds': round(window_offset, 2),
            'end_seconds': round(window_offset + window_duration, 2),
            'caption': text,
        }]

    events: list[dict] = []
    for idx, m in enumerate(matches):
        raw_start = float(m.group(1))
        raw_end = float(m.group(2))
        body_start = m.end()
        body_end = matches[idx + 1].start() if idx + 1 < len(matches) else len(caption)
        text = ' '.join(caption[body_start:body_end].strip().split())
        if not text:
            continue
        # Clamp occasionally glitched tags into [0, window_duration]
        rel_start = max(0.0, min(window_duration, raw_start))
        rel_end = max(rel_start, min(window_duration, raw_end))
        if rel_end <= rel_start and rel_start < window_duration:
            rel_end = min(window_duration, rel_start + 1.0)
        events.append({
            'start_seconds': round(window_offset + rel_start, 2),
            'end_seconds': round(window_offset + rel_end, 2),
            'caption': text,
        })
    return events


class AFNextCaptioner:
    """Loads NVIDIA Audio Flamingo Next Captioner on CUDA in BF16 for 30s-windowed captioning."""

    def __init__(self, directory: str | Path):
        self.directory = Path(directory).resolve(strict=True)
        if not self.directory.is_relative_to(JOB):
            raise ValueError('AF-Next runtime directory must be inside the chat job')
        self.model = None
        self.processor = None
        self.placement: list[str] = []
        self.model_path = CONFIG['af_next_model']
        self.max_new_tokens = int(CONFIG.get('af_next_max_new_tokens', 384))
        self.repetition_penalty = float(CONFIG.get('af_next_repetition_penalty', 1.05))
        self.prompt = CONFIG.get('af_next_prompt', 'Describe the audio in detail with timestamps.')

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def start(self):
        if self.model is not None:
            return
        import torch
        from transformers import AutoProcessor, MusicFlamingoForConditionalGeneration

        if not torch.cuda.is_available():
            raise RuntimeError('CUDA is not available for Audio Flamingo Next Captioner')
        t0 = time.monotonic()
        self.processor = AutoProcessor.from_pretrained(self.model_path, local_files_only=True)
        self.model = MusicFlamingoForConditionalGeneration.from_pretrained(
            self.model_path,
            dtype=torch.bfloat16,
            device_map='cuda:0',
            local_files_only=True,
        ).eval()
        elapsed = time.monotonic() - t0
        alloc_mb = round(torch.cuda.memory_allocated() / (1024 * 1024), 1)
        self.placement = [
            f'engine=af-next model={Path(self.model_path).name} dtype=bfloat16 device=cuda:0 '
            f'load_seconds={elapsed:.2f} allocated_vram_mb={alloc_mb}'
        ]

    def caption(self, audio_path: str | Path, window_offset: float = 0.0) -> dict:
        path = Path(audio_path).resolve(strict=True)
        if not path.is_relative_to(self.directory):
            raise ValueError('Audio window must be inside the job directory')
        with wave.open(str(path), 'rb') as audio:
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getcomptype()) != (1, 2, 16000, 'NONE'):
                raise ValueError('Expected 16k mono PCM16 WAV')
            frames = audio.getnframes()
            duration = frames / 16000.0
            if not 0 < frames <= 65 * 16000:
                raise ValueError('Audio window must be at most 65 seconds')
            pcm = audio.readframes(frames)
            if len(pcm) != frames * 2:
                raise ValueError('Truncated audio window')
        if not any(pcm):
            return {
                'caption': 'Digital silence: all decoded PCM samples are zero.',
                'events': [{
                    'start_seconds': round(window_offset, 2),
                    'end_seconds': round(window_offset + duration, 2),
                    'caption': 'Digital silence.',
                }],
                'inference_executed': False,
                'method': 'exact_silence_bypass',
            }

        if self.model is None:
            self.start()

        import torch
        conv = [{
            'role': 'user',
            'content': [
                {'type': 'text', 'text': self.prompt},
                {'type': 'audio', 'path': str(path)},
            ],
        }]
        inputs = self.processor.apply_chat_template(
            conv, tokenize=True, add_generation_prompt=True, return_dict=True,
        ).to('cuda:0')
        for k, v in list(inputs.items()):
            if isinstance(v, torch.Tensor) and v.is_floating_point():
                inputs[k] = v.to(torch.bfloat16)

        t0 = time.monotonic()
        with torch.inference_mode():
            out = self.model.generate(
                **inputs,
                max_new_tokens=self.max_new_tokens,
                do_sample=False,
                repetition_penalty=self.repetition_penalty,
            )
        gen_ids = out[:, inputs['input_ids'].shape[1]:]
        text = self.processor.batch_decode(gen_ids, skip_special_tokens=True)[0].strip()
        elapsed = time.monotonic() - t0
        events = parse_timestamped_events(text, window_offset=window_offset, window_duration=duration)
        return {
            'caption': text,
            'events': events,
            'inference_executed': True,
            'seconds': round(elapsed, 3),
            'output_tokens': int(gen_ids.shape[1]),
        }

    def close(self):
        if self.model is not None:
            del self.model
            self.model = None
        if self.processor is not None:
            del self.processor
            self.processor = None
        try:
            import torch
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass
