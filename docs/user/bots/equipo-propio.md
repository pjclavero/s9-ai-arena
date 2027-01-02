# Tu equipo pieza a pieza

En algunas batallas tu vehículo tiene **sistemas**: depósitos que se vacían, un peso que cambia y monturas que giran cada una por su cuenta. Tu bot puede ver cada pieza y dar órdenes a cada montura.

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
| `results` | La respuesta a tus órdenes del ciclo anterior. |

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

## La respuesta a cada orden

Cada orden lleva un `orderId` que pone el SDK. En la observación siguiente, `systems.results` dice qué pasó: `status` es `accepted` o `rejected`, y en `code` va el motivo:

| `code` | Qué significa |
|---|---|
| `unknown_component` | No tienes ninguna pieza con ese nombre. |
| `missing_capability` | Esa pieza no gira. |
| `out_of_arc` | Ese ángulo queda fuera de su arco. |
| `rate_exceeded` | Pides más velocidad de la que puede dar. |
| `component_inactive`, `module_destroyed` | Está apagada, sin energía o rota. |
| `conflicting_order` | Ya había otra orden para esa montura en el mismo ciclo: vale la primera. |
| `duplicate_order_id` | Has repetido un `orderId`. |
| `invalid_order` | Está mal escrita, por ejemplo con un ángulo que no es un número. |
| `not_available` | Esa acción no está disponible en esta batalla. |
| `too_many_orders` | Has mandado más de `maxOrders`. Las que sobran se ignoran. |
| `vehicle_destroyed` | Tu vehículo está destruido. |

Una orden rechazada no afecta a las demás ni al resto de lo que mandes en ese ciclo.

## Un bot completo

El **Centinela** barre con cada montura mientras no ve a nadie, apunta en cuanto su radar capta algo, dispara sólo si ya está encarado y afloja con poco combustible. Está en los dos lenguajes y juega igual en ambos: `example-bots/python/sentinel.py` y `example-bots/javascript/sentinel.js`.

El simulador local sólo juega batallas clásicas por ahora: con él puedes probar que tu bot funciona cuando no hay sistemas.

## Siguiente

- [Órdenes (comandos)](comandos.md)
- [La observación](observaciones.md)
