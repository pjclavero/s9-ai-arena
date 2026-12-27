/**
 * W-15 · Detalle de auditoría por lista permitida (sin BD): entradas de hoy, entradas antiguas, claves desconocidas y
 * valores con pinta de secreto metidos en campos permitidos.
 */
import { describe, expect, it } from "vitest";
import { SYSTEM_SETTINGS_REGISTRY } from "../../../../packages/system-settings/registry.js";
import { AUDIT_DETAIL_FIELDS, auditDetailView, looksSecret } from "./audit-detail.js";

const asObject = (detail: unknown) =>
  Object.fromEntries(auditDetailView(detail).fields.map((f) => [f.field, f.value])) as Record<string, unknown>;
const UUID = "0b5c6f1e-8d2a-4c3b-9e7f-1a2b3c4d5e6f";
const TOKEN = "Zk3v9QmT0pLxW7rYb1NcUe5HsAg8DjFo2iKq4MwXyRt";
const HEX = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

describe("W-15 · detalle de auditoría", () => {
  it("LOTEC_DETALLE_LEGIBLE: enseña lo que explica la acción, con los grupos aplanados", () => {
    expect(
      asObject({
        reason: "Se ha portado mal en el chat",
        battleId: UUID,
        bytes: 1024,
        reauth: true,
        roles: ["admin", "organizer"],
        ip: "203.0.113.7",
        since: "2026-12-01T10:00:00.000Z",
        policy: { trashDays: 7, practiceDays: 30 },
        params: { snapshotId: HEX, exitMaintenance: true },
        lastErrorCode: "engine_start_failure",
      }),
    ).toEqual({
      reason: "Se ha portado mal en el chat",
      battleId: UUID,
      bytes: 1024,
      reauth: true,
      roles: "admin, organizer",
      ip: "203.0.113.7",
      since: "2026-12-01T10:00:00.000Z",
      "policy.trashDays": 7,
      "policy.practiceDays": 30,
      "params.snapshotId": HEX.slice(0, 8),
      "params.exitMaintenance": true,
      lastErrorCode: "engine_start_failure",
    });
    expect(auditDetailView({ reason: "x", note: null, issues: [] }).hidden).toBe(0);
  });

  it("LOTEC_DETALLE_LISTA: una clave desconocida no sale, ni su nombre; sólo se cuenta", () => {
    const v = auditDetailView({
      reason: "x",
      claveNueva: "valor inocente",
      policy: { trashDays: 7, otraClave: 3 },
      objetoNuevo: { reason: "dentro de un grupo desconocido" },
    });
    expect(v.fields).toEqual([
      { field: "reason", value: "x" },
      { field: "policy.trashDays", value: 7 },
    ]);
    expect(v.hidden).toBe(3);
    expect(JSON.stringify(v)).not.toMatch(/claveNueva|otraClave|objetoNuevo|inocente/);
    // Las propiedades heredadas de Object no son campos permitidos.
    expect(auditDetailView(JSON.parse('{"constructor":"x","__proto__":"y","toString":"z"}')).fields).toEqual([]);
  });

  it("LOTEC_DETALLE_SECRETOS: huellas, navegador, proceso, ingesta y tokens de entradas antiguas no salen nunca", () => {
    const old = {
      token: TOKEN,
      tokenHash: HEX,
      tokenFingerprint: HEX.slice(0, 12),
      fingerprint: HEX,
      recoveryLink: `https://arena.example/#/recover/${TOKEN}`,
      userAgent: "Mozilla/5.0",
      executor: "nodo-interno:4242",
      primary: { from: null, to: "rtmps://ingest.example/live2" },
      backup: { from: "rtmps://b.example/live2", to: null },
      changed: { ingestUrl: { from: "rtmps://a.example", to: "rtmps://b.example" } },
      lastError: "connect ECONNREFUSED 10.0.0.9:5432",
      guardFailures: ["x"],
      password: "hunter2",
      streamKey: "abcd-1234",
    };
    const v = auditDetailView(old);
    expect(v.fields).toEqual([]);
    expect(v.hidden).toBe(Object.keys(old).length);
    for (const key of Object.keys(old)) {
      if (key !== "changed" && key !== "backup") expect(AUDIT_DETAIL_FIELDS.has(key), key).toBe(false);
    }
  });

  it.each([
    ["token suelto", TOKEN],
    ["token dentro de una frase", `usa el código ${TOKEN} para entrar`],
    ["enlace", "mira https://arena.example/x"],
    ["enlace de la propia web", "entra en #/invite/abc"],
    ["huella", HEX],
    ["clave de emisión", "a1b2-c3d4-e5f6-g7h8-i9j0"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"],
  ])("LOTEC_DETALLE_VALOR: un campo permitido no deja pasar un %s", (_n, value) => {
    expect(looksSecret(value)).toBe(true);
    // Un campo de cada tipo que admite texto.
    for (const field of ["reason", "kind", "from", "snapshotId", "ip", "since", "reauth"]) {
      if (field === "snapshotId" && value === HEX) continue; // sale abreviado, ver LOTEC_DETALLE_LEGIBLE
      expect(auditDetailView({ [field]: value }), field).toEqual({ fields: [], hidden: 1 });
    }
  });

  it("LOTEC_DETALLE_TEXTO: en un texto libre se tapan direcciones y credenciales, y se recorta", () => {
    expect(asObject({ reason: "falló 10.1.2.3 con password=hunter2" }).reason).toBe("falló [ip] con password=***");
    expect(String(asObject({ reason: "a ".repeat(2000) }).reason).length).toBeLessThanOrEqual(501);
    // Los códigos largos del propio servidor no se confunden con tokens.
    for (const code of ["lease_expired_maintenance_exit", "superseded_by_new_dry_run", "maintenance.reset_v1", UUID]) {
      expect(asObject({ kind: code })).toEqual({ kind: code });
    }
  });

  it("LOTEC_DETALLE_TIPO: un valor de otro tipo no se enseña", () => {
    expect(auditDetailView({ bytes: "mil", official: "sí", reason: { a: 1 }, policy: "x", roles: [{}] })).toEqual({
      fields: [],
      hidden: 5,
    });
    expect(auditDetailView("texto")).toEqual({ fields: [], hidden: 1 });
    expect(auditDetailView(null)).toEqual({ fields: [], hidden: 0 });
  });

  it("LOTEC_DETALLE_AJUSTES: antes y después salen para todos los ajustes del registro; sin ajuste conocido, no", () => {
    for (const d of SYSTEM_SETTINGS_REGISTRY.defs) {
      const o = asObject({ key: d.key, before: null, after: d.default, afterVersion: 1, sensitive: true });
      expect(o, d.key).toMatchObject({ key: d.key, after: d.default, afterVersion: 1, sensitive: true });
    }
    const gone = auditDetailView({ key: "clave.retirada", before: "a", after: "b" });
    expect(gone).toEqual({ fields: [], hidden: 3 });
    // Visibilidad pública: antes y después son grupos con sus dos interruptores.
    expect(asObject({ before: { publicSpectate: false }, after: { publicSpectate: true } })).toEqual({
      "before.publicSpectate": false,
      "after.publicSpectate": true,
    });
  });
});
