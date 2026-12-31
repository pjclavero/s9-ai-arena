/**
 * CARRIL COMPOSE CANÓNICO · calibración del comprobador de reproducibilidad.
 *
 * Cada garantía viene con su control POSITIVO (stack coherente → verde) y su
 * control NEGATIVO (stack roto → rojo con el código concreto). Un comprobador
 * que sólo se ha visto en verde no demuestra nada, así que además hay
 * MUTACIONES (`compose-canonical-mutations.mjs`) que estropean el comprobador de
 * verdad y tienen que hacer fallar esta misma suite.
 *
 * Los hechos del fixture son REALES: salieron del daemon de producción de VM108
 * con `--collect` (solo lectura), ya saneados de topología. Las rutas de
 * anfitrión se sustituyeron por marcadores que CONSERVAN la distinción entre las
 * tres procedencias, que es lo que se está probando.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
// @ts-expect-error — script .mjs sin tipos, se consume desde tests y CI.
import {
  CODIGOS,
  comprobar,
  comprobarProcedencia,
  comprobarServicio,
  etiquetaProcedencia,
  healthcheckDesdeCompose,
  informeTexto,
  main,
  puertoDesdeCompose,
  specDesdeCompose,
} from "../scripts/compose-canonical-check.mjs";
// @ts-expect-error — script .mjs sin tipos.
import {
  hechosDesdeInspect,
  huella,
  ipLogica,
  procedencia,
  puertosPublicados,
} from "../scripts/runtime-drift-scan.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..");
const FIXTURE = JSON.parse(readFileSync(join(here, "fixtures", "drift-facts-production.json"), "utf8"));
const COMPOSE = parse(readFileSync(join(REPO, "infrastructure", "docker-compose.yml"), "utf8"), { merge: true });

/** El compose de producción tal y como lo renderiza el despliegue real. */
const VARS_PROD = {
  TAG: "4d469dc",
  IMAGE_PREFIX: "s9arena",
  GATEWAY_CONF: "nginx-behind-proxy.conf",
  HTTP_PORT: "8080",
  HTTPS_PORT: "8443",
};
/**
 * Las procedencias llegan a los hechos ya en forma LOGICA (huella + "vive el
 * compose dentro del directorio de despliegue?"). Aqui se fabrican las dos
 * formas que importan: la del despliegue y la de un arbol ajeno.
 */
const DESPLIEGUE = { compose_config_files_hash: "#aaaaaaaaaaaa", compose_config_en_working_dir: true };
const ARBOL_AJENO = { compose_config_files_hash: "#bbbbbbbbbbbb", compose_config_en_working_dir: false };
const OTRO_ARBOL_AJENO = { compose_config_files_hash: "#cccccccccccc", compose_config_en_working_dir: false };

/**
 * ADR-034 · el fixture es una captura de cuando `map-service` corría como servicio. El compose ya no lo declara, así
 * que frente a él es un contenedor HUÉRFANO y el comprobador lo tiene que señalar: es lo que ve una instalación que
 * actualiza y se salta el paso de retirarlo.
 */
const RETIRADO = "map-service";
const VIVOS_CANONICOS = FIXTURE.services
  .map((s: any) => s.service)
  .filter((s: string) => s !== RETIRADO)
  .sort();
const huerfanos = (res: any) =>
  res.hallazgos.filter((x: any) => x.code === CODIGOS.SERVICIO_NO_RENDERIZADO).map((x: any) => x.service);

const specsProd = () => specDesdeCompose(COMPOSE, { vars: VARS_PROD, profile: "production" });

/** Un hecho de servicio coherente con `spec`, para los controles positivos. */
function hechoSano(extra: Record<string, unknown> = {}) {
  return {
    service: "api",
    compose_managed: true,
    ...DESPLIEGUE,
    declared_ref: "s9arena/api:aaa",
    mounts: [{ tipo: "volume", destino: "/data/replays", origen: "arena_replays", rw: false }],
    secrets: ["jwt_secret"],
    env_names: ["PORT", "LOG_FORMAT"],
    ports: ["8080->80/tcp"],
    command_hash: null,
    entrypoint_hash: huella(["/entrypoint.sh"]),
    healthcheck_test_hash: huella(["CMD-SHELL", "curl -f localhost/healthz"]),
    ...extra,
  };
}
function specSana(extra: Record<string, unknown> = {}) {
  return {
    image: "s9arena/api:aaa",
    mounts: [{ tipo: "volume", destino: "/data/replays", origen: "arena_replays", rw: false }],
    secrets: ["jwt_secret"],
    env_required: ["LOG_FORMAT", "PORT"],
    ports: ["8080->80/tcp"],
    command: null,
    command_hash: null,
    entrypoint: null,
    entrypoint_hash: null,
    healthcheck_test: null,
    healthcheck_test_hash: null,
    depends_on: [],
    ...extra,
  };
}
const codigos = (h: Array<{ code: string }>) => h.map((x) => x.code);

describe("control POSITIVO · un servicio coherente no produce ningún hallazgo", () => {
  it("no marca nada cuando lo vivo y lo renderizado coinciden", () => {
    expect(comprobarServicio(hechoSano(), specSana())).toEqual([]);
  });

  it("no reprocha command/entrypoint/healthcheck que el compose NO declara", () => {
    // Casi todo el stack los hereda de su imagen. Compararlos contra `null`
    // marcaría drift en todos: sería ruido que se acabaría ignorando.
    const h = hechoSano({
      command_hash: huella(["node", "main.js"]),
      entrypoint_hash: huella(["/x"]),
      healthcheck_test_hash: huella(["CMD", "true"]),
    });
    expect(comprobarServicio(h, specSana())).toEqual([]);
  });

  it("un stack entero con procedencia única y spec coincidente es REPRODUCIBLE", () => {
    const hechos = { services: [hechoSano()] };
    const r = comprobar(hechos, { api: specSana() });
    expect(r.reproducible).toBe(true);
    expect(r.hallazgos).toEqual([]);
    expect(r.recrear).toEqual([]);
  });
});

describe("PROCEDENCIA · la fuente única de verdad", () => {
  it("marca el servicio levantado desde un árbol ajeno al directorio de despliegue", () => {
    // No hace falta que el operador acierte a escribir ninguna ruta: un compose
    // que no vive en el directorio de despliegue no es la fuente de verdad.
    const r = comprobarProcedencia({ services: [hechoSano({ ...ARBOL_AJENO })] });
    expect(codigos(r.hallazgos)).toContain(CODIGOS.CONFIG_FILES_DIVERGENTE);
  });

  it("marca el compose que vive en el despliegue pero NO es el canónico declarado", () => {
    const r = comprobarProcedencia(
      { services: [hechoSano({ compose_config_files_hash: "#zzzzzzzzzzzz", compose_config_en_working_dir: true })] },
      { canonica: "/cualquier/ruta/docker-compose.yml" },
    );
    expect(codigos(r.hallazgos)).toContain(CODIGOS.CONFIG_FILES_DIVERGENTE);
  });

  it("marca el stack con MÁS DE UNA procedencia aunque cada servicio fuese coherente", () => {
    // El incidente literal: dos servicios cuya spec cuadra pero que vinieron de
    // árboles distintos. Cuadrar hoy no es una garantía.
    const r = comprobarProcedencia({
      services: [hechoSano({ service: "api", ...DESPLIEGUE }), hechoSano({ service: "web", ...ARBOL_AJENO })],
    });
    expect(codigos(r.hallazgos)).toContain(CODIGOS.CONFIG_FILES_MULTIPLE);
  });

  it("una sola procedencia NO canónica sigue siendo fallo (no basta con ser uniforme)", () => {
    const r = comprobarProcedencia({ services: [hechoSano({ ...ARBOL_AJENO })] });
    expect(codigos(r.hallazgos)).toContain(CODIGOS.CONFIG_FILES_DIVERGENTE);
    // uniforme => no hay MULTIPLE, pero el veredicto sigue siendo rojo.
    expect(codigos(r.hallazgos)).not.toContain(CODIGOS.CONFIG_FILES_MULTIPLE);
  });

  it("un contenedor sin la etiqueta de procedencia no se da por bueno", () => {
    const r = comprobarProcedencia({
      services: [hechoSano({ compose_config_files_hash: null, compose_config_en_working_dir: null })],
    });
    expect(codigos(r.hallazgos)).toContain(CODIGOS.CONFIG_FILES_AUSENTE);
  });

  it("NUNCA emite una ruta de anfitrión ni una IP", () => {
    const r = comprobar({ services: [hechoSano({ ...ARBOL_AJENO })] }, { api: specSana() });
    const texto = informeTexto(r) + JSON.stringify(r);
    expect(texto).not.toMatch(/\/(opt|root|home|var)\//);
    expect(texto).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    expect(texto).toContain("arbol-ajeno:");
  });

  it("la etiqueta distingue el despliegue de un árbol ajeno y agrupa por huella", () => {
    expect(etiquetaProcedencia(hechoSano())).toBe("despliegue:#aaaaaaaaaaaa");
    expect(etiquetaProcedencia(hechoSano({ ...ARBOL_AJENO }))).toBe("arbol-ajeno:#bbbbbbbbbbbb");
    expect(etiquetaProcedencia(hechoSano({ ...OTRO_ARBOL_AJENO }))).not.toBe(
      etiquetaProcedencia(hechoSano({ ...ARBOL_AJENO })),
    );
  });
});

describe("COBERTURA · el perfil no es un detalle", () => {
  it("sin perfil seleccionado el compose de este stack renderiza CERO servicios", () => {
    // Todos los servicios llevan `profiles:`. Un comprobador que no exigiera el
    // perfil compararía el stack vivo contra el conjunto vacío: falso verde.
    const sinPerfil = specDesdeCompose(COMPOSE, { vars: VARS_PROD, profile: "no-existe-este-perfil" });
    expect(Object.keys(sinPerfil)).toHaveLength(0);
  });

  it("comparar contra el conjunto vacío es ROJO, nunca verde", () => {
    const r = comprobar(FIXTURE, {});
    expect(r.reproducible).toBe(false);
    expect(codigos(r.hallazgos)).toContain(CODIGOS.SERVICIO_NO_RENDERIZADO);
  });

  it("el perfil `production` renderiza exactamente los servicios desplegados, menos el retirado", () => {
    const specs = specsProd();
    expect(Object.keys(specs).sort()).toEqual(VIVOS_CANONICOS);
  });

  it("un servicio renderizado que no está desplegado también es rojo", () => {
    const r = comprobar({ services: [] }, { api: specSana() });
    expect(codigos(r.hallazgos)).toContain(CODIGOS.SERVICIO_NO_DESPLEGADO);
  });
});

describe("CONTRATO · el conjunto canónico lo fija deploy-contract.json, no este módulo", () => {
  const CONTRATO = JSON.parse(readFileSync(join(REPO, "infrastructure", "deploy-contract.json"), "utf8"));

  /**
   * Decisión de contrato del operador: NO se ensancha `development` a 11. El
   * conjunto canónico es APP_STACK (perfil `development`, 10 servicios) MÁS
   * `backup` nombrado explícitamente, para que ningún perfil pueda arrancar
   * `backup` por accidente — tiene ventana propia.
   */
  const specsContrato = () =>
    specDesdeCompose(COMPOSE, {
      vars: { ...CONTRATO.entorno, GATEWAY_CONF: "nginx-behind-proxy.conf", HTTP_PORT: "8080", HTTPS_PORT: "8443" },
      profiles: CONTRATO.perfiles,
      incluir: Object.keys(CONTRATO.gestionados_aparte ?? {}),
    });

  it("el perfil del contrato rinde los 10 de APP_STACK, sin backup", () => {
    const soloPerfil = specDesdeCompose(COMPOSE, { vars: CONTRATO.entorno, profiles: CONTRATO.perfiles });
    expect(Object.keys(soloPerfil).sort()).toEqual([...CONTRATO.servicios_esperados].sort());
    expect(Object.keys(soloPerfil)).not.toContain("backup");
  });

  it("`backup` entra por NOMBRE, no por perfil: 10 + 1 = los 11 canónicos", () => {
    const specs = specsContrato();
    expect(Object.keys(specs).sort()).toEqual(VIVOS_CANONICOS);
    expect(Object.keys(specs)).toContain("backup");
  });

  it("con el contrato, la cobertura del stack real cuadra exactamente (salvo el huérfano retirado)", () => {
    const res = comprobar(FIXTURE, specsContrato());
    expect(huerfanos(res)).toEqual([RETIRADO]);
    expect(codigos(res.hallazgos)).not.toContain(CODIGOS.SERVICIO_NO_DESPLEGADO);
    // Y la partición sigue siendo la medida. `queue` entra en `recrear` DESDE
    // que su imagen se ancla por digest (redis:7.4.9-alpine@sha256:6ab0b6e…):
    // el contenedor vivo se creó desde la etiqueta flotante `redis:7-alpine`,
    // así que la spec canónica y la viva ya no coinciden. Es un cambio
    // DECLARATIVO: la recreación es una ventana propia, no este commit.
    // `tournament-worker` se une DESDE que lleva override activo
    // (TOURNAMENT_WORKER_TAG=82c74a8, #143) y el stack vivo sigue en 4d469dc.
    // Es la MISMA divergencia deliberada que la de `backup` con BACKUP_TAG: el
    // contrato declara el OBJETIVO, no lo que corre hoy, y por eso esto está
    // ROJO antes de la recreación y VERDE después — que es lo que convierte el
    // despliegue en algo medible. Si desapareciera de la lista sin que nadie
    // hubiera desplegado nada, lo perdido sería la declaración del objetivo.
    // REVIEW (cierre funcional): `bot-build-worker` se une DESDE que su spec
    // canónica cablea el sandbox real (red arena, DOCKER_PROXY_URL,
    // BUILD_SANDBOX_HOST, extra_hosts). Desplegarlo EXIGE recrearlo.
    // TD-033 (capa 2): `replay-service` cambia de secreto (su propio rol de PostgreSQL) y pasa también a `recrear`.
    // ADR-034 · `map-service` está aquí por huérfano: el canónico no lo renderiza. No se recrea, se retira.
    expect(res.recrear).toEqual([
      "api",
      "backup",
      "bot-build-worker",
      "map-service",
      "postgres",
      "queue",
      "replay-service",
      "tournament-worker",
    ]);
  });

  it("el TAG y el prefijo salen del contrato: nadie los vuelve a decidir aquí", () => {
    const specs = specsContrato();
    expect(specs.api.image).toBe(CONTRATO.imagenes_esperadas.api);
    expect(specs.postgres.image).toBe(CONTRATO.imagenes_esperadas.postgres);
  });

  it("un contrato sin `perfiles` es rc=2, no un render de TODO el compose", () => {
    // Sin selección se renderiría observabilidad y streaming incluidos: un
    // informe lleno de ruido y un veredicto que no significaría nada.
    const tmp = join(tmpdir(), `contrato-sin-perfiles-${process.pid}.json`);
    writeFileSync(tmp, JSON.stringify({ ...CONTRATO, perfiles: [] }));
    try {
      expect(main(["--facts", join(here, "fixtures", "drift-facts-production.json"), "--contract", tmp])).toBe(2);
    } finally {
      rmSync(tmp, { force: true });
    }
  });
});

describe("SPEC · cada divergencia que provocaría una recreación", () => {
  it("imagen declarada distinta", () => {
    const h = comprobarServicio(hechoSano({ declared_ref: "s9arena/api:otra" }), specSana());
    expect(codigos(h)).toEqual([CODIGOS.IMAGEN_DIVERGENTE]);
  });

  it("montaje que el canónico añade", () => {
    const h = comprobarServicio(hechoSano({ mounts: [] }), specSana());
    expect(codigos(h)).toContain(CODIGOS.MONTAJE_FALTA);
  });

  it("montaje que el canónico retira", () => {
    const h = comprobarServicio(
      hechoSano({
        mounts: [...hechoSano().mounts, { tipo: "volume", destino: "/data/logs", origen: "arena_logs", rw: true }],
      }),
      specSana(),
    );
    expect(codigos(h)).toContain(CODIGOS.MONTAJE_SOBRA);
  });

  it("destino correcto servido por OTRO volumen o en OTRO modo", () => {
    // Comparar por nombre físico dejaría pasar esto; se compara por destino.
    const h = comprobarServicio(
      hechoSano({ mounts: [{ tipo: "volume", destino: "/data/replays", origen: "otro_volumen", rw: true }] }),
      specSana(),
    );
    expect(codigos(h)).toContain(CODIGOS.MONTAJE_INCORRECTO);
  });

  it("secreto añadido y secreto retirado", () => {
    expect(codigos(comprobarServicio(hechoSano({ secrets: [] }), specSana()))).toContain(CODIGOS.SECRETO_FALTA);
    expect(codigos(comprobarServicio(hechoSano({ secrets: ["jwt_secret", "otro"] }), specSana()))).toContain(
      CODIGOS.SECRETO_INESPERADO,
    );
  });

  it("variable de entorno que el canónico define y el contenedor vivo no tiene", () => {
    const h = comprobarServicio(hechoSano({ env_names: ["PORT"] }), specSana());
    expect(codigos(h)).toEqual([CODIGOS.ENV_FALTA]);
  });

  it("puertos publicados divergentes", () => {
    expect(codigos(comprobarServicio(hechoSano({ ports: ["9999->80/tcp"] }), specSana()))).toContain(
      CODIGOS.PUERTOS_DIVERGENTES,
    );
    // Y un puerto que se deja de publicar también.
    expect(codigos(comprobarServicio(hechoSano({ ports: [] }), specSana()))).toContain(CODIGOS.PUERTOS_DIVERGENTES);
  });

  it("command, entrypoint y healthcheck cuando el canónico SÍ los declara", () => {
    const specCon = (k: string, v: unknown) => specSana({ [k]: v, [`${k}_hash`]: huella(v) });
    expect(codigos(comprobarServicio(hechoSano({ command_hash: huella(["a"]) }), specCon("command", ["b"])))).toContain(
      CODIGOS.COMMAND_DIVERGENTE,
    );
    expect(
      codigos(comprobarServicio(hechoSano({ entrypoint_hash: huella(["a"]) }), specCon("entrypoint", ["b"]))),
    ).toContain(CODIGOS.ENTRYPOINT_DIVERGENTE);
    expect(
      codigos(
        comprobarServicio(
          hechoSano({ healthcheck_test_hash: huella(["CMD", "a"]) }),
          specCon("healthcheck_test", ["CMD", "b"]),
        ),
      ),
    ).toContain(CODIGOS.HEALTHCHECK_DIVERGENTE);
    // Y la huella es la MISMA función en las dos caras: iguales no divergen.
    expect(codigos(comprobarServicio(hechoSano({ command_hash: huella(["a"]) }), specCon("command", ["a"])))).toEqual(
      [],
    );
  });
});

describe("TRADUCCIÓN de Compose a la forma del daemon", () => {
  it("puertos: corta, larga, con IP, con protocolo y efímero", () => {
    expect(puertoDesdeCompose("8080:80")).toBe("8080->80/tcp");
    expect(puertoDesdeCompose("${HTTP_PORT:-80}:80", { HTTP_PORT: "8080" })).toBe("8080->80/tcp");
    // Una IP de anfitrión NO sale en claro por ninguna de las dos caras: sale
    // opaca, y las dos caras usan la misma función, así que siguen comparándose.
    const conIp = puertoDesdeCompose("127.0.0.1:8080:80");
    expect(conIp).not.toContain("127.0.0.1");
    expect(conIp).toBe(`${ipLogica("127.0.0.1")}8080->80/tcp`);
    expect(
      puertosPublicados({ HostConfig: { PortBindings: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "8080" }] } } }),
    ).toEqual([conIp]);
    expect(puertoDesdeCompose("5000:5000/udp")).toBe("5000->5000/udp");
    expect(puertoDesdeCompose({ published: "8080", target: 80 })).toBe("8080->80/tcp");
    // Sin puerto de anfitrión no hay nada estable que comparar: se dice.
    expect(puertoDesdeCompose("3000")).toBe("efimero->3000/tcp");
  });

  it("healthcheck: cadena → CMD-SHELL; `disable` → ninguno", () => {
    expect(healthcheckDesdeCompose({ test: "curl -f x" })).toEqual(["CMD-SHELL", "curl -f x"]);
    expect(healthcheckDesdeCompose({ test: ["CMD", "true"] })).toEqual(["CMD", "true"]);
    expect(healthcheckDesdeCompose({ disable: true })).toBeNull();
    expect(healthcheckDesdeCompose(undefined)).toBeNull();
  });

  it("el recolector extrae los puertos PUBLICADOS del inspect (no los expuestos)", () => {
    const c = {
      HostConfig: {
        PortBindings: { "80/tcp": [{ HostIp: "", HostPort: "8080" }], "443/tcp": [{ HostIp: "", HostPort: "8443" }] },
      },
      Config: { ExposedPorts: { "9999/tcp": {} } },
    };
    expect(puertosPublicados(c)).toEqual(["8080->80/tcp", "8443->443/tcp"]);
  });

  it("el recolector emite la procedencia SIN publicar la ruta del anfitrión", () => {
    const labels = {
      "com.docker.compose.service": "api",
      "com.docker.compose.project": "infrastructure",
      "com.docker.compose.project.config_files": "/despliegue/infrastructure/docker-compose.yml",
      "com.docker.compose.project.working_dir": "/despliegue/infrastructure",
    };
    const [hecho] = hechosDesdeInspect(
      [
        {
          Name: "/infrastructure-api-1",
          Image: "sha256:" + "1".repeat(64),
          Mounts: [],
          Config: { Image: "s9arena/api:aaa", Env: [], Labels: labels },
          HostConfig: { PortBindings: {} },
        },
      ],
      { existe: () => true, resolver: () => null, runtimeDeRef: () => null },
    );
    expect(hecho.compose_project).toBe("infrastructure");
    expect(hecho.compose_config_en_working_dir).toBe(true);
    expect(JSON.stringify(hecho)).not.toContain("/despliegue");
  });

  it("la procedencia detecta el árbol ajeno y el override añadido", () => {
    const wd = "/despliegue/infrastructure";
    expect(
      procedencia({
        "com.docker.compose.project.config_files": "/otro-arbol/infrastructure/docker-compose.yml",
        "com.docker.compose.project.working_dir": wd,
      }).compose_config_en_working_dir,
    ).toBe(false);
    // Un override que vive fuera del despliegue también rompe la procedencia,
    // aunque el fichero base sí esté dentro.
    expect(
      procedencia({
        "com.docker.compose.project.config_files": `${wd}/docker-compose.yml,/tmp/override.yml`,
        "com.docker.compose.project.working_dir": wd,
      }).compose_config_en_working_dir,
    ).toBe(false);
    // Y dos árboles distintos no comparten huella.
    expect(
      procedencia({ "com.docker.compose.project.config_files": "/a", "com.docker.compose.project.working_dir": "/a" })
        .compose_config_files_hash,
    ).not.toBe(
      procedencia({ "com.docker.compose.project.config_files": "/b", "com.docker.compose.project.working_dir": "/b" })
        .compose_config_files_hash,
    );
  });
});

describe("HECHOS REALES de VM108 · el incidente que motiva el carril", () => {
  const r = () => comprobar(FIXTURE, specsProd());

  it("el stack de producción NO es reproducible desde el compose de main", () => {
    expect(r().reproducible).toBe(false);
  });

  it("hay TRES procedencias distintas en un mismo proyecto Compose", () => {
    const res = r();
    expect(Object.keys(res.procedencias)).toHaveLength(3);
    expect(codigos(res.hallazgos)).toContain(CODIGOS.CONFIG_FILES_MULTIPLE);
  });

  it("los servicios vivos están cubiertos por el perfil `production`, y el retirado sale como huérfano", () => {
    const res = r();
    expect(huerfanos(res)).toEqual([RETIRADO]);
    expect(codigos(res.hallazgos)).not.toContain(CODIGOS.SERVICIO_NO_DESPLEGADO);
  });

  it("la partición recrear/reetiquetar es exactamente la medida", () => {
    const res = r();
    // Estos cuatro cambian de SPEC: recrearlos aplica un cambio real. `queue`
    // se une a la lista al anclarse por digest (antes: `redis:7-alpine`, la
    // etiqueta flotante desde la que se creó el contenedor vivo).
    // FC-D (TD-028): `tournament-worker` se une a la lista porque su spec
    // canónica monta el secreto del ticket de espectador que verifica (TD-043:
    // `spectate_ticket_secret`). Desplegarlo EXIGE recrear el worker.
    // REVIEW (cierre funcional): `bot-build-worker` también pasa a `recrear`
    // (sandbox real del build: red arena, proxy, host anunciado). El worker suma
    // además la red arena, el proxy y la clave pública de verificación.
    // TD-033 (capa 2): `replay-service` cambia de secreto (su propio rol de PostgreSQL) y pasa también a `recrear`.
    // ADR-034 · `map-service` está aquí por huérfano: el canónico no lo renderiza. No se recrea, se retira.
    expect(res.recrear).toEqual([
      "api",
      "backup",
      "bot-build-worker",
      "map-service",
      "postgres",
      "queue",
      "replay-service",
      "tournament-worker",
    ]);
    // Estos cuatro (antes ocho; `map-service` se retiró, ADR-034, y el worker, el bot-build-worker y replay-service
    // pasaron a `recrear`, ver arriba) sólo arrastran una procedencia equivocada: su spec ya coincide
    // con el canónico, así que canonizar no les cambia nada. Ocho, y no siete:
    // este bloque renderiza con VARS_PROD, que NO lleva TOURNAMENT_WORKER_TAG,
    // así que aquí el worker sigue en 4d469dc y sólo arrastra procedencia. El
    // override vive en el CONTRATO, y es el bloque de arriba el que lo mide.
    expect(res.reetiquetar).toEqual(["arena-engine", "bot-manager", "gateway", "web"]);
  });

  it("api sólo diverge en lo declarado por el cierre funcional (TD-030) y la concurrencia", () => {
    const res = r();
    const api = res.hallazgos.filter((x: any) => x.service === "api" && x.code !== CODIGOS.CONFIG_FILES_DIVERGENTE);
    // REVIEW (cierre funcional): la API recibe ahora las variables que LEÍA y el
    // compose no entregaba (TD-030) y la clave PÚBLICA de verificación de artefactos.
    // Desplegarlo exige recrear la API (ya estaba en `recrear`).
    const envFalta = api.filter((x: any) => x.code === CODIGOS.ENV_FALTA).map((x: any) => String(x.detail));
    const esperadas = [
      "S9_MAX_CONCURRENT_REAL_BATTLE_RUNS",
      "SPECTATE_WS_URL",
      "CORS_ORIGIN",
      "S9_PUBLIC_SPECTATE_ENABLED",
      "S9_PUBLIC_REPLAYS_ENABLED",
      "S9_CTF_PRACTICE_ENABLED",
      // MG · intervalo de relectura de los ajustes de runtime (llega con la recreación de la API).
      "S9_RUNTIME_SETTINGS_REFRESH_MS",
      "S9_METRICS_ENABLED",
      "ARTIFACT_VERIFY_KEY_FILE",
      // EQ5b · Administración → Streaming (no desplegado: llega con la recreación de la API).
      "STREAMER_CONTROL_URL",
      "STREAMER_CONTROL_SECRET_FILE",
      "STREAM_SECRETS_PUBLIC_KEY_FILE",
      "STREAMER_BROADCAST_BASE_URL",
      // V1 ADM-SETUP · token del asistente de primer arranque (llega con la recreación de la API).
      "SETUP_TOKEN_FILE",
      // V1 ADM-2 (H-REV356-3) · la API evalúa los presupuestos de bots con la concurrencia EFECTIVA del worker: recibe
      // sus mismas variables (llegan con la recreación de la API).
      "TOURNAMENT_WORKER_CONCURRENCY",
      "TOURNAMENT_WORKER_CONCURRENCY_MAX",
      // V1 REPLAYS PR-8 · raíz del volumen de replays (sólo lectura) para `statfs` (llega con la recreación de la API).
      "REPLAYS_DIR",
      // TD-043 · secreto propio de los tickets de espectador (llega con la recreación de la API).
      "SPECTATE_TICKET_SECRET_FILE",
    ];
    const todo = envFalta.join(" | ");
    for (const v of esperadas) expect(todo, v).toContain(v);
    expect(envFalta.length).toBe(esperadas.length);
    const otros = api.filter((x: any) => x.code !== CODIGOS.ENV_FALTA);
    // V1 BLOCK-RUN: la API canónica ya NO monta `arena_engine_internal_secret`, pero
    // el contenedor vivo (hechos de producción) sí: deriva SECRETO_INESPERADO hasta
    // que se despliegue el compose nuevo.
    // V1 ADM-SETUP · y `setup_token` (nuevo, sólo en `api`) falta en el vivo hasta desplegar.
    // TD-043 · y `spectate_ticket_secret`, igual.
    // TD-033 · y `db_api_password`, su rol propio, en lugar de la contraseña del dueño (`postgres_password`), que sobra.
    expect(codigos(otros)).toEqual([
      ...Array(6).fill(CODIGOS.SECRETO_FALTA),
      ...Array(2).fill(CODIGOS.SECRETO_INESPERADO),
    ]);
    const secretos = otros.map((x: any) => String(x.detail)).join(" | ");
    for (const s of [
      "artifact_verify_key",
      "db_api_password",
      "setup_token",
      "spectate_ticket_secret",
      "stream_secrets_public",
      "streamer_control_secret",
    ]) {
      expect(secretos, s).toContain(s);
    }
    const inesperados = otros.filter((x: any) => x.code === CODIGOS.SECRETO_INESPERADO);
    const sobran = inesperados.map((x: any) => String(x.detail)).join(" | ");
    for (const s of ["arena_engine_internal_secret", "postgres_password"]) expect(sobran, s).toContain(s);
  });

  it("backup diverge en imagen, hostname de restic y healthcheck", () => {
    const res = r();
    const b = res.hallazgos.filter((x: any) => x.service === "backup" && x.code !== CODIGOS.CONFIG_FILES_DIVERGENTE);
    // V1 deploy-prep (AUD2-02): además de RESTIC_HOSTNAME, el backup canónico recibe RESTIC_CHECK_SUBSET_PARTS
    // (lectura de datos de `restic check`), que el contenedor vivo aún no tiene: llega al recrear el servicio.
    const envFalta = b.filter((x: any) => x.code === CODIGOS.ENV_FALTA).map((x: any) => String(x.detail));
    const esperadas = ["RESTIC_HOSTNAME", "RESTIC_CHECK_SUBSET_PARTS"];
    const todo = envFalta.join(" | ");
    for (const v of esperadas) expect(todo, v).toContain(v);
    expect(envFalta.length).toBe(esperadas.length);
    const otros = b.filter((x: any) => x.code !== CODIGOS.ENV_FALTA);
    // V1 ADM-6 · y los cinco montajes nuevos del ejecutor de «Backups» (cuatro destinos de restauración en escritura
    // y sus temporales), que el contenedor vivo no lleva hasta desplegar.
    expect(codigos(otros).sort()).toEqual(
      [CODIGOS.HEALTHCHECK_DIVERGENTE, CODIGOS.IMAGEN_DIVERGENTE, ...Array(5).fill(CODIGOS.MONTAJE_FALTA)].sort(),
    );
  });

  it("postgres diverge en la referencia de imagen: canonizar lo RECREARÍA", () => {
    // postgres está en DO NOT RESTART. Que el comprobador lo saque en `recrear`
    // es justo lo que hace que el procedimiento de canonización tenga que
    // tratarlo aparte, en vez de descubrirlo durante un `up`.
    const res = r();
    const pg = res.hallazgos.filter((x: any) => x.service === "postgres");
    expect(codigos(pg)).toEqual([CODIGOS.IMAGEN_DIVERGENTE]);
    expect(res.recrear).toContain("postgres");
  });

  it("el fixture no lleva ninguna ruta física del anfitrión ni ninguna IP", () => {
    const crudo = readFileSync(join(here, "fixtures", "drift-facts-production.json"), "utf8");
    expect(crudo).not.toMatch(/\/(opt|root|home)\//);
    expect(crudo).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
  });
});
