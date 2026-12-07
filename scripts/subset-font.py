"""Split the upstream variable font into WOFF2 subsets for self-contained reports."""
from concurrent.futures import ProcessPoolExecutor
from itertools import groupby
from pathlib import Path
import hashlib
import json
import os
import sys

from fontTools import subset
from fontTools.ttLib import TTFont


def unicode_ranges(codepoints):
    ranges = []
    for _, group in groupby(enumerate(sorted(codepoints)), lambda item: item[1] - item[0]):
        run = [codepoint for _, codepoint in group]
        ranges.append(f"U+{run[0]:X}" + (f"-{run[-1]:X}" if len(run) > 1 else ""))
    return ",".join(ranges)


def build_face(job):
    source, target, index, codepoints = job
    options = subset.Options()
    options.name_IDs = ["*"]
    options.layout_features = ["locl", "ccmp", "kern", "mark", "mkmk", "liga", "clig", "tnum", "palt"]
    # Regional glyphs are selected through locl when a song title is marked lang="ja".
    font = TTFont(source, recalcTimestamp=False)
    builder = subset.Subsetter(options=options)
    builder.populate(unicodes=codepoints)
    builder.subset(font)
    font.flavor = "woff2"
    file = f"yyj-cjk-{index:02d}.woff2"
    font.save(target / file)
    return {"file": file, "weight": "100 900", "unicodeRange": unicode_ranges(codepoints), "core": index == 0}


def core_chars(root):
    # Include shipped UI text and song names even when there is no personal data snapshot.
    files = [*root.glob("*.mjs"), *root.glob("lib/*.js"), *root.glob("lib/*.mjs"), root / "data/songs-meta.json"]
    chars = {ord(char) for file in files for char in file.read_text(encoding="utf-8")}
    # Latin, common punctuation, Kana and half-width Kana remain available when typing in search.
    for lo, hi in [(0x20, 0x24F), (0x2000, 0x206F), (0x3000, 0x31FF), (0xFF00, 0xFFEF)]:
        chars.update(range(lo, hi + 1))
    return chars


def main():
    source, target, root = map(Path, sys.argv[1:])
    with TTFont(source, lazy=True) as font:
        weight = next(axis for axis in font["fvar"].axes if axis.axisTag == "wght")
        weights = f"{weight.minValue:g} {weight.maxValue:g}"
        version = font["name"].getDebugName(5)
        coverage = set(font.getBestCmap())
    # Keep the full Chinese / Japanese repertoire, Latin and symbols. Hangul syllables
    # are outside this bundle and fall through to the platform if a title uses Korean.
    coverage -= set(range(0xAC00, 0xD7A4))
    core = coverage & core_chars(root)
    extra = sorted(coverage - core)
    # A few uncommon characters should not pull in thousands of unused glyphs.
    shard_size = 480
    groups = [sorted(core)] + [extra[offset:offset + shard_size] for offset in range(0, len(extra), shard_size)]
    with ProcessPoolExecutor(max_workers=min(4, os.cpu_count() or 1)) as pool:
        faces = list(pool.map(build_face, [(source, target, index, group) for index, group in enumerate(groups)]))
    for face in faces:
        face["weight"] = weights
    manifest = {
        "charsetCount": len(coverage),
        "sources": [{
            "label": "Noto Sans CJK", "license": "OFL-1.1", "version": version,
            "sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
            "url": "https://github.com/notofonts/noto-cjk/blob/main/Sans/Variable/TTF/NotoSansCJKsc-VF.ttf",
        }],
        "faces": faces,
    }
    (target / "faces.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{len(coverage)} 个字符，生成 {len(faces)} 个 Noto Sans CJK WOFF2")


if __name__ == "__main__":
    main()
