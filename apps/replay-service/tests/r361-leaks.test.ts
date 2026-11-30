/**
 * R361 (ADM-8) · Fugas internas del replay-service:
 *  - R361_OWNER_OPACO: el `owner` del janitor ya no lleva hostname ni pid (identificador opaco, único por proceso),
 *    y una fila ANTIGUA con hostname se publica como su hash.
 *  - R361_HEALTHZ_SIN_DIR: el cuerpo de `/healthz` no lleva el directorio de datos (el proceso real lo comprueba
 *    service-bootstrap.test.ts).
 * Mutantes en scripts/adm8-mutants.py.
 */
import { describe, expect, it } from "vitest";
import { hostname } from "node:os";
import { ReplayJanitor } from "../src/janitor.js";
import { OPAQUE_OWNER_RE, newJanitorOwner, opaqueOwner, publicOwner } from "../src/janitor-owner.js";
import { healthzBody } from "../src/health.js";

describe("R361 · fugas internas del replay-service", () => {
  it("R361_OWNER_OPACO: el janitor se identifica sin hostname ni pid; las filas antiguas se publican como hash", () => {
    const j = new ReplayJanitor({ db: {} as never, dir: "/tmp/r361-no-se-usa" });
    expect(j.owner).toMatch(OPAQUE_OWNER_RE);
    expect(j.owner).not.toContain(hostname());
    expect(j.owner).not.toContain(String(process.pid));
    // Único por proceso (sal aleatoria): dos identificadores nuevos no coinciden.
    expect(newJanitorOwner()).not.toBe(newJanitorOwner());
    const legacy = `replay-service:${hostname()}:${process.pid}`;
    expect(publicOwner(legacy)).toMatch(OPAQUE_OWNER_RE);
    expect(publicOwner(legacy)).not.toContain(hostname());
    expect(publicOwner(legacy)).toBe(opaqueOwner(legacy));
    expect(publicOwner(j.owner)).toBe(j.owner);
  });

  it("R361_HEALTHZ_SIN_DIR: el cuerpo de /healthz no lleva rutas", () => {
    for (const scheduled of [true, false]) {
      const body = healthzBody(scheduled);
      expect(Object.keys(body).sort()).toEqual(["janitor", "service", "status"]);
      expect(JSON.stringify(body)).not.toContain("/");
    }
    expect(healthzBody(false).janitor).toBe("unavailable");
  });
});
