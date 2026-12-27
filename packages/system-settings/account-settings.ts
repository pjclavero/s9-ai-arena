/**
 * W-13 · Ajustes del registro de cuentas (Administración → Ajustes). Los lee la API en cada petición, así que un cambio
 * vale para la siguiente. Decisiones: ADR-030.
 */
import type { SettingDef } from "./registry.js";

export const REGISTRATION_OPEN = "accounts.registration_open";
export const ACTIVATION_LINK_HOURS = "accounts.activation_link_hours";

export const ACCOUNT_SETTING_DEFS: readonly SettingDef[] = [
  {
    key: REGISTRATION_OPEN,
    type: "boolean",
    // Lo de siempre: sin valor guardado, cualquiera puede crear su cuenta. Un valor guardado que no se entiende NO
    // vuelve a este defecto: cuenta como cerrado (apps/api/src/services/registration.ts).
    default: true,
    consumer: "api",
    apply: "hot",
    description:
      "Registro de cuentas. Cerrado, nadie puede crear su propia cuenta; un administrador las crea desde Usuarios. " +
      "No afecta a las cuentas que ya existen, a los enlaces de activación ni al primer arranque.",
  },
  {
    key: ACTIVATION_LINK_HOURS,
    type: "integer",
    min: 1,
    max: 720,
    default: 72,
    consumer: "api",
    apply: "hot",
    description:
      "Horas que vale un enlace de activación de cuenta. Se aplica a los que se generen desde entonces: los ya " +
      "entregados conservan su fecha.",
  },
];
