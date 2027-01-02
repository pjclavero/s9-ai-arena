/** v1x:B · Cálculo de puntos: liga clásica, campeonato de ocho con seis computables y final doble, copa y amistoso. */
import { describe, expect, it } from "vitest";
import type { MatchOutcome, ParticipantRef, PointsRow, ScoringRules } from "./contracts.js";
import { V1_SCORING } from "./examples.js";
import { previewCup, previewLeague, previewStages } from "./preview.js";
import {
  scoreChampionship,
  scoreTournament,
  type ChampionshipStage,
  type Competitor,
  type TournamentMatch,
} from "./scoring.js";
import { SEEDED_TEMPLATES } from "../../apps/api/src/db/migration-040.js";
import { V1_RULES, limitProblems, parseLimits, parseScoring } from "./templates.js";

const bot = (id: string): ParticipantRef => ({ kind: "bot", botId: id });
const name = (p: ParticipantRef | null) => (p?.kind === "bot" ? p.botId : null);
const order = (rows: PointsRow[]) => rows.map((r) => `${r.rank}:${name(r.participant)}=${r.total}`);
const field = (ids: string): Competitor[] => [...ids].map((id, i) => ({ ref: bot(id), seed: i + 1 }));
let n = 0;
const play = (
  home: string,
  away: string,
  h: number,
  a: number,
  extra: Partial<TournamentMatch> = {},
): TournamentMatch => ({
  round: 1,
  bracket: "main",
  final: false,
  ...extra,
  outcome: {
    matchId: `m${++n}`,
    tournamentId: "t",
    kind: h === a ? "draw" : "decided",
    home: bot(home),
    away: bot(away),
    winner: h === a ? null : h > a ? "home" : "away",
    scoreHome: h,
    scoreAway: a,
    finishedAt: "2027-01-01T00:00:00Z",
    ...extra.outcome,
  } as MatchOutcome,
});
const factory = (kind: string) => SEEDED_TEMPLATES.find((t) => t.kind === kind)!.scoring;

describe("liga clásica", () => {
  it("cada total es la suma de lo que se enseña, y el círculo se resuelve por diferencia", () => {
    const { rows, champion } = previewLeague(V1_RULES);
    expect(order(rows)).toEqual(["1:Bravo=9", "2:Alfa=9", "3:Cobra=9", "4:Eco=1", "5:Delta=1"]);
    expect(name(champion)).toBe("Bravo");
    // Alfa gana a Bravo, Bravo a Cobra y Cobra a Alfa: los directos no deciden.
    expect(rows.slice(0, 3).map((r) => r.tiebreak)).toEqual([
      { rule: "score_difference", value: 4 },
      { rule: "score_difference", value: 3 },
      { rule: "seed", value: 3 },
    ]);
    expect(rows[3]!.tiebreak!.rule).toBe("score_difference");
    for (const r of rows) {
      expect(r.contributions.reduce((s, c) => s + c.multiplied, 0)).toBe(r.total);
      expect(r.byes).toBe(1);
    }
  });

  it("el descanso vale lo que diga la plantilla, y en V1 nada", () => {
    const withBye = previewLeague({ ...V1_RULES, perMatch: { ...V1_RULES.perMatch, bye: 1 } });
    const v1 = previewLeague(V1_RULES);
    expect(withBye.rows.map((r) => r.total)).toEqual(v1.rows.map((r) => r.total + 1));
    expect(v1.rows[0]!.contributions.find((c) => c.label.endsWith("descanso"))!.raw).toBe(0);
  });

  it("bonificaciones con tope y penalizaciones por descalificación", () => {
    const rules: ScoringRules = {
      ...V1_RULES,
      bonuses: [{ objective: "enemy_kills", points: 0.5, max: 2 }],
      penalties: [{ reason: "disqualification", points: 4 }],
    };
    const row = (who: string) => previewLeague(rules).rows.find((r) => name(r.participant) === who)!;
    expect(row("Alfa")).toMatchObject({ bonusPoints: 2, penaltyPoints: 0, total: 11 }); // 6 bajas ⇒ 3, con tope 2
    expect(row("Delta")).toMatchObject({ bonusPoints: 1, penaltyPoints: 4, total: 1 + 1 - 4 });
    expect(
      row("Delta")
        .contributions.slice(-2)
        .map((c) => [c.ref, c.raw]),
    ).toEqual([
      ["bonus:enemy_kills", 1],
      ["penalty:disqualification", -4],
    ]);
  });

  it("un trabajo repetido no suma dos veces, y dos versiones del mismo enfrentamiento se rechazan", () => {
    const m = play("a", "b", 2, 0);
    const score = (matches: TournamentMatch[]) =>
      scoreTournament({ format: "league", competitors: field("ab"), matches, rules: V1_RULES, finished: true });
    expect(order(score([m, structuredClone(m)]).rows)).toEqual(["1:a=3", "2:b=0"]);
    const other = { ...m, outcome: { ...m.outcome, winner: "away" as const } };
    expect(() => score([m, other])).toThrow(/dos veces/);
  });

  it("sin resultado: cero puntos, sin campeón si nadie jugó", () => {
    const failed = play("a", "b", 0, 0, { outcome: { kind: "no_result" } as MatchOutcome });
    const t = scoreTournament({
      format: "league",
      competitors: field("ab"),
      matches: [failed],
      rules: V1_RULES,
      finished: true,
    });
    expect(t.rows.map((r) => [r.total, r.draws, r.technical])).toEqual([
      [0, 0, 1],
      [0, 0, 1],
    ]);
    expect(t.champion).toBeNull();
  });

  it("el orden de desempate es el de la plantilla", () => {
    // a y b suman 3: a ganó el directo; b tiene mejor diferencia.
    const matches = [play("a", "b", 1, 0), play("c", "a", 5, 0), play("b", "c", 3, 0), play("c", "d", 1, 1)];
    const first = (tiebreakers: ScoringRules["tiebreakers"]) => {
      const t = scoreTournament({
        format: "league",
        competitors: field("abcd"),
        matches,
        rules: { ...V1_RULES, tiebreakers },
        finished: true,
      });
      const row = t.rows.find((r) => r.rank === 2)!;
      return [name(row.participant), row.tiebreak];
    };
    expect(first(["points", "head_to_head", "score_difference", "seed"])).toEqual([
      "a",
      { rule: "head_to_head", value: 1 },
    ]);
    expect(first(["points", "score_difference", "head_to_head", "seed"])).toEqual([
      "b",
      { rule: "score_difference", value: 2 },
    ]);
  });
});

describe("copa", () => {
  it("manda la ronda alcanzada, y quienes caen a la vez comparten puesto", () => {
    const t = previewCup(factory("cup"));
    expect(t.rows.map((r) => `${r.rank}:${name(r.participant)}`)).toEqual([
      "1:Cobra",
      "2:Alfa",
      "3:Delta",
      "3:Bravo",
      "5:Eco",
    ]);
    expect(name(t.champion)).toBe("Cobra");
  });

  const cup = (matches: TournamentMatch[], format: "single_elimination" | "double_elimination", finished = true) => {
    const t = scoreTournament({ format, competitors: field("abcd"), matches, rules: V1_RULES, finished });
    return { champion: name(t.champion), ranks: t.rows.map((r) => `${r.rank}:${name(r.participant)}`) };
  };
  const semis = [play("a", "d", 2, 0, { bracket: "winners" }), play("b", "c", 2, 0, { bracket: "winners" })];

  it("una final sin resultado no tiene campeón: los dos finalistas son segundos", () => {
    const final = play("a", "b", 0, 0, {
      round: 2,
      bracket: "winners",
      final: true,
      outcome: { kind: "no_result" } as MatchOutcome,
    });
    expect(cup([...semis, final], "single_elimination")).toEqual({
      champion: null,
      ranks: ["2:a", "2:b", "3:c", "3:d"],
    });
  });

  it("con la final por jugar no hay campeón", () => {
    expect(cup(semis, "single_elimination", false)).toEqual({ champion: null, ranks: ["1:a", "1:b", "3:c", "3:d"] });
  });

  it("doble eliminación: perder una vez no elimina, y la segunda final que no se juega no es una victoria", () => {
    const rest = [
      play("d", "c", 1, 0, { bracket: "losers" }),
      play("a", "b", 1, 0, { round: 2, bracket: "winners" }),
      play("d", "b", 0, 1, { round: 2, bracket: "losers" }),
      play("a", "b", 2, 1, { round: 5, bracket: "grand_final" }),
      play("a", "b", 1, 0, { round: 6, bracket: "grand_final", final: true, formality: true }),
    ];
    expect(cup([...semis, ...rest], "double_elimination")).toEqual({
      champion: "a",
      ranks: ["1:a", "2:b", "3:d", "4:c"],
    });
    const t = scoreTournament({
      format: "double_elimination",
      competitors: field("abcd"),
      matches: [...semis, ...rest],
      rules: V1_RULES,
      finished: true,
    });
    expect(t.rows[0]!.wins).toBe(3);
  });
});

describe("campeonato de ocho torneos, seis computables y final doble", () => {
  const rules = factory("championship");
  const table = (r: Partial<ScoringRules> = {}) =>
    scoreChampionship({ stages: previewStages(), rules: { ...rules, ...r } });

  it("totales, descartes y final doble", () => {
    const { rows } = table();
    const shown = Object.fromEntries(
      rows.map((r) => [
        name(r.participant),
        r.contributions.map((c) => `${c.multiplied}${c.counted ? "" : "x"}`).join(" "),
      ]),
    );
    expect(shown).toEqual({
      Alfa: "25 18 25 15x 25 15x 18 24",
      Bravo: "18 25 15x 18 18 25 15x 50",
      Cobra: "15 15x 18 25 12x 18 25 30",
      Delta: "12 12 10 10",
      Eco: "10x 12 10x 12 15 12 12 36",
    });
    expect(order(rows)).toEqual(["1:Bravo=154", "2:Alfa=135", "3:Cobra=131", "4:Eco=99", "5:Delta=44"]);
    for (const r of rows) expect(r.contributions.filter((c) => c.counted).length).toBeLessThanOrEqual(6);
  });

  it("el multiplicador se aplica ANTES de elegir los mejores resultados", () => {
    // Siete torneos ganados como tercero (15) y una final de quinto: 10 sin multiplicar, 20 multiplicada.
    const alone = (rank: number): ChampionshipStage["table"] => {
      const t = scoreTournament({
        format: "league",
        competitors: field("ab"),
        matches: [play("a", "b", 1, 0)],
        rules: V1_RULES,
        finished: true,
      });
      return { ...t, rows: t.rows.map((r) => ({ ...r, rank: name(r.participant) === "a" ? rank : 9 })) };
    };
    const stages = Array.from({ length: 8 }, (_, i) => ({
      tournamentId: `t${i}`,
      label: `T${i + 1}`,
      stage: i + 1,
      purpose: "official" as const,
      state: "finished",
      multiplier: i === 7 ? 2 : 1,
      table: alone(i === 7 ? 5 : 3),
    }));
    const a = scoreChampionship({ stages, rules }).rows[0]!;
    // Antes: 5×15 + 20 = 95. Si se eligiera primero, la final (10) se descartaría y saldrían 6×15 = 90.
    expect(a.total).toBe(95);
    expect(a.contributions.at(-1)).toMatchObject({ raw: 10, multiplied: 20, counted: true });
    expect(a.contributions.filter((c) => !c.counted)).toHaveLength(2);
  });

  it("un enfrentamiento no cuenta dos veces: con puntos por puesto no se suman los de cada partida", () => {
    const first = table({ bestResults: null }).rows.find((r) => name(r.participant) === "Alfa")!.contributions[0]!;
    expect(first.raw).toBe(25); // y no 25 + 12 de sus cuatro victorias
    const byMatches = table({ bestResults: null, byPosition: [] }).rows.find((r) => name(r.participant) === "Alfa")!;
    expect(byMatches.contributions[0]!.raw).toBe(12);
  });

  it("el mismo torneo dos veces cuenta una", () => {
    const stages = previewStages();
    const twice = scoreChampionship({ stages: [...stages, ...previewStages()], rules });
    expect(order(twice.rows)).toEqual(order(scoreChampionship({ stages, rules }).rows));
  });

  it("amistosos, pruebas y torneos sin terminar no aportan, y se dice cuáles", () => {
    const stages = previewStages().map((s, i) => ({
      ...s,
      purpose: i === 0 ? ("friendly" as const) : i === 1 ? ("test" as const) : s.purpose,
      state: i === 2 ? "running" : i === 3 ? "cancelled" : s.state,
    }));
    const t = scoreChampionship({ stages, rules });
    expect(t.skipped.map((s) => [s.tournamentId, s.reason])).toEqual([
      ["torneo-1", "not_official"],
      ["torneo-2", "not_official"],
      ["torneo-3", "not_finished"],
      ["torneo-4", "not_finished"],
    ]);
    expect(t.rows.find((r) => name(r.participant) === "Alfa")!.contributions).toHaveLength(4);
  });

  it("participación mínima: quien no llega va detrás aunque tenga más puntos", () => {
    const { rows } = table({ minParticipation: 5, byPosition: [1, 1, 1, 1, 0] });
    const delta = rows.at(-1)!;
    expect([name(delta.participant), delta.classified, delta.participations]).toEqual(["Delta", false, 4]);
    expect(delta.total).toBeGreaterThan(rows.at(-2)!.total - 7);
    expect(rows.slice(0, -1).every((r) => r.classified)).toBe(true);
  });

  it("a igualdad de puntos decide el criterio siguiente de la plantilla y se enseña", () => {
    const tie = (byPosition: number[], stages: number) =>
      scoreChampionship({ stages: previewStages().slice(0, stages), rules: { ...rules, byPosition } })
        .rows.slice(0, 2)
        .map((r) => [name(r.participant), r.total, r.tiebreak]);
    expect(tie([10, 10, 5], 1)).toEqual([
      ["Alfa", 10, { rule: "best_position", value: 1 }],
      ["Bravo", 10, { rule: "best_position", value: 2 }],
    ]);
    // Un primero y un segundo cada uno, mismas victorias y un directo para cada uno: queda la inscripción.
    expect(tie(rules.byPosition, 2)).toEqual([
      ["Alfa", 43, { rule: "seed", value: 1 }],
      ["Bravo", 43, { rule: "seed", value: 2 }],
    ]);
  });
});

describe("plantillas", () => {
  it("las de fábrica son válidas, caben en sus propios límites y la de liga es la de V1", () => {
    expect(V1_RULES).toEqual(V1_SCORING);
    expect(factory("league")).toEqual(V1_SCORING);
    for (const t of SEEDED_TEMPLATES) {
      expect(parseScoring(t.kind, t.scoring).problems).toEqual([]);
      expect(parseLimits(t.organizerLimits).problems).toEqual([]);
    }
  });

  const bad = (kind: Parameters<typeof parseScoring>[0], change: object) =>
    parseScoring(kind, { ...(kind === "championship" ? factory("championship") : V1_RULES), ...change }).problems.map(
      (p) => p.field,
    );
  it.each<[string, Parameters<typeof parseScoring>[0], object, string]>([
    ["perder vale como ganar", "league", { perMatch: { win: 1, draw: 1, loss: 1, bye: 0 } }, "perMatch.win"],
    ["empatar vale más que ganar", "league", { perMatch: { win: 1, draw: 2, loss: 0, bye: 0 } }, "perMatch.draw"],
    ["descansar vale más que ganar", "league", { perMatch: { win: 3, draw: 1, loss: 0, bye: 4 } }, "perMatch.bye"],
    ["puntos que no son exactos", "league", { perMatch: { win: 3.1, draw: 1, loss: 0, bye: 0 } }, "perMatch.win"],
    ["NaN", "league", { perMatch: { win: Number.NaN, draw: 1, loss: 0, bye: 0 } }, "perMatch.win"],
    ["capturas de bandera", "league", { bonuses: [{ objective: "flag_captures", points: 1 }] }, "bonuses.0.objective"],
    ["clave heredada", "league", { bonuses: [{ objective: "toString", points: 1 }] }, "bonuses.0.objective"],
    [
      "tope menor que la unidad",
      "league",
      { bonuses: [{ objective: "enemy_kills", points: 2, max: 1 }] },
      "bonuses.0.max",
    ],
    ["mejores N en una liga", "league", { bestResults: 3 }, "bestResults"],
    ["puntos por puesto en una copa", "cup", { byPosition: [3, 1] }, "byPosition"],
    ["multiplicador en un amistoso", "friendly", { multiplier: 2 }, "multiplier"],
    ["multiplicador en el campeonato", "championship", { multiplier: 2 }, "multiplier"],
    [
      "bonificación en el campeonato",
      "championship",
      { bonuses: [{ objective: "enemy_kills", points: 1 }] },
      "bonuses",
    ],
    ["el quinto puntúa más que el cuarto", "championship", { byPosition: [5, 3, 4] }, "byPosition"],
    ["desempate sin puntos delante", "league", { tiebreakers: ["wins", "points", "seed"] }, "tiebreakers"],
    ["desempate sin final", "league", { tiebreakers: ["points", "wins"] }, "tiebreakers"],
    [
      "menos penalizaciones sin penalizaciones",
      "league",
      { tiebreakers: ["points", "fewer_penalties", "seed"] },
      "tiebreakers",
    ],
    ["campo desconocido", "league", { secreto: 1 }, "secreto"],
  ])("rechaza: %s", (_, kind, change, where) => {
    expect(bad(kind, change)).toContain(where);
  });

  it("límites del organizador: lo no listado es fijo, y «todos» no cabe si hay un máximo", () => {
    const base = factory("championship");
    const limits = { bestResults: { min: 1, max: 8 }, byPosition: { max: 30 } };
    const fields = (s: Partial<ScoringRules>, l: object = limits) =>
      limitProblems({ ...base, ...s }, base, l as never).map((p) => p.field);
    expect(fields({})).toEqual([]);
    expect(fields({ bestResults: 8 })).toEqual([]);
    expect(fields({ bestResults: 9 })).toEqual(["bestResults"]);
    expect(fields({ bestResults: null })).toEqual(["bestResults"]);
    expect(fields({ byPosition: [31, 1] })).toEqual(["byPosition"]);
    expect(fields({ minParticipation: 2 })).toEqual(["minParticipation"]);
    expect(
      fields({ tiebreakers: ["points", "wins", "seed"] }, { tiebreakers: { allowed: ["points", "seed"] } }),
    ).toEqual(["tiebreakers"]);
  });
});
