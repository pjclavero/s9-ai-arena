/** Qué equipo del motor es el local de un juego. ÚNICA regla: de ella dependen el ganador de la serie y la tabla. */
export interface SidedBattle {
  game_index: number;
  /** Sólo con política de mapas; sin ella manda el intercambio de siempre. */
  home_team?: string | null;
}

/** Juego impar: el local es el `A`; par: el `B`. Una política de mapas puede decidir otra cosa y queda en la batalla. */
export const homeTeamOf = (b: SidedBattle): "A" | "B" =>
  b.home_team === "A" || b.home_team === "B" ? b.home_team : b.game_index % 2 === 1 ? "A" : "B";

/** `A` nace en el primer grupo de salidas del mapa (rojo) y `B` en el segundo (azul). */
export const teamOfSide = (side: "red" | "blue"): "A" | "B" => (side === "red" ? "A" : "B");
