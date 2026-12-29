/** W-20 · Espectadores a la vez por batalla: el valor vigente en Administración → Ajustes, releído por sondeo. */
import { LIMIT_SPECTATORS } from "../../../packages/system-settings/limit-settings.js";
import type { SystemSettingsReader } from "../../../packages/system-settings/reader.js";

export const spectatorLimitFromReader =
  (reader: Pick<SystemSettingsReader, "get">): (() => number) =>
  () =>
    Number(reader.get(LIMIT_SPECTATORS));
