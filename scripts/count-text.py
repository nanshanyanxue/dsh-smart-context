# SPDX-License-Identifier: MIT
"""Private pipe for offline text counts. Emit only aggregate numbers."""
import hashlib
import json
from pathlib import Path
import sys


def main():
    import tokenizers
    file = Path(sys.argv[1])
    if tokenizers.__version__ != "0.23.3" or not file.is_file() or file.stat().st_size > 32 * 1024 * 1024:
        raise ValueError("counter version")
    data = file.read_bytes()
    # Official DeepSeek-V4.1-Flash tokenizer, revision 314113f8a7dadb388215396ba5fbee2c610a04d6.
    # Git blob 6a15814dd25c934028034531da744c689f87ff21. Pin the raw bytes.
    if hashlib.sha256(data).hexdigest() != "c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b":
        raise ValueError("unexpected tokenizer")
    tokenizer = tokenizers.Tokenizer.from_buffer(data)
    print("ready", flush=True)
    rows = {}
    for line in sys.stdin.buffer:
        index, kind, original, returned = json.loads(line)
        r = rows.setdefault(index, dict(before=0, after=0, reduced=0, tools=0,
                                       advice=0, adviceTokens=0, grouped=0, groupedDelta=0))
        a = len(tokenizer.encode(original, add_special_tokens=False).ids)
        b = a if original == returned else len(tokenizer.encode(returned, add_special_tokens=False).ids)
        r["before"] += a
        r["after"] += b
        r["reduced"] += int(b < a)
        if kind == "advice":
            r["advice"] += 1
            r["adviceTokens"] += b
        else:
            r["tools"] += 1
        if kind == "line_groups":
            r["grouped"] += 1
            r["groupedDelta"] += a - b
    print(json.dumps(rows))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
