/**
 * V1 deploy-prep · contrato del compose para dos arreglos de la preparación del despliegue 0.5.0:
 *
 *  - R-10 (residuo de TD-074): la API declaraba `ARENA_ENGINE_SHARED_SECRET_FILE=/run/secrets/arena_engine_internal_secret`
 *    aunque desde V1 BLOCK-RUN ya no monta ese secreto: una variable que apunta a un fichero que no existe en el
 *    contenedor. Se comprueba la PROPIEDAD general (ninguna variable de ningún servicio apunta a un secreto que ese
 *    servicio no monta), no sólo el nombre concreto.
 *  - AUD2-02: el servicio backup recibe `RESTIC_CHECK_SUBSET_PARTS` (lectura de datos de `restic check`), con valor
 *    por defecto 7, y `.env.example` lo documenta.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMPOSE = parseDocument(readFileSync(join(REPO, "infrastructure", "docker-compose.yml"), "utf8"), {
  merge: true,
}).toJS({ maxAliasCount: 1000 }) as {
  services: Record<string, { environment?: Record<string, unknown>; secrets?: unknown[] }>;
};
const ENV_EXAMPLE = readFileSync(join(REPO, "infrastructure", ".env.example"), "utf8");

/** Nombres de los secretos que el servicio monta en /run/secrets/<target> (sintaxis corta o larga). */
function mounted(svc: { secrets?: unknown[] }): Set<string> {
  const out = new Set<string>();
  for (const s of svc.secrets ?? []) {
    if (typeof s === "string") out.add(s);
    else if (s && typeof s === "object") {
      const o = s as { source?: string; target?: string };
      const t = o.target ?? o.source;
      if (t) out.add(t.replace(/^\/run\/secrets\//, ""));
    }
  }
  return out;
}

/** Variables cuyo valor es una ruta /run/secrets/<x> que el servicio NO monta. */
function danglingSecretRefs(compose: typeof COMPOSE): string[] {
  const bad: string[] = [];
  for (const [name, svc] of Object.entries(compose.services)) {
    const have = mounted(svc);
    for (const [k, v] of Object.entries(svc.environment ?? {})) {
      const m = typeof v === "string" ? /^\/run\/secrets\/([A-Za-z0-9_.-]+)$/.exec(v) : null;
      if (m && !have.has(m[1])) bad.push(`${name}.${k} -> ${m[1]}`);
    }
  }
  return bad.sort();
}

describe("V1 deploy-prep · compose", () => {
  it("[R10-sin-ruta-a-secreto-no-montado] ninguna variable de ningún servicio apunta a un secreto que no monta", () => {
    expect(danglingSecretRefs(COMPOSE)).toEqual([]);
  });

  it("[R10-control-negativo] el extractor detecta la variable residual si vuelve", () => {
    const clone = structuredClone(COMPOSE);
    clone.services.api.environment = {
      ...clone.services.api.environment,
      ARENA_ENGINE_SHARED_SECRET_FILE: "/run/secrets/arena_engine_internal_secret",
    };
    expect(danglingSecretRefs(clone)).toEqual(["api.ARENA_ENGINE_SHARED_SECRET_FILE -> arena_engine_internal_secret"]);
  });

  it("[R10-api-sin-residuo] la API no recibe ARENA_ENGINE_SHARED_SECRET_FILE ni monta arena_engine_internal_secret", () => {
    expect(Object.keys(COMPOSE.services.api.environment ?? {})).not.toContain("ARENA_ENGINE_SHARED_SECRET_FILE");
    expect([...mounted(COMPOSE.services.api)]).not.toContain("arena_engine_internal_secret");
    // arena-engine sigue montándolo (su cara del secreto), así que init-secrets.sh debe seguir generándolo.
    expect([...mounted(COMPOSE.services["arena-engine"])]).toContain("arena_engine_internal_secret");
  });

  it("[CK-compose-backup] backup recibe RESTIC_CHECK_SUBSET_PARTS (defecto 7) y .env.example lo documenta", () => {
    expect(COMPOSE.services.backup.environment?.RESTIC_CHECK_SUBSET_PARTS).toBe("${RESTIC_CHECK_SUBSET_PARTS:-7}");
    expect(ENV_EXAMPLE).toMatch(/^RESTIC_CHECK_SUBSET_PARTS=7$/m);
  });
});
