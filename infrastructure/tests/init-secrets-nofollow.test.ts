// TD-064 · init-secrets.sh no sigue enlaces ni escribe en directorios ajenos.
//
// El script lo ejecuta root sobre infrastructure/secrets, que en producción era
// de un usuario sin privilegios. La versión anterior seguía enlaces en gen()
// ([ -s f ] y `> f`), en harden() (chown/chmod sin -h) y en
// `openssl -out artifact_verify_key.pem.tmp`: un enlace plantado acababa en
// escritura o cambio de dueño/modo de un fichero arbitrario del host.
//
// Prueba capaz de ponerse ROJA: con INIT_SECRETS_UNDER_TEST apuntando al
// script anterior (4cc7651) los casos de enlace/hardlink fallan, porque la
// víctima cambia. Los casos sin root valen en cualquier runner (la víctima es
// del propio usuario: chmod sí la cambia). Los casos con root real se ejecutan
// en un user namespace (unshare --map-root-user --map-auto); si el runner no lo
// permite se OMITEN de forma explícita y visible (skipped no es PASS).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
  symlinkSync,
  linkSync,
  rmSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  chmodSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, createPublicKey } from "node:crypto";

const REPO = resolve(__dirname, "../..");
const SUT = process.env.INIT_SECRETS_UNDER_TEST
  ? resolve(process.env.INIT_SECRETS_UNDER_TEST)
  : join(REPO, "infrastructure/scripts/init-secrets.sh");
const ROOT_SCENARIOS = join(__dirname, "fixtures/init-secrets-root-scenarios.sh");

const GENERATED = [
  "postgres_password.txt",
  "jwt_secret.txt",
  "grafana_admin_password.txt",
  "restic_password.txt",
  "arena_engine_internal_secret.txt",
  "replay_ingest_secret.txt",
  "artifact_signing_key.pem",
  "artifact_verify_key.pem",
  "stream_key.txt",
  "stream_secrets_private.pem",
  "stream_secrets_public.pem",
  "restic_ssh_key",
  "restic_ssh_known_hosts",
  // V1 ADM-SETUP · token del asistente de primer arranque web (sólo se monta en `api`).
  "setup_token.txt",
  // TD-043 · secreto propio de los tickets de espectador (api firma, tournament-worker verifica).
  "spectate_ticket_secret.txt",
  // TD-033 · contraseña del rol de PostgreSQL de cada servicio.
  "db_api_password.txt",
  "db_worker_password.txt",
  "db_builder_password.txt",
  "db_replay_password.txt",
];

let base: string;
let secrets: string;
let victim: string;
const uid = process.getuid ? process.getuid() : 0;

function run(env: Record<string, string> = {}) {
  return spawnSync("bash", [join(base, "infrastructure/scripts/init-secrets.sh")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      RUNTIME_UID: String(uid),
      RUNTIME_GID: String(process.getgid?.() ?? 0),
      ...env,
    },
  });
}
function sha(p: string) {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}
function victimState() {
  const s = lstatSync(victim);
  return { mode: (s.mode & 0o7777).toString(8), size: s.size, sha: sha(victim) };
}
function tree() {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const r = rel ? `${rel}/${n}` : n;
      const s = lstatSync(p);
      if (s.isSymbolicLink()) out[r] = `l:${readlinkSync(p)}`;
      else if (s.isDirectory()) {
        out[r] = "d";
        walk(p, r);
      } else out[r] = `f:${(s.mode & 0o7777).toString(8)}:${s.nlink}:${sha(p)}`;
    }
  };
  walk(secrets, "");
  return out;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "td064-"));
  mkdirSync(join(base, "infrastructure/scripts"), { recursive: true });
  secrets = join(base, "infrastructure/secrets");
  mkdirSync(secrets, { mode: 0o755 });
  copyFileSync(SUT, join(base, "infrastructure/scripts/init-secrets.sh"));
  victim = join(base, "victim");
  writeFileSync(victim, "victima-legitima\n", { mode: 0o644 });
  chmodSync(victim, 0o644);
});
afterEach(() => {
  spawnSync("chmod", ["-R", "u+rwX", base]);
  rmSync(base, { recursive: true, force: true });
});

describe("TD-064 · init-secrets.sh: funcionamiento normal", () => {
  it("genera todo en un directorio limpio, regular y 0400, y la pública casa con la privada", () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    for (const f of GENERATED) {
      const s = lstatSync(join(secrets, f));
      expect(s.isFile(), f).toBe(true);
      expect(s.nlink, f).toBe(1);
      expect((s.mode & 0o777).toString(8), f).toBe("400");
    }
    expect(lstatSync(join(secrets, "tls/fullchain.pem")).isFile()).toBe(true);
    const pub = createPublicKey(readFileSync(join(secrets, "artifact_signing_key.pem")))
      .export({ type: "spki", format: "pem" })
      .toString();
    expect(readFileSync(join(secrets, "artifact_verify_key.pem"), "utf8")).toBe(pub);
    expect(readdirSync(secrets).filter((n) => n.includes(".tmp") || n.startsWith(".init-secrets."))).toEqual([]);
  });

  /**
   * REV352-12 · `rand_alnum` se EXTRAE del script (texto entre `rand_alnum() {` y su `}`) y se ejecuta
   * aparte con la fuente como 2.º argumento posicional, que el script nunca pasa. Así el test controla
   * la fuente sin que el script de producción acepte ninguna desde el entorno.
   */
  function randAlnum(n: number, source: string) {
    const text = readFileSync(SUT, "utf8");
    const m = /^rand_alnum\(\) \{\n[\s\S]*?\n\}\n/m.exec(text);
    if (!m) throw new Error("rand_alnum no encontrada en init-secrets.sh");
    const prog = `set -euo pipefail\ndie() { echo "die: $*" >&2; exit 3; }\n${m[0]}\nrand_alnum "$1" "$2"\n`;
    return spawnSync("bash", ["-c", prog, "rand", String(n), source], { encoding: "utf8" });
  }

  it("[INFRA-generador-longitud] con una fuente que da sólo 10 alfanuméricos por lectura, rand_alnum completa 40", () => {
    // Fuente DETERMINISTA: 256 bytes con 10 alfanuméricos y el resto `+`/`/` (lo que el base64 anterior
    // tiraba). Un generador de una sola pasada daría 10 caracteres; el bueno repite hasta completar.
    const src = join(base, "fuente-pobre");
    writeFileSync(src, Buffer.from("abcdefghij" + "+/".repeat(123), "latin1"));
    const r = randAlnum(40, src);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("abcdefghij".repeat(4));
  });

  it("[INFRA-generador-fuente-vacia] una fuente sin ningún alfanumérico falla cerrado (rc≠0), sin devolver un secreto corto", () => {
    const src = join(base, "fuente-inutil");
    writeFileSync(src, Buffer.from("+/".repeat(128), "latin1"));
    const r = randAlnum(40, src);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("rand_alnum");
  });

  it("[INFRA-generador-sin-fuente-de-entorno] el script ignora cualquier fuente del entorno: secretos distintos entre ejecuciones y nunca el contenido del fichero", () => {
    const src = join(base, "fuente-fija");
    writeFileSync(src, Buffer.from("abcdefghij" + "+/".repeat(123), "latin1"));
    const env = { S9_INIT_SECRETS_RANDOM_SOURCE: src, INIT_SECRETS_RANDOM_SOURCE: src, RANDOM_SOURCE: src };
    const r1 = run(env);
    expect(r1.status, r1.stderr).toBe(0);
    const files = ["setup_token.txt", "jwt_secret.txt", "postgres_password.txt"];
    const first = files.map((f) => readFileSync(join(secrets, f), "utf8"));
    for (const v of first) {
      expect(v).toMatch(/^[A-Za-z0-9]{40}$/);
      expect(v).not.toBe("abcdefghij".repeat(4));
    }
    expect(new Set(first).size).toBe(first.length); // cada secreto, distinto de los demás
    for (const f of files) rmSync(join(secrets, f), { force: true });
    const r2 = run(env);
    expect(r2.status, r2.stderr).toBe(0);
    files.forEach((f, i) => expect(readFileSync(join(secrets, f), "utf8"), f).not.toBe(first[i]));
    // Y el texto del script no lee ninguna variable que sustituya a /dev/urandom.
    expect(readFileSync(SUT, "utf8")).not.toMatch(/RANDOM_SOURCE/);
  });

  it("[INFRA-dos-secretos-iguales] remember_secret aborta si dos secretos de la misma ejecución coinciden", () => {
    const text = readFileSync(SUT, "utf8");
    const m = /^SEEN_SECRETS=\(\)\nremember_secret\(\) \{\n[\s\S]*?\n\}\n/m.exec(text);
    if (!m) throw new Error("remember_secret no encontrada en init-secrets.sh");
    const prog = `set -euo pipefail\ndie() { echo "die: $*" >&2; exit 3; }\n${m[0]}\nremember_secret a1; remember_secret b2; remember_secret "$1"; echo FIN\n`;
    const dup = spawnSync("bash", ["-c", prog, "x", "a1"], { encoding: "utf8" });
    expect(dup.status).toBe(3);
    expect(dup.stderr).toContain("IGUALES");
    expect(dup.stdout).not.toContain("FIN");
    const ok = spawnSync("bash", ["-c", prog, "x", "c3"], { encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("FIN");
  });

  it("[INFRA-entorno-no-elige-herramientas] un `head` falso en el PATH y una función exportada `head` no cambian nada: rc 0 y secretos aleatorios distintos", () => {
    const fakebin = join(base, "fakebin-head");
    mkdirSync(fakebin);
    const FAKE = "A".repeat(60);
    writeFileSync(join(fakebin, "head"), `#!/bin/sh\nprintf '%s' '${FAKE}'\n`, { mode: 0o755 });
    const files = ["setup_token.txt", "jwt_secret.txt", "postgres_password.txt"];
    const check = (label: string, r: ReturnType<typeof run>) => {
      expect(r.status, `${label}: ${r.stderr}`).toBe(0);
      const vals = files.map((f) => readFileSync(join(secrets, f), "utf8"));
      for (const v of vals) {
        expect(v, label).toMatch(/^[A-Za-z0-9]{40}$/);
        expect(v, label).not.toContain("AAAAAAAAAA");
        expect(v, label).not.toContain("BBBBBBBBBB");
      }
      expect(new Set(vals).size, label).toBe(vals.length);
      for (const f of files) rmSync(join(secrets, f), { force: true });
    };
    check("PATH con head falso", run({ PATH: `${fakebin}:${process.env.PATH ?? "/usr/bin:/bin"}` }));
    check(
      "función exportada head",
      run({ "BASH_FUNC_head%%": `() { printf '%s' '${"B".repeat(60)}'; }` } as Record<string, string>),
    );
  });

  it("[INFRA-setup-token] genera setup_token.txt: 40 caracteres, 0400, del uid del runtime y estable entre ejecuciones", () => {
    expect(run().status).toBe(0);
    const p = join(secrets, "setup_token.txt");
    const s = lstatSync(p);
    expect((s.mode & 0o777).toString(8)).toBe("400");
    expect(s.uid).toBe(uid);
    const token = readFileSync(p, "utf8");
    expect(token).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(run().status).toBe(0);
    expect(readFileSync(p, "utf8")).toBe(token);
  });

  it("[TD060-carpeta-0700] cierra a 0700 una carpeta existente en 0755 sin tocar nada de dentro, y la crea en 0700", () => {
    const modo = () => (lstatSync(secrets).mode & 0o777).toString(8);
    expect(run().status).toBe(0);
    expect(modo()).toBe("700");
    chmodSync(secrets, 0o755); // la instalación de hoy
    const before = tree();
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(modo()).toBe("700");
    expect(tree()).toEqual(before);
    expect(r.stdout).toContain("a 0700 (tenía 755)");
    expect(run().stdout).not.toContain("tenía"); // ya cerrada: no hay nada que decir
    rmSync(secrets, { recursive: true });
    expect(run({ S9_SECRETS_DIR: secrets }).status).toBe(0);
    expect(modo()).toBe("700");
  });

  it("[TD043-init-existente] en una instalación existente crea spectate_ticket_secret.txt y no toca ningún otro fichero", () => {
    expect(run().status).toBe(0);
    rmSync(join(secrets, "spectate_ticket_secret.txt"));
    const before = tree();
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    const { "spectate_ticket_secret.txt": nuevo, ...resto } = tree();
    expect(resto).toEqual(before);
    expect(nuevo).toMatch(/^f:400:1:/);
    const v = readFileSync(join(secrets, "spectate_ticket_secret.txt"), "utf8");
    expect(v).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(v).not.toBe(readFileSync(join(secrets, "jwt_secret.txt"), "utf8")); // independiente del de sesión
  });

  it("es idempotente: la segunda ejecución no cambia ni un byte ni un modo", () => {
    expect(run().status).toBe(0);
    const before = tree();
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(tree()).toEqual(before);
  });

  // N-2: la instalación sin privilegios documentada: quien ejecuta no es el uid del runtime
  // (RUNTIME_UID por defecto 1000). owner_ok sólo debe actuar con root; si no, sería rc=3.
  it.skipIf(uid === 0)(
    "sin privilegios con RUNTIME_UID distinto del uid de quien ejecuta: instala y es idempotente (N-2)",
    () => {
      const otro = String(uid + 1);
      const r1 = run({ RUNTIME_UID: otro });
      expect(r1.status, r1.stderr).toBe(0);
      const t1 = tree();
      const r2 = run({ RUNTIME_UID: otro });
      expect(r2.status, r2.stderr).toBe(0);
      expect(tree()).toEqual(t1);
    },
  );

  it("S9_SECRETS_DIR: una copia del script fuera del árbol escribe en el directorio indicado", () => {
    const copy = join(base, "copia-de-confianza.sh");
    copyFileSync(SUT, copy);
    const r = spawnSync("bash", [copy], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        RUNTIME_UID: String(uid),
        RUNTIME_GID: String(process.getgid?.() ?? 0),
        S9_SECRETS_DIR: secrets,
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(lstatSync(join(secrets, "jwt_secret.txt")).isFile()).toBe(true);
  });

  it("por stdin sin S9_SECRETS_DIR se niega (antes derivaba DIR=/secrets)", () => {
    const r = spawnSync("bash", ["-s"], {
      encoding: "utf8",
      input: readFileSync(SUT),
      cwd: join(base, "infrastructure/scripts"),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("S9_SECRETS_DIR");
  });

  it("respeta el enlace admitido restic_ssh_key -> s9backup_ssh_key (destino literal sin '/')", () => {
    writeFileSync(join(secrets, "s9backup_ssh_key"), "clave-ficticia\n", { mode: 0o600 });
    symlinkSync("s9backup_ssh_key", join(secrets, "restic_ssh_key"));
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(lstatSync(join(secrets, "restic_ssh_key")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(secrets, "restic_ssh_key"))).toBe("s9backup_ssh_key");
    expect((lstatSync(join(secrets, "s9backup_ssh_key")).mode & 0o777).toString(8)).toBe("400");
    expect(readFileSync(join(secrets, "s9backup_ssh_key"), "utf8")).toBe("clave-ficticia\n");
  });
});

describe("TD-064 · init-secrets.sh: enlaces y hardlinks plantados no tocan nada fuera", () => {
  const cases: Array<[string, () => void]> = [
    ["jwt_secret.txt -> víctima (gen/harden)", () => symlinkSync(victim, join(secrets, "jwt_secret.txt"))],
    ["jwt_secret.txt -> ../../victim (relativo)", () => symlinkSync("../../victim", join(secrets, "jwt_secret.txt"))],
    [
      "artifact_verify_key.pem.tmp -> víctima (openssl -out)",
      () => symlinkSync(victim, join(secrets, "artifact_verify_key.pem.tmp")),
    ],
    ["artifact_verify_key.pem -> víctima", () => symlinkSync(victim, join(secrets, "artifact_verify_key.pem"))],
    ["stream_key.txt -> víctima", () => symlinkSync(victim, join(secrets, "stream_key.txt"))],
    ["restic_ssh_known_hosts -> víctima", () => symlinkSync(victim, join(secrets, "restic_ssh_known_hosts"))],
    ["jwt_secret.txt = hardlink de la víctima", () => linkSync(victim, join(secrets, "jwt_secret.txt"))],
  ];
  for (const [name, plant] of cases) {
    it(`${name}: la víctima no cambia (modo, tamaño, sha)`, () => {
      const before = victimState();
      plant();
      run();
      expect(victimState()).toEqual(before);
    });
  }

  it("enlace a destino INEXISTENTE (gen lo crearía): el destino no llega a existir", () => {
    const target = join(base, "nuevo-fuera");
    symlinkSync(target, join(secrets, "replay_ingest_secret.txt"));
    run();
    expect(existsSync(target)).toBe(false);
  });

  it("enlace a fichero VACÍO (gen lo sobrescribiría): sigue vacío", () => {
    const target = join(base, "vacio-fuera");
    writeFileSync(target, "", { mode: 0o644 });
    symlinkSync(target, join(secrets, "postgres_password.txt"));
    run();
    expect(readFileSync(target, "utf8")).toBe("");
    expect((lstatSync(target).mode & 0o777).toString(8)).toBe("644");
  });

  it("enlace con destino literal sin '/' a un DIRECTORIO del mismo árbol: aborta", () => {
    mkdirSync(join(secrets, "tls"), { mode: 0o755 });
    symlinkSync("tls", join(secrets, "jwt_secret.txt"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(readdirSync(join(secrets, "tls"))).toEqual([]);
  });

  it("enlace con destino literal sin '/' COLGANTE: aborta y no crea el destino", () => {
    symlinkSync("no-existe", join(secrets, "replay_ingest_secret.txt"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(existsSync(join(secrets, "no-existe"))).toBe(false);
  });

  it("escritura por rename: un fichero vacío existente se SUSTITUYE (nuevo inodo), nunca se escribe en el sitio", () => {
    const f = join(secrets, "postgres_password.txt");
    writeFileSync(f, "", { mode: 0o600 });
    const ino = lstatSync(f).ino;
    run();
    expect(lstatSync(f).size).toBeGreaterThan(0);
    expect(lstatSync(f).ino).not.toBe(ino);
  });

  // --- bloque stream_secrets (H1 de la revisión de la ronda 1) ---
  it("stream_secrets_public.pem.tmp -> víctima: la víctima no cambia (ya no se usa ese nombre)", () => {
    const before = victimState();
    symlinkSync(victim, join(secrets, "stream_secrets_public.pem.tmp"));
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(victimState()).toEqual(before);
    expect(lstatSync(join(secrets, "stream_secrets_public.pem")).isFile()).toBe(true);
  });

  it("stream_secrets_private.pem como enlace COLGANTE absoluto: no se crea la clave fuera", () => {
    const target = join(base, "priv-fuera");
    symlinkSync(target, join(secrets, "stream_secrets_private.pem"));
    const r = run();
    expect(existsSync(target)).toBe(false);
    expect(r.status, "fail-closed").not.toBe(0);
  });

  it("stream_secrets_private.pem como enlace COLGANTE literal sin '/': aborta y no crea el destino", () => {
    symlinkSync("priv-no-existe", join(secrets, "stream_secrets_private.pem"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(existsSync(join(secrets, "priv-no-existe"))).toBe(false);
  });

  it("stream_secrets_public.pem -> directorio: no se deposita nada dentro", () => {
    const d = join(base, "dir-fuera");
    mkdirSync(d);
    symlinkSync(d, join(secrets, "stream_secrets_public.pem"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(readdirSync(d)).toEqual([]);
  });

  it("stream_secrets_public.pem -> directorio del mismo árbol (destino sin '/'): aborta y no deposita nada", () => {
    mkdirSync(join(secrets, "adir"), { mode: 0o755 });
    symlinkSync("adir", join(secrets, "stream_secrets_public.pem"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(readdirSync(join(secrets, "adir"))).toEqual([]);
  });

  it("stream_secrets_private.pem -> víctima VACÍA: sigue vacía (la clave no se escribe a través del enlace)", () => {
    writeFileSync(victim, "", { mode: 0o644 });
    symlinkSync(victim, join(secrets, "stream_secrets_private.pem"));
    run();
    expect(readFileSync(victim, "utf8")).toBe("");
    expect((lstatSync(victim).mode & 0o777).toString(8)).toBe("644");
  });

  it("stream_secrets_public.pem -> víctima: la víctima no cambia", () => {
    const before = victimState();
    symlinkSync(victim, join(secrets, "stream_secrets_public.pem"));
    run();
    expect(victimState()).toEqual(before);
  });

  it("stream_secrets_private.pem vacío regular existente: se SUSTITUYE por rename (nuevo inodo), la pública casa", () => {
    const f = join(secrets, "stream_secrets_private.pem");
    writeFileSync(f, "", { mode: 0o600 });
    const ino = lstatSync(f).ino;
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(lstatSync(f).ino).not.toBe(ino);
    const pub = createPublicKey(readFileSync(f)).export({ type: "spki", format: "pem" }).toString();
    expect(readFileSync(join(secrets, "stream_secrets_public.pem"), "utf8")).toBe(pub);
  });

  it("temporal predecible plantado (.init-secrets.tmp -> víctima): la víctima no cambia (mktemp exclusivo)", () => {
    const before = victimState();
    symlinkSync(victim, join(secrets, ".init-secrets.tmp"));
    mkdirSync(join(secrets, "tls"), { mode: 0o755 });
    symlinkSync(victim, join(secrets, "tls/.init-secrets.tmp"));
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(victimState()).toEqual(before);
  });

  // --- H2 · R9: nlink del destino de un enlace admitido ---
  it("enlace admitido cuyo destino es un hardlink de la víctima: la víctima no cambia", () => {
    const before = victimState();
    linkSync(victim, join(secrets, "s9backup_ssh_key"));
    symlinkSync("s9backup_ssh_key", join(secrets, "restic_ssh_key"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(victimState()).toEqual(before);
  });

  it("tls/fullchain.pem como enlace colgante (openssl req -out): no se crea fuera", () => {
    const target = join(base, "cert-fuera");
    mkdirSync(join(secrets, "tls"), { mode: 0o755 });
    symlinkSync(target, join(secrets, "tls/fullchain.pem"));
    const r = run();
    expect(existsSync(target)).toBe(false);
    expect(r.status, "un enlace en tls/ es fail-closed").not.toBe(0);
  });

  it("secrets/ sustituido por un enlace a otro directorio: no escribe en él", () => {
    const other = join(base, "otro");
    mkdirSync(other);
    rmSync(secrets, { recursive: true });
    symlinkSync(other, secrets);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(readdirSync(other)).toEqual([]);
  });

  it("secrets/ sustituido por un enlace ENTRE la comprobación y la entrada (carrera): aborta y no escribe en el destino (H4)", () => {
    const other = join(base, "otro-carrera");
    mkdirSync(other);
    const fake = join(base, "fakebin");
    mkdirSync(fake);
    // stat de verdad, pero tras la 2.ª llamada de identidad sobre secrets/ lo cambia por un enlace.
    writeFileSync(
      join(fake, "stat"),
      [
        "#!/bin/bash",
        'out=$(/usr/bin/stat "$@"); rc=$?',
        `if [ "$1" = -c ] && [ "$2" = '%F|%d:%i' ] && [ "$4" = "${secrets}" ]; then`,
        `  n=$(cat "${base}/cnt" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${base}/cnt"`,
        `  if [ $n = 2 ]; then mv "${secrets}" "${secrets}.old"; ln -s "${other}" "${secrets}"; fi`,
        "fi",
        'printf "%s\\n" "$out"; exit $rc',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // REV352-14 · el script fija su PATH: para SIMULAR la carrera con un `stat` falso, el arnés edita SU
    // COPIA del script (nunca el original) para anteponer el directorio falso al PATH fijo.
    const copy = join(base, "infrastructure/scripts/init-secrets.sh");
    const fixed = "PATH=/usr/sbin:/usr/bin:/sbin:/bin\n";
    const text = readFileSync(copy, "utf8");
    expect(text.split(fixed).length - 1, "el script fija el PATH exactamente una vez").toBe(1);
    writeFileSync(copy, text.replace(fixed, `PATH=${fake}:/usr/sbin:/usr/bin:/sbin:/bin\n`));
    const r = spawnSync("bash", [copy], {
      encoding: "utf8",
      env: {
        PATH: `${fake}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        RUNTIME_UID: String(uid),
        RUNTIME_GID: String(process.getgid?.() ?? 0),
        S9_SECRETS_DIR: secrets,
      },
    });
    expect(existsSync(join(base, "cnt")), "el stat falso debe haberse invocado").toBe(true);
    expect(r.status, r.stderr).not.toBe(0);
    expect(readdirSync(other)).toEqual([]);
  });

  it("un enlace no admitido aborta con rc != 0 (fail-closed) antes de generar los siguientes", () => {
    symlinkSync(victim, join(secrets, "jwt_secret.txt"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(existsSync(join(secrets, "grafana_admin_password.txt"))).toBe(false);
  });
});

// ---------------------------------------------------------------- root real
const probe = spawnSync("unshare", ["--map-root-user", "--map-auto", "true"], { encoding: "utf8" });
// Alternativa: INIT_SECRETS_ROOT_OUTPUT = salida del fixture ejecutado con root REAL
// (contenedor desechable, infrastructure/tests/init-secrets-root-container.sh).
const rootOut = process.env.INIT_SECRETS_ROOT_OUTPUT;
const userns = probe.status === 0 || !!rootOut;

type Res = Record<string, Record<string, any>>;
let cached: Res | undefined;
// El fixture se ejecuta UNA vez (en el primer test que lo pide; `base` existe entonces).
function scenarios(): Res {
  if (cached) return cached;
  let stdout: string;
  if (rootOut) stdout = readFileSync(rootOut, "utf8");
  else {
    const r = spawnSync("unshare", ["--map-root-user", "--map-auto", "bash", ROOT_SCENARIOS, SUT, base], {
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    stdout = r.stdout;
  }
  cached = Object.fromEntries(
    stdout
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => {
        const j = JSON.parse(l);
        return [j.id, j];
      }),
  );
  return cached;
}
describe.skipIf(!userns)("TD-064 · como root (propietarios reales)", () => {
  it("se niega en un dir ajeno, se apropia con ADOPT, y lo plantado antes sigue bloqueando", () => {
    const res = scenarios();
    expect(res["R1-refuse"].rc).not.toBe(0);
    expect(res["R1-refuse"].files).toBe(0);
    expect(res["R1-refuse"].dir_owner).toBe("1002:1002 755");
    expect(res["R2-adopt"].rc).toBe(0);
    expect(res["R2-adopt"].dir_owner).toBe("0:0 700");
    for (const id of ["R3-adopt-planted-link", "R4-adopt-tmp-link"]) {
      expect(res[id].victim_after, id).toBe(res[id].victim_before);
    }
    expect(res["R3-adopt-planted-link"].rc).not.toBe(0);
    expect(res["R5-adopt-dangling"].victim_after).toBe("absent");
    expect(res["R6-root-dir-allowed-link"].rc).toBe(0);
    expect(res["R6-root-dir-allowed-link"].victim_after).toBe("symbolic link 400 1000:1000");
    expect(res["R7-secrets-is-link"].rc).not.toBe(0);
    expect(res["R7-secrets-is-link"].evil_files).toBe(0);
  });

  it("carrera: tras apropiarse, el antiguo dueño ya no puede plantar nada", () => {
    const race = scenarios()["R8-race-after-adopt"];
    expect(race.rc, "root debe completar").toBe(0);
    expect(race.tries).toBeGreaterThan(0);
    expect(race.planted, "ningún enlace plantado tras la apropiación").toBe(0);
    expect(race.victim_after).toBe(race.victim_before);
  });

  it("ADOPT + stream_secrets_public.pem.tmp -> víctima: la víctima no cambia", () => {
    const r = scenarios()["R9-stream-pub-tmp-link"];
    expect(r.victim_after).toBe(r.victim_before);
  });

  it("ADOPT + stream_secrets_private.pem colgante: se niega y la clave no se crea fuera", () => {
    const r = scenarios()["R10-stream-priv-dangling"];
    expect(r.rc).not.toBe(0);
    expect(r.victim_after).toBe("absent");
  });

  it("ADOPT + stream_secrets_public.pem -> directorio ajeno: se niega y no deposita nada dentro", () => {
    const r = scenarios()["R11-stream-pub-dir-link"];
    expect(r.rc).not.toBe(0);
    expect(r.vdir_files).toBe(0);
  });

  it("ADOPT + stream_secrets_private.pem -> víctima vacía: la víctima sigue vacía", () => {
    const r = scenarios()["R12-stream-priv-empty-victim"];
    expect(r.rc).not.toBe(0);
    expect(r.victim_after).toBe(r.victim_before);
  });

  it("ADOPT + regular plantado con un descriptor abierto por el atacante: la clave privada no le llega y no se adopta", () => {
    const r = scenarios()["R13-stream-priv-planted-fd"];
    expect(r.leaked, "la clave llegó al fd del atacante").toBe(0);
    expect(r.rc, "un regular de otro usuario no se adopta").not.toBe(0);
  });

  it("regular de root con un descriptor abierto antes por el atacante: se SUSTITUYE por rename, nunca se escribe en el sitio", () => {
    const r = scenarios()["R14-stream-priv-rootowned-fd"];
    expect(r.leaked, "escritura en el sitio: la clave llegó al fd").toBe(0);
    expect(r.rc).toBe(0);
    expect(r.final_size_gt0).toBe(true);
  });

  it("secrets/ de root con tls/ de otro usuario: se niega antes de crear nada (R1)", () => {
    const r = scenarios()["R15-tls-foreign-owner"];
    expect(r.rc).not.toBe(0);
    expect(r.files).toBe(0);
  });

  it("enlace admitido cuyo dueño es otro uid: se rechaza y el destino no cambia de modo (R3)", () => {
    const r = scenarios()["R16-link-foreign-owner"];
    expect(r.rc).not.toBe(0);
    expect(r.target_mode).toBe("644");
  });

  it("ADOPT con un fichero regular plantado por otro usuario (secreto conocido): no se adopta", () => {
    const r = scenarios()["R17-adopt-foreign-regular"];
    expect(r.rc).not.toBe(0);
    expect(r.content).toBe("conocido");
    expect(r.owner).toBe("1002");
  });

  it("ADOPT con tls/fullchain.pem y tls/privkey.pem regulares plantados por otro usuario: no se adoptan (N-1)", () => {
    const r = scenarios()["R18-adopt-tls-foreign-regular"];
    expect(r.rc).not.toBe(0);
    expect(r.privkey).toBe("atacante");
    expect(r.owner).toBe("1002");
    expect(r.mode).toBe("644");
  });

  it("enlace admitido (de root) cuyo destino es un regular de otro uid: se rechaza y el destino no se toca (N-3)", () => {
    const r = scenarios()["R19-link-target-foreign-owner"];
    expect(r.rc).not.toBe(0);
    expect(r.target_owner).toBe("1002");
    expect(r.target_mode).toBe("644");
  });
});

// D-03 · opción B del despliegue: el DUEÑO sin privilegios del directorio (uid 1002) ejecuta el
// script sobre secretos que ya son del runtime (1000:1000 0400). Antes salía con rc 1 (chmod
// incondicional => EPERM), sin setup_token.txt y dejando un tls/ nuevo.
describe.skipIf(!userns)("D-03 · init-secrets.sh como dueño sin privilegios del directorio", () => {
  it("D03-regresion: 14 secretos ajenos en 0400 => rc 0, setup_token.txt nuevo, los 14 intactos y sin tls/", () => {
    const r = scenarios()["R20-d03-optionB"];
    expect(r.rc, "rc del script").toBe(0);
    expect(r.same14, "dueño, modo, nlink, tamaño, mtime, ctime o sha256 de algún secreto cambió").toBe(true);
    expect(r.token).toBe("regular file 1002:1002 400 1 40");
    expect(r.tls, "tls/ no hace falta en una instalación existente").toBe("absent");
    expect(r.leaks, "el token aparece en la salida").toBe(0);
    expect(r.ticket, "TD-043: el otro secreto nuevo").toBe("regular file 1002:1002 400 1 40");
    expect(r.aviso, "AVISO de chown sólo para los seis ficheros nuevos (TD-033: cuatro son de la BD)").toBe(6);
  });

  it("D03-idempotente: la segunda ejecución no cambia nada del directorio", () => {
    const r = scenarios()["R21-d03-idempotent"];
    expect(r.rc1).toBe(0);
    expect(r.rc2).toBe(0);
    expect(r.same_all).toBe(true);
    expect(r.tls).toBe("absent");
  });

  it("D03-token-existente: un setup_token.txt ya seguro no se regenera ni se toca", () => {
    const r = scenarios()["R22-d03-token-kept"];
    expect(r.rc).toBe(0);
    expect(r.same_all, "algo del directorio cambió").toBe(true);
    expect(r.content).toBe("TokenPrevioD03TokenPrevioD03TokenPrevio");
    expect(r.aviso).toBe(0);
    expect(r.tls).toBe("absent");
  });

  it("D03-instalacion-limpia: lo genera todo en 0400 y el TLS autofirmado", () => {
    const r = scenarios()["R23-d03-clean"];
    expect(r.rc).toBe(0);
    expect(r.files, "14 secretos + setup_token + spectate_ticket_secret + 4 db_*_password + restic_ssh_key.pub").toBe(
      21,
    );
    expect(r.not_0400).toBe(0);
    expect(r.token).toBe("regular file 65534:65534 400 1 40");
    expect(r.tls_fullchain).toBe("regular file");
    expect(r.leaks).toBe(0);
  });

  it("D03-inseguro-modo: un secreto ajeno en 0644 que no se puede corregir falla en cerrado", () => {
    const r = scenarios()["R24-d03-insecure-mode"];
    expect(r.rc, "fallo en cerrado: die => rc 3").toBe(3);
    expect(r.refused, "mensaje de error explícito").toBeGreaterThan(0);
    expect(r.same14).toBe(true);
    expect(r.token).toBe("absent");
    expect(r.tls).toBe("absent");
  });

  it("D03-inseguro-dueno: un secreto 0400 de un tercer uid falla en cerrado", () => {
    const r = scenarios()["R25-d03-foreign-owner"];
    expect(r.rc, "fallo en cerrado: die => rc 3").toBe(3);
    expect(r.refused).toBeGreaterThan(0);
    expect(r.same14).toBe(true);
    expect(r.tls).toBe("absent");
  });

  it("D03-enlace: un secreto que es un enlace de otro uid se rechaza y el destino no se toca", () => {
    const r = scenarios()["R26-d03-link"];
    expect(r.rc, "fallo en cerrado: die => rc 3").toBe(3);
    expect(r.refused).toBeGreaterThan(0);
    expect(r.target_same).toBe(true);
    expect(r.link).toBe("symbolic link");
    expect(r.token).toBe("absent");
    expect(r.tls).toBe("absent");
  });
});
