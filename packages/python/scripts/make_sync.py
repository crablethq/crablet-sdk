"""Makes the sync client and its tests from the async ones, which are the ones
to edit.

uv run scripts/make_sync.py           # update it
uv run scripts/make_sync.py --check   # fail if it isn't up to date
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).parent.parent
FOLDERS = [
    ("src/crablet/_async", "src/crablet/_sync"),
    ("tests/async", "tests/sync"),
]

REPLACEMENTS = [
    (r"\basync (def|with|for)\b", r"\1"),
    (r"\bawait ", ""),
    (r"\b_io_async\b", "_io_sync"),
    (r"\bcrablet\._async\b", "crablet._sync"),
    (r"\bwebsockets\.asyncio\.client\b", "websockets.sync.client"),
    (r"\basynccontextmanager\b", "contextmanager"),
    (r"\bAsync(?=[A-Z])", ""),
    (r"\banext\b", "next"),
    (r"\baclosing\b", "closing"),
    (r"pytestmark = .*\n", ""),
    (r"\b__a(iter|enter|exit)__\b", r"__\1__"),
    (r"\.a(read|close|iter_bytes)\(", r".\1("),
    (r"Ctrl-C, or a cancelled task", "Ctrl-C"),
]


def convert(text: str) -> str:
    for pattern, replacement in REPLACEMENTS:
        text = re.sub(pattern, replacement, text)
    return subprocess.run(
        [
            "ruff",
            "check",
            "--select=I",
            "--fix",
            "--quiet",
            "--stdin-filename=_sync/x.py",
            "-",
        ],
        input=text,
        capture_output=True,
        text=True,
        check=True,
    ).stdout


def format(text: str) -> str:
    return subprocess.run(
        ["ruff", "format", "--stdin-filename=x.py", "-"],
        input=text,
        capture_output=True,
        text=True,
        check=True,
    ).stdout


def main() -> int:
    check = "--check" in sys.argv
    stale = []
    for source_folder, target_folder in FOLDERS:
        for source in sorted((ROOT / source_folder).glob("*.py")):
            text = format(convert(source.read_text()))
            if text.strip():
                origin = f"{source_folder}/{source.name}"
                text = f"# Made from {origin} by scripts/make_sync.py. Edit that instead.\n{text}"
            target = ROOT / target_folder / source.name
            if not target.exists() or target.read_text() != text:
                stale.append(f"{target_folder}/{source.name}")
                if not check:
                    target.parent.mkdir(exist_ok=True)
                    target.write_text(text)
    if stale:
        print("Out of date:" if check else "Updated:", ", ".join(stale))
    return 1 if check and stale else 0


if __name__ == "__main__":
    sys.exit(main())
