# Contratos de competición

## Resumen

Los equipos que desarrollan temporadas, reglamento, Elo, alineaciones, despliegue y memoria comparten un único contrato: [`packages/competition/contracts.ts`](../../packages/competition/contracts.ts). Trae datos de ejemplo en [`examples.ts`](../../packages/competition/examples.ts), para avanzar sin esperar a otro equipo.

**Estado:** contrato acordado (versión 1). Las funciones que describe están en desarrollo; ninguna está desplegada.

## Índice

- [Qué no cambia](#qué-no-cambia)
- [Quién es dueño de qué](#quién-es-dueño-de-qué)
- [Ficheros compartidos](#ficheros-compartidos)
- [Reglas comunes](#reglas-comunes)
- [Puertos](#puertos)
- [Cómo se cambia el contrato](#cómo-se-cambia-el-contrato)
- [Documentación relacionada](#documentación-relacionada)

## Qué no cambia

- Un torneo sin campeonato, plantilla, perfil de Elo, alineación, despliegue ni memoria se juega y puntúa igual que en la V1.
- Las migraciones sólo añaden. Ninguna reclasifica, cancela ni borra lo jugado.
- No se tocan los sensores, la percepción, la radio, la niebla de guerra ni lo que un bot sabe del rival.
- La captura de bandera y el control de zona siguen fuera de los torneos.
- Las siete decisiones de [ADR-037](../adr/ADR-037-reglamento-equipos-v11.md) siguen pendientes. Ningún equipo las da por tomadas.

## Quién es dueño de qué

| Equipo | Tema | Migración | Tipos del contrato |
|---|---|---|---|
| A | Temporadas, campeonatos y torneos | 039 | `Season`, `Championship`, `TournamentCompetition` |
| B | Plantillas y puntos deportivos | 040 | `RuleTemplate`, `FrozenRules`, `PointsRow` |
| C | Tres Elo | 041 | `RatingProfile`, `RatingEventKey` |
| D | Plantilla inscrita y alineaciones | 042 | `RosterPolicy`, `Lineup` |
| E | Mapas, bandos y despliegue | 043 | `MapDecision`, `Formation`, `ResolvedDeployment` |
| F | Memoria e intercambio | 044 | `MemoryPolicy`, `MemorySnapshot`, `MemoryExchange` |
| G | Validación independiente | ninguna | ninguno |

`MatchOutcome` lo produce y lo usa B, para los puntos. El Elo va por batalla. El contrato es del coordinador.

## Ficheros compartidos

Cada equipo escribe sólo debajo de su marca `v1x:<letra>` en `migrations.ts`, `service-roles.ts`, `app.ts`, `openapi.yaml` y `App.tsx`. Las marcas se quedan: así las ramas se unen sin conflictos.

- El SQL de cada migración va en su propio fichero, `apps/api/src/db/migration-0NN.ts`, y `migrations.ts` sólo lo importa.
- Las rutas de la API van en un fichero nuevo por equipo. Las pantallas, en `apps/web/src/pages/competition/`.
- La versión de OpenAPI y los índices de documentación los cambia el coordinador al integrar.

## Reglas comunes

- **Concurrencia:** quien modifica manda el campo `version` que leyó. Si ya no coincide, recibe 409 y no se escribe nada.
- **Repetir un trabajo no duplica nada.** Cada escritura derivada de una batalla tiene clave única.
- **Lo congelado no cambia.** Un torneo empezado usa su copia de las reglas aunque se edite la plantilla.
- **Lo secreto no se insinúa.** Una alineación o un mapa todavía ocultos responden igual que si no existieran, también en errores, cachés, eventos y exportaciones.
- **Errores:** los códigos de `COMPETITION_ERRORS`. Se añaden ahí antes de usarlos.
- **Posiciones:** metros y radianes, relativas a la zona de salida; `forward` apunta al rival.
- **Oficial o no:** sólo lo decide `countsForOfficial`. Los amistosos, las pruebas, las batallas anuladas y las que no tienen resultado deportivo no mueven ninguna clasificación.

## Puertos

`CompetitionPorts` dice qué ofrece cada equipo a los demás. Mientras el dueño no entregue el suyo, se usa `V1_DEFAULTS`, que responde `null`: comportamiento de la V1. Los reales se juntan en `competitionPorts` (`apps/api/src/services/competition-ports.ts`).

## Cómo se cambia el contrato

Lo pide el equipo que lo necesita y lo aplica el coordinador en la rama de contratos. Un campo nuevo es opcional. Un cambio incompatible sube `COMPETITION_CONTRACT_VERSION` y se avisa a los equipos afectados.

## Documentación relacionada

- [Diseño de las temporadas](../planning/SEASONS.md)
- [Torneos](tournaments.md)
- [Base de datos](database.md)
