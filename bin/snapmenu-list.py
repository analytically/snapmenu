#!/usr/bin/python3
"""List screenshots as JSON lines, escaping all filename control characters.

A newline-delimited `find -printf %p` lets a filename containing a newline
forge a second history row. JSON encoding keeps each filesystem entry one
record, including names with tabs, newlines and quotes.

    snapmenu-list.py <directory> [limit]

With a limit only the newest that many are printed: the export folder may be
~/Pictures with thousands of images, and the shell keeps two dozen of them.
Empty files are left out, so a name a capture has claimed but not yet written
never shows up as a broken thumbnail.
"""

import heapq
import json
import os
import sys


IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif")


def shots(directory):
    with os.scandir(directory) as entries:
        for entry in entries:
            if entry.name.startswith("."):
                continue
            if not entry.name.lower().endswith(IMAGE_SUFFIXES):
                continue
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
                stat = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.st_size == 0:
                continue
            yield {"path": entry.path, "size": stat.st_size, "mtime": stat.st_mtime}


def main():
    if len(sys.argv) not in (2, 3):
        return 2
    directory = os.path.abspath(sys.argv[1])
    limit = None
    if len(sys.argv) == 3:
        try:
            limit = max(0, int(sys.argv[2]))
        except ValueError:
            return 2
    try:
        found = shots(directory)
        if limit is not None:
            # Constant memory however large the folder: only the newest stay.
            found = heapq.nlargest(limit, found, key=lambda shot: shot["mtime"])
        for shot in found:
            print(json.dumps(shot))
    except OSError:
        # An export folder that no longer exists is simply an empty history.
        return 0
    return 0

if __name__ == "__main__":
    sys.exit(main())
