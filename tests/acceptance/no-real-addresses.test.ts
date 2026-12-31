/**
 * TD-008 · NO_REAL_ADDRESSES: ninguna dirección IP sin justificar en los ficheros seguidos por git.
 *
 * Se parsean todas las direcciones de todo el árbol (también `docs/history/`) y se clasifican por rango. Las de
 * documentación (192.0.2.x, 198.51.100.x, 203.0.113.x, 2001:db8::) y las de loopback pasan; el resto necesita una
 * entrada con motivo en `address-allowlist.json`. ¿Rojo? Usa una dirección de documentación o una variable; amplía
 * la lista sólo si el valor es funcional o sintético, nunca para una dirección real de una instalación.
 *
 * El mensaje de fallo da fichero, línea y clase, no el valor. Los casos de control se componen en ejecución para
 * que este fichero no contenga ninguna dirección que él mismo busque.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractAddresses, scan, trackedTextFiles, type AllowEntry } from "./address-scan";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ALLOWLIST = "tests/acceptance/address-allowlist.json";
const allow = JSON.parse(readFileSync(join(ROOT, ALLOWLIST), "utf8")) as AllowEntry[];
const v4 = (...octets: number[]) => octets.join(".");
const v6 = (...groups: string[]) => groups.join(":");

describe("NO_REAL_ADDRESSES", () => {
  // La lista de permitidos es el único fichero que no se mide contra sí misma: de ella se leen sólo los motivos.
  const files = trackedTextFiles(ROOT).map((f) =>
    f.path === ALLOWLIST ? { ...f, text: allow.map((e) => e.motivo).join("\n") } : f,
  );
  const result = scan(files, allow);

  it("ninguna dirección sin justificar en los ficheros seguidos por git", () => {
    expect(result.findings.map((f) => `${f.file}:${f.line} (${f.kind})`)).toEqual([]);
  });

  it("la lista de permitidos no tiene entradas rancias y todas llevan motivo", () => {
    expect(result.stale).toEqual([]);
    for (const e of allow) expect(e.motivo.length, e.ficheros.join(", ")).toBeGreaterThan(20);
  });

  it("control de no vacuidad: se ha leído el árbol y se han encontrado direcciones", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.map((f) => f.path)).toContain("infrastructure/gateway/nginx-behind-proxy.conf");
    expect(result.addresses).toBeGreaterThan(500);
  });
});

describe("NO_REAL_ADDRESSES · controles negativos", () => {
  const PLANTED: [string, string][] = [
    ["privada 10/8", v4(10, 77, 3, 4)],
    ["privada 172.16/12", v4(172, 27, 3, 4)],
    ["privada 192.168/16", v4(192, 168, 77, 5)],
    ["privada con prefijo", `${v4(192, 168, 77, 0)}/24`],
    ["privada con puntos escapados", v4(192, 168, 77, 5).replaceAll(".", "\\.")],
    ["privada pegada a un nombre", `host_${v4(192, 168, 77, 5)}_a`],
    ["VPN (CGNAT)", v4(100, 99, 3, 4)],
    ["pública", v4(81, 2, 69, 142)],
    ["IPv6 local única", v6("fd12", "3456", "789a", "", "5")],
    ["IPv6 global", v6("2a02", "1234", "", "5")],
  ];

  it.each(PLANTED)("una dirección plantada se detecta con la lista real: %s", (_name, address) => {
    const { findings } = scan([{ path: "docs/plantado.md", text: `uno\ndos http://${address}:8080/x` }], allow);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ file: "docs/plantado.md", line: 2 });
    expect(JSON.stringify(findings), "el hallazgo no debe repetir el valor").not.toContain(address);
  });

  it("documentación, loopback, versiones y horas no son hallazgos", () => {
    const text = "192.0.2.7 198.51.100.7/32 203.0.113.7 127.0.0.1 0.0.0.0 255.255.255.0 2001:db8::7 ::1 v1.2.3 10:20";
    expect(scan([{ path: "docs/x.md", text }], allow).findings).toEqual([]);
    expect(extractAddresses(text)).toHaveLength(8);
  });

  it("un permiso vale sólo para su fichero y para su valor", () => {
    const own: AllowEntry[] = [{ ficheros: ["a.ts"], literales: [v4(10, 1, 1, 1)], motivo: "sintético" }];
    const at = (path: string, text: string) => scan([{ path, text }], own).findings.length;
    expect(at("a.ts", v4(10, 1, 1, 1))).toBe(0);
    expect(at("b.ts", v4(10, 1, 1, 1))).toBe(1);
    expect(at("a.ts", v4(10, 1, 1, 2))).toBe(1);
  });

  it("un permiso por rango no admite una red más ancha que él", () => {
    const own: AllowEntry[] = [{ ficheros: ["*"], rangos: [`${v4(10, 1, 1, 0)}/24`], motivo: "sintético" }];
    const count = (text: string) => scan([{ path: "a.ts", text }], own).findings.length;
    expect(count(v4(10, 1, 1, 200))).toBe(0);
    expect(count(v4(10, 1, 2, 1))).toBe(1);
    expect(count(`${v4(10, 1, 1, 0)}/16`)).toBe(1);
  });

  it("un permiso que ya no se usa se señala", () => {
    const own: AllowEntry[] = [{ ficheros: ["a.ts"], literales: [v4(10, 1, 1, 1)], motivo: "sintético" }];
    expect(scan([{ path: "a.ts", text: "nada" }], own).stale).toHaveLength(2);
  });
});
