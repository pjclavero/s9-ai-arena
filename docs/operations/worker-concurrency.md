# Concurrencia del tournament-worker

Cuántas batallas ejecuta a la vez cada `tournament-worker`. Variable:
`TOURNAMENT_WORKER_CONCURRENCY` (ver [configuración](configuration.md)).

> **V1 ADM-2 · desde la web y en caliente.** La vía habitual es **Administración → Ajustes del sistema →
> «Servicio de batallas»**, clave `worker.concurrency` (1–2, crítica: pide reautenticación). El worker la relee cada
> ≈ 5 s (`SystemSettingsReader`): subirla abre huecos al momento; bajarla no corta ninguna batalla (cada hueco
> sobrante termina su trabajo y no reclama otro). Sin valor guardado vale `TOURNAMENT_WORKER_CONCURRENCY` (como
> antes); sin lectura válida de la BD, 1. `TOURNAMENT_WORKER_CONCURRENCY_MAX` (opcional, 1–16) es el **techo duro**
> de la instalación: lo guardado en la web nunca lo supera. Reglas cruzadas (hardware fijo, D-OP-32; peor caso 4v4):
> concurrencia × 8 × `worker.bots.memory_mib` ≤ 4096 MiB y concurrencia × 8 × `worker.bots.cpus` ≤ 4 vCPU
> (`WORKER_BOT_CPU_BUDGET`, constante de código, H-REV356-1). Con estos presupuestos la web sólo admite la
> concurrencia 1 y 0,5 CPU por bot; subirlos exige cambiar el presupuesto en código. Las reglas usan la concurrencia
> EFECTIVA: sin valor guardado, la de `TOURNAMENT_WORKER_CONCURRENCY` (`auto` cuenta como 16) recortada por
> `TOURNAMENT_WORKER_CONCURRENCY_MAX`; por eso la API recibe también esas dos variables en el compose.
>
> Otras claves `worker.*` (todas `hot`): `worker.battle.guard_factor` (1,1–2; tope de tiempo por batalla, crítica),
> `worker.bots.cpus` (0,5–1) y `worker.bots.memory_mib` (256–512) (límites de los contenedores de bot, críticas; se
> leen al arrancar cada batalla), `worker.retry.storage_max_failures` (1–10) y
> `worker.retry.battle_timeout_max_failures` (1–3) (se aplican en el siguiente fallo de esa clase).
> **No** se configuran en la web: ticks de una batalla (reglas del modo, ADR-022), lease/heartbeat/lock de la cola
> (parámetros de corrección comunes a todos los workers), límites de los contenedores de servicio (compose) y los
> techos del docker-proxy.

## Qué se decide y por qué

| Valor | Efecto |
|---|---|
| ausente o vacío | **1** batalla simultánea (defecto de worker y de `infrastructure/docker-compose.yml`) |
| entero `1..16` | ese número de batallas, sin cálculo |
| `auto` | cálculo con los límites efectivos del cgroup y el tamaño de batalla (abajo) |
| cualquier otra cosa | el worker NO arranca (no se degrada en silencio) |

El defecto es 1 porque el cálculo anterior (`min(vCPU-1, RAM/2 GiB)` con la vista del
host) daba 3 en una máquina de 4 vCPU, y una 4v4 son 8 contenedores de bot a 0,5 CPU,
256 MiB y 64 PIDs: 3 batallas = 12 CPU y 6 GiB de límites más el motor, justo el
escenario que causó soft lockups en producción (AUD2-10).

## Coste de una batalla

Cada bot es un contenedor con límites fijos (`DEFAULT_LIMITS` de `bot-manager`):
0,5 CPU, 256 MiB, 64 PIDs. Además el motor corre dentro del proceso del worker.

| Tamaño | Bots (contenedores) | CPU de límites | Memoria de límites |
|---|---|---|---|
| 1v1 | 2 | 1 | 0,5 GiB |
| 2v2 | 4 | 2 | 1 GiB |
| 3v3 | 6 | 3 | 1,5 GiB |
| 4v4 | 8 | 4 | 2 GiB |

Son techos (límites), no consumo medido. Mediciones reales: ver el informe del carril
y `scripts/ops/measure-battle-cost.ts`.

## Fórmula de `auto`

```
porCPU = floor((CPU_efectivas − 0,5) / (0,5 · bots))
porRAM = floor(RAM_libre_GiB / (0,25 · bots + 0,5))
concurrencia = max(1, min(16, porCPU, porRAM))        con bots = 8 (la 4v4)
```

- `CPU_efectivas` y la RAM salen del cgroup del propio proceso (v2: `cpu.max`,
  `memory.max`/`memory.current`; v1: `cpu.cfs_*`, `memory.limit_in_bytes`) y nunca
  superan lo que ve el host; sin cgroup, se usa la RAM LIBRE del host.
- Con `cgroupns=host`, o si el proceso está en la raíz del cgroup v2, `/sys/fs/cgroup`
  muestra el cgroup del host o ninguno: `auto` usa entonces los valores del host (CPU
  totales y memoria libre del host), no los del contenedor. Comprueba que el worker
  corre en su propio espacio de nombres de cgroup antes de fiarte de `auto`.
- Se dimensiona para la batalla más grande porque un hueco del worker puede recibir
  cualquiera.
- Los contenedores de bot los crea el docker-proxy como hermanos del worker, no dentro
  de su cgroup: el cgroup del worker sólo describe lo que el worker «cree» tener. En un
  host compartido, `auto` es un techo optimista; no lo uses en producción sin medir.

## Qué hacer en una instalación existente

El `.env` manda. Si `TOURNAMENT_WORKER_CONCURRENCY` estaba vacío, el worker pasa a 1
al actualizar (los torneos serán más lentos pero estables). Para subirlo: fíjalo
explícitamente tras medir una 4v4 real con el hipervisor en reposo y comprueba la
carga (PSI, soft lockups) durante la medición.
