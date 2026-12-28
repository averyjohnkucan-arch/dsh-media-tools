"""CPU-only universal video frame sampler with timestamp badges, adaptive 2x2/3x3/4x4 contact sheets, and 2 fps chunking."""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
    HAS_PIL = True
except Exception:
    HAS_PIL = False

INPUT_POLICY = ['-protocol_whitelist', 'file,pipe']


def parse_rate(expr: str | None) -> float:
    if not expr or '/' not in expr:
        try:
            v = float(expr or 0)
            return v if math.isfinite(v) and v > 0 else 0.0
        except ValueError:
            return 0.0
    a, b = expr.split('/', 1)
    try:
        num, den = float(a), float(b)
        return num / den if den > 0 and math.isfinite(num / den) else 0.0
    except ValueError:
        return 0.0


def fmt_ts(seconds: float) -> str:
    s = max(0.0, float(seconds))
    mins = int(s // 60)
    rem = s - mins * 60
    if mins >= 60:
        hrs = mins // 60
        mins = mins % 60
        return f'{hrs:d}:{mins:02d}:{rem:04.1f}'
    return f'{mins:02d}:{rem:04.1f}s'


def run_cmd(argv: list[str], timeout: int = 300) -> subprocess.CompletedProcess:
    res = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    if res.returncode != 0:
        raise RuntimeError(f'{Path(argv[0]).name} failed ({res.returncode}): {res.stderr[-1200:]}')
    return res


def probe(ffprobe: str, source: str) -> dict:
    res = run_cmd([ffprobe, '-v', 'error', *INPUT_POLICY, '-show_streams', '-show_format', '-of', 'json', source], timeout=60)
    data = json.loads(res.stdout)
    streams = data.get('streams') or []
    vstreams = [s for s in streams if s.get('codec_type') == 'video' and not (s.get('disposition') or {}).get('attached_pic')]
    if not vstreams:
        raise RuntimeError('Input file has no video stream')
    v = vstreams[0]
    astreams = [s for s in streams if s.get('codec_type') == 'audio']
    duration = float(v.get('duration') or (data.get('format') or {}).get('duration') or 0.0)
    if not math.isfinite(duration) or duration <= 0:
        duration = 0.0
    fps = parse_rate(v.get('avg_frame_rate')) or parse_rate(v.get('r_frame_rate')) or 25.0
    return {
        'duration_seconds': duration,
        'width': int(v.get('width') or 0),
        'height': int(v.get('height') or 0),
        'codec': v.get('codec_name') or 'unknown',
        'fps': round(fps, 4),
        'has_audio': len(astreams) > 0,
        'bytes': Path(source).stat().st_size,
        'video_stream_index': int(v.get('index') or 0),
    }


def draw_badge(img: 'Image.Image', text: str, font_size: int = 16) -> 'Image.Image':
    if not HAS_PIL:
        return img
    out = img.convert('RGBA')
    overlay = Image.new('RGBA', out.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    try:
        font = ImageFont.load_default(size=font_size)
    except TypeError:
        font = ImageFont.load_default()
    bbox = draw.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    pad_x, pad_y = 6, 4
    draw.rectangle([4, 4, 4 + tw + pad_x * 2, 4 + th + pad_y * 2], fill=(0, 0, 0, 185))
    draw.text((4 + pad_x, 4 + pad_y), text, fill=(255, 255, 255, 255), font=font)
    return Image.alpha_composite(out, overlay).convert('RGB')


def make_grid(tiles: list[tuple['Image.Image', float]], out_path: Path, cols: int = 2, font_size: int = 16) -> tuple[int, int]:
    gutter = 4
    cell_w = max(im.width for im, _ in tiles)
    cell_h = max(im.height for im, _ in tiles)
    rows = max(1, math.ceil(len(tiles) / cols))
    actual_cols = min(cols, len(tiles)) if rows == 1 else cols
    canvas = Image.new(
        'RGB',
        (actual_cols * cell_w + gutter * (actual_cols + 1), rows * cell_h + gutter * (rows + 1)),
        (18, 18, 22),
    )
    for idx, (im, ts) in enumerate(tiles):
        r, c = divmod(idx, actual_cols)
        labeled = draw_badge(im, fmt_ts(ts), font_size=font_size)
        x = gutter + c * (cell_w + gutter) + (cell_w - labeled.width) // 2
        y = gutter + r * (cell_h + gutter) + (cell_h - labeled.height) // 2
        canvas.paste(labeled, (x, y))
    canvas.save(out_path, format='JPEG', quality=84, optimize=True)
    return canvas.width, canvas.height


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('source')
    parser.add_argument('output_dir')
    parser.add_argument('--start', type=float, default=0.0)
    parser.add_argument('--duration', type=float, default=None)
    parser.add_argument('--fps', type=float, default=2.0)
    parser.add_argument('--max-frames', type=int, default=None)
    parser.add_argument('--layout', choices=['auto', 'frames', 'grid'], default='auto')
    parser.add_argument('--max-edge', type=int, default=768)
    args = parser.parse_args()

    ffmpeg = os.environ.get('DSH_MEDIA_FFMPEG', 'ffmpeg')
    ffprobe = os.environ.get('DSH_MEDIA_FFPROBE', 'ffprobe')
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    raw_dir = out_dir / '_raw_frames'
    raw_dir.mkdir(parents=True, exist_ok=True)

    meta = probe(ffprobe, args.source)
    total_dur = meta['duration_seconds']
    start = max(0.0, float(args.start))
    if total_dur > 0 and start >= total_dur:
        raise RuntimeError(f'start_seconds ({start}) must be less than video duration ({total_dur:.2f}s)')
    if args.duration is not None:
        requested_dur = max(0.05, float(args.duration))
        if total_dur > 0:
            requested_dur = min(requested_dur, max(0.05, total_dur - start))
    else:
        requested_dur = max(0.05, total_dur - start) if total_dur > 0 else 120.0

    sample_fps = float(args.fps) if args.fps is not None else 2.0
    if not math.isfinite(sample_fps) or sample_fps <= 0:
        raise RuntimeError(f'Invalid fps: {args.fps}')

    if args.layout == 'frames' or not HAS_PIL:
        default_max_frames = 20
        hard_max_frames = 48 if (args.layout == 'frames' and HAS_PIL) else 20
    else:
        default_max_frames = 240
        hard_max_frames = 288
    raw_max_frames = default_max_frames if args.max_frames is None else int(args.max_frames)
    max_frames = max(1, min(hard_max_frames, raw_max_frames))

    max_window = max_frames / sample_fps
    window_capped = requested_dur > max_window + 1e-6
    seg_dur = min(requested_dur, max_window)
    target_count = max(1, min(max_frames, int(math.ceil(seg_dur * sample_fps - 1e-6))))

    chosen_layout = args.layout
    if chosen_layout == 'auto':
        chosen_layout = 'grid' if (HAS_PIL and target_count > 12) else 'frames'
    if chosen_layout == 'grid' and not HAS_PIL:
        chosen_layout = 'frames'

    if chosen_layout == 'grid':
        if target_count <= 48:
            cols, per_sheet, grid_label, edge, badge_size = 2, 4, '2x2', min(args.max_edge, 512), 16
        elif target_count <= 144:
            cols, per_sheet, grid_label, edge, badge_size = 3, 9, '3x3', min(args.max_edge, 448), 15
        else:
            cols, per_sheet, grid_label, edge, badge_size = 4, 16, '4x4', min(args.max_edge, 384), 14
    else:
        cols, per_sheet, grid_label, edge, badge_size = 1, 1, None, args.max_edge, 16

    scale = (
        f"scale=w='if(gte(iw,ih),min({edge},iw),-2)':"
        f"h='if(gte(iw,ih),-2,min({edge},ih))':flags=bicubic"
    )
    vf = f'fps={sample_fps:.6f},{scale},showinfo'
    cmd = [
        ffmpeg, '-nostdin', '-hide_banner', '-y', *INPUT_POLICY,
        '-ss', f'{start:.6f}', '-i', args.source, '-t', f'{seg_dur:.6f}',
        '-map', f"0:{meta['video_stream_index']}", '-an', '-sn',
        '-vf', vf, '-frames:v', str(target_count),
        '-q:v', '3', str(raw_dir / 'raw-%04d.jpg'),
    ]
    res = run_cmd(cmd, timeout=300)
    raw_files = sorted(raw_dir.glob('raw-*.jpg'))
    if not raw_files:
        # Fallback for very short clips where fps filter drops all frames: grab first frame.
        fallback_cmd = [
            ffmpeg, '-nostdin', '-hide_banner', '-y', *INPUT_POLICY,
            '-ss', f'{start:.6f}', '-i', args.source,
            '-map', f"0:{meta['video_stream_index']}", '-an', '-sn',
            '-vf', scale, '-frames:v', '1', '-q:v', '3', str(raw_dir / 'raw-0001.jpg'),
        ]
        run_cmd(fallback_cmd, timeout=60)
        raw_files = sorted(raw_dir.glob('raw-*.jpg'))
        if not raw_files:
            raise RuntimeError('Unable to decode any frames from video')

    pts_matches = [float(x) + start for x in re.findall(r'\bpts_time:([\d.eE+\-]+)', res.stderr)]
    if len(pts_matches) >= len(raw_files):
        timestamps = [round(t, 3) for t in pts_matches[:len(raw_files)]]
    else:
        step = seg_dur / max(1, len(raw_files))
        timestamps = [round(start + (i + 0.5) * step, 3) for i in range(len(raw_files))]

    images_out = []
    if chosen_layout == 'grid' and HAS_PIL:
        loaded = [(Image.open(p).convert('RGB'), ts) for p, ts in zip(raw_files, timestamps)]
        try:
            for g_idx in range(0, len(loaded), per_sheet):
                chunk = loaded[g_idx:g_idx + per_sheet]
                fname = f'sheet-{g_idx // per_sheet + 1:03d}.jpg'
                dest = out_dir / fname
                w, h = make_grid(chunk, dest, cols=cols, font_size=badge_size)
                images_out.append({
                    'filename': fname,
                    'mimeType': 'image/jpeg',
                    'width': w,
                    'height': h,
                    'timestamps': [ts for _, ts in chunk],
                })
        finally:
            for im, _ in loaded:
                im.close()
    else:
        for idx, (src_p, ts) in enumerate(zip(raw_files, timestamps), 1):
            fname = f'frame-{idx:03d}.jpg'
            dest = out_dir / fname
            if HAS_PIL:
                with Image.open(src_p) as im:
                    labeled = draw_badge(im.convert('RGB'), fmt_ts(ts), font_size=badge_size)
                    labeled.save(dest, format='JPEG', quality=85, optimize=True)
                    w, h = labeled.size
            else:
                dest.write_bytes(src_p.read_bytes())
                w, h = meta['width'], meta['height']
            images_out.append({
                'filename': fname,
                'mimeType': 'image/jpeg',
                'width': w,
                'height': h,
                'timestamps': [ts],
            })

    # Clean up temporary raw frames directory
    for p in raw_dir.glob('*'):
        p.unlink(missing_ok=True)
    raw_dir.rmdir()

    end_seconds = round(start + seg_dur, 3)
    has_more = (total_dur > 0) and (start + seg_dur < total_dur - 0.05)
    next_start_seconds = end_seconds if has_more else None
    remaining_seconds = round(max(0.0, total_dur - (start + seg_dur)), 3) if total_dur > 0 else 0.0
    chunk_index = int(math.floor((start + 1e-6) / max_window)) + 1
    total_chunks = max(1, int(math.ceil((total_dur - 1e-6) / max_window))) if total_dur > 0 else 1

    result = {
        'duration_seconds': round(total_dur or seg_dur, 3),
        'segment': {
            'start_seconds': round(start, 3),
            'duration_seconds': round(seg_dur, 3),
            'end_seconds': end_seconds,
        },
        'chunking': {
            'chunk_index': chunk_index,
            'total_chunks': total_chunks,
            'chunk_duration_seconds': round(max_window, 3),
            'window_capped': bool(window_capped),
            'has_more': bool(has_more),
            'next_start_seconds': next_start_seconds,
            'remaining_seconds': remaining_seconds,
        },
        'video_metadata': {
            'width': meta['width'],
            'height': meta['height'],
            'codec': meta['codec'],
            'fps': meta['fps'],
            'has_audio': meta['has_audio'],
            'bytes': meta['bytes'],
        },
        'sampling': {
            'layout': chosen_layout,
            'grid': grid_label,
            'requested_layout': args.layout,
            'requested_fps': round(sample_fps, 4),
            'frame_count': len(raw_files),
            'image_count': len(images_out),
            'effective_fps': round(len(raw_files) / max(0.05, seg_dur), 3),
            'timestamps': timestamps,
        },
        'images': images_out,
    }
    print(json.dumps(result, allow_nan=False), flush=True)


if __name__ == '__main__':
    main()
