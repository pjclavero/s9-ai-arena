"""
T5.2 · Clase base ArenaBot.

Sin reconexión: si la conexión cae, run() simplemente termina. Reconectar (o no)
es responsabilidad de quien opere el proceso del bot (el runner de la plataforma,
o tú mismo probando en local), no del SDK — igual que el motor no reintenta un
tick que ya pasó.

decide() del lado del motor no necesita que este cliente implemente ningún
temporizador de deadline: el servidor de protocolo (T5.1) ya descarta cualquier
COMMAND que llegue tarde. Este SDK simplemente responde tan rápido como puede a
cada OBSERVATION.
"""
from __future__ import annotations

import json
import re
from typing import Any

import websocket  # paquete "websocket-client"

from .systems import VEHICLE_SYSTEMS_VERSION, json_number
from .types import Command, Event, MemoryChanges, Observation, Order, Shutdown, Welcome

PROTO = "arena/1"
MEMORY_SCHEMA_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


class ArenaBot:
    """Clase base para un bot. Sobreescribe on_welcome/on_observation/on_event/on_shutdown."""

    # Ponle una etiqueta (p. ej. "tactica-1") para usar memoria entre batallas. Dos versiones de tu
    # bot con la misma etiqueta comparten formato de datos. Con None, el bot no usa memoria.
    memory_schema: str | None = None

    # Ponlo a True para ver tu vehículo pieza a pieza y dar órdenes a cada montura, si la batalla lo permite.
    vehicle_systems: bool = False

    def __init__(self, bot_id: str, bot_version: str = "0.1.0", sdk_name: str = "arena-sdk-python"):
        self.bot_id = bot_id
        self.bot_version = bot_version
        self.sdk_name = sdk_name
        self.sdk_version = "0.1.0"

        self._ws: websocket.WebSocket | None = None
        self._seq = 0
        self._decision_every_n_ticks = 3  # valor por defecto hasta que llegue WELCOME
        self.welcome: Welcome | None = None
        self._can_save_memory = False
        self._order_count = 0

    # ------------------------------------------------------------ ciclo de vida
    def on_welcome(self, welcome: Welcome) -> None:
        """Se llama una vez, al aceptar la batalla. self.welcome ya está poblado."""

    def on_observation(self, observation: Observation) -> Command:
        """Devuelve la intención para el ciclo siguiente. Un dict vacío = sin cambios."""
        return {}

    def on_event(self, event: Event) -> None:
        """Se llama por cada EVENT recibido (impactos, banderas, rechazos...)."""

    def on_shutdown(self, shutdown: Shutdown) -> None:
        """Última llamada antes de que run() retorne. Dispones de shutdown['gracePeriodMs']."""

    def save_memory(self, individual: MemoryChanges | None = None, team: MemoryChanges | None = None,
                    log: list[str] | None = None) -> bool:
        """Pide guardar cambios para la próxima batalla. Sólo dentro de on_shutdown.

        Devuelve False, sin enviar nada, si en esta batalla no hay memoria. True = enviado: el servidor
        comprueba los topes y puede rechazarlo; el motivo sale en el registro de la memoria."""
        if not self._can_save_memory:
            return False
        parts = {"individual": individual, "team": team, "log": log}
        self._send("MEMORY", {k: v for k, v in parts.items() if v is not None})
        return True

    # ------------------------------------------------- sistemas del vehículo
    @property
    def systems_active(self) -> bool:
        """True = esta batalla tiene sistemas y recibes observation['systems']. En una batalla clásica, False."""
        return self.welcome is not None and self.welcome.get("vehicleSystems", {}).get("active") is True

    def aim(self, component: str, angle_rad: float, frame: str = "world") -> Order:
        """Orden de orientar una montura hasta un ángulo: respecto al mapa ("world") o al morro ("hull").

        No envía nada: devuélvela en "orders". La respuesta llega en observation["systems"]["results"]
        con el mismo orderId."""
        return {"orderId": self._next_order_id(), "action": "aim", "component": component,
                "mode": "angle", "angleRad": json_number(angle_rad), "frame": frame}

    def spin(self, component: str, rate_rads: float) -> Order:
        """Orden de girar una montura a una velocidad, en rad/s: positiva hacia la izquierda, 0 = quieta."""
        return {"orderId": self._next_order_id(), "action": "aim", "component": component,
                "mode": "rate", "rateRads": json_number(rate_rads)}

    def repair(self, kit: str, target: str) -> Order:
        """Orden de reparar una pieza con un kit. Tarda, gasta repuestos y pide estar parado."""
        return {"orderId": self._next_order_id(), "action": "repair", "component": kit, "target": target}

    def transfer(self, source: str, target: str, units: int) -> Order:
        """Orden de pasar units (unidad mínima del recurso) de un recipiente tuyo a otro. Tarda."""
        return {"orderId": self._next_order_id(), "action": "transfer", "component": source,
                "target": target, "units": json_number(units)}

    def stow(self, container: str, carrier: str) -> Order:
        """Orden de cambiar un bidón de bodega o soporte, con lo que lleve dentro. Tarda."""
        return {"orderId": self._next_order_id(), "action": "stow", "component": container, "target": carrier}

    def cancel(self, order_id: str) -> Order:
        """Orden de detener otra que está en marcha. Lo ya gastado y lo ya hecho se conservan."""
        return {"orderId": self._next_order_id(), "action": "cancel", "cancelOrderId": order_id}

    def _next_order_id(self) -> str:
        self._order_count += 1
        return f"o{self._order_count}"

    # ------------------------------------------------------------------- run()
    def run(self, url: str, battle_token: str) -> None:
        """Conecta, hace el handshake y corre el bucle hasta SHUTDOWN o desconexión."""
        # Una etiqueta mal escrita haría que el servidor descartase el HELLO sin decir por qué.
        if self.memory_schema is not None and not MEMORY_SCHEMA_RE.fullmatch(self.memory_schema):
            raise ValueError(f"memory_schema no válido: {self.memory_schema!r} (letras sin tilde, números, . _ -)")
        self._ws = websocket.create_connection(url)
        try:
            hello = {
                "botId": self.bot_id,
                "botVersion": self.bot_version,
                "sdk": {"name": self.sdk_name, "version": self.sdk_version},
                "battleToken": battle_token,
            }
            if self.memory_schema is not None:
                hello["memorySchema"] = self.memory_schema
            if self.vehicle_systems:
                hello["vehicleSystems"] = VEHICLE_SYSTEMS_VERSION
            self._send("HELLO", hello)
            self._loop()
        finally:
            try:
                self._ws.close()
            except Exception:
                pass

    def _loop(self) -> None:
        assert self._ws is not None
        while True:
            try:
                raw = self._ws.recv()
            except Exception:
                return  # transporte caído: sin reconexión, se termina sin más.
            if not raw:
                return

            # Regla 5 del protocolo: un mensaje que no se entiende NUNCA hace fallar al SDK.
            try:
                msg: Any = json.loads(raw)
            except (TypeError, ValueError):
                continue
            if not isinstance(msg, dict) or msg.get("proto") != PROTO:
                continue

            mtype = msg.get("type")
            payload = msg.get("payload")
            if not isinstance(payload, dict):
                continue
            self._debug_on_message(msg)

            if mtype == "WELCOME":
                self.welcome = payload  # type: ignore[assignment]
                self._decision_every_n_ticks = payload.get("timing", {}).get("decisionEveryNTicks", 3)
                self.on_welcome(payload)  # type: ignore[arg-type]
            elif mtype == "OBSERVATION":
                self._handle_observation(payload)  # type: ignore[arg-type]
            elif mtype == "EVENT":
                self.on_event(payload)  # type: ignore[arg-type]
            elif mtype == "SHUTDOWN":
                self._can_save_memory = self.welcome is not None and "memory" in self.welcome
                self.on_shutdown(payload)  # type: ignore[arg-type]
                self._can_save_memory = False
                return
            # Cualquier otro type: se ignora sin más (mensajes de ciclo de batalla futuros).

    def _handle_observation(self, observation: Observation) -> None:
        command = dict(self.on_observation(observation) or {})
        # Sin sistemas en esta batalla, las órdenes no se envían: el resto del comando vale igual.
        if not (command.get("orders") is not None and self.systems_active):
            command.pop("orders", None)
        for_tick = observation["tick"] + self._decision_every_n_ticks
        command["forTick"] = for_tick
        self._send("COMMAND", command, tick=for_tick)

    def _send(self, type_: str, payload: dict, tick: int | None = None) -> None:
        assert self._ws is not None
        msg: dict[str, Any] = {"proto": PROTO, "type": type_, "seq": self._seq, "payload": payload}
        self._seq += 1
        if tick is not None:
            msg["tick"] = tick
        self._debug_on_send(msg)
        # NaN e infinito no existen en JSON: un MEMORY con ellos falla aquí, igual que en JavaScript.
        self._ws.send(json.dumps(msg, allow_nan=type_ != "MEMORY"))

    # ---------------------------------------------------------- hooks de prueba
    def _debug_on_message(self, msg: dict) -> None:
        """No-op por defecto. tests/test_contract.py lo sobreescribe para capturar
        cada envelope entrante y validarlo contra los esquemas de E1."""

    def _debug_on_send(self, msg: dict) -> None:
        """No-op por defecto. Igual que _debug_on_message, pero para lo que el bot envía."""
