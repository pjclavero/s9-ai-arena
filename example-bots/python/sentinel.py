"""Centinela — enumera su propio vehículo y mueve cada montura por separado: barre a
velocidad constante mientras no ve a nadie y apunta por ángulo en cuanto su radar capta
algo. Ahorra combustible cuando queda poco.

Es el mismo bot que example-bots/javascript/sentinel.js: con las mismas observaciones
envían los mismos mensajes. En una batalla clásica, sin sistemas del vehículo, usa la
torreta de siempre.
"""
from __future__ import annotations

from arena_sdk import ArenaBot, angle_diff, angle_to, distance, find_components

AIM_TOLERANCE_RAD = 0.05
LOW_FUEL = 0.2


class SentinelBot(ArenaBot):
    ARCHETYPE = "gunner"

    vehicle_systems = True

    def __init__(self, bot_id: str):
        super().__init__(bot_id)
        self.map_center = {"x": 60, "y": 40}
        self.weapon_slots: list[str] = []

    def on_welcome(self, welcome):
        self.map_center = {"x": welcome["map"]["widthM"] / 2, "y": welcome["map"]["heightM"] / 2}
        self.weapon_slots = [m["slot"] for m in welcome["vehicle"]["modules"] if m["category"] == "weapon"]

    def on_observation(self, observation):
        me = observation["self"]
        # El radar también ve a los compañeros: son los únicos contactos que llevan `team`.
        radar = observation.get("sensors", {}).get("radar", [])
        contacts = [c for r in radar for c in r["contacts"] if not c.get("team")]
        target = min(contacts, key=lambda c: distance(me["position"], c["position"]), default=None)

        goal = target["position"] if target else self.map_center
        steer = max(-1.0, min(1.0, angle_diff(me["heading"], angle_to(me["position"], goal))))
        close = distance(me["position"], goal) < (30 if target else 10)
        move = {"throttle": 0 if close else self.cruise(observation), "steer": steer}

        if not self.systems_active:
            if not target:
                return {"move": move}
            return {"move": move, "turret": {"targetPoint": target["position"]}, "fire": self.weapon_slots}

        orders = []
        fire = []
        weapons = find_components(observation, "fire", only_working=True)
        for mount in find_components(observation, "aim", only_working=True):
            if not target:
                orders.append(self.spin(mount["instanceId"], mount["mount"]["turretRateRads"] / 2))
                continue
            bearing = angle_to(me["position"], target["position"])
            orders.append(self.aim(mount["instanceId"], bearing))
            facing = me["heading"] + mount["mount"]["facingRad"] + mount["mount"]["offsetRad"]
            if abs(angle_diff(facing, bearing)) > AIM_TOLERANCE_RAD:
                continue
            for weapon in weapons:
                carried = mount["instanceId"] in (weapon.get("linkedTo"), weapon["instanceId"])
                if carried and weapon["readyInTicks"] == 0 and weapon.get("supplyUnits", 0) > 0:
                    fire.append(weapon["slot"])
        return {"move": move, "fire": fire, "orders": orders}

    def cruise(self, observation) -> float:
        """Más despacio si el depósito de combustible más vacío está casi a cero."""
        for component in find_components(observation, "store"):
            store = component.get("store")
            if store and store["feeds"] and (store["resource"] or "").startswith("fuel.") and store["fill"] < LOW_FUEL:
                return 0.3
        return 0.8
