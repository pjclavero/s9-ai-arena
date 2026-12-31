/**
 * V1 ADM-8 · `main.ts` escribe el latido del worker EN LA BD en cada latido del healthcheck. main.ts es un script con
 * efectos (BD, Redis) que no se puede importar, así que se comprueba su ESTRUCTURA (AST ESTree, como
 * load-config.test.ts), no el texto: `dbBeat = makeDbHeartbeat({ db, … })` y la función `beat` (la que repite
 * `setInterval(beat, HEARTBEAT_MS)`) llama a `dbBeat()`. Mutante HB_CABLEADO en scripts/adm8-mutants.py.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import * as acorn from "acorn";

type N = { type: string; [k: string]: unknown };
const here = dirname(fileURLToPath(import.meta.url));

function parseMain(): N {
  const js = stripTypeScriptTypes(readFileSync(join(here, "main.ts"), "utf8"), { mode: "strip" });
  return acorn.parse(js, { ecmaVersion: "latest", sourceType: "module" }) as unknown as N;
}
function walk(n: unknown, f: (x: N) => void): void {
  if (!n || typeof n !== "object") return;
  if (Array.isArray(n)) return n.forEach((x) => walk(x, f));
  const node = n as N;
  if (typeof node.type === "string") f(node);
  for (const [k, v] of Object.entries(node)) if (k !== "type") walk(v, f);
}
const name = (c: unknown): string => {
  const n = c as N;
  return n.type === "Identifier" ? String(n.name) : n.type;
};
function calls(node: unknown, callee: string): N[] {
  const out: N[] = [];
  walk(node, (x) => {
    if (x.type === "CallExpression" && name(x.callee) === callee) out.push(x);
  });
  return out;
}

describe("main.ts cablea el latido en la BD (AST)", () => {
  const ast = parseMain();

  it("HB_CABLEADO: dbBeat = makeDbHeartbeat({ db }) y la función beat del setInterval llama a dbBeat()", () => {
    // Control positivo: el analizador ve el main real (el latido del fichero sigue ahí).
    const intervals = calls(ast, "setInterval").filter((c) => name((c.arguments as N[])[0]) === "beat");
    expect(intervals).toHaveLength(1);

    let made = false;
    walk(ast, (x) => {
      if (x.type !== "VariableDeclarator" || name(x.id) !== "dbBeat") return;
      const init = x.init as N | null;
      if (init?.type !== "CallExpression" || name(init.callee) !== "makeDbHeartbeat") return;
      const arg = (init.arguments as N[])[0];
      made =
        arg?.type === "ObjectExpression" &&
        (arg.properties as N[]).some((p) => p.type === "Property" && name(p.key) === "db");
    });
    expect(made).toBe(true);

    let beatCallsDb = false;
    walk(ast, (x) => {
      if (x.type === "FunctionDeclaration" && name(x.id) === "beat") beatCallsDb = calls(x.body, "dbBeat").length > 0;
    });
    expect(beatCallsDb).toBe(true);
  });

  it("TD083_CABLEADO: la conexión lleva plazos y el latido calla si el bucle no reclama", () => {
    const connections = calls(ast, "createDb");
    expect(connections).toHaveLength(1);
    expect((connections[0].arguments as N[]).map(name)).toEqual(["undefined", "DB_TIMEOUTS"]);

    const stalled = (n: unknown): boolean => {
      let seen = false;
      walk(n, (x) => {
        if (x.type === "MemberExpression" && name(x.object) === "worker" && name(x.property) === "stalled") seen = true;
      });
      return seen;
    };
    const made = calls(ast, "makeWorkerBeat");
    expect(made).toHaveLength(1);
    const props = ((made[0].arguments as N[])[0].properties as N[]).filter((p) => name(p.key) === "stalled");
    expect(props.some((p) => stalled(p.value))).toBe(true);

    let guarded = false;
    let writesFile = false;
    walk(ast, (x) => {
      if (x.type !== "FunctionDeclaration" || name(x.id) !== "beat") return;
      const first = ((x.body as N).body as N[])[0];
      guarded = first.type === "IfStatement" && stalled(first.test) && name(first.consequent) === "ReturnStatement";
      writesFile = calls(x.body, "fileBeat").length > 0;
    });
    expect({ guarded, writesFile }).toEqual({ guarded: true, writesFile: true });
  });
});
