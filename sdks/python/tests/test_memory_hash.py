"""v1x:F · La huella de la memoria se puede reproducir en Python con las reglas de docs/technical/bot-memory.md:
mismos vectores que TypeScript (sdks/shared-contract-tests/memory-hash-vectors.json)."""
from __future__ import annotations

import hashlib
import json
from decimal import Decimal

import pytest

from arena_sdk.simulator import repo_root

VECTORS = json.loads((repo_root() / "sdks/shared-contract-tests/memory-hash-vectors.json").read_text(encoding="utf-8"))


def number(x: float) -> str:
    """Como JavaScript: los dígitos más cortos, y exponente sólo por debajo de 1e-6 o desde 1e21."""
    if x == 0:
        return "0"
    sign, digits, exponent = Decimal(repr(float(x))).normalize().as_tuple()
    text, point = "".join(map(str, digits)), len(digits) + exponent
    if 0 < point <= 21:
        body = text.ljust(point, "0") if len(text) <= point else f"{text[:point]}.{text[point:]}"
    elif -6 < point <= 0:
        body = "0." + "0" * -point + text
    else:
        mantissa = text[0] + (f".{text[1:]}" if len(text) > 1 else "")
        body = f"{mantissa}e{point - 1:+d}"
    return "-" * sign + body


def string(s: str) -> str:
    return "".join(f"\\u{ord(c):04x}" if "\ud800" <= c <= "\udfff" else c for c in json.dumps(s, ensure_ascii=False))


def canonical(v: object) -> str:
    if isinstance(v, dict):
        keys = sorted(v, key=lambda k: k.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(f"{string(k)}:{canonical(v[k])}" for k in keys) + "}"
    if isinstance(v, list):
        return "[" + ",".join(map(canonical, v)) + "]"
    if isinstance(v, str):
        return string(v)
    if v is None or isinstance(v, bool):
        return json.dumps(v)
    return number(v)


@pytest.mark.parametrize("case", VECTORS["cases"], ids=lambda c: c["name"])
def test_misma_huella_que_typescript(case: dict) -> None:
    for text in case["json"]:
        assert canonical(json.loads(text)) == case["canonical"]
        assert hashlib.sha256(canonical(json.loads(text)).encode("utf-8")).hexdigest() == case["sha256"]
