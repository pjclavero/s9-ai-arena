/**
 * W-14 · Hora de la copia diaria y retención de replays editables desde la web (infrastructure/backup/lib/schedule.sh),
 * con bash real y sin Docker. Garantías del servicio de copias:
 *
 *  [LOTEB_W14_DEFECTO]     sin valor guardado, el crontab es el de siempre, byte a byte.
 *  [LOTEB_W14_UNA_AL_DIA]  cambie lo que cambie y cuando cambie, cada día UTC hay UNA copia programada: ni dos ni cero.
 *  [LOTEB_W14_MEDIANOCHE]  el relevo ocurre aunque nadie toque nada a medianoche, y no se programa en los últimos minutos.
 *  [LOTEB_W14_ESTADO]      estado ausente o corrupto ⇒ lo que diga el crontab instalado y, si no, BACKUP_CRON; nunca
 *                          un crontab vacío.
 *  [LOTEB_W14_RELOJ]       si el reloj retrocede, el relevo no queda a días vista.
 *  [LOTEB_W14_ARRANQUE]    entrypoint.sh conserva lo aplicado al recrear el contenedor, sin base de datos.
 *
 * El ejecutor con la base de datos real se prueba en admin-executor.test.ts, y crond de verdad, en
 * admin-executor-e2e.test.ts.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const LIB = join(here, "..", "backup", "lib", "schedule.sh");
const ENTRYPOINT = join(here, "..", "backup", "entrypoint.sh");
const BASH = "/bin/bash";
const CLASSIC = "15 4 * * * /usr/local/bin/backup.sh >> /proc/1/fd/1 2>&1\n";

let root: string;
let bin: string;
let crontab: string;
let state: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "loteb-sched-"));
  bin = join(root, "bin");
  mkdirSync(bin);
  // `date -u -I` de las guardas del crontab: el día que diga la prueba.
  writeFileSync(join(bin, "date"), `#!/bin/sh\necho "$FAKE_DAY"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "crond"), `#!/bin/sh\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(bin, "backup-ok.sh"), `#!/bin/sh\nexit 0\n`, { mode: 0o755 });
  crontab = join(root, "crontab");
  state = join(root, ".s9-backup-schedule");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(crontab, { force: true });
  rmSync(state, { force: true });
});

const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH!,
  BACKUP_CRON: "15 4 * * *",
  METRICS_DIR: root,
  CRONTAB_FILE: crontab,
  ...extra,
});

/** Un ciclo del ejecutor: aplica la hora y la retención guardadas (`env` = sin valor) en el instante dado. */
function apply(day: string, hhmm: string, time: string, retention = "env") {
  const now = `${day.replaceAll("-", "")} ${hhmm.replace(":", "")}`;
  const script = `source "${LIB}"; sched_now() { printf '%s' "${now}"; }; sched_apply "$1" "$2"`;
  const r = spawnSync(BASH, ["-c", script, "x", time, retention], { env: env(), encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
}
/** Arranque del contenedor: sólo carga el estado e instala. */
function install() {
  return spawnSync(BASH, ["-c", `source "${LIB}"; sched_load; sched_install`], { env: env(), encoding: "utf8" });
}

/** Copias que crond lanzaría en `day` entre dos horas, EJECUTANDO la guarda de cada línea con /bin/sh. */
function fired(day: string, from = "00:00", to = "23:59"): string[] {
  const out: string[] = [];
  for (const line of readFileSync(crontab, "utf8").trim().split("\n")) {
    const m = /^(\d+) (\d+) \* \* \* (.*)$/.exec(line)!;
    expect(m, line).not.toBeNull();
    const at = `${m[2]!.padStart(2, "0")}:${m[1]!.padStart(2, "0")}`;
    if (at < from || at > to) continue;
    // En lugar de copiar, dice con qué retención lo haría.
    const cmd = m[3]!
      .split("/usr/local/bin/backup.sh >> /proc/1/fd/1 2>&1")
      .join(`sh -c 'echo "copia $REPLAY_RETENTION_DAYS"'`);
    const r = spawnSync("/bin/sh", ["-c", cmd], {
      env: { PATH: `${bin}:${process.env.PATH}`, FAKE_DAY: day },
      encoding: "utf8",
    });
    if (r.stdout.includes("copia")) out.push(`${at}${r.stdout.trim().slice("copia".length)}`);
  }
  return out;
}

describe("W-14 · horario de copias", () => {
  it("LOTEB_W14_DEFECTO: sin valor guardado el crontab no cambia ni un byte", () => {
    apply("2026-12-24", "10:00", "env");
    expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
    expect(existsSync(state)).toBe(false);
  });

  it("LOTEB_W14_UNA_AL_DIA: adelantar o retrasar la hora, antes o después de la copia de hoy, deja una copia cada día", () => {
    for (const time of ["02:30", "06:00", "23:50", "00:00"]) {
      for (const change of ["01:00", "03:00", "05:00", "12:00"]) {
        rmSync(state, { force: true });
        rmSync(crontab, { force: true });
        apply("2026-12-31", "00:00", "env");
        // Día del cambio: lo que saltó antes del cambio más lo que salta después.
        const before = fired("2026-12-31", "00:00", change);
        apply("2026-12-31", change, time);
        const after = fired("2026-12-31", change, "23:59");
        expect([...before, ...after], `cambio a ${time} a las ${change}`).toEqual(["04:15"]);
        // Al día siguiente manda la nueva, también si el ejecutor no ha vuelto a pasar.
        expect(fired("2027-01-01"), `relevo a ${time}`).toEqual([time]);
        apply("2027-01-01", "12:00", time);
        expect(fired("2027-01-01")).toEqual([time]);
        expect(fired("2027-01-02")).toEqual([time]);
      }
    }
  });

  it("LOTEB_W14_UNA_AL_DIA: varios cambios el mismo día, volver atrás y volver al valor de siempre", () => {
    apply("2026-12-24", "10:00", "05:00");
    apply("2026-12-24", "11:00", "06:00");
    expect(fired("2026-12-24")).toEqual(["04:15"]);
    expect(fired("2026-12-25")).toEqual(["06:00"]);
    // Se arrepiente antes del relevo: queda como estaba, con una sola línea.
    apply("2026-12-24", "12:00", "env");
    expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
    // Un cambio nuevo el mismo día del relevo no toca ese día.
    apply("2026-12-24", "13:00", "06:00");
    apply("2026-12-25", "07:00", "08:00");
    expect(fired("2026-12-25")).toEqual(["06:00"]);
    expect(fired("2026-12-26")).toEqual(["08:00"]);
  });

  it("LOTEB_W14_MEDIANOCHE: a las 23:59 no se programa para mañana; al ciclo siguiente, sí, para pasado", () => {
    apply("2026-12-24", "10:00", "env");
    apply("2026-12-24", "23:59", "00:00");
    expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
    apply("2026-12-25", "00:00", "00:00");
    expect(fired("2026-12-25")).toEqual(["04:15"]);
    expect(fired("2026-12-26")).toEqual(["00:00"]);
  });

  it("LOTEB_W14_RETENCION: vale desde la próxima copia y llega a ella; sin valor guardado no se pasa nada", () => {
    apply("2026-12-24", "10:00", "env", "30");
    expect(fired("2026-12-25")).toEqual(["04:15 30"]);
    apply("2026-12-24", "11:00", "05:00", "7");
    expect(fired("2026-12-24")).toEqual(["04:15 7"]);
    expect(fired("2026-12-25")).toEqual(["05:00 7"]);
  });

  it("LOTEB_W14_ESTADO: un estado ausente o corrupto equivale a no tener valor guardado; el crontab nunca queda vacío", () => {
    const good = "active=05:30\nnext=05:30\nfrom=0\nretention=30\n";
    for (const bad of [
      "",
      "basura\0binaria",
      good.replace("active=05:30", "active=25:00"),
      good.replace("next=05:30", "next=$(id)"),
      good.replace("from=0", "from=ayer"),
      good.replace("retention=30", "retention=30; id"),
    ]) {
      writeFileSync(state, bad);
      expect(install().status).toBe(0);
      expect(readFileSync(crontab, "utf8"), JSON.stringify(bad)).toBe(CLASSIC);
    }
    writeFileSync(state, good);
    install();
    expect(fired("2026-12-25")).toEqual(["05:30 30"]);
  });

  it("LOTEB_W14_DEDUCIDO: con el estado perdido sigue el horario del crontab, también a mitad de un cambio", () => {
    apply("2026-12-24", "10:00", "05:30", "30");
    apply("2026-12-25", "10:00", "05:30", "30");
    for (const lost of ["", "active=99:99\n"]) {
      writeFileSync(state, lost);
      // Vuelve a mandar lo guardado en la web: hoy ya se copió a las 05:30, así que no hay relevo ni segunda copia.
      apply("2026-12-25", "10:05", "05:30", "30");
      expect(fired("2026-12-25")).toEqual(["05:30 30"]);
      expect(fired("2026-12-26")).toEqual(["05:30 30"]);
      expect(readFileSync(state, "utf8")).toContain("active=05:30");
    }
    apply("2026-12-25", "11:00", "07:00", "30");
    rmSync(state, { force: true });
    apply("2026-12-25", "11:05", "07:00", "30");
    expect(fired("2026-12-25")).toEqual(["05:30 30"]);
    expect(fired("2026-12-26")).toEqual(["07:00 30"]);
  });

  it("LOTEB_W14_DEDUCIDO: un crontab ajeno o tocado a mano no se interpreta", () => {
    for (const odd of ["30 5 * * * /bin/true\n", "30 5 * * 1 /usr/local/bin/backup.sh >> /proc/1/fd/1 2>&1\n"]) {
      writeFileSync(crontab, odd);
      install();
      expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
    }
  });

  it("LOTEB_W14_RELOJ: si el reloj retrocede con un cambio pendiente, el relevo vuelve a ser mañana", () => {
    apply("2027-06-01", "10:00", "06:00");
    apply("2026-12-24", "10:00", "06:00");
    expect(fired("2026-12-24")).toEqual(["04:15"]);
    expect(fired("2026-12-25")).toEqual(["06:00"]);
  });

  it("LOTEB_W14_MISMA_HORA: guardar la hora que ya rige no programa ningún relevo", () => {
    apply("2026-12-24", "10:00", "04:15");
    expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
  });

  it("LOTEB_W14_ESTADO: si no se puede guardar el estado, el horario no cambia", () => {
    apply("2026-12-24", "10:00", "env");
    const script = `source "${LIB}"; sched_now() { printf '20261224 1000'; }; sched_apply 06:00 env`;
    const r = spawnSync(BASH, ["-c", script], {
      env: env({ BACKUP_SCHEDULE_STATE: join(root, "no-existe", "estado") }),
      encoding: "utf8",
    });
    expect(r.status).not.toBe(0);
    expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
  });
});

describe("W-14 · entrypoint.sh", () => {
  function boot(extra: Record<string, string> = {}) {
    const r = spawnSync(BASH, [ENTRYPOINT], {
      env: env({
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_DAY: "2026-12-24",
        BACKUP_SH: join(bin, "backup-ok.sh"),
        SCHEDULE_LIB: LIB,
        ...extra,
      }),
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    return r;
  }

  it("LOTEB_W14_ARRANQUE: al recrear el contenedor se conserva lo aplicado, y también un cambio a medias", () => {
    boot();
    expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
    writeFileSync(state, "active=04:00\nnext=05:30\nfrom=20261225\nretention=30\n");
    boot();
    expect(fired("2026-12-24")).toEqual(["04:00 30"]);
    expect(fired("2026-12-25")).toEqual(["05:30 30"]);
  });

  it("LOTEB_W14_ARRANQUE: sin la biblioteca o con el estado corrupto arranca con BACKUP_CRON", () => {
    // Reinicio sin recrear, con el fichero de estado perdido: se conserva lo que había.
    writeFileSync(crontab, CLASSIC.replace("15 4", "30 5"));
    boot();
    expect(fired("2026-12-25")).toEqual(["05:30"]);
    boot({ SCHEDULE_LIB: join(root, "no-existe.sh") });
    expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
    writeFileSync(state, "active=99:99\n");
    boot();
    expect(readFileSync(crontab, "utf8")).toBe(CLASSIC);
  });
});
