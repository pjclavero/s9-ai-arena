/** Entrypoint de la API: PORT + DATABASE_URL (cap. 6.2). Servida tras el gateway bajo /api/v1. */
import express from "express";
import { createDb } from "./db/connection.js";
import { requireDatabaseAccess } from "./db/service-roles.js";
import { createApp } from "./app.js";
import { mountVersionEndpoint } from "../../../packages/build-info/index.js";
import { resolveTrustProxyHops } from "./middleware/proxy-trust.js";
import { startOrphanReconciler, startRetentionScheduler } from "./routes/streaming.js";
import { streamerClientFromEnv } from "./services/streamer-client.js";
import { RuntimeSettingsStore } from "./runtime-settings.js";
import { announceSetupIfOpen } from "./services/install-state.js";
import { setupTokenSourceFromEnv } from "./services/setup-token.js";
import { expireMaintenanceIfDue } from "./services/admin-backups.js";
import { spectateTicketSecret } from "./auth/tokens.js";

// TD-043 · sin el secreto de los tickets de espectador (fichero ausente o vacío) la API no arranca, antes de tocar la BD.
spectateTicketSecret();

const db = createDb();
// TD-033 (capa 2) · sin su rol de PostgreSQL o sin sus permisos la API lo dice y termina; una BD caída no lo dispara.
await requireDatabaseAccess(db, "s9_api", "api");
const port = Number(process.env.PORT ?? 8080);
// R1.8 · ERR-SEC-05: se resuelve UNA vez y falla cerrado (valor inválido =
// no arranca). Se aplica también al envolvente para que ningún middleware
// futuro montado aquí vea una IP distinta de la de la app principal.
const trustProxyHops = resolveTrustProxyHops();

// REVIEW (cierre funcional, R4.1) · la API YA NO cablea el launcher HTTP de
// `POST /battles/{id}/run` (services/battle-run-http-launcher.ts): usaba
// `artifact_hash` como si fuera un digest de imagen y no arrancaba el código del
// bot. La autoridad única de ejecución es el tournament-worker (DEV-B), que lanza
// el ARTEFACTO FIRMADO de cada versión (createBattleLaunchHost, DEV-A). `/run`
// sólo delega en la cola. Sin runner, /system/status anuncia
// realBattleRuns.available=false (y la web ya no ofrece el botón).

// /healthz va en un Express envolvente, NO en createApp(): el test de
// conformidad (conformance.test.ts) exige que la app no exponga rutas fuera del
// contrato de E1 salvo las documentadas. El healthcheck es infraestructura.
const root = express();
root.set("trust proxy", trustProxyHops);
root.get("/healthz", (_req, res) => res.json({ status: "ok", service: "api" }));
// ADR-016 · /version va en el MISMO envolvente que /healthz, no en createApp():
// es señal de infraestructura y el test de conformidad prohíbe rutas fuera del
// contrato de E1 dentro de la app.
mountVersionEndpoint(root, "api");
// MG · ajustes de runtime: la API CREA la fila si falta con los valores de su entorno
// (bootstrap: desplegar no cambia el comportamiento) y después manda lo persistido.
// Se relee cada S9_RUNTIME_SETTINGS_REFRESH_MS (5 s por defecto).
const runtimeSettings = new RuntimeSettingsStore(db, { bootstrap: true });
await runtimeSettings.refresh();
runtimeSettings.start();
root.use(createApp({ db, trustProxyHops, runtimeSettings }));
// V1 ADM-SETUP · con el asistente de primer arranque abierto, el log dice dónde abrirlo y la HUELLA
// del token de instalación (nunca el token).
await announceSetupIfOpen(db, setupTokenSourceFromEnv());

// EQ5b · retención programada de grabaciones MP4 (sólo si hay streamer configurado
// y la política está activa en Administración → Streaming; cada borrado se audita).
startRetentionScheduler(db, streamerClientFromEnv());
// EQ5e (R3-B/R3-E) · para lo que emita sin sesión activa (start sin respuesta
// aplicado tarde, carreras entre instancias); cada parada se audita.
startOrphanReconciler(db, streamerClientFromEnv());

// V1 ADM-7 · el modo mantenimiento manual CADUCA solo: aunque ya no bloquea al vencer (condición efectiva en el gate,
// el worker y el janitor), aquí se materializa la salida y queda `maintenance.expired` en audit_log.
setInterval(() => {
  expireMaintenanceIfDue(db).catch(() => undefined);
}, 30_000).unref();

root.listen(port, () => {
  console.log(JSON.stringify({ level: "info", service: "api", msg: `API de plataforma escuchando en :${port}` }));
});
