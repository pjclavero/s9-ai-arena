"""v2x:I · Ayudas para los sistemas del vehículo (docs/user/bots/equipo-propio.md).

En paridad con sdks/javascript/src/systems.ts: mismos nombres de campo, mismos resultados y
mismos mensajes."""
from __future__ import annotations

import math

from .types import Observation, OwnComponent

# Versión que entiende este SDK.
VEHICLE_SYSTEMS_VERSION = 1


def find_components(observation: Observation, capability: str, only_working: bool = False) -> list[OwnComponent]:
    """Tus piezas que saben hacer algo, siempre en el mismo orden. only_working deja fuera las
    apagadas y las rotas."""
    components = observation.get("systems", {}).get("components", [])
    return [
        c for c in components
        if capability in c["capabilities"]
        and (not only_working or (c["enabled"] and c["state"] not in ("destroyed", "offline")))
    ]


def available_units(observation: Observation, resource: str) -> int:
    """Cuánto te queda de un recurso para gastar ahora, en su unidad mínima. Cuenta los depósitos que
    alimentan al vehículo, no los bidones ni lo ya apartado. resource puede ir con versión
    ("fuel.x@1") o sin ella ("fuel.x")."""
    units = 0
    for component in observation.get("systems", {}).get("components", []):
        store = component.get("store")
        if not store or not store["feeds"] or store["resource"] is None:
            continue
        if resource in (store["resource"], store["resource"].split("@")[0]):
            units += store["units"] - store["reservedUnits"]
    return units


def json_number(value: float) -> float | None:
    """NaN e infinito no existen en JSON. Se envían como null, igual que hace JavaScript: la batalla
    rechaza esa orden y el resto del mensaje sigue valiendo."""
    return value if math.isfinite(value) else None
