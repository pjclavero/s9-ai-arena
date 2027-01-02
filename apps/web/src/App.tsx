/**
 * T7.4 · App del panel: navegación por hash, sesión y ocultación por rol (la API autoriza).
 *
 * UX-A (G-01, C-G10) · UNA sola carcasa (barra de navegación) para TODAS las
 * pantallas, públicas incluidas (antes Ranking, En directo, Replay y el visor no
 * tenían menú y no había forma de volver), con «Inicio» y «Ayuda». Sin sesión la
 * barra ofrece lo público y el acceso; #/ es la portada (qué es S9 + acceso) o,
 * con sesión, la home con la checklist de primeros pasos. #/help es pública.
 *
 * R3.7 (ERR-VIS-02/03/04/10):
 *  - la sesión sobrevive a un F5: bootstrapSession() la recupera desde la
 *    cookie httpOnly (nada en localStorage) y el interceptor único de 401 de
 *    api.ts redirige aquí (onSessionExpired) con mensaje accesible;
 *  - rutas nuevas #/tournaments, #/tournaments/<id> y #/battles (con filtro por
 *    bot): torneos y batallas por ENLACES, sin teclear UUIDs;
 *  - error boundary global + por pantalla (un fallo de render no deja la app
 *    en blanco) y el catálogo es un recurso con carga/error/reintento.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, bootstrapSession, logout, onSessionExpired, getToken, type Me } from "./api.js";
import { describeApiError } from "./errors.js";
import { setDraftOwner } from "./ui/draft.js";
import { observeStackTables } from "./ui/stack-table.js";
import type { ModuleCategory, ModuleDefinition } from "../../../packages/module-catalog/types.js";
import { LoginPage } from "./pages/LoginPage.js";
import { ActivateAccountPage } from "./pages/ActivateAccountPage.js"; // W-13 · cuenta creada por un administrador
import { captureActivationFromLocation } from "./activation-link.js";
import { ResetPasswordPage } from "./pages/ResetPasswordPage.js"; // ADM-3 · canje del token de recuperación
import { BotsPage } from "./pages/BotsPage.js";
import { TeamsPage } from "./pages/TeamsPage.js";
import { AdminPage } from "./pages/AdminPage.js";
import { AdminSubnav, isAdminRoute, visibleAdminSections } from "./admin-nav.js";
import { ViewerPage } from "./pages/ViewerPage.js";
import { LivePage } from "./pages/LivePage.js";
import { RatingsPage } from "./pages/competition/RatingsPage.js"; // v1x:C · #/ratings, los tres Elo
import { RatingProfilesPage } from "./pages/competition/RatingProfilesPage.js"; // v1x:C · Administración → Perfiles de Elo
import { RankingPage } from "./pages/RankingPage.js"; // N6 · #/ranking, solo lectura (GET /standings, público)
import { ReplayPage } from "./pages/ReplayPage.js";
import { TournamentsPage } from "./pages/TournamentsPage.js";
import { AccountPage } from "./pages/AccountPage.js"; // V1-B · #/account (cambio de contraseña)
import { TournamentDetailPage } from "./pages/TournamentDetailPage.js";
import { RuleTemplatesPage } from "./pages/competition/RuleTemplatesPage.js"; // v1x:B · plantillas de puntos
import { BracketPage } from "./pages/BracketPage.js"; // R12 (slice 1, solo lectura): #/tournaments/:id/bracket
import { BattlesPage } from "./pages/BattlesPage.js";
// R9 · crear batalla de práctica desde la UI (usa POST /battles seguro; ver BattleNewPage).
import { BattleNewPage } from "./pages/BattleNewPage.js";
import { StreamingPage } from "./pages/StreamingPage.js"; // EQ5b · Administración → Streaming
import { SettingsPage } from "./pages/admin/SettingsPage.js"; // ADM-1 · Administración → Ajustes del sistema
import { BattleQueuePage } from "./pages/admin/BattleQueuePage.js"; // ADM-4 · Administración → Batallas y cola
import { AdminReplaysPage } from "./pages/admin/AdminReplaysPage.js"; // V1 REPLAYS PR-8 · Administración → Replays
import { BackupsPage } from "./pages/admin/BackupsPage.js"; // ADM-6 · Administración → Backups
import { ChecksPage } from "./pages/admin/ChecksPage.js"; // W-17 · Administración → Versiones y comprobaciones
import { EligibilityPage } from "./pages/admin/EligibilityPage.js"; // W-03 · Administración → Versiones no elegibles
import { MaintenancePage } from "./pages/admin/MaintenancePage.js"; // ADM-7 · Administración → Mantenimiento
import { MaintenanceBanner } from "./MaintenanceBanner.js"; // ADM-6 · aviso del modo mantenimiento
import { TeamInvitationsNotice } from "./pages/TeamInvitations.js"; // TD-041 · aviso de invitaciones a equipos
import { StatusPage } from "./pages/admin/StatusPage.js"; // ADM-8 · Administración → Estado y avisos
import { ModerationPage } from "./pages/admin/ModerationPage.js"; // V1 MOD-WEB · Administración → Moderación
import { ContentPage } from "./pages/admin/ContentPage.js"; // V1 MOD-WEB · Administración → Catálogo y mapas
import { ChampionshipsPage } from "./pages/competition/ChampionshipsPage.js"; // v1x:A · #/championships, también sin sesión
import { SeasonsPage } from "./pages/competition/SeasonsPage.js"; // v1x:A · Administración → Temporadas
import { BattleDetailPage } from "./pages/BattleDetailPage.js"; // UX-D · #/battles/<uuid>
import { FormationsPage } from "./pages/competition/FormationsPage.js";
import { TournamentMapsPage } from "./pages/competition/TournamentMapsPage.js";
import { MapsPage } from "./pages/MapsPage.js";
import { MapEditorPage } from "./pages/MapEditorPage.js";
import { ReplaysPage } from "./pages/ReplaysPage.js"; // R7-A · listado global de replays
import { PublicReplaysPage, usePublicReplaysEnabled } from "./pages/PublicReplaysPage.js"; // W-23 · sin sesión
import { SystemPage } from "./pages/SystemPage.js";
import { AuditPage } from "./pages/AuditPage.js";
import { RolesPage } from "./pages/RolesPage.js";
import { parseShareLink } from "./viewer/replay-player.js";
import { matchBroadcastRoute } from "./broadcast/config.js";
import { BroadcastPage } from "./pages/BroadcastPage.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { useResource, ResourceView } from "./resource.js";
import { NotFoundPage } from "./pages/NotFoundPage.js";
// UX-A (G-01) · portada pública + home con primeros pasos y guía integrada.
import { HomePage, LandingIntro } from "./pages/HomePage.js";
import { HelpPage } from "./help/LazyHelpPage.js"; // EQ3 · carga diferida del Centro de Ayuda
// V1 · TORNEOS POR INVITACIÓN · el token del enlace sale de la barra y vive en sessionStorage.
import { captureInvitationFromLocation, clearAllInvitations, pendingInvitation } from "./tournament-invitation.js";
// V1 ADM-SETUP (D-OP-44) · asistente de primer arranque y kit de recuperación del admin.
import { SetupPage } from "./pages/SetupPage.js";
import { AccessHelp, RecoveryKitAdminPage, RecoveryKitRedeemPage } from "./pages/RecoveryKitPages.js";
import { LineupsPage } from "./pages/competition/LineupsPage.js"; // v1x:D · #/lineups
import { MemoryPage } from "./pages/competition/MemoryPage.js";
import { TrialPage } from "./pages/trial/TrialPage.js"; // v2x:H · #/trial

/** Reglas de fábrica: las que usa el editor si no se pueden leer las vigentes (W-19). Al guardar decide la API. */
const DEFAULT_RULES: { budgetCredits: number; forbiddenCategories: ModuleCategory[] } = {
  budgetCredits: 1000,
  forbiddenCategories: [],
};
/** La fila de reglas con la que la API valida el equipamiento de un bot. */
const LOADOUT_RULESET_ID = "mvp-default";

/**
 * E8 · Rutas públicas: #/viewer/<battleId> (directo) y #/replay/<battleId>?t=<tick>
 * (enlace compartible con tick inicial, DoD T8.3).
 */
export function matchPublicRoute(route: string):
  | (
      | {
          kind: "viewer";
          battleId: string;
        }
      | { kind: "replay"; battleId: string; t: number }
      | { kind: "live" }
      | { kind: "ranking" }
      | { kind: "help" }
      | { kind: "reset" }
      | { kind: "activate" }
      | { kind: "setup" }
      | { kind: "recoverKit" }
    )
  | null {
  const viewer = /^#\/viewer\/([^/?]+)/.exec(route);
  if (viewer) return { kind: "viewer", battleId: decodeURIComponent(viewer[1]) };
  const replay = parseShareLink(route); // el MISMO parser que genera los enlaces (T8.3)
  if (replay) return { kind: "replay", battleId: replay.battleId, t: replay.t };
  // R11 · #/live: listado público de batallas en directo (slice mínimo, sin cuenta).
  if (/^#\/live(?:[/?]|$)/.test(route)) return { kind: "live" };
  // N6 · #/ranking: clasificación pública (GET /standings, security: [], solo lectura).
  if (/^#\/ranking(?:[/?]|$)/.test(route)) return { kind: "ranking" };
  // UX-A (G-01) · guía integrada; #/ayuda y #/docs (que daban 404) son alias.
  if (/^#\/(?:help|ayuda|docs)(?:[/?].*)?$/.test(route)) return { kind: "help" };
  // ADM-3 · #/reset: el usuario canjea el token de recuperación que le dio un admin (no exige sesión).
  if (/^#\/reset\/?(?:\?.*)?$/.test(route)) return { kind: "reset" };
  // W-13 · #/activate: quien recibió el enlace de un administrador elige su contraseña (el token ya no va en la ruta).
  if (/^#\/activate\/?(?:\?.*)?$/.test(route)) return { kind: "activate" };
  // V1 ADM-SETUP · asistente de primer arranque y canje del kit de recuperación (sin sesión).
  if (/^#\/setup\/?(?:\?.*)?$/.test(route)) return { kind: "setup" };
  if (/^#\/recover-kit\/?(?:\?.*)?$/.test(route)) return { kind: "recoverKit" };
  return null;
}

/** R3.7 · Rutas del panel autenticado (además de #/bots, #/teams y #/admin). */
export function matchPanelRoute(
  route: string,
):
  | { kind: "tournamentBracket"; id: string }
  | { kind: "tournamentMaps"; id: string }
  | { kind: "tournament"; id: string }
  | { kind: "battles"; botFilter?: string }
  | { kind: "battle-new" }
  | { kind: "battle"; id: string }
  | null {
  // R12 (slice 1) · el cuadro va ANTES del detalle: si no, "/tournaments/<id>/bracket"
  // lo captura el patrón de detalle (que solo mira el primer segmento tras el id).
  const bracket = /^#\/tournaments\/([^/?]+)\/bracket(?:[/?]|$)/.exec(route);
  if (bracket) return { kind: "tournamentBracket", id: decodeURIComponent(bracket[1]) };
  const maps = /^#\/tournaments\/([^/?]+)\/maps(?:[/?]|$)/.exec(route);
  if (maps) return { kind: "tournamentMaps", id: decodeURIComponent(maps[1]) };
  const detail = /^#\/tournaments\/([^/?]+)/.exec(route);
  if (detail) return { kind: "tournament", id: decodeURIComponent(detail[1]) };
  if (/^#\/battles\/new/.test(route)) return { kind: "battle-new" }; // R9 (antes del match general de #/battles)
  // UX-D · detalle de batalla: SÓLO un UUID (`#/battles/<basura>` sigue siendo 404).
  const battle = /^#\/battles\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?]|$)/i.exec(route);
  if (battle) return { kind: "battle", id: battle[1] };
  // FC-D (D8): anclado — `#/battles/<basura>` es 404, no la lista.
  const battles = /^#\/battles\/?(?:\?(.*))?$/.exec(route);
  if (battles) {
    const bot = new URLSearchParams(battles[1] ?? "").get("bot");
    return { kind: "battles", botFilter: bot ? bot : undefined };
  }
  return null;
}

/**
 * FC-D (D8) · TABLA de rutas estáticas del panel, en orden de prioridad (la más
 * específica primero). Cada patrón se ancla al segmento completo: `#/teamsX` ya
 * no cae en Equipos ni un hash desconocido en «Mis bots» (antes no había 404).
 *
 * CÓMO REGISTRAR UNA RUTA NUEVA (A/C la piden en COORD.md; la registra D o REVIEW):
 *  1. añadir el nombre a `StaticPanelRoute` y una entrada aquí con su patrón;
 *  2. añadir el caso en `renderStaticPanel` (App) con el componente;
 *  3. si debe verse en la barra, un `<a>` en la `<nav>`;
 *  4. test en apps/web/tests/fc-d-navigation.test.tsx (ruta → componente).
 * Las rutas con parámetros siguen en `matchPanelRoute` / `matchPublicRoute`.
 */
export type StaticPanelRoute =
  | "home"
  | "bots"
  | "teams"
  | "tournaments"
  | "replays"
  | "mapEditor"
  | "maps"
  | "system"
  | "audit"
  | "roles"
  | "streaming"
  | "settings"
  | "queue"
  | "adminReplays"
  | "backups"
  | "status"
  | "moderation"
  | "eligibility"
  | "checks"
  | "content"
  | "maintenance"
  // v1x:A · temporadas
  | "seasons"
  | "championships"
  // v1x:B · reglamento
  | "ruleTemplates"
  // v1x:C · Elo
  | "ratings"
  | "ratingProfiles"
  // v1x:D · alineaciones
  | "lineups"
  // v1x:E · mapas y despliegue
  | "formations"
  // v1x:F · memoria
  | "memory"
  // v2x:H · catálogo de ensayo
  | "trial"
  | "account"
  | "recoveryKit"
  | "admin";

export const STATIC_PANEL_ROUTES: ReadonlyArray<{ name: StaticPanelRoute; pattern: RegExp }> = [
  // UX-A · la raíz es «Inicio» (checklist de primeros pasos), ya no «Mis bots».
  { name: "home", pattern: /^(?:#?\/?|#\/inicio\/?)$/ },
  { name: "bots", pattern: /^#\/bots(?:[/?].*)?$/ },
  { name: "teams", pattern: /^#\/teams(?:[/?].*)?$/ },
  { name: "tournaments", pattern: /^#\/tournaments(?:\?.*)?$/ },
  { name: "replays", pattern: /^#\/replays\/?(?:\?.*)?$/ },
  { name: "mapEditor", pattern: /^#\/maps\/editor(?:[/?].*)?$/ },
  { name: "maps", pattern: /^#\/maps\/?(?:\?.*)?$/ },
  { name: "system", pattern: /^#\/system(?:[/?].*)?$/ },
  { name: "audit", pattern: /^#\/audit(?:[/?].*)?$/ },
  { name: "roles", pattern: /^#\/roles(?:[/?].*)?$/ },
  // EQ5b · Administración → Streaming (`?battle=<id>` / `?tournament=<id>` preselecciona).
  { name: "streaming", pattern: /^#\/streaming(?:[/?].*)?$/ },
  // ADM-1 · Administración → Ajustes del sistema.
  { name: "settings", pattern: /^#\/settings(?:[/?].*)?$/ },
  // ADM-4 · Administración → Batallas y cola.
  { name: "queue", pattern: /^#\/queue(?:[/?].*)?$/ },
  // V1 REPLAYS PR-8 / ADM-5 · Administración → Replays y almacenamiento.
  { name: "adminReplays", pattern: /^#\/admin-replays(?:[/?].*)?$/ },
  // ADM-6 · Administración → Backups (copias, ensayo, restauración viva y modo mantenimiento).
  { name: "backups", pattern: /^#\/backups(?:[/?].*)?$/ },
  // ADM-8 · Administración → Estado y avisos (servicios, versión, cola, almacenamiento, backup y avisos).
  { name: "status", pattern: /^#\/status\/?(?:\?.*)?$/ },
  // V1 MOD-WEB · Administración → Moderación de bots y Catálogo y mapas.
  { name: "moderation", pattern: /^#\/moderation(?:[/?].*)?$/ },
  // W-03 · Administración → Versiones no elegibles.
  { name: "eligibility", pattern: /^#\/eligibility\/?(?:\?.*)?$/ },
  // W-17 · Administración → Versiones y comprobaciones.
  { name: "checks", pattern: /^#\/checks\/?(?:\?.*)?$/ },
  { name: "content", pattern: /^#\/content(?:[/?].*)?$/ },
  // ADM-7 · Administración → Mantenimiento (modo mantenimiento con caducidad y reset previo a V1).
  { name: "maintenance", pattern: /^#\/maintenance(?:[/?].*)?$/ },
  // v1x:A · temporadas
  { name: "seasons", pattern: /^#\/seasons\/?(?:\?.*)?$/ },
  { name: "championships", pattern: /^#\/championships\/?(?:\?.*)?$/ },
  // v1x:B · reglamento
  { name: "ruleTemplates", pattern: /^#\/rule-templates\/?(?:\?.*)?$/ },
  // v1x:C · Elo
  { name: "ratings", pattern: /^#\/ratings\/?(?:\?.*)?$/ },
  { name: "ratingProfiles", pattern: /^#\/rating-profiles\/?(?:\?.*)?$/ },
  // v1x:D · alineaciones
  { name: "lineups", pattern: /^#\/lineups\/?(?:\?.*)?$/ },
  // v1x:E · mapas y despliegue
  { name: "formations", pattern: /^#\/formations(?:[/?].*)?$/ },
  // v1x:F · memoria
  { name: "memory", pattern: /^#\/memory(?:[/?].*)?$/ },
  // v2x:H · catálogo de ensayo
  { name: "trial", pattern: /^#\/trial(?:\/[0-9a-f-]+)?\/?$/ },
  // V1-B · Mi cuenta (cambio de contraseña).
  { name: "account", pattern: /^#\/account\/?(?:\?.*)?$/ },
  // V1 ADM-SETUP · Administración → Kit de recuperación (estado y regeneración con reautenticación).
  { name: "recoveryKit", pattern: /^#\/recovery-kit\/?(?:\?.*)?$/ },
  { name: "admin", pattern: /^#\/admin(?:[/?].*)?$/ },
];

/** Ruta estática del panel o `null` (⇒ página 404). */
export function matchStaticPanelRoute(route: string): StaticPanelRoute | null {
  for (const r of STATIC_PANEL_ROUTES) if (r.pattern.test(route)) return r.name;
  return null;
}

/** Ruta actual, con el token de los enlaces de invitación o de activación ya fuera de la barra y del historial. */
function currentRoute(): string {
  return captureInvitationFromLocation() ?? captureActivationFromLocation() ?? (window.location.hash || "#/");
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [booting, setBooting] = useState(true);
  const [notice, setNotice] = useState("");
  /** FC-D (TD-022) · API caída al arrancar: NO es «sin sesión» (antes mandaba al login). */
  const [bootError, setBootError] = useState<unknown>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  // V1 · INVITACIÓN · un enlace `#/tournaments/<id>/invitation/<token>` se captura ANTES de pintar:
  // el token pasa a sessionStorage y la ruta queda en la ficha (`#/tournaments/<id>`).
  const [route, setRoute] = useState(currentRoute);

  useEffect(() => {
    const onHash = () => setRoute(currentRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // UX-MOBILE · las tablas «stack-table» llevan en cada celda la etiqueta de su
  // columna (data-label) para que el CSS móvil las pinte como tarjetas.
  useEffect(() => observeStackTables(document.body), []);

  // R3.7 · Interceptor único de 401 (api.ts): si el refresh falla, se limpia la
  // sesión y se vuelve al login con un mensaje anunciado (role="alert").
  useEffect(() => {
    onSessionExpired((reason) => {
      setMe(null);
      setNotice(reason);
    });
    return () => onSessionExpired(null);
  }, []);

  // R3.7 · F5 mantiene la sesión: refresh desde la cookie httpOnly al arrancar.
  useEffect(() => {
    let alive = true;
    setBooting(true);
    setBootError(null);
    bootstrapSession()
      .then((who) => {
        if (alive && who) {
          setDraftOwner(who.id);
          setMe(who);
        }
      })
      .catch((e: unknown) => {
        if (alive) setBootError(e);
      })
      .finally(() => {
        if (alive) setBooting(false);
      });
    return () => {
      alive = false;
    };
  }, [bootAttempt]);

  // R3.7 (ERR-VIS-10) · El catálogo es un RECURSO: si su carga falla, la página
  // de bots lo dice y ofrece reintentar (antes se quedaba en "Cargando…" eterno).
  const [catalogRes, reloadCatalog] = useResource<{ version: string; modules: ModuleDefinition[] }>(async () => {
    if (!me) return { version: "mvp@1", modules: [] };
    // V1 MOD-WEB · el editor usa la ÚLTIMA versión NO retirada (una retirada no admite loadouts nuevos: 409).
    const all = await api<{ catalogVersion: string; retired?: boolean }[]>("GET", "/catalog/versions");
    const active = all.filter((c) => !c.retired);
    const versions = active.length > 0 ? active : all;
    if (versions.length === 0) return { version: "mvp@1", modules: [] };
    const v = versions[versions.length - 1].catalogVersion;
    return { version: v, modules: await api<ModuleDefinition[]>("GET", `/catalog/${encodeURIComponent(v)}/modules`) };
  }, [me?.id]);

  // W-19 · presupuesto y categorías vigentes, para que el editor diga lo mismo que dirá la API.
  const onBots = !!me && matchStaticPanelRoute(route) === "bots";
  const [rulesRes] = useResource<typeof DEFAULT_RULES>(async () => {
    if (!onBots) return DEFAULT_RULES;
    const r = await api<{ items?: ({ id: string } & typeof DEFAULT_RULES)[] }>("GET", "/rulesets");
    return r?.items?.find((x) => x.id === LOADOUT_RULESET_ID) ?? DEFAULT_RULES;
  }, [onBots]);
  const rules = rulesRes.status === "ready" ? rulesRes.data : DEFAULT_RULES;

  // E11/T11.1: la vista /broadcast (composición 1080p para captura, cap. 21) es
  // pública, sin panel ni login, y se autoconfigura por query (?battle|?tournament).
  const broadcast = matchBroadcastRoute(window.location.pathname, window.location.search, route);
  // W-23 · sin sesión, «Replays» sólo existe si los replays públicos están activados.
  const [publicReplays, setPublicReplays] = usePublicReplaysEnabled(!broadcast && !me && !booting && !bootError);
  if (broadcast) return <BroadcastPage config={broadcast} />;

  function doLogout() {
    clearAllInvitations(); // V1 · INVITACIÓN · un enlace no sobrevive a la sesión en esta pestaña
    void logout().then(() => {
      setNotice("Sesión cerrada.");
      setMe(null);
    });
  }

  /** UX-A (C-G10) · Toda pantalla va dentro de la MISMA carcasa: barra + <main>. */
  const shell = (content: ReactNode, label = "esta pantalla") => (
    <ErrorBoundary label="el panel">
      <ShellNav
        me={me && getToken() ? me : null}
        route={route}
        booting={booting}
        publicReplays={publicReplays === true}
        onLogout={doLogout}
      />
      <MaintenanceBanner />
      {me && getToken() && <TeamInvitationsNotice key={me.id} />}
      <main>
        <ErrorBoundary label={label}>{content}</ErrorBoundary>
      </main>
    </ErrorBoundary>
  );

  // E8: el visor y el reproductor son rutas PÚBLICAS (no pasan por el login del
  // panel). PRC (TD-004): el replay en sí sólo se sirve si la API lo autoriza
  // (participante/equipo/staff, o público por S9_PUBLIC_REPLAYS_ENABLED).
  const publicView = matchPublicRoute(route);
  if (publicView) {
    return shell(
      publicView.kind === "viewer" ? (
        <ViewerPage battleId={publicView.battleId} />
      ) : publicView.kind === "live" ? (
        <LivePage loggedIn={!!me && !!getToken()} />
      ) : publicView.kind === "ranking" ? (
        <RankingPage />
      ) : publicView.kind === "help" ? (
        <HelpPage loggedIn={!!me && !!getToken()} />
      ) : publicView.kind === "reset" ? (
        <ResetPasswordPage />
      ) : publicView.kind === "activate" ? (
        <ActivateAccountPage session={me && getToken() ? { displayName: me.displayName, onLogout: doLogout } : null} />
      ) : publicView.kind === "setup" ? (
        <SetupPage
          onLogin={(who) => {
            setNotice("");
            setDraftOwner(who.id);
            setMe(who);
          }}
        />
      ) : publicView.kind === "recoverKit" ? (
        <RecoveryKitRedeemPage />
      ) : booting ? (
        // PRC (TD-004): el replay se pide CON la sesión (si la hay). Se espera al
        // refresh desde la cookie para no pedirlo anónimo y recibir un 404.
        <p role="status" aria-live="polite" data-testid="replay-status" data-state="loading">
          Recuperando sesión…
        </p>
      ) : (
        <ReplayPage key={me?.id ?? "anon"} battleId={publicView.battleId} initialTick={publicView.t} />
      ),
      "el visor",
    );
  }

  if (booting) {
    return (
      <main>
        <h1>S9 AI Arena</h1>
        <p role="status" aria-live="polite">
          Recuperando sesión…
        </p>
      </main>
    );
  }

  if (bootError && !me) {
    const d = describeApiError(bootError);
    return (
      <main>
        <h1>S9 AI Arena</h1>
        <div className="card" role="alert" data-testid="boot-error" data-error-kind={d.kind}>
          <h2>No se puede contactar con la plataforma</h2>
          <p className="error">
            {d.title}: {d.detail}
          </p>
          <p>Tu sesión no se ha cerrado; vuelve a intentarlo cuando el servicio responda.</p>
          <button type="button" onClick={() => setBootAttempt((n) => n + 1)}>
            Reintentar
          </button>{" "}
          <button type="button" className="link" onClick={() => setBootError(null)}>
            Ir al inicio de sesión
          </button>
        </div>
      </main>
    );
  }

  const panelRoute = matchPanelRoute(route);
  const staticRoute = matchStaticPanelRoute(route);

  if (!me || !getToken()) {
    // UX-A · Sin sesión, una dirección que no es de NINGUNA pantalla es un 404
    // (con la barra para volver), no el formulario de acceso.
    if (!panelRoute && !staticRoute) return shell(<NotFoundPage route={route} loggedIn={false} />);
    const onLogin = (who: Me) => {
      setNotice("");
      // UX-F (DEF-R2) · borradores de OTRA cuenta: fuera, antes de pintar el panel.
      setDraftOwner(who.id);
      setMe(who);
    };
    // V1 · TI-01 (D-OP-43) · el listado y la ficha de torneos son PÚBLICOS, en sólo lectura, para
    // todo torneo (abierto o por invitación). Debajo, el acceso: tras entrar o registrarse la MISMA
    // ruta pinta el panel (y, con un enlace de invitación, el formulario de inscripción).
    const publicTournamentId = panelRoute?.kind === "tournament" ? panelRoute.id : null;
    if (publicTournamentId || staticRoute === "tournaments") {
      return shell(
        <>
          {publicTournamentId ? (
            <TournamentDetailPage key={publicTournamentId} id={publicTournamentId} me={null} />
          ) : (
            <TournamentsPage me={null} />
          )}
          <section aria-label="acceso" data-testid="public-tournament-access">
            {publicTournamentId && pendingInvitation(publicTournamentId) ? (
              <p className="warn" role="status" data-testid="invitation-login-notice">
                Tienes una invitación para inscribirte en este torneo: inicia sesión o regístrate para inscribirte y
                volverás al formulario de inscripción.
              </p>
            ) : (
              <p className="muted" data-testid="public-tournament-login-hint">
                Para inscribir tus bots o crear torneos, inicia sesión o crea una cuenta.
              </p>
            )}
            <LoginPage notice={notice} onLogin={onLogin} />
          </section>
        </>,
        "los torneos",
      );
    }
    if (staticRoute === "championships") return shell(<ChampionshipsPage me={null} />, "los campeonatos"); // v1x:A
    if (staticRoute === "replays" && publicReplays !== false) {
      return shell(
        <>
          <PublicReplaysPage onEnabled={setPublicReplays} />
          <section aria-label="acceso">
            <p className="muted">Para ver también los replays de tus bots, inicia sesión.</p>
            <LoginPage notice={notice} onLogin={onLogin} />
          </section>
        </>,
        "los replays",
      );
    }
    return shell(
      <>
        <h1>S9 AI Arena</h1>
        {staticRoute !== "home" && !notice && (
          <p className="warn" role="status" data-testid="login-required">
            Esa pantalla es del panel: inicia sesión o crea una cuenta para verla.
          </p>
        )}
        {/* G-01 · la portada explica qué es S9 y cómo empezar, junto al acceso. */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "1rem", alignItems: "flex-start" }}>
          <div style={{ flex: "1 1 320px" }}>
            <AccessHelp />
            <LoginPage notice={notice} onLogin={onLogin} />
          </div>
          <div style={{ flex: "2 1 420px" }}>
            <LandingIntro />
          </div>
        </div>
      </>,
      "el acceso",
    );
  }

  const admin = (page: ReactNode) => (
    <>
      <AdminSubnav me={me} route={route} />
      {page}
    </>
  );

  function renderStaticPanel(name: StaticPanelRoute | null) {
    switch (name) {
      case "home":
        return <HomePage me={me!} />;
      case "tournaments":
        return <TournamentsPage me={me!} />;
      case "teams":
        return <TeamsPage me={me!} />;
      case "replays": // R7-A (con 's'; distinto de #/replay/<id> público)
        return <ReplaysPage />;
      case "mapEditor": // R10 (antes del match general de #/maps)
        return <MapEditorPage />;
      case "maps":
        return <MapsPage me={me!} />;
      // EQ4 · las cuatro pantallas de Administración comparten subnavegación.
      case "system":
        return admin(<SystemPage me={me!} />);
      case "audit":
        return admin(<AuditPage me={me!} />);
      case "roles":
        return admin(<RolesPage me={me!} />);
      case "streaming":
        return admin(<StreamingPage me={me!} route={route} />);
      case "settings":
        return admin(<SettingsPage me={me!} onTwoFactorChange={() => void api<Me>("GET", "/users/me").then(setMe)} />);
      case "queue":
        return admin(<BattleQueuePage me={me!} />);
      case "adminReplays":
        return admin(<AdminReplaysPage me={me!} />);
      case "backups":
        return admin(<BackupsPage me={me!} />);
      case "status":
        return admin(<StatusPage me={me!} />);
      case "moderation":
        return admin(<ModerationPage me={me!} />);
      case "eligibility":
        return admin(<EligibilityPage />);
      case "checks":
        return admin(<ChecksPage />);
      case "content":
        return admin(<ContentPage me={me!} />);
      case "maintenance":
        return admin(<MaintenancePage me={me!} />);
      // v1x:A · temporadas
      case "seasons":
        return admin(<SeasonsPage me={me!} />);
      case "championships":
        return <ChampionshipsPage me={me} />;
      // v1x:B · reglamento
      case "ruleTemplates":
        return <RuleTemplatesPage />;
      // v1x:C · Elo
      case "ratings":
        return <RatingsPage route={route} />;
      case "ratingProfiles":
        return admin(<RatingProfilesPage />);
      // v1x:D · alineaciones
      case "lineups":
        return <LineupsPage route={route} />;
      // v1x:E · mapas y despliegue
      case "formations":
        return <FormationsPage />;
      // v1x:F · memoria
      case "memory":
        return <MemoryPage me={me!} route={route} />;
      // v2x:H · apagado en Ajustes, la página no existe
      case "trial":
        return me!.trialCatalogAvailable ? (
          <TrialPage me={me!} route={route} />
        ) : (
          <NotFoundPage route={route} loggedIn />
        );
      case "account":
        return (
          <AccountPage
            me={me!}
            onDisplayName={(displayName) => setMe((cur) => (cur ? { ...cur, displayName } : cur))}
          />
        );
      case "recoveryKit":
        return admin(<RecoveryKitAdminPage me={me!} />);
      case "admin":
        return admin(<AdminPage me={me!} />);
      case "bots":
        return (
          <ResourceView resource={catalogRes} label="el catálogo" onRetry={reloadCatalog}>
            {(cat) => (
              <BotsPage
                me={me!}
                catalog={cat.modules}
                catalogVersion={cat.version}
                budgetCredits={rules.budgetCredits}
                forbiddenCategories={rules.forbiddenCategories}
              />
            )}
          </ResourceView>
        );
      default:
        return <NotFoundPage route={route} loggedIn />;
    }
  }

  // V-08/V-13 · la ficha de torneo lleva `key`: al cambiar de torneo no arrastra avisos ni permisos del anterior.
  return shell(
    panelRoute?.kind === "tournamentBracket" ? (
      <BracketPage id={panelRoute.id} />
    ) : panelRoute?.kind === "tournamentMaps" ? (
      <TournamentMapsPage key={panelRoute.id} id={panelRoute.id} me={me} />
    ) : panelRoute?.kind === "tournament" ? (
      <TournamentDetailPage key={panelRoute.id} id={panelRoute.id} me={me} />
    ) : panelRoute?.kind === "battle-new" ? ( // R9
      <BattleNewPage me={me} />
    ) : panelRoute?.kind === "battle" ? (
      <BattleDetailPage key={panelRoute.id} id={panelRoute.id} me={me} />
    ) : panelRoute?.kind === "battles" ? (
      <BattlesPage botFilter={panelRoute.botFilter} />
    ) : (
      renderStaticPanel(staticRoute)
    ),
  );
}

/** ¿El enlace `href` de la barra es la pantalla actual? (aria-current="page"). */
export function isNavActive(href: string, route: string): boolean {
  const r = route || "#/";
  if (href === "#/") return matchStaticPanelRoute(r) === "home";
  if (href === "#/help") return matchPublicRoute(r)?.kind === "help";
  // EQ4 · «Administración» agrupa sus cuatro pantallas: está activa en todas.
  if (href === "#/admin") return isAdminRoute(r);
  return r === href || r.startsWith(`${href}/`) || r.startsWith(`${href}?`);
}

/**
 * UX-A (C-G10) · Barra de navegación ÚNICA. Con sesión: el panel completo y
 * «Salir»; sin sesión: lo público (Inicio, En directo, Ranking, Ayuda) y el
 * acceso. Los enlaces son <a> (navegan) y «Salir» es <button> (acción).
 */
function ShellNav(props: {
  me: Me | null;
  route: string;
  booting: boolean;
  /** W-23 · hay replays públicos que un visitante puede ver. */
  publicReplays: boolean;
  onLogout: () => void;
}) {
  const { me, route } = props;
  // UX-MOBILE · en móvil y tablet (≤1024 px, CSS de index.html) los enlaces se
  // pliegan tras el botón «Menú»; en escritorio el botón no se pinta y la barra
  // es la de siempre (los contenedores usan display:contents).
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  // Cambiar de pantalla cierra el menú.
  useEffect(() => setOpen(false), [route]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      toggleRef.current?.focus();
    };
    const onDown = (e: PointerEvent) => {
      if (navRef.current && !navRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);
  const adminSections = visibleAdminSections(me);
  const link = (href: string, label: string, testId?: string) => (
    <a href={href} data-testid={testId} aria-current={isNavActive(href, route) ? "page" : undefined}>
      {label}
    </a>
  );
  return (
    <nav
      aria-label="principal"
      className="shell-nav"
      data-open={open ? "true" : "false"}
      ref={navRef}
      style={{ flexWrap: "wrap" }}
    >
      <div className="nav-bar">
        {/* La marca no es un segundo enlace a #/: «Inicio» ya lo es (un solo destino, un solo nombre). */}
        <strong>S9 AI Arena</strong>
        <button
          type="button"
          className="nav-toggle"
          data-testid="nav-toggle"
          aria-expanded={open}
          aria-controls="nav-menu"
          ref={toggleRef}
          onClick={() => setOpen((o) => !o)}
        >
          <span aria-hidden="true">{open ? "✕" : "☰"}</span> Menú
        </button>
      </div>
      <div className="nav-menu" id="nav-menu" data-testid="nav-menu">
        {link("#/", "Inicio", "nav-home")}
        {me && (
          <>
            {/* EQ4 · «Bots y equipos»: grupo conceptual con sus dos pantallas. */}
            <span className="nav-group" role="group" aria-labelledby="nav-group-bots" data-testid="nav-group-bots">
              <span className="nav-group-label" id="nav-group-bots">
                Bots y equipos
              </span>
              {link("#/bots", "Mis bots")}
              {link("#/teams", "Equipos")}
              {/* v1x:D */}
              {link("#/lineups", "Alineaciones")}
            </span>
            {link("#/memory", "Memoria")}
            {me.trialCatalogAvailable && link("#/trial", "Ensayo")}
            {link("#/tournaments", "Torneos")}
            {link("#/battles", "Batallas")}
            {link("#/replays", "Replays")}
            {link("#/maps", "Mapas")}
          </>
        )}
        {/* V1 · TI-01 · sin sesión, «Torneos» es el listado público de sólo lectura. */}
        {!me && link("#/tournaments", "Torneos", "nav-tournaments")}
        {!me && props.publicReplays && link("#/replays", "Replays", "nav-public-replays")}
        {/* R11 · #/live y N6 · #/ranking son públicas (sin cuenta). */}
        {link("#/live", "En directo")}
        {link("#/ranking", "Ranking")}
        {link("#/help", "Ayuda", "nav-help")}
        {/* EQ4 · UNA entrada «Administración» (Sistema, Auditoría y Roles van en su
            subnavegación). Sólo si el RBAC del servidor deja usar alguna de sus
            pantallas; la interfaz solo OCULTA, la autorización la hace la API. */}
        {me && adminSections.length > 0 && link(adminSections[0].href, "Administración", "nav-admin")}
        {me ? (
          <>
            <span className="nav-user" data-testid="nav-user" style={{ marginLeft: "auto" }}>
              {me.displayName} ({me.roles.join(", ")})
            </span>
            {link("#/account", "Mi cuenta", "nav-account")}
            <button type="button" data-testid="logout" onClick={props.onLogout}>
              Salir
            </button>
          </>
        ) : (
          !props.booting && (
            <span className="nav-user" style={{ marginLeft: "auto" }}>
              <a href="#/" data-testid="nav-access">
                Entrar o registrarse
              </a>
            </span>
          )
        )}
      </div>
    </nav>
  );
}
