// Verificación de las configuraciones de observabilidad (T10.3, cap. 24).
// Sin Docker no se puede levantar el stack ni disparar alertas reales; aquí se
// verifica ejecutando de verdad: parseo YAML/JSON de todas las configs,
// presencia de las cinco alertas del cap. 24 (+ backup de T10.4), scrape del
// motor a 5 s (para que EngineTickStalled dispare en < 30 s), datasources y
// dashboards aprovisionados coherentes entre sí, y que promtail NO usa
// docker.sock. El disparo real de alertas queda como test de caos pendiente
// (docs/entrega-E10.md).
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const here = dirname(fileURLToPath(import.meta.url));
const obs = (...p: string[]) => join(here, "..", "observability", ...p);

const prometheus = parse(readFileSync(obs("prometheus", "prometheus.yml"), "utf8"));
const alerts = parse(readFileSync(obs("prometheus", "alerts.yml"), "utf8"));
const promtail = parse(readFileSync(obs("promtail", "promtail-config.yml"), "utf8"));
const loki = parse(readFileSync(obs("loki", "loki-config.yml"), "utf8"));

describe("prometheus", () => {
  it("scrapea el motor cada 5 s (necesario para alertar de tick estancado en < 30 s)", () => {
    const engine = prometheus.scrape_configs.find((j: any) => j.job_name === "arena-engine");
    expect(engine.scrape_interval).toBe("5s");
  });

  it("scrapea todos los servicios instrumentables + cadvisor/node/postgres-exporter", () => {
    const jobs = prometheus.scrape_configs.map((j: any) => j.job_name);
    for (const j of [
      "arena-engine",
      "api",
      "web",
      "map-service",
      "replay-service",
      "bot-manager",
      "postgres",
      "cadvisor",
      "node",
    ]) {
      expect(jobs, `job ${j}`).toContain(j);
    }
  });

  it("EQ5 · scrapea el /metrics del streamer en el puerto de control que declara el Compose", () => {
    // Antes `streamer_up`, `streamer_fps`, `streamer_restarts_total`… existían en
    // /metrics pero nadie los recogía (auditoría EQ5, 2026-11-02). Sin perfil
    // `streaming` el destino sólo aparece como caído: no hay alerta genérica de `up`.
    const job = prometheus.scrape_configs.find((j: any) => j.job_name === "streamer");
    expect(job, "falta el job del streamer").toBeDefined();
    const compose = parse(readFileSync(join(here, "..", "docker-compose.yml"), "utf8"));
    const port = compose.services.streamer.environment.STREAMER_CONTROL_PORT;
    expect(job.static_configs[0].targets).toEqual([`streamer:${port}`]);
    expect(job.metrics_path ?? "/metrics").toBe("/metrics");
  });

  it("carga las reglas de alerta y apunta a alertmanager", () => {
    expect(prometheus.rule_files).toContain("/etc/prometheus/alerts.yml");
    expect(JSON.stringify(prometheus.alerting)).toContain("alertmanager:9093");
  });
});

describe("alertas del cap. 24 (motor bloqueado, cola, disco, BD, stream) + backup (T10.4)", () => {
  const names = alerts.groups.flatMap((g: any) => g.rules.map((r: any) => r.alert));

  it.each([
    "EngineTickStalled",
    "QueueBacklog",
    "DiskAlmostFull",
    "PostgresDown",
    "StreamDown",
    "BackupFailed",
    "BackupTooOld",
    "BackupPartialSuccess",
  ])("existe la alerta %s", (name) => {
    expect(names).toContain(name);
  });

  it("EngineTickStalled dispara en < 30 s: umbral 10 s + for 10 s + scrape 5 s", () => {
    const rule = alerts.groups.flatMap((g: any) => g.rules).find((r: any) => r.alert === "EngineTickStalled");
    expect(rule.expr).toContain("arena_engine_last_tick_timestamp_seconds > 10");
    expect(rule.for).toBe("10s");
  });

  it("BackupTooOld usa el umbral de 26 h de la DoD de T10.4", () => {
    const rule = alerts.groups.flatMap((g: any) => g.rules).find((r: any) => r.alert === "BackupTooOld");
    expect(rule.expr).toContain("26 * 3600");
  });

  // #110b (M10, supervisor): alerts.yml no tenía NINGÚN test. BackupFailed
  // debe disparar SOLO en FULL FAILURE (exit==1), nunca en PARTIAL SUCCESS
  // (exit==2) — un PARTIAL sí guardó lo crítico (postgres+secretos) y no es
  // una emergencia. BackupPartialSuccess cubre el exit==2 con severidad
  // menor. Antes del fix, BackupFailed usaba "!= 0" y disparaba crítico
  // también en PARTIAL.
  it("BackupFailed dispara SOLO en FULL FAILURE (exit==1), no en PARTIAL SUCCESS (exit==2)", () => {
    const rule = alerts.groups.flatMap((g: any) => g.rules).find((r: any) => r.alert === "BackupFailed");
    expect(rule.expr.trim()).toBe("s9_backup_last_exit_code == 1");
    expect(rule.labels.severity).toBe("critical");
  });

  it("BackupPartialSuccess dispara en exit==2 con severidad menor que BackupFailed", () => {
    const rule = alerts.groups.flatMap((g: any) => g.rules).find((r: any) => r.alert === "BackupPartialSuccess");
    expect(rule.expr.trim()).toBe("s9_backup_last_exit_code == 2");
    expect(rule.labels.severity).toBe("warning");
  });
});

describe("loki + promtail (trazas por correlation_id)", () => {
  it("promtail NO monta ni usa docker.sock (cap. 28: solo bot-manager)", () => {
    // Sobre la config parseada (los comentarios del archivo sí lo mencionan).
    expect(JSON.stringify(promtail)).not.toContain("docker.sock");
    expect(JSON.stringify(promtail.scrape_configs)).not.toContain("docker_sd");
  });

  it("promtail empuja a loki, etiqueta por servicio y parsea el JSON estructurado", () => {
    expect(promtail.clients[0].url).toContain("loki:3100");
    const stages = promtail.scrape_configs[0].pipeline_stages;
    expect(JSON.stringify(stages)).toContain("com.docker.compose.service");
  });

  it("loki parsea y tiene retención activada", () => {
    expect(loki.limits_config.retention_period).toBe("720h");
    expect(loki.compactor.retention_enabled).toBe(true);
  });
});

describe("grafana aprovisionado desde el repo (sin clicks manuales)", () => {
  const datasources = parse(readFileSync(obs("grafana", "provisioning", "datasources", "datasources.yml"), "utf8"));
  const provider = parse(readFileSync(obs("grafana", "provisioning", "dashboards", "dashboards.yml"), "utf8"));

  it("datasources prometheus y loki con uid fijo", () => {
    const uids = datasources.datasources.map((d: any) => d.uid);
    expect(uids.sort()).toEqual(["loki", "prometheus"]);
  });

  it("el proveedor carga los dashboards del repo", () => {
    expect(provider.providers[0].options.path).toBe("/var/lib/grafana/dashboards");
  });

  it("los dashboards versionados son JSON válido y solo referencian datasources aprovisionados", () => {
    const files = readdirSync(obs("grafana", "dashboards")).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThanOrEqual(2);
    for (const f of files) {
      const dash = JSON.parse(readFileSync(obs("grafana", "dashboards", f), "utf8"));
      expect(dash.uid, f).toBeDefined();
      expect(dash.panels.length, f).toBeGreaterThan(0);
      for (const panel of dash.panels) {
        expect(["prometheus", "loki"], `${f}:${panel.title}`).toContain(panel.datasource.uid);
      }
    }
  });

  it("los paneles del dosier: ticks/s, retraso de tick, colas, builds, CPU/RAM, errores por endpoint", () => {
    const plataforma = JSON.parse(readFileSync(obs("grafana", "dashboards", "plataforma.json"), "utf8"));
    const exprs = JSON.stringify(plataforma.panels);
    for (const m of [
      "arena_engine_ticks_per_second",
      "arena_engine_tick_delay_seconds",
      "arena_queue_depth",
      "s9_build_duration_seconds",
      "container_cpu_usage_seconds_total",
      "container_memory_working_set_bytes",
      "http_requests_total",
    ]) {
      expect(exprs).toContain(m);
    }
  });
});

// EQ5b · alertas del streamer: el disparo real lo prueba promtool (job contracts,
// alerts-streamer.test.yml). Aquí, que existan y que TODAS lleven su guarda de
// «streaming activado / emisión pedida» (encargo §15).
describe("EQ5b · alertas del streamer condicionadas al streaming activo", () => {
  const rules = alerts.groups.flatMap((g: any) => g.rules);
  const guard: Record<string, RegExp> = {
    StreamerDown: /s9_streaming_enabled\) == 1[\s\S]*unless on\(\) \(max\(streamer_up\) == 1\)/,
    StreamerRestartLoop: /and on\(\) max\(streamer_desired\) == 1/,
    StreamerDroppedFramesHigh: /and on\(\) max\(streamer_desired\) == 1/,
    StreamerNoProgress: /and on\(\) max\(streamer_desired\) == 1/,
    StreamerRenderNotReady: /and on\(\) max\(streamer_desired\) == 1/,
  };
  it.each(Object.keys(guard))("%s existe, está guardada y tiene caso promtool", (name) => {
    const rule = rules.find((r: any) => r.alert === name);
    expect(rule, name).toBeDefined();
    expect(rule.expr).toMatch(guard[name]);
    const tests = readFileSync(obs("prometheus", "alerts-streamer.test.yml"), "utf8");
    expect(tests).toContain(`alertname: ${name}`);
  });
});

// V1 ADM-8 · la API caída es lo único que el panel «Estado y avisos» no puede avisar: alerta de Prometheus con guarda
// de presencia (no salta con las métricas apagadas) y caso promtool (alerts-platform.test.yml, job contracts).
describe("ADM-8 · alerta de API caída", () => {
  it("ApiDown existe, es crítica, lleva su guarda de presencia y tiene casos promtool", () => {
    const rule = alerts.groups.flatMap((g: any) => g.rules).find((r: any) => r.alert === "ApiDown");
    expect(rule).toBeDefined();
    expect(rule.labels.severity).toBe("critical");
    expect(rule.expr).toMatch(/up\{job="api"\} == 0 and on\(\) \(max_over_time\(up\{job="api"\}\[7d\]\) == 1\)/);
    const tests = readFileSync(obs("prometheus", "alerts-platform.test.yml"), "utf8");
    expect(tests).toContain("alertname: ApiDown");
    expect(readFileSync(join(here, "..", "..", ".github", "workflows", "ci.yml"), "utf8")).toContain(
      "alerts-platform.test.yml",
    );
  });

  it("R361 · WorkerMetricsDown usa la misma guarda de 7 días (no se resuelve sola a la hora) y tiene caso a 75 min", () => {
    const rule = alerts.groups.flatMap((g: any) => g.rules).find((r: any) => r.alert === "WorkerMetricsDown");
    expect(rule).toBeDefined();
    expect(rule.expr).toMatch(/max_over_time\(s9_worker_up\[7d\]\) == 1/);
    const tests = readFileSync(obs("prometheus", "alerts-worker.test.yml"), "utf8");
    expect(tests).toMatch(/eval_time: 75m\n\s+alertname: WorkerMetricsDown/);
  });
});
