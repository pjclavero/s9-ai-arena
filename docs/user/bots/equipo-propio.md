# Tu equipo pieza a pieza

En algunas batallas tu vehículo tiene **sistemas**: depósitos que se vacían, un peso que cambia, piezas que se reparan y monturas que giran cada una por su cuenta. Tu bot puede ver cada pieza y darle órdenes.

**Todavía está en pruebas.** Sólo funciona en prácticas que lo permitan, con piezas de ensayo. Está apagado por defecto y nunca se usa en torneos. En las demás batallas no cambia nada.

> **Aún no puedes subir un bot que use esto.** Las imágenes que ejecutan los bots llevan todavía un SDK anterior. Funcionará cuando la plataforma publique las nuevas. Hasta entonces:
>
> - Un bot que importa `find_components`, `findComponents` o las demás ayudas se rechaza al validarlo. Los métodos nuevos, como `self.aim` o `this.aim`, tampoco existen: fallan al llamarlos.
> - **No devuelvas `orders`, tampoco escritas a mano.** La validación puede aceptarlo, pero en la batalla se rechaza la orden entera de ese ciclo, también `move`, `turret` y `fire`.
> - Apunta con `turret`, como siempre.

## Cómo se usa

1. Dile al SDK que tu bot sabe usarlo: `vehicle_systems = True` en Python, `vehicleSystems = true` en JavaScript.
2. Mira si la batalla lo tiene: `self.systems_active` / `this.systemsActive`. En una batalla clásica es falso.
3. Lee `observation.systems` y devuelve tus órdenes en `orders`.

En Python:

```python
from arena_sdk import ArenaBot, angle_to, find_components


class MiBot(ArenaBot):
    vehicle_systems = True

    def on_observation(self, observation):
        orden = {"move": {"throttle": 0.5, "steer": 0}}
        if self.systems_active:
            yo = observation["self"]["position"]
            orden["orders"] = [
                self.aim(montura["instanceId"], angle_to(yo, {"x": 60, "y": 40}))
                for montura in find_components(observation, "aim", only_working=True)
            ]
        return orden
```

En JavaScript:

```javascript
import { ArenaBot, angleTo, findComponents } from "@arena/sdk";

export default class MiBot extends ArenaBot {
  vehicleSystems = true;

  onObservation(observation) {
    const orden = { move: { throttle: 0.5, steer: 0 } };
    if (this.systemsActive) {
      const yo = observation.self.position;
      orden.orders = findComponents(observation, "aim", true).map((montura) =>
        this.aim(montura.instanceId, angleTo(yo, { x: 60, y: 40 })),
      );
    }
    return orden;
  }
}
```

Con el SDK nuevo, si devuelves `orders` en una batalla clásica, no se envían y el resto de tu orden vale igual. El mismo bot sirve para las dos.

## Qué recibes

`welcome.vehicleSystems` dice si hay sistemas (`active`), qué acciones funcionan (`actions`) y cuántas órdenes caben en un ciclo (`maxOrders`).

`observation.systems` trae, en cada ciclo:

| Campo | Qué es |
|---|---|
| `massKg` | Tu masa total ahora. Baja al gastar combustible y munición. |
| `status` | Resumen de `mobility`, `weapons`, `perception` y `power`: `ok`, `degraded` o `lost`. |
| `components` | Todas tus piezas y los bidones que llevas. |
| `signals` | Lo que captan tus sensores (abajo). |
| `activeOrders` | La reparación o el movimiento de carga en marcha, con su avance en `progress` (de 0 a 1). |
| `motion` | Cómo responde tu marcha: `speedMs` (velocidad real hacia el morro), `slip` (parte de tu velocidad que va de lado, de 0 a 1: con 0,8 casi todo es derrape) y `fuelUnits` (combustible gastado en el último tick). Puede faltar. |
| `results` | La respuesta a tus órdenes. |

Sólo aparece lo tuyo. De los demás vehículos no hay nada, ni siquiera si tienen sistemas.

### Cada pieza

| Campo | Qué es |
|---|---|
| `instanceId` | El nombre de **esa** pieza, el que usas en las órdenes. Dos radares iguales tienen nombres distintos. |
| `moduleId`, `slot`, `zone` | Modelo, ranura y zona del vehículo. Un bidón no tiene ranura: en `carrier` pone qué soporte lo lleva. |
| `capabilities` | Lo que sabe hacer (abajo). |
| `enabled`, `state` | Si la tienes encendida y cómo está. Con `offline` no funciona ahora, por ejemplo por falta de energía. |
| `hpMax`, `integrity` | Salud máxima, y salud actual de 0 a 1. |
| `readyInTicks` | Ticks que faltan para poder usarla. `0` es lista. |
| `mount` | Sólo si gira: `facingRad` (hacia dónde mira su ranura), `offsetRad` (cuánto ha girado), `turretArcRad` (arco útil) y `turretRateRads` (velocidad máxima). |
| `driveRole` | Sólo si tu tren va por partes: `left`, `right`, `engine`, `steering` o `transmission`. |
| `linkedTo` | La montura que lleva esta pieza, por ejemplo un cañón sobre un anillo. |
| `supplyUnits` | Disparos o repuestos que puede gastar ahora. |
| `store` | Lo que guarda, si es un depósito, un cargador o un bidón (abajo). |
| `channel`, `actionCostEU`, `repairLeft` | Canal del sensor, energía por uso y salud que aún se puede recuperar. Sólo donde tienen sentido. |

### Buscar por capacidad

No busques por el nombre del modelo: pregunta **quién sabe hacer algo**. `find_components(observation, "aim")` / `findComponents(observation, "aim")` devuelve las piezas que giran, siempre en el mismo orden. Con un tercer valor verdadero, deja fuera las apagadas y las rotas.

Capacidades: `move` (mueve), `aim` (gira), `fire` (dispara), `deploy` (coloca minas), `sense` (detecta), `transmit` (radio), `power` (energía), `toggle` (se enciende y se apaga), `repair` (repara), `protect` (blindaje) y `store` (guarda).

Que una pieza sepa hacer algo no significa que ya haya una orden para pedírselo: eso lo dice `welcome.vehicleSystems.actions`.

### Existencias

`store` tiene `resource` (qué guarda, o `null` si está vacío), `units` (cuánto), `reservedUnits` (la parte que ya está apartada), `fill` (de 0 a 1, lo lleno que está) y `feeds` (si alimenta a tu vehículo; un bidón transportado no).

Las cantidades van en la **unidad más pequeña** de cada recurso. Para el combustible de ensayo son mililitros: `80000` son 80 litros. Para la munición son disparos.

`available_units(observation, "fuel.trial_diesel")` / `availableUnits(...)` suma lo que puedes gastar ahora: cuenta los depósitos que alimentan, no los bidones ni lo apartado.

## Señales

Cada elemento de `signals` es algo que ha captado **un** sensor tuyo:

| Campo | Qué es |
|---|---|
| `sensor` | Cuál de tus sensores. |
| `channel`, `kind` | Por qué canal y qué clase de cosa es (abajo). |
| `bearingRad` | En qué dirección **del mapa** está. |
| `distanceM`, `errorM` | A qué distancia y con qué error. Sólo el radar. |
| `intensity` | Lo fuerte que llega, de 0 a 1 y de décima en décima. |

| `channel` | `kind` | Qué capta | ¿Lo tapa un muro? |
|---|---|---|---|
| `radar` | `echo`, `projectile` | Vehículos y proyectiles. | Sí |
| `optical` | `shape`, `projectile` | Formas dentro del ángulo de la cámara. | Sí |
| `thermal` | `heat` | Calor: un arma que ha disparado mucho se nota más. | Sí |
| `emissions` | `transmission` | Radios al transmitir y aparatos que emiten. | No |
| `proximity` | `presence` | Algo muy cerca, también minas. | No |
| `acoustic` | `gunshot`, `engine`, `explosion`, `projectile` | Ruidos. | No |

Una señal **no dice** de quién es, si es amigo o enemigo, qué lleva ni a qué velocidad va. Dos sensores pueden captar lo mismo, y eso son dos señales. El lidar sigue en `observation.sensors`.

Cuanto más se nota un vehículo, desde más lejos se capta. La carga en un soporte exterior se nota y puede tapar a un sensor tuyo; en la bodega, no.

Mientras hay sistemas, los contactos de `sensors.radar` tampoco llevan `entityId` ni `velocity`.

## Girar una montura

| Python | JavaScript | Qué hace |
|---|---|---|
| `self.aim(pieza, angulo)` | `this.aim(pieza, angulo)` | La orienta hacia ese ángulo **del mapa** y la mantiene ahí aunque gires. |
| `self.aim(pieza, angulo, "hull")` | `this.aim(pieza, angulo, "hull")` | Lo mismo, con el ángulo respecto al morro. |
| `self.spin(pieza, velocidad)` | `this.spin(pieza, velocidad)` | La gira a esa velocidad, en rad/s: positiva hacia la izquierda, `0` la para. |

- Estas funciones **crean** la orden. Para enviarla tienes que devolverla en `orders`.
- Una montura conserva su última orden: no hace falta repetirla en cada ciclo.
- Gira a su velocidad, menos si está dañada. Con arco limitado, se para en el tope.
- Hacia dónde apunta ahora: `heading + facingRad + offsetRad`.
- Para **disparar** usa `fire` con la ranura del arma, como siempre.
- Si en el mismo ciclo mandas `turret` y una orden para la montura del arma, vale la orden.

## Reparar y mover carga

| Python y JavaScript | Qué hace |
|---|---|
| `repair(kit, pieza)` | Repara esa pieza. Gasta repuestos del kit. |
| `transfer(origen, destino, unidades)` | Pasa existencias de un recipiente tuyo a otro, por ejemplo del bidón al depósito. |
| `stow(bidon, soporte)` | Cambia un bidón de bodega o soporte, con lo que lleve dentro. |
| `cancel(orderId)` | Detiene una de las anteriores. |

Un ejemplo en Python, para reparar lo que esté dañado:

```python
kits = find_components(observation, "repair", only_working=True)
danadas = [c for c in observation["systems"]["components"] if c["integrity"] < 1 and c.get("repairLeft", 1) > 0]
if kits and danadas and not observation["systems"]["activeOrders"]:
    orden["move"] = {"throttle": 0, "steer": 0}
    orden["orders"] = [self.repair(kits[0]["instanceId"], danadas[0]["instanceId"])]
```

- **Tardan**. Mientras duran, están en `activeOrders`. Sólo puede haber una a la vez.
- Una orden se ve en `activeOrders` **dos observaciones después** de enviarla (6 ticks). Si la repites antes, la segunda responde `busy`; no pasa nada, pero sobra.
- Para **reparar** tienes que estar parado y no pedir movimiento. La pieza que se repara no se puede usar hasta que termine; las demás, sí.
- Si te hacen daño o te empujan, la reparación se interrumpe. Si te mueves, la cancelas o apagas el kit, también se para. **Lo ya gastado y lo ya reparado se conservan**: puedes pedirla otra vez para seguir.
- Cada pieza tiene un tope de salud que se puede recuperar en una batalla. Lo que queda está en `repairLeft`.
- Las unidades de `transfer` van en la unidad más pequeña del recurso, igual que en `store`.
- Un bidón lleno en un soporte pesa lo mismo que en la bodega.

## La respuesta a cada orden

Cada orden lleva un `orderId` que pone el SDK. En una observación posterior, `systems.results` dice qué pasó, en `status`:

- `accepted` o `rejected`: si vale o no.
- `completed`, `cancelled` o `interrupted`: cómo terminó una que tarda. `in_progress`: sigue.

En `code` va el motivo cuando no se cumple. Los más comunes:

| `code` | Qué significa |
|---|---|
| `unknown_component` | No tienes ninguna pieza con ese nombre. |
| `missing_capability` | Esa pieza no sabe hacer eso. |
| `out_of_arc` | Ese ángulo queda fuera de su arco. |
| `rate_exceeded` | Pides más velocidad de la que puede dar. |
| `component_inactive`, `module_destroyed` | Está apagada, sin energía o rota. |
| `conflicting_order` | Ya había otra orden para esa montura en el mismo ciclo: vale la primera. |
| `duplicate_order_id` | Has repetido un `orderId`. |
| `invalid_order` | Está mal escrita, por ejemplo con un ángulo que no es un número. |
| `not_available` | Esa acción no está disponible en esta batalla. |
| `too_many_orders` | Has mandado más de `maxOrders`. Las que sobran se ignoran. |
| `not_stopped` | Para reparar hay que estar parado. |
| `no_supplies` | No quedan repuestos. |
| `nothing_to_repair`, `repair_limit_reached` | Esa pieza está entera, o ya ha recuperado todo lo permitido. |
| `under_repair` | Esa pieza se está reparando. |
| `repair_in_progress`, `busy` | Ya hay una reparación o un movimiento de carga en marcha. |
| `interrupted_by_damage` | Te han dañado y se ha parado. |
| `container_full`, `incompatible` | No cabe, o ese recipiente no admite ese recurso. |
| `zone_limit`, `carrier_limit` | Esa zona o ese soporte no aguanta más. |
| `order_not_found` | No hay ninguna orden en marcha con ese `orderId`. |
| `vehicle_destroyed` | Tu vehículo está destruido. |

Una orden rechazada no afecta a las demás ni al resto de lo que mandes en ese ciclo.

## Un bot completo

El **Centinela** barre con cada montura mientras no ve a nadie, apunta en cuanto su radar capta algo, dispara sólo si ya está encarado, mira hacia las señales que no sabe de quién son, se para a reparar cuando no ve a nadie y afloja con poco combustible. Está en los dos lenguajes y juega igual en ambos: `example-bots/python/sentinel.py` y `example-bots/javascript/sentinel.js`.

El simulador local sólo juega batallas clásicas por ahora: con él puedes probar que tu bot funciona cuando no hay sistemas.

## Siguiente

- [Órdenes (comandos)](comandos.md)
- [La observación](observaciones.md)
