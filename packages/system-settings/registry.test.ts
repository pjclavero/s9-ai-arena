/**
 * ADM-1 · Registro de ajustes (puro, sin BD): tipos estrictos, rangos, techo del entorno y
 * valor efectivo. Cada caso lleva su mutante en scripts/adm1-mutants.py.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createSettingsRegistry,
  effectiveValue,
  envCeiling,
  envCeilingState,
  SYSTEM_SETTINGS_REGISTRY,
  validateSettingValue,
  type SettingDef,
} from "./registry.js";

const INT: SettingDef = {
  key: "test.count",
  type: "integer",
  min: 1,
  max: 16,
  default: 4,
  consumer: "worker",
  apply: "hot",
  env: "S9_TEST_COUNT_MAX",
  description: "x",
};

describe("registro de ajustes: validación en servidor", () => {
  it("RANGO_ENTERO: acepta los límites y rechaza fuera de rango", () => {
    expect(validateSettingValue(INT, 1, {}).ok).toBe(true);
    expect(validateSettingValue(INT, 16, {}).ok).toBe(true);
    expect(validateSettingValue(INT, 0, {}).ok).toBe(false);
    expect(validateSettingValue(INT, 17, {}).ok).toBe(false);
  });

  it("TIPO_ESTRICTO: sin coerción (cadena, decimal, NaN, booleano donde va número)", () => {
    for (const bad of ["5", 2.5, Number.NaN, Infinity, true, null, undefined, {}]) {
      expect(validateSettingValue(INT, bad, {}).ok, String(bad)).toBe(false);
    }
    const B: SettingDef = { ...INT, key: "test.flag", type: "boolean", default: false, env: undefined };
    for (const bad of ["true", 1, 0, null]) expect(validateSettingValue(B, bad, {}).ok, String(bad)).toBe(false);
    expect(validateSettingValue(B, true, {}).ok).toBe(true);
  });

  it("ENUM_CERRADO: sólo las opciones declaradas", () => {
    const E: SettingDef = { ...INT, key: "test.mode", type: "enum", options: ["a", "b"], default: "a", env: undefined };
    expect(validateSettingValue(E, "b", {}).ok).toBe(true);
    expect(validateSettingValue(E, "c", {}).ok).toBe(false);
    expect(validateSettingValue(E, "__proto__", {}).ok).toBe(false);
  });

  it("TECHO_ENTORNO: el valor no puede superar el techo del entorno (sí igualarlo)", () => {
    const env = { S9_TEST_COUNT_MAX: "8" };
    expect(envCeiling(INT, env)).toBe(8);
    expect(validateSettingValue(INT, 8, env).ok).toBe(true);
    const r = validateSettingValue(INT, 9, env);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/techo del entorno/);
  });

  it("TECHO_ENTORNO_VACIO: una variable ausente o vacía es «sin techo» (no es un error)", () => {
    expect(envCeilingState(INT, {})).toEqual({ state: "none" });
    expect(envCeilingState(INT, { S9_TEST_COUNT_MAX: "  " })).toEqual({ state: "none" });
    expect(envCeiling(INT, { S9_TEST_COUNT_MAX: "" })).toBeNull();
  });

  it("TECHO_ENTORNO_INVALIDO: una variable mal formada FALLA CERRADO (clave bloqueada, defecto, y queda en el log)", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const raw of ["abc", "8x", "2.5", "0", "99", "NaN"]) {
        const env = { S9_TEST_COUNT_MAX: raw };
        expect(envCeilingState(INT, env), raw).toEqual({ state: "invalid" });
        // Escritura: bloqueada aunque el valor esté en rango.
        const w = validateSettingValue(INT, 3, env);
        expect(w.ok, raw).toBe(false);
        expect(w.error).toMatch(/bloqueada/);
        // Lectura: vale el defecto, nunca el valor de la BD (ni un techo imaginario).
        expect(effectiveValue(INT, 12, env), raw).toMatchObject({ value: 4, source: "default", invalid: true });
      }
      expect(spy).toHaveBeenCalled();
      const logged = String(spy.mock.calls[0][0]);
      expect(logged).toMatch(/S9_TEST_COUNT_MAX/);
      expect(logged).not.toMatch(/8x/); // el valor crudo no se vuelca al log
    } finally {
      spy.mockRestore();
    }
  });
});

describe("registro de ajustes: valor efectivo", () => {
  it("sin fila: techo del entorno si lo hay y si no, el defecto", () => {
    expect(effectiveValue(INT, undefined, {})).toMatchObject({ value: 4, source: "default" });
    expect(effectiveValue(INT, undefined, { S9_TEST_COUNT_MAX: "8" })).toMatchObject({
      value: 8,
      source: "environment",
    });
  });

  it("fila válida manda; por encima del techo se RECORTA al techo", () => {
    expect(effectiveValue(INT, 6, {})).toMatchObject({ value: 6, source: "database", invalid: false });
    expect(effectiveValue(INT, 12, { S9_TEST_COUNT_MAX: "8" })).toMatchObject({ value: 8, source: "environment" });
  });

  it("fila inválida se IGNORA y se marca como inválida", () => {
    expect(effectiveValue(INT, "boom", {})).toMatchObject({ value: 4, source: "default", invalid: true });
    expect(effectiveValue(INT, 99, {})).toMatchObject({ invalid: true });
  });
});

describe("registro de ajustes: hora del día y defecto por entorno (lote B)", () => {
  const T: SettingDef = { ...INT, key: "test.at", type: "time", default: "04:15", env: undefined };
  const F: SettingDef = { ...INT, key: "t.on", type: "boolean", default: false, env: undefined, envDefault: "S9_ON" };

  it("HORA_ESTRICTA: sólo HH:MM de 24 horas", () => {
    for (const ok of ["00:00", "04:15", "23:59"]) expect(validateSettingValue(T, ok, {}).ok, ok).toBe(true);
    for (const bad of ["24:00", "4:15", "04:60", "04:15:00", " 04:15", "04:15\n", "* * * * *", 415, null]) {
      expect(validateSettingValue(T, bad, {}).ok, String(bad)).toBe(false);
    }
    expect(effectiveValue(T, "99:99", {})).toMatchObject({ value: "04:15", source: "default", invalid: true });
  });

  it("DEFECTO_ENTORNO: sin fila vale la variable; con fila manda la fila en los dos sentidos", () => {
    expect(effectiveValue(F, undefined, {})).toMatchObject({ value: false, source: "default" });
    expect(effectiveValue(F, undefined, { S9_ON: " " })).toMatchObject({ value: false, source: "default" });
    for (const raw of ["1", "true", "TRUE"]) {
      expect(effectiveValue(F, undefined, { S9_ON: raw }), raw).toMatchObject({ value: true, source: "environment" });
    }
    expect(effectiveValue(F, undefined, { S9_ON: "0" })).toMatchObject({ value: false, source: "environment" });
    expect(effectiveValue(F, false, { S9_ON: "1" })).toMatchObject({ value: false, source: "database" });
    expect(effectiveValue(F, true, { S9_ON: "0" })).toMatchObject({ value: true, source: "database" });
    // Fila corrupta: como si no hubiera, y marcada.
    expect(effectiveValue(F, "true", {})).toMatchObject({ value: false, source: "default", invalid: true });
  });

  it("DEFECTO_ENTORNO_SOLO_BOOLEANO: en otro tipo el registro no se construye", () => {
    expect(() => createSettingsRegistry([{ ...INT, envDefault: "X" }])).toThrow(/envDefault/);
  });
});

describe("registro de ajustes: construcción", () => {
  it("rechaza claves mal formadas, duplicadas, sin rango y defectos inválidos", () => {
    expect(() => createSettingsRegistry([{ ...INT, key: "Mala Clave" }])).toThrow(/clave de ajuste inválida/);
    expect(() => createSettingsRegistry([INT, INT])).toThrow(/duplicada/);
    expect(() => createSettingsRegistry([{ ...INT, min: undefined }])).toThrow(/min y max/);
    expect(() => createSettingsRegistry([{ ...INT, default: 99 }])).toThrow(/por defecto/);
  });

  it("el ajuste del catálogo de ensayo avisa a quien lo enciende de que nadie podrá cambiar de chasis, tampoco quien compite", () => {
    const { description } = SYSTEM_SETTINGS_REGISTRY.defs.find((d) => d.key === "battles.trial_catalog_enabled")!;
    expect(description).toContain("ninguna versión nueva de un bot puede cambiar de chasis");
    expect(description).toContain("que compite");
  });

  it("FABRICA_VACIA: el registro de producción no trae sondas ni claves sin consumidor real (PR-5/PR-6: replays.*; ADM-2: worker.*)", () => {
    expect(SYSTEM_SETTINGS_REGISTRY.defs.map((d) => d.key).sort()).toEqual([
      "accounts.activation_link_hours",
      "accounts.registration_open",
      "accounts.two_factor_enabled",
      "backup.daily_time_utc",
      "backup.replay_retention_days",
      "battles.ctf_enabled",
      "battles.trial_catalog_enabled",
      "limits.bot_versions_per_hour",
      "limits.login_failures",
      "limits.logins_per_minute",
      "limits.registrations_per_minute",
      "limits.spectators_per_battle",
      "replays.janitor.enabled",
      "replays.janitor.interval_minutes",
      "replays.janitor.max_deletes_per_run",
      "replays.janitor.max_fraction_per_run",
      "replays.janitor.quiet_end_minute",
      "replays.janitor.quiet_start_minute",
      "replays.limits.max_bytes_per_battle",
      "replays.quota.max_bytes",
      "replays.quota.min_free_bytes",
      "replays.retention.logs_days",
      "replays.retention.official_days",
      "replays.retention.practice_days",
      "replays.retention.tournament_days",
      "replays.retention.trash_days",
      "streaming.rate_control",
      "tournaments.max_battles",
      "tournaments.max_rounds_per_pairing",
      "worker.battle.guard_factor",
      "worker.bots.cpus",
      "worker.bots.memory_mib",
      "worker.concurrency",
      "worker.retry.battle_timeout_max_failures",
      "worker.retry.storage_max_failures",
    ]);
    const BY_KEY: Record<string, string> = {
      "accounts.activation_link_hours": "api",
      "accounts.registration_open": "api",
      "accounts.two_factor_enabled": "api",
      "battles.ctf_enabled": "api y tournament-worker",
      "battles.trial_catalog_enabled": "api y tournament-worker",
      "limits.bot_versions_per_hour": "api",
      "limits.login_failures": "api",
      "limits.logins_per_minute": "api",
      "limits.registrations_per_minute": "api",
      "streaming.rate_control": "streamer",
      "tournaments.max_battles": "api",
      "tournaments.max_rounds_per_pairing": "api",
      "backup.daily_time_utc": "backup",
      "backup.replay_retention_days": "backup",
    };
    for (const d of SYSTEM_SETTINGS_REGISTRY.defs) {
      // PR-5: el grabador (worker); PR-6: el janitor (replay-service); ADM-2: el worker (WorkerLimits). Ninguna clave
      // sin consumidor real.
      expect(d.consumer).toBe(
        BY_KEY[d.key] ??
          (d.key.startsWith("replays.janitor.") || d.key.startsWith("replays.retention.")
            ? "replay-service"
            : "tournament-worker"),
      );
      // El janitor nace APAGADO: nunca borra publicados hasta que un admin lo active.
      if (d.key === "replays.janitor.enabled") expect(d.default).toBe(false);
      expect(d.apply).toBe("hot");
      expect(d.consumer.length).toBeGreaterThan(0);
      expect(["hot", "restart"]).toContain(d.apply);
    }
    // clave inexistente: no hay entrada «libre»
    expect(SYSTEM_SETTINGS_REGISTRY.get("ops.probe_hot")).toBeUndefined();
    expect(SYSTEM_SETTINGS_REGISTRY.get("__proto__")).toBeUndefined();
    expect(SYSTEM_SETTINGS_REGISTRY.get("constructor")).toBeUndefined();
  });
});
