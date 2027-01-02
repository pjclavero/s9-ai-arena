"""
Tipos de observación/comando del protocolo arena/1, en espejo de
packages/protocol/schemas/*.json.

Elección: TypedDict, no dataclasses. Los mensajes llegan del socket como dicts ya
parseados de JSON; un TypedDict los tipa para el editor y mypy SIN necesitar un
paso de conversión (round-trip dict->objeto->dict) y, sobre todo, sin arriesgarse a
que ese paso de conversión rechace un campo que el SDK todavía no conoce. Es
justo la regla 5 del protocolo ("ignora lo que no conoces"): un TypedDict no
valida en tiempo de ejecución, así que un campo nuevo del esquema que este SDK no
haya modelado todavía simplemente viaja sin tocar, en vez de hacer fallar un
constructor estricto.

Ningún campo de aquí es exhaustivo del esquema completo (E1 es la fuente de
verdad); son los que un bot típico necesita para decidir.
"""
from __future__ import annotations

from typing import Literal, NotRequired, TypedDict


class Vec2(TypedDict):
    x: float
    y: float


class EnergyState(TypedDict):
    storedEU: float
    capacityEU: float
    netFlowEUs: NotRequired[float]


class ModuleState(TypedDict):
    slot: str
    state: Literal["operational", "damaged", "critical", "destroyed", "offline"]
    healthFraction: NotRequired[float]
    cooldownTicks: NotRequired[int]
    ammo: NotRequired[int]


class SelfState(TypedDict):
    position: Vec2
    heading: float
    velocity: Vec2
    turretHeading: NotRequired[float]
    hullHp: float
    hullHpMax: NotRequired[float]
    energy: EnergyState
    armor: NotRequired[dict]
    modules: list[ModuleState]
    carryingFlag: NotRequired[str | None]


class LidarRay(TypedDict):
    angle: float
    distanceM: float
    hit: str


class LidarBlock(TypedDict):
    slot: str
    originHeading: float
    fovRad: float
    rays: list[LidarRay]


class RadarContact(TypedDict):
    entityId: NotRequired[str]
    kind: NotRequired[str]
    team: NotRequired[str]
    position: Vec2
    velocity: NotRequired[Vec2]
    errorM: float
    confidence: NotRequired[float]


class RadarBlock(TypedDict):
    slot: str
    contacts: list[RadarContact]


class Sensors(TypedDict, total=False):
    lidar: list[LidarBlock]
    radar: list[RadarBlock]
    proximity: list[dict]
    acoustic: list[dict]


# 'from' es palabra reservada en Python: sintaxis funcional de TypedDict para poder
# usarla como nombre de campo real (así coincide con la clave JSON tal cual llega).
RadioMessage = TypedDict("RadioMessage", {"from": str, "data": str, "sentTick": NotRequired[int]})


class MountState(TypedDict):
    """Dirección en el mapa = heading + facingRad + offsetRad."""
    facingRad: float
    turretArcRad: float
    turretRateRads: float
    offsetRad: float


class StoreState(TypedDict):
    resource: str | None
    units: int
    reservedUnits: int
    fill: float
    feeds: bool


class OwnComponent(TypedDict):
    instanceId: str
    moduleId: str
    slot: NotRequired[str]
    carrier: NotRequired[str]
    zone: Literal["front", "left", "right", "rear", "center"]
    capabilities: list[str]
    enabled: bool
    state: Literal["operational", "damaged", "critical", "destroyed", "offline"]
    hpMax: float
    integrity: float
    readyInTicks: int
    actionCostEU: NotRequired[float]
    mount: NotRequired[MountState]
    driveRole: NotRequired[Literal["left", "right", "engine", "steering", "transmission"]]
    linkedTo: NotRequired[str]
    channel: NotRequired[str]
    supplyUnits: NotRequired[int]
    repairLeft: NotRequired[float]
    store: NotRequired[StoreState]


class OrderResult(TypedDict):
    orderId: str | None
    tick: int
    status: Literal["accepted", "in_progress", "completed", "rejected", "cancelled", "interrupted"]
    code: NotRequired[str]


class Signal(TypedDict):
    """Algo que captó un sensor tuyo. Nunca dice de quién es ni a qué velocidad va."""
    sensor: str
    channel: Literal["lidar", "radar", "proximity", "acoustic", "optical", "thermal", "emissions"]
    kind: str
    bearingRad: float
    distanceM: NotRequired[float]
    errorM: NotRequired[float]
    intensity: float


class ActiveOrder(TypedDict):
    orderId: str
    action: Literal["repair", "transfer", "stow"]
    component: str
    target: NotRequired[str]
    progress: float


class Motion(TypedDict):
    speedMs: float
    slip: float
    fuelUnits: int


class Systems(TypedDict):
    massKg: float
    status: dict[str, Literal["ok", "degraded", "lost"]]
    components: list[OwnComponent]
    signals: list[Signal]
    activeOrders: list[ActiveOrder]
    results: list[OrderResult]
    motion: NotRequired[Motion]


class Observation(TypedDict):
    tick: int
    self: SelfState
    sensors: NotRequired[Sensors]
    radio: NotRequired[list[dict]]
    systems: NotRequired[Systems]
    score: NotRequired[dict]
    objectives: NotRequired[list[dict]]


class MoveIntent(TypedDict, total=False):
    throttle: float
    steer: float


class TurretIntent(TypedDict, total=False):
    targetHeading: float
    targetPoint: Vec2


class Order(TypedDict):
    """La crean ArenaBot.aim, spin, repair, transfer, stow y cancel. Cada acción lleva sólo sus campos."""
    orderId: str
    action: Literal["aim", "repair", "transfer", "stow", "cancel"]
    component: NotRequired[str]
    target: NotRequired[str]
    units: NotRequired[int | None]
    cancelOrderId: NotRequired[str]
    mode: NotRequired[Literal["angle", "rate"]]
    angleRad: NotRequired[float | None]
    frame: NotRequired[Literal["hull", "world"]]
    rateRads: NotRequired[float | None]


class Command(TypedDict, total=False):
    forTick: int
    move: MoveIntent
    turret: TurretIntent
    fire: list[str]
    deployMine: dict
    modules: list[dict]
    # Reservado: hoy no hay utilidades. Cada ranura pedida se rechaza con un evento
    # rejected_action (reason "utility_unavailable"); el resto de la orden se aplica.
    utility: list[dict]
    radio: list[dict]
    orders: list[Order]
    debug: dict


class MemoryChanges(TypedDict, total=False):
    """Cambios en una memoria. Se aplican en este orden: remove, set, add."""
    remove: list[str]
    set: dict[str, object]
    add: dict[str, float]


class WelcomeMemory(TypedDict):
    memorySchema: str
    individual: dict | None
    team: NotRequired[dict | None]
    maxBytes: int
    maxWrites: int


class WelcomeVehicleSystems(TypedDict):
    active: bool
    version: NotRequired[int]
    actions: NotRequired[list[str]]
    maxOrders: NotRequired[int]


class WelcomeTiming(TypedDict):
    tickHz: int
    decisionEveryNTicks: int
    decisionDeadlineMs: int
    maxConsecutiveTimeouts: int


class Welcome(TypedDict):
    battleId: str
    selfId: str
    team: str
    timing: WelcomeTiming
    rules: dict
    vehicle: dict
    memory: NotRequired[WelcomeMemory]
    vehicleSystems: NotRequired[WelcomeVehicleSystems]
    map: dict
    versions: dict
    teammates: NotRequired[list[str]]


class Event(TypedDict):
    tick: int
    kind: str


class Shutdown(TypedDict):
    reason: str
    detail: NotRequired[str]
    result: NotRequired[dict]
    gracePeriodMs: NotRequired[int]


def distance(a: Vec2, b: Vec2) -> float:
    """Distancia euclídea en metros (D1)."""
    return ((a["x"] - b["x"]) ** 2 + (a["y"] - b["y"]) ** 2) ** 0.5


def angle_to(from_pos: Vec2, to_pos: Vec2) -> float:
    """Ángulo absoluto (radianes, antihorario, 0 = eje +X, D1) de from_pos a to_pos."""
    import math

    return math.atan2(to_pos["y"] - from_pos["y"], to_pos["x"] - from_pos["x"])


def angle_diff(a: float, b: float) -> float:
    """Diferencia angular normalizada a [-pi, pi]: cuánto girar desde a hasta b."""
    import math

    d = b - a
    while d > math.pi:
        d -= 2 * math.pi
    while d < -math.pi:
        d += 2 * math.pi
    return d
