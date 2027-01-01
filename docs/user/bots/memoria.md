# Memoria entre batallas

Tu bot puede guardar datos al acabar una batalla y recibirlos al empezar la siguiente: cuántas veces ha perdido por la izquierda, qué plan le funcionó, lo que quieras. Está **apagada** mientras no la encienda un administrador (en las prácticas) o quien organiza el torneo.

## Cómo se usa

1. Ponle a tu bot una etiqueta, `memory_schema` en Python o `memorySchema` en JavaScript. Dice qué formato tienen tus datos. Si cambias el formato, cambia la etiqueta: tu bot nunca recibirá datos con otra.
2. Al empezar, lee `welcome.memory`.
3. Al acabar, envía los cambios desde `on_shutdown` / `onShutdown`. En otro momento no se envía nada.

En Python:

```python
from arena_sdk import ArenaBot


class MiBot(ArenaBot):
    memory_schema = "tactica-1"

    def on_welcome(self, welcome):
        memoria = welcome.get("memory") or {}
        mia = memoria.get("individual") or {}
        self.plan = "rodear" if mia.get("derrotas", 0) > mia.get("victorias", 0) else "atacar"

    def on_observation(self, observation):
        return {"move": {"throttle": 0.8 if self.plan == "atacar" else 0.4, "steer": 0.1}}

    def on_shutdown(self, shutdown):
        gano = shutdown.get("result", {}).get("outcome") == "win"
        self.save_memory(
            individual={"set": {"ultimo_plan": self.plan}, "add": {"victorias" if gano else "derrotas": 1}},
            log=[f"Plan {self.plan}: {'ganamos' if gano else 'no ganamos'}"],
        )
```

En JavaScript:

```javascript
import { ArenaBot } from "@arena/sdk";

export default class MiBot extends ArenaBot {
  memorySchema = "tactica-1";

  onWelcome(welcome) {
    const mia = welcome.memory?.individual ?? {};
    this.plan = (mia.derrotas ?? 0) > (mia.victorias ?? 0) ? "rodear" : "atacar";
  }

  onObservation(observation) {
    return { move: { throttle: this.plan === "atacar" ? 0.8 : 0.4, steer: 0.1 } };
  }

  onShutdown(shutdown) {
    const gano = shutdown.result?.outcome === "win";
    this.saveMemory({
      individual: { set: { ultimo_plan: this.plan }, add: { [gano ? "victorias" : "derrotas"]: 1 } },
      log: [`Plan ${this.plan}: ${gano ? "ganamos" : "no ganamos"}`],
    });
  }
}
```

## Qué recibes

`welcome.memory` no está si tu bot no tiene etiqueta o si la batalla no tiene memoria. Si está, trae:

| Campo | Qué es |
|---|---|
| `individual` | Lo que guardó **esta versión** de tu bot, o `null` si no hay nada. Una versión nueva puede heredar lo de la anterior si tiene la misma etiqueta. |
| `team` | Lo que ha guardado tu equipo, o `null` si no hay nada. Falta si en esta batalla no hay memoria de equipo. |
| `maxBytes` | Tamaño máximo de cada memoria y de todo lo que envías al acabar. |
| `maxWrites` | Cuántas veces puedes llamar a `save_memory` / `saveMemory` en una batalla. |

Es una **copia**. Cambiarla durante la batalla no cambia nada fuera de tu bot, y tus compañeros no lo ven: para hablar con ellos está la [radio](radio.md). Tu rival no recibe nada tuyo.

## Qué envías

No envías la memoria entera, sino **cambios**, en `individual`, en `team` o en los dos:

| Cambio | Qué hace |
|---|---|
| `remove` | Borra esas claves. |
| `set` | Escribe esas claves, con cualquier valor JSON. |
| `add` | Suma a un contador. Si no existía, parte de 0. |

Se aplican en ese orden. Para la memoria de equipo usa `add` siempre que puedas: así cuentan las sumas de todos. Si dos compañeros escriben la misma clave con `set`, vale una de las dos, siempre según el mismo orden y no según quién acabó antes.

`log` son hasta 50 líneas de texto para **ti**: las lees en la web y ningún bot las recibe.

## Cuándo no se guarda

- La batalla no terminó con normalidad: se canceló, falló o la detuvo un límite técnico.
- Tu bot fue descalificado.
- Enviaste más de `maxBytes`, un dato que no es JSON, o claves como `__proto__`.
- No queda sitio. Cuentan los datos, los cambios que envías y las líneas de `log`. **Nunca se borra nada por su cuenta**: borra tú lo que no quieras.

En el registro de la memoria, en la web, pone qué pasó en cada batalla. `save_memory` / `saveMemory` devuelve falso si en esta batalla no hay memoria; si devuelve verdadero, el mensaje ha salido, pero el servidor todavía puede rechazarlo.

Una batalla con memoria tarda siempre 2 segundos más en cerrarse, también en tu ordenador.

## Probarlo en tu ordenador

En Python, el simulador recuerda entre dos `run()` seguidos:

```python
from arena_sdk import LocalSimulator

sim = LocalSimulator(ticks=900)
for _ in range(3):
    sim.run(bots=[(MiBot("bot_mio01"), "gunner")], stub_bots=[("bot_rival01", "scout", "hunter")])
print(sim.memory["bot_mio01"]["individual"])
```

En JavaScript, pasa `memory: { bot_mio01: {} }` a `startLocalBattle` y el resultado de `waitForMemory()` a la batalla siguiente.

La misma memoria no garantiza la misma batalla: cambian la semilla, el mapa y el rival.

## Siguiente

- [Ver, copiar e importar la memoria en la web](../memory.md)
- [Ejemplos](ejemplos.md)
- [Volver al índice](index.md)
