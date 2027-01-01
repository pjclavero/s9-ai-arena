/**
 * EQ3 · Ayuda de TORNEOS y RANKING. Verificado contra el código (main a1a6c4e):
 *  - Elo con rating inicial 1000 y K=24 por defecto, configurable por torneo
 *    (apps/tournament-worker/src/ratings.ts: INITIAL_RATING, DEFAULT_K);
 *  - sólo puntúan batallas `official`: las crea el planificador de torneos
 *    (scheduler.ts, official: true); «Nueva batalla» las crea con official: false
 *    (apps/api/src/routes/battles.ts);
 *  - rating por bot, temporada y MODO (ratings.mode): un ranking por modo;
 *  - V-D-E (columna de /standings) sale de seasonTable (tournament-worker
 *    standings.ts, política official_played_not_reverted): ENFRENTAMIENTOS oficiales
 *    disputados (no batallas) de los torneos de la temporada; el bye no suma (no es V, D ni E, ni
 *    partida disputada, ni da Elo: D-OP-24) y un enfrentamiento sin ganador es empate; la posición (#) es la de esa tabla
 *    (3 puntos por victoria, 1 por empate), no el rating. «Descalificación =
 *    derrota» es del Elo (ratings.ts outcomeScore), no de V-D-E (EQ6, #210).
 */
import { MODE_NAME, TOURNAMENT_FORMAT_NAME } from "../../battle-result.js";
import { InfoTip } from "../InfoTip.js";
import { helpHref } from "../tree.js";

/** Texto del estado vacío del ranking (encargo EQ3). Lo usa RankingPage cuando EQ4 lo integre. */
export const RANKING_EMPTY_LINES = [
  "Todavía no hay clasificación oficial para este modo.",
  "La clasificación sólo incluye batallas oficiales de torneo.",
  "Las batallas creadas mediante «Nueva batalla» no modifican el rating.",
  "Inscribirse en un torneo no te hace aparecer: hace falta disputar al menos un enfrentamiento oficial.",
] as const;

/** Valores del rating, copiados de ratings.ts (no importable en el navegador); el test los compara. */
export const RATING_FACTS = { initial: 1000, defaultK: 24 } as const;

/**
 * EQ4 · ⓘ de las columnas del ranking: UNA sola fuente para la Ayuda y para
 * RankingPage (antes cada uno tenía su texto). `testId` permite distinguirlos.
 */
export function RatingTip(props: { testId?: string }) {
  return (
    <InfoTip topic="Rating" testId={props.testId ?? "tip-rating"}>
      Todos los bots empiezan con {RATING_FACTS.initial}. Se calcula por cada batalla oficial: ganar a un rival con más
      rating sube más que ganar a uno con menos, y perder resta lo mismo que gana el rival. Para el rating, una
      descalificación cuenta como derrota.
    </InfoTip>
  );
}

export function VdeTip(props: { testId?: string }) {
  return (
    <InfoTip topic="V-D-E" testId={props.testId ?? "tip-vde"}>
      Victorias - Derrotas - Empates en los enfrentamientos OFICIALES disputados de los torneos de la temporada en este
      modo (un enfrentamiento puede tener varias batallas); un enfrentamiento sin ganador cuenta como empate, y una
      serie que sigue en juego cuenta con lo ya disputado (si va igualada, como empate). No cuentan las prácticas, las
      batallas revertidas ni las detenidas por límite técnico, y un bye (pasar ronda sin rival) no suma en esta
      clasificación: no es victoria, derrota ni empate, no cuenta como partida disputada y no da Elo. Inscribirse no te
      hace aparecer.
    </InfoTip>
  );
}

export function RankingEmptyState() {
  return (
    <div role="status" data-testid="ranking-empty-help">
      {RANKING_EMPTY_LINES.map((l) => (
        <p key={l}>{l}</p>
      ))}
    </div>
  );
}

export function TournamentsHelp() {
  return (
    <div data-testid="help-tournaments">
      <p>
        Un torneo enfrenta a los bots inscritos según un formato. Sus batallas son <strong>oficiales</strong>: son las
        únicas que cambian el rating.
      </p>
      <h4>Formatos</h4>
      <ul data-testid="help-tournament-formats">
        {Object.entries(TOURNAMENT_FORMAT_NAME).map(([id, name]) => (
          <li key={id}>
            {name} <code>{id}</code>
          </li>
        ))}
      </ul>
      <h4>Cómo funciona</h4>
      <ol>
        <li>
          Un organizador (rol «organizer») crea el torneo con su formato y su modo; nace con inscripciones abiertas.
          Puede elegir también los mapas, el presupuesto por bot, las partidas por enfrentamiento y la fecha prevista de
          cierre (informativa: las inscripciones se cierran a mano). El formulario calcula cuántas batallas saldrían:
          hay un máximo por torneo, y al llegar a él no se admiten más inscripciones.
        </li>
        <li>
          El dueño de cada bot lo inscribe con una de sus versiones publicadas o congeladas (Frozen / Inmutable) que
          sean elegibles (con su loadout).
        </li>
        <li>
          Al cerrar las inscripciones, las versiones inscritas quedan <strong>congeladas</strong> (inmutables: mismo
          código y loadout para siempre), se genera el calendario y la plataforma juega las batallas sola. Congelada no
          significa «usada»: la misma versión puede inscribirse después en otros torneos, sin crear una nueva. Si alguna
          inscripción ya no puede competir, el torneo no se cierra hasta que su dueño la cambie o el organizador la
          excluya en la ficha del torneo.
        </li>
        <li>Cada batalla terminada actualiza el rating de sus bots en el ranking de ese modo.</li>
        <li>En un torneo por equipos, la ficha enseña la clasificación por equipos.</li>
      </ol>
      <p>
        Ver <a href={helpHref("torneos", "ranking")}>Ranking</a>.
      </p>
    </div>
  );
}

export function RankingHelp() {
  return (
    <div data-testid="help-ranking">
      <ul data-testid="help-ranking-facts">
        <li>
          El <strong>rating</strong> es un Elo <RatingTip /> con valor inicial <strong>{RATING_FACTS.initial}</strong>{" "}
          (factor K {RATING_FACTS.defaultK} por defecto; un torneo puede fijar el suyo). Para el rating, una
          descalificación cuenta como derrota.
        </li>
        <li>
          <strong>Sólo las batallas oficiales de torneo</strong> afectan al rating. Las batallas creadas con «Nueva
          batalla» son de práctica y no lo cambian, y los torneos amistosos o de prueba, tampoco.
        </li>
        <li>
          <strong>V-D-E</strong> <VdeTip /> significa Victorias - Derrotas - Empates, contados por enfrentamientos (no
          por batallas) y sumados en todos los torneos de la temporada en ese modo. La posición (#) es la de esa suma (3
          puntos por victoria y 1 por empate), no el rating. Un enfrentamiento detenido por límite técnico no cuenta.
        </li>
        <li>
          <strong>Cada modo tiene su ranking independiente</strong> ({Object.values(MODE_NAME).join(", ")}): un bot
          tiene un rating distinto en cada modo, y por temporada. Arriba se elige cuál ver; las cerradas ya no cambian.
        </li>
        <li>
          En batallas por equipos el rating se reparte por parejas de rivales: la suma de lo que se gana y se pierde es
          cero.
        </li>
      </ul>
      <h4>Cuando todavía no hay datos</h4>
      <p>El ranking de un modo sin batallas oficiales dice:</p>
      <blockquote>
        <RankingEmptyState />
      </blockquote>
    </div>
  );
}
