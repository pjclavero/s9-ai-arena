"""v2x:I · Sistemas del vehículo: el MISMO guion que juega el SDK de JavaScript
(sdks/shared-contract-tests/systems-scenario.json). Lo que envía este SDK, ya normalizado, tiene
que ser idéntico byte a byte a lo que envió el de JavaScript."""
from __future__ import annotations

import copy
import json
import re
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from arena_sdk import ArenaBot, LocalSimulator, available_units, bot as bot_module, find_components
from arena_sdk.simulator import repo_root
from test_contract import VALIDATOR

sys.path.insert(0, str(repo_root() / "example-bots" / "python"))
from sentinel import SentinelBot

RUNS = json.loads((repo_root() / "sdks/shared-contract-tests/systems-scenario.json").read_text(encoding="utf-8"))
NAN = float("nan")


def canonical(value) -> str:
    """Claves ordenadas, sin espacios y números con 6 decimales como mucho (igual que en systems.test.ts)."""
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (int, float)):
        text = re.sub(r"\.?0+$", "", f"{value:.6f}")
        return "0" if text == "-0" else text
    if isinstance(value, list):
        return "[" + ",".join(canonical(v) for v in value) + "]"
    return "{" + ",".join(f"{json.dumps(k)}:{canonical(value[k])}" for k in sorted(value)) + "}"


def wire(raw: str) -> str:
    msg = json.loads(raw)
    if msg["type"] == "HELLO":  # lo único que los dos SDK dicen distinto
        msg["payload"]["sdk"]["name"] = "sdk"
    return canonical(msg)


class ScriptBot(ArenaBot):
    vehicle_systems = True

    def __init__(self, script: list[dict]):
        super().__init__("bot_guion1")
        self.script = iter(script)

    def on_observation(self, observation):
        step = next(self.script)
        orders = []
        for name, *args in step["calls"]:
            orders.append(getattr(self, name)(*(NAN if a is None else a for a in args)))
        return {**step["command"], "orders": orders}


class ScriptSocket:
    """Entrega los mensajes del guion y guarda los bytes que envía el bot."""

    def __init__(self, receives: list[dict]):
        self.queue = [json.dumps(m) for m in receives]
        self.sent: list[str] = []

    def recv(self) -> str:
        return self.queue.pop(0) if self.queue else ""

    def send(self, raw: str) -> None:
        self.sent.append(raw)

    def close(self) -> None:
        pass


@pytest.mark.parametrize("run", RUNS, ids=[r["name"] for r in RUNS])
def test_same_bytes_as_javascript(run: dict, monkeypatch) -> None:
    socket = ScriptSocket(run["receives"])
    monkeypatch.setattr(bot_module.websocket, "create_connection", lambda url: socket)
    bot = ScriptBot(run["script"]) if run["bot"] == "script" else SentinelBot("bot_guion1")
    bot.run("ws://guion", "t" * 16)
    assert [wire(raw) for raw in socket.sent] == run["sends"]


def test_helpers() -> None:
    observation = next(m["payload"] for m in RUNS[0]["receives"] if m["type"] == "OBSERVATION")

    def names(obs, capability, only_working=False):
        return [c["instanceId"] for c in find_components(obs, capability, only_working)]

    assert names(observation, "sense") == ["radar_front", "radar_rear"]
    assert names(observation, "aim") == ["ring"]
    assert available_units(observation, "fuel.trial_diesel") == 84_000
    assert available_units(observation, "fuel.trial_diesel@1") == 84_000
    assert available_units(observation, "fuel.trial") == 0

    changed = copy.deepcopy(observation)
    for c in changed["systems"]["components"]:
        if c["instanceId"] == "radar_front":
            c["enabled"] = False
        if c["instanceId"] == "radar_rear":
            c["state"] = "destroyed"
        if c["instanceId"] == "tank":
            c["store"]["reservedUnits"] = 2000
    assert len(names(changed, "sense")) == 2
    assert names(changed, "sense", True) == []
    assert available_units(changed, "fuel.trial_diesel") == 82_000

    classic = {k: v for k, v in observation.items() if k != "systems"}
    assert names(classic, "sense") == []
    assert available_units(classic, "fuel.trial_diesel") == 0


class Recorder:
    """Guarda los mensajes reales de una batalla."""

    def _debug_on_message(self, msg):
        self.__dict__.setdefault("messages", []).append(msg)

    _debug_on_send = _debug_on_message


class RecordedSentinel(Recorder, SentinelBot):
    pass


class RecordedOld(Recorder, ArenaBot):
    pass


def test_real_classic_battle() -> None:
    def play(bot):
        sim = LocalSimulator(ticks=60, seed="sistemas-clasica", tick_interval_ms=15)
        sim.run(bots=[(bot, "gunner")], stub_bots=[("bot_rival1", "scout", "idle")])
        for msg in bot.messages:
            assert list(VALIDATOR.iter_errors(msg)) == [], msg["type"]
        return bot

    new = play(RecordedSentinel("bot_centinela1"))
    assert new.welcome["vehicleSystems"] == {"active": False}
    assert new.systems_active is False
    assert not any(m["type"] == "OBSERVATION" and "systems" in m["payload"] for m in new.messages)
    assert any(m["type"] == "COMMAND" for m in new.messages)

    old = play(RecordedOld("bot_antiguo1"))
    assert "vehicleSystems" not in old.welcome
    assert "vehicleSystems" not in old.messages[0]["payload"]


def test_sentinel_ignores_allies() -> None:
    rival = {"position": {"x": 50, "y": 20}, "confidence": 0.4}
    ally = {"position": {"x": 20, "y": 30}, "confidence": 0.9, "team": "red"}

    def see(*contacts):
        return SentinelBot("bot_guion1").on_observation({
            "self": {"position": {"x": 20, "y": 20}, "heading": 0},
            "sensors": {"radar": [{"slot": "s", "contacts": list(contacts)}]},
        })

    assert see(ally, rival)["turret"] == {"targetPoint": rival["position"]}
    assert "fire" not in see(ally)


def test_sentinel_does_not_repeat_a_repair_still_on_its_way() -> None:
    messages = RUNS[1]["receives"]
    first = next(m["payload"] for m in messages if m["type"] == "OBSERVATION")
    bot = SentinelBot("bot_guion1")
    bot.welcome = messages[0]["payload"]
    assert bot.systems_active

    def repairs_at(tick):
        orders = bot.on_observation({**first, "tick": tick})["orders"]
        return len([o for o in orders if o["action"] == "repair"])

    assert [repairs_at(t) for t in (0, 3, 6, 9, 12)] == [1, 0, 1, 0, 1]
    # Sin repuestos para un punto: deja de pedirla y vuelve a moverse.
    results = [{"orderId": "o1", "tick": 15, "status": "rejected", "code": "no_supplies"}]
    told = bot.on_observation({**first, "tick": 18, "systems": {**first["systems"], "results": results}})
    assert told["move"]["throttle"] > 0
    assert repairs_at(24) == 0
    bot.on_welcome(messages[0]["payload"])
    assert repairs_at(0) == 1
