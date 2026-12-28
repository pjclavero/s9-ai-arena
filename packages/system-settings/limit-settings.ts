/**
 * W-20 · Límites de uso que antes estaban fijos en el código (Administración → Ajustes → Límites). Los valores por
 * defecto son los de siempre, y los márgenes impiden tanto quitar la protección como dejar a la gente fuera.
 *
 * Quién los lee: la API en cada petición que cuenta (el cambio vale para la siguiente) y, el de espectadores, el
 * tournament-worker, que aloja el directo y relee sus ajustes cada pocos segundos. Un valor guardado que no se entiende
 * vuelve al de fábrica.
 */
import type { SettingDef } from "./registry.js";

export const LIMIT_REGISTRATIONS = "limits.registrations_per_minute";
export const LIMIT_LOGINS = "limits.logins_per_minute";
export const LIMIT_LOGIN_FAILURES = "limits.login_failures";
export const LIMIT_BOT_VERSIONS = "limits.bot_versions_per_hour";
export const LIMIT_SPECTATORS = "limits.spectators_per_battle";

export const LIMIT_SETTING_DEFS: readonly SettingDef[] = [
  {
    key: LIMIT_REGISTRATIONS,
    type: "integer",
    min: 1,
    max: 120,
    default: 30,
    consumer: "api",
    apply: "hot",
    description: "Registros por minuto desde la misma dirección de red.",
  },
  {
    key: LIMIT_LOGINS,
    type: "integer",
    min: 10,
    max: 300,
    default: 60,
    consumer: "api",
    apply: "hot",
    description: "Inicios de sesión por minuto desde la misma dirección de red, acierten o no.",
  },
  {
    key: LIMIT_LOGIN_FAILURES,
    type: "integer",
    min: 5,
    max: 50,
    default: 20,
    consumer: "api",
    apply: "hot",
    description: "Contraseñas falladas con la misma cuenta y dirección de red antes de bloquearla 15 minutos.",
  },
  {
    key: LIMIT_BOT_VERSIONS,
    type: "integer",
    min: 5,
    max: 600,
    default: 60,
    consumer: "api",
    apply: "hot",
    description: "Versiones de bot por hora y usuario. Crear y enviar a validación se cuentan por separado.",
  },
  {
    key: LIMIT_SPECTATORS,
    type: "integer",
    min: 10,
    max: 200,
    default: 100,
    consumer: "tournament-worker",
    apply: "hot",
    description: "Espectadores a la vez por batalla en directo. Bajarlo no echa a quien ya está mirando.",
  },
];
