"""v1x:F · Memoria entre batallas: el MISMO guion que juega el SDK de JavaScript
(sdks/shared-contract-tests/memory-scenario.json), contra el motor real."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from arena_sdk import ArenaBot, LocalSimulator
from arena_sdk.simulator import repo_root
from test_contract import VALIDATOR

SCENARIO = json.loads((repo_root() / "sdks/shared-contract-tests/memory-scenario.json").read_text(encoding="utf-8"))


class MemoryBot(ArenaBot):
    memory_schema = SCENARIO["memorySchema"]

    def __init__(self, saves: dict):
        super().__init__("bot_memoria1")
        self.saves = saves
        self.messages: list[dict] = []
        self.early: bool | None = None
        self.sent: bool | None = None

    def on_welcome(self, welcome):
        self.early = self.save_memory(individual={"set": {"antes": True}})

    def on_shutdown(self, shutdown):
        self.sent = self.save_memory(**self.saves)

    def _debug_on_message(self, msg):
        self.messages.append(msg)

    def _debug_on_send(self, msg):
        self.messages.append(msg)


def play(sim: LocalSimulator, bot: ArenaBot) -> None:
    sim.run(bots=[(bot, "scout")], stub_bots=[("bot_opp01", "scout", "idle")])


def test_shared_scenario() -> None:
    sim = LocalSimulator(ticks=30, seed="memoria", tick_interval_ms=5)
    sim.memory["bot_memoria1"] = SCENARIO["start"]
    for step in SCENARIO["battles"]:
        bot = MemoryBot(step["saves"])
        play(sim, bot)
        welcome = bot.welcome["memory"]
        assert {k: welcome[k] for k in ("individual", "team")} == step["receives"]
        assert (bot.early, bot.sent) == (False, True)
        left = sim.memory["bot_memoria1"]
        assert {k: left[k] for k in ("individual", "team")} == step["leaves"]
        for msg in bot.messages:
            assert list(VALIDATOR.iter_errors(msg)) == [], msg["type"]


def test_bot_without_schema_sees_nothing_new() -> None:
    bot = MemoryBot({"individual": {"set": {"a": 1}}})
    bot.memory_schema = None
    sim = LocalSimulator(ticks=30, seed="memoria", tick_interval_ms=5)
    play(sim, bot)
    assert "memory" not in bot.welcome
    assert bot.sent is False
    assert sim.memory == {}
    hello = next(m for m in bot.messages if m["type"] == "HELLO")
    assert set(hello["payload"]) == {"botId", "botVersion", "sdk", "battleToken"}


def test_rejected_contribution_says_why_and_keeps_the_previous_memory() -> None:
    sim = LocalSimulator(ticks=30, seed="memoria", tick_interval_ms=5)
    sim.memory["bot_memoria1"] = {"individual": {"a": 1}}
    with pytest.warns(UserWarning, match="bot_memoria1"):
        play(sim, MemoryBot({"individual": {"set": {"__proto__": 1}}}))
    assert sim.memory["bot_memoria1"]["individual"] == {"a": 1}


def test_bad_schema_label_and_nan_fail_in_the_bot() -> None:
    bot = MemoryBot({})
    bot.memory_schema = "con espacios"
    with pytest.raises(ValueError, match="memory_schema"):
        bot.run("ws://127.0.0.1:1", "x")
    bot._ws = SimpleNamespace(send=lambda _raw: None)  # type: ignore[assignment]
    bot._can_save_memory = True
    with pytest.raises(ValueError):
        bot.save_memory(individual={"set": {"a": float("nan")}})
