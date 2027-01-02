"""Centinela — enumera su propio vehículo y mueve cada montura por separado: barre a
velocidad constante mientras no ve a nadie y apunta por ángulo en cuanto su radar capta
algo. Si sólo tiene una señal (calor, una forma, una radio), mira hacia ella sin disparar:
no sabe de quién es. Sin nadie a la vista se para a reparar. Ahorra combustible cuando
queda poco.

Es el mismo bot que example-bots/javascript/sentinel.js: con las mismas observaciones
envían los mismos mensajes. En una batalla clásica, sin sistemas del vehículo, usa la
torreta de siempre.
"""
from __future__ import annotations

from arena_sdk import ArenaBot, angle_diff, angle_to, distance, find_components

AIM_TOLERANCE_RAD = 0.05
LOW_FUEL = 0.2
# Una orden sale un ciclo tarde y se ve en marcha al siguiente: antes de eso, repetirla sólo daría `busy`.
ORDER_VISIBLE_TICKS = 6
VEHICLE_SIGNALS = ("echo", "shape", "heat", "transmission")


class SentinelBot(ArenaBot):
    ARCHETYPE = "gunner"

    vehicle_systems = True

    def __init__(self, bot_id: str):
        super().__init__(bot_id)
        self.map_center = {"x": 60, "y": 40}
        self.weapon_slots: list[str] = []
        self.repair_asked_at = float("-inf")
        self.no_supplies = False

    def on_welcome(self, welcome):
        self.map_center = {"x": welcome["map"]["widthM"] / 2, "y": welcome["map"]["heightM"] / 2}
        self.weapon_slots = [m["slot"] for m in welcome["vehicle"]["modules"] if m["category"] == "weapon"]
        self.repair_asked_at = float("-inf")
        self.no_supplies = False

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

        # Puede quedar algún repuesto y no llegar para un punto de salud: sin esto se quedaría parado pidiéndolo.
        if any(r.get("code") == "no_supplies" for r in observation["systems"]["results"]):
            self.no_supplies = True
        orders = []
        fire = []
        fix = None if target or self.no_supplies else self.repair_plan(observation)
        if fix:
            move = {"throttle": 0, "steer": 0}
            visible = observation["tick"] - self.repair_asked_at >= ORDER_VISIBLE_TICKS
            if visible and not observation["systems"]["activeOrders"]:
                orders.append(self.repair(*fix))
                self.repair_asked_at = observation["tick"]
        hint = self.strongest_signal(observation)
        weapons = find_components(observation, "fire", only_working=True)
        for mount in find_components(observation, "aim", only_working=True):
            if not target:
                if hint:
                    orders.append(self.aim(mount["instanceId"], hint["bearingRad"]))
                else:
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

    def repair_plan(self, observation) -> tuple[str, str] | None:
        """Kit y pieza: la más dañada que aún se pueda arreglar. None si no hay nada que hacer."""
        kits = find_components(observation, "repair", only_working=True)
        kit = next((c["instanceId"] for c in kits if c.get("supplyUnits", 0) > 0), None)
        broken = [
            c for c in observation["systems"]["components"]
            if c["instanceId"] != kit and "carrier" not in c and c["integrity"] < 1 and c.get("repairLeft", 1) > 0
        ]
        if kit is None or not broken:
            return None
        return kit, min(broken, key=lambda c: c["integrity"])["instanceId"]

    def strongest_signal(self, observation):
        """La señal más fuerte de un vehículo, sea de quien sea."""
        signals = [s for s in observation["systems"]["signals"] if s["kind"] in VEHICLE_SIGNALS]
        return max(signals, key=lambda s: s["intensity"], default=None)

    def cruise(self, observation) -> float:
        """Más despacio si el depósito de combustible más vacío está casi a cero."""
        for component in find_components(observation, "store"):
            store = component.get("store")
            if store and store["feeds"] and (store["resource"] or "").startswith("fuel.") and store["fill"] < LOW_FUEL:
                return 0.3
        return 0.8
