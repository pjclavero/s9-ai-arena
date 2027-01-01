// @vitest-environment jsdom
/** v1x:B · Pantallas de reglas de puntos: modo básico, modo avanzado, elección en un torneo y tabla explicada. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", () => ({ api: vi.fn(), getToken: vi.fn(() => "tok") }));

import { api } from "../src/api.js";
import { ApiRequestError } from "../src/errors.js";
import { RuleTemplatesPage } from "../src/pages/competition/RuleTemplatesPage.js";
import { TournamentRulesPanel } from "../src/pages/competition/TournamentRulesPanel.js";
import { SEEDED_TEMPLATES } from "../../../apps/api/src/db/migration-040.js";
import { V1_RULES } from "../../../packages/competition/templates.js";
import { previewTemplate } from "../../../packages/competition/preview.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
type Handler = (body: any) => unknown;
let handlers: Record<string, Handler>;
const calls = (key: string) =>
  apiMock.mock.calls.filter(([m, p]: string[]) => `${m} ${p}` === key).map((c: unknown[]) => c[2] as any);

const platform = SEEDED_TEMPLATES.map((t, i) => ({
  ...t,
  templateId: `p${i}`,
  version: 1,
  scope: "platform",
  mine: false,
  ownerName: null,
  editable: false,
  archived: false,
  formats: [],
  updatedAt: "2027-01-01T00:00:00Z",
}));
const mine = { ...platform[0]!, templateId: "m1", name: "Mi liga", scope: "organizer", mine: true, editable: true };
const rows = (kind: any, scoring: any) =>
  previewTemplate(kind, scoring).rows.map(({ participant, ...r }) => ({
    ...r,
    participantId: null,
    name: (participant as { botId: string }).botId,
  }));

beforeEach(() => {
  handlers = {
    "GET /rule-templates": () => ({ items: [...platform, mine] }),
    "POST /rule-templates/preview": (b) => ({ kind: b.kind, rows: rows(b.kind, b.scoring) }),
  };
  apiMock.mockReset();
  apiMock.mockImplementation(async (method: string, path: string, body: unknown) => {
    const handler = handlers[`${method} ${path}`];
    if (!handler) throw new Error(`petición inesperada: ${method} ${path}`);
    return handler(body);
  });
});
afterEach(cleanup);

const card = async (name: RegExp) =>
  (await screen.findByRole("heading", { level: 3, name })).closest<HTMLElement>("[data-testid=rule-template]")!;

describe("plantillas", () => {
  it("modo básico: las seis de la plataforma, sin botones de edición", async () => {
    render(<RuleTemplatesPage />);
    await card(/Liga clásica/);
    expect(screen.getAllByTestId("rule-template")).toHaveLength(6);
    expect(screen.queryByRole("button", { name: "Editar" })).toBeNull();
    expect(screen.queryByText(/Mi liga/)).toBeNull();
  });

  it("el ejemplo del campeonato enseña el doble de la final y lo descartado", async () => {
    render(<RuleTemplatesPage />);
    const champ = await card(/Campeonato por posiciones/);
    fireEvent.click(within(champ).getByRole("button", { name: "Ver un ejemplo" }));
    const first = (await within(champ).findAllByTestId("points-row"))[0]!;
    fireEvent.click(within(first).getByRole("button", { name: /Ver la cuenta/ }));
    const detail = within(champ).getByTestId("points-detail");
    expect(detail.textContent).toMatch(/Final · puesto \d · ×2: \d+ → \d+/);
    expect(within(detail).getAllByText(/descartado, no suma/)).toHaveLength(2);
  });

  it("modo avanzado: guardar manda la versión que se editaba y explica los problemas con el nombre del campo", async () => {
    handlers["POST /rule-templates/m1/versions"] = () => {
      throw new ApiRequestError(400, {
        error: "template_invalid",
        message: "Estas reglas se salen de lo que permite la administración",
        details: [{ field: "perMatch.win", message: "La administración lo limita: entre 1 y 5" }],
      } as never);
    };
    render(<RuleTemplatesPage />);
    await card(/Liga clásica/);
    fireEvent.click(screen.getByRole("checkbox", { name: /Modo avanzado/ }));
    const own = await card(/Mi liga/);
    fireEvent.click(within(own).getByRole("button", { name: "Editar" }));
    fireEvent.change(within(own).getByLabelText("Victoria"), { target: { value: "50" } });
    fireEvent.click(within(own).getByRole("button", { name: "Guardar como versión 2" }));
    const alert = await within(own).findByTestId("rules-error");
    expect(alert.textContent).toContain("Victoria: La administración lo limita");
    expect(alert.textContent).not.toContain("perMatch");
    const [body] = calls("POST /rule-templates/m1/versions");
    expect(body).toMatchObject({ expectedVersion: 1, scoring: { perMatch: { win: 50 } } });
    expect(body).not.toHaveProperty("organizerLimits"); // los límites sólo los toca la administración
  });

  it("lo que la administración no deja cambiar sale bloqueado", async () => {
    const fixed = { ...mine, organizerLimits: { "perMatch.win": { max: 5 }, bonuses: { min: 0.5 } } };
    handlers["GET /rule-templates"] = () => ({ items: [fixed] });
    render(<RuleTemplatesPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Modo avanzado/ }));
    const own = await card(/Mi liga/);
    fireEvent.click(within(own).getByRole("button", { name: "Editar" }));
    expect((within(own).getByLabelText("Victoria") as HTMLInputElement).disabled).toBe(false);
    expect((within(own).getByLabelText("Empate") as HTMLInputElement).disabled).toBe(true);
    expect(within(own).getByRole("group", { name: "Penalizaciones" })).toHaveProperty("disabled", true);
    // Un límite por un solo lado también se explica.
    expect(own.textContent).toContain("Como máximo 5");
    expect(own.textContent).toContain("Como mínimo 0,5");
  });

  it("un fichero que no es JSON se rechaza sin llamar a la API", async () => {
    render(<RuleTemplatesPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Modo avanzado/ }));
    const file = new File(["hola"], "x.json");
    Object.defineProperty(file, "text", { value: async () => "hola" });
    fireEvent.change(screen.getByLabelText("Importar una plantilla"), { target: { files: [file] } });
    expect((await screen.findByTestId("rules-error")).textContent).toContain("no es un JSON válido");
    expect(calls("POST /rule-templates/import")).toEqual([]);
  });
});

describe("reglas de un torneo", () => {
  const open = {
    state: "default",
    version: 0,
    template: null,
    customized: false,
    scoring: V1_RULES,
    availableKinds: ["league"],
    canChange: true,
  };
  const show = (canManage: boolean) => {
    render(<TournamentRulesPanel tournamentId="t1" canManage={canManage} isAdmin={false} />);
    expect(apiMock).not.toHaveBeenCalled(); // no carga nada hasta abrirlo
    fireEvent.click(screen.getByRole("button", { name: /Ver las reglas/ }));
  };

  it("quien organiza elige una plantilla que sirve para el formato y pone la final doble", async () => {
    handlers["GET /tournaments/t1/rules"] = () => open;
    handlers["PUT /tournaments/t1/rules"] = () => ({});
    show(true);
    const select = (await screen.findByLabelText("Plantilla")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Las de siempre", "Liga clásica", "Mi liga"]);
    fireEvent.change(select, { target: { value: "p0" } });
    fireEvent.change(screen.getByLabelText(/Cuánto vale este torneo/), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Usar estas reglas" }));
    await waitFor(() => expect(calls("PUT /tournaments/t1/rules")).toHaveLength(1));
    expect(calls("PUT /tournaments/t1/rules")[0]).toEqual({
      expectedVersion: 0,
      templateId: "p0",
      templateVersion: 1,
      scoring: { ...V1_RULES, multiplier: 2 },
    });
  });

  it("un visitante ve las reglas, no el formulario", async () => {
    handlers["GET /tournaments/t1/rules"] = () => open;
    show(false);
    expect(await screen.findByText(/Las de siempre, sin plantilla/)).toBeTruthy();
    expect(screen.queryByTestId("choose-rules")).toBeNull();
    expect(calls("GET /rule-templates")).toEqual([]);
  });

  it("las de una plantilla privada de otro se ven sin su nombre", async () => {
    const template = { templateId: null, name: null, version: 3, kind: "league" };
    handlers["GET /tournaments/t1/rules"] = () => ({ ...open, state: "chosen", version: 1, template });
    show(false);
    expect(await screen.findByText(/Las de una plantilla propia de quien organiza/)).toBeTruthy();
    expect(screen.queryByText(/null|versión 3/)).toBeNull();
  });

  it("empezado: ya no se elige; se ve la tabla y el criterio que deshizo cada empate", async () => {
    handlers["GET /tournaments/t1/rules"] = () => ({ ...open, state: "frozen", canChange: false, hash: "ab" });
    const table = rows("league", V1_RULES);
    handlers["GET /tournaments/t1/points-table"] = () => ({
      rows: table,
      champion: { name: table[0]!.name },
      championDiffers: true,
      battlesWithoutStats: 1,
    });
    show(true);
    expect(await screen.findAllByTestId("points-row")).toHaveLength(5);
    expect(screen.queryByTestId("choose-rules")).toBeNull();
    expect(screen.getByText(/Faltan las estadísticas de 1 batalla/)).toBeTruthy();
    expect(screen.getByTestId("champion-differs").textContent).toContain("sigue siendo el de entonces");
    expect(screen.getByTestId("points-table").textContent).toMatch(/Enfrentamiento directo|Mejor diferencia/);
  });
});
