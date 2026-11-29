/**
 * V1 REPLAYS PR-6 · `psql` FALSO para los tests de backup.sh: devuelve las líneas que daría
 * `lib/replay-selection.sql` (`<battle_id> <intento> <tiene_vista>`) y registra sus argumentos (nunca el
 * entorno: la contraseña va en PGPASSWORD, no en argv). La SEMÁNTICA de la selección (qué entra según
 * `replay_artifacts`) se prueba contra PostgreSQL REAL en `backup-replay-selection.test.ts`.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeFakePsql(fakebin: string, lines: string[], opts: { fail?: boolean } = {}): string {
  const out = join(fakebin, "psql.out");
  const args = join(fakebin, "psql.args");
  writeFileSync(out, lines.map((l) => `${l}\n`).join(""));
  const body = opts.fail
    ? `echo "psql: could not connect" >&2\nexit 2\n`
    : `printf '%s\\n' "$@" > "${args}"\ncat "${out}"\nexit 0\n`;
  writeFileSync(join(fakebin, "psql"), `#!/usr/bin/env bash\n${body}`, { mode: 0o755 });
  return args;
}

/** Nombre canónico de un replay publicado. */
export const s9rName = (id: string, attempt = 1, kind: "s9r" | "s9v" = "s9r") => `${id}.${attempt}.${kind}`;

/** `restic` falso FIEL (el mismo de manifest-pgdump.test.ts): preserva rutas absolutas y restaura bajo --target. */
export function writeFakeResticFaithful(fakebin: string, store: string) {
  const script = `#!/usr/bin/env bash
case "$1" in
  backup)
    tag=""
    for a in "$@"; do case "$a" in s9-arena-*) tag="$a" ;; esac; done
    src="\${@: -1}"
    destdir="${store}/$tag$(dirname "$src")"
    mkdir -p "$destdir"
    cp -a "$src" "$destdir/"
    ;;
  snapshots)
    if [ "$2" = "--tag" ]; then
      tag="$3"
      if [ -d "${store}/$tag" ]; then
        echo "[{\\"short_id\\":\\"$tag\\",\\"tags\\":[\\"$tag\\"]}]"
      else
        echo "[]"
      fi
      exit 0
    fi
    id="$2"
    if [ -d "${store}/$id" ]; then
      echo "[{\\"short_id\\":\\"$id\\",\\"tags\\":[\\"$id\\"]}]"
    else
      echo "no matching ID found" >&2
      exit 1
    fi
    ;;
  restore)
    id="$2"
    target=""
    prev=""
    for a in "$@"; do
      [ "$prev" = "--target" ] && target="$a"
      prev="$a"
    done
    mkdir -p "$target"
    cp -a "${store}/$id/." "$target/"
    ;;
  forget|check)
    :
    ;;
esac
exit 0
`;
  writeFileSync(join(fakebin, "restic"), script, { mode: 0o755 });
}

/** `pg_dump` falso que deja un dump no vacío. */
export function writeFakePgDumpOk(fakebin: string) {
  // RR-01 · backup.sh consulta SIEMPRE la selección en la BD: sin psql propio del test, una selección vacía.
  if (!existsSync(join(fakebin, "psql"))) writeFakePsql(fakebin, []);
  writeFileSync(
    join(fakebin, "pg_dump"),
    `#!/usr/bin/env bash\nfor ((i=1;i<=$#;i++)); do if [ "\${!i}" = "-f" ]; then j=$((i+1)); printf PGDMP > "\${!j}"; fi; done\nexit 0\n`,
    { mode: 0o755 },
  );
}
