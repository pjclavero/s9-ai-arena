"""arena-sdk · SDK de referencia en Python para bots de S9 AI Arena (protocolo arena/1)."""
from .bot import ArenaBot
from .simulator import LocalSimulator
from .systems import available_units, find_components
from .types import Command, Event, MemoryChanges, Observation, Order, OwnComponent, Shutdown, Signal, Vec2, Welcome, angle_diff, angle_to, distance

__all__ = [
    "ArenaBot",
    "LocalSimulator",
    "Command",
    "Event",
    "MemoryChanges",
    "Observation",
    "Order",
    "OwnComponent",
    "Signal",
    "Shutdown",
    "Vec2",
    "Welcome",
    "angle_diff",
    "angle_to",
    "available_units",
    "distance",
    "find_components",
]

__version__ = "0.1.0"
