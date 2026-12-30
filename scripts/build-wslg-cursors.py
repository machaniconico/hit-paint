#!/usr/bin/env python3
"""Build 16px-only Xcursor overrides for WSLg's HiDPI cursor rendering."""

from __future__ import annotations

import argparse
import configparser
import os
import shutil
import struct
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

IMAGE_TYPE = 0xFFFD0002
TARGET_SIZE = 16


def gtk_cursor_theme() -> str:
    config_dir = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    settings = configparser.ConfigParser(interpolation=None, strict=False)
    try:
        settings.read(config_dir / "gtk-3.0/settings.ini", encoding="utf-8")
        name = settings.get("Settings", "gtk-cursor-theme-name", fallback="").strip()
    except (configparser.Error, OSError, UnicodeError) as error:
        print(f"Could not read GTK cursor theme setting: {error}", file=sys.stderr)
        return "Adwaita"
    if name in ("", ".", "..") or "/" in name:
        return "Adwaita"
    return name


def find_theme(name: str) -> Path | None:
    home = Path.home()
    data_dir = Path(os.environ.get("XDG_DATA_HOME") or home / ".local/share")
    roots = (home / ".icons", data_dir / "icons", home / ".local/share/icons", Path("/usr/share/icons"))
    for root in roots:
        theme = root / name
        if (theme / "cursors").is_dir():
            return theme
    return None


def parse_xcursor_images(data: bytes) -> tuple[int, dict] | None:
    if len(data) < 16 or data[:4] != b"Xcur":
        return None
    _, header_size, version, count = struct.unpack_from("<4sIII", data)
    if header_size < 16 or header_size + count * 12 > len(data):
        return None

    images = {}
    for offset in range(header_size, header_size + count * 12, 12):
        kind, nominal_size, pos = struct.unpack_from("<III", data, offset)
        if kind != IMAGE_TYPE or nominal_size == 0 or pos + 36 > len(data):
            continue
        chunk_size, chunk_type, subtype, _, width, height, xhot, yhot, delay = struct.unpack_from(
            "<9I", data, pos
        )
        start = pos + chunk_size
        end = start + width * height * 4
        if (
            chunk_type == kind and subtype == nominal_size and chunk_size >= 36
            and 0 < width and 0 < height and end <= len(data)
        ):
            images.setdefault(nominal_size, []).append((width, height, xhot, yhot, delay, start, end))
    if not images:
        return None
    return version, images


def cache_is_valid(theme: Path) -> bool:
    left_ptr = theme / "cursors/left_ptr"
    try:
        if not (theme / ".16px-ready").is_file() or not left_ptr.is_file():
            return False
        parsed = parse_xcursor_images(left_ptr.read_bytes())
    except OSError:
        return False
    if parsed is None:
        return False
    _, images = parsed
    return any(
        size <= TARGET_SIZE and max(width, height) <= TARGET_SIZE
        for size, frames in images.items()
        for width, height, *_ in frames
    )


def convert_cursor(data: bytes, image_module) -> bytes | None:
    parsed = parse_xcursor_images(data)
    if parsed is None:
        return None
    version, images = parsed

    # Prefer the reference implementation's 32px source for a 2:1 downscale.
    source_size = min(images, key=lambda size: (abs(size - 32), size))
    frames = images[source_size]
    # Some themes provide frames larger than their nominal size.
    largest_side = max(max(frame[:2]) for frame in frames)
    scale = TARGET_SIZE / max(source_size, largest_side)
    toc = bytearray()
    chunks = bytearray()
    for width, height, xhot, yhot, delay, start, end in frames:
        new_width = max(1, round(width * scale))
        new_height = max(1, round(height * scale))
        new_xhot = min(new_width - 1, round(xhot * scale))
        new_yhot = min(new_height - 1, round(yhot * scale))
        pixels = data[start:end]
        if (width, height) != (new_width, new_height):
            # Xcursor stores premultiplied ARGB as little-endian BGRA bytes.
            image = image_module.frombytes("RGBa", (width, height), pixels, "raw", "BGRa")
            resampling = getattr(image_module, "Resampling", image_module)
            image = image.resize((new_width, new_height), resampling.LANCZOS)
            # Lanczos ringing can push a color channel above alpha.
            pixels = image.convert("RGBA").convert("RGBa").tobytes("raw", "BGRa")

        toc += struct.pack("<III", IMAGE_TYPE, TARGET_SIZE, 16 + len(frames) * 12 + len(chunks))
        chunks += struct.pack(
            "<9I", 36, IMAGE_TYPE, TARGET_SIZE, 1, new_width, new_height, new_xhot, new_yhot, delay
        )
        chunks += pixels

    return struct.pack("<4sIII", b"Xcur", 16, version, len(frames)) + toc + chunks


def build_theme(source: Path, out_root: Path, image_module) -> int:
    destination = out_root / source.name
    marker = destination / ".16px-ready"
    out_root.mkdir(parents=True, exist_ok=True)
    marker.unlink(missing_ok=True)
    with TemporaryDirectory(dir=out_root) as temp_dir:
        staging = Path(temp_dir)
        cursors = staging / "cursors"
        cursors.mkdir()
        converted = {}
        failed = 0
        try:
            entries = sorted((source / "cursors").iterdir())
        except OSError as error:
            print(f"Could not list {source / 'cursors'}: {error}", file=sys.stderr)
            return 0
        for entry in entries:
            try:
                if not entry.is_file():
                    continue
                # Resolve aliases to the converted file, including links outside the source theme.
                target = entry.resolve()
                if target in converted:
                    (cursors / entry.name).symlink_to(converted[target])
                    continue
                data = convert_cursor(target.read_bytes(), image_module)
                if data is None:
                    raise ValueError("No valid Xcursor images found")
                (cursors / entry.name).write_bytes(data)
            except (OSError, ValueError) as error:
                failed += 1
                print(f"Could not convert {entry}: {error}", file=sys.stderr)
                continue
            converted[target] = entry.name
        if not converted:
            return 0
        has_left_ptr = (cursors / "left_ptr").is_file()
        (destination / "cursors").mkdir(parents=True, exist_ok=True)
        for entry in cursors.iterdir():
            try:
                entry.replace(destination / "cursors" / entry.name)
            except OSError as error:
                failed += 1
                print(f"Could not install {entry.name} in {destination}: {error}", file=sys.stderr)
        index = source / "index.theme"
        try:
            if index.is_file():
                shutil.copyfile(index, staging / index.name)
                (staging / index.name).replace(destination / index.name)
        except OSError as error:
            failed += 1
            print(f"Could not copy {index}: {error}", file=sys.stderr)

        if failed == 0 and has_left_ptr:
            marker.touch()
        return len(converted)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--ensure", action="store_true", help="Reuse complete cached themes")
    args = parser.parse_args()

    themes = []
    for name in dict.fromkeys(("Adwaita", gtk_cursor_theme())):
        cached = args.output_dir / name
        if args.ensure and cache_is_valid(cached):
            continue
        try:
            theme = find_theme(name)
        except OSError as error:
            print(f"Could not locate theme {name!r}: {error}", file=sys.stderr)
            continue
        if theme is None:
            print(f"Xcursor theme {name!r} was not found.", file=sys.stderr)
        else:
            themes.append(theme)
    if not themes:
        return 0

    try:
        from PIL import Image
    except ImportError:
        print("Pillow is required to build WSLg cursor themes. Install python3-pil and retry.", file=sys.stderr)
        return 0

    for theme in themes:
        try:
            count = build_theme(theme, args.output_dir, Image)
        except OSError as error:
            print(f"Could not build {theme}: {error}", file=sys.stderr)
            continue
        if count:
            print(f"Built {count} 16px cursors in {args.output_dir / theme.name}")
        else:
            print(f"No Xcursor images found in {theme / 'cursors'}.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
