// @vitest-environment jsdom
/**
 * FC-C (TD-011) · TeamsPage: gestión completa desde la web (prueba de componente con
 * la API mockeada; el comportamiento real del servidor está en
 * apps/api/src/routes/fc-c-content.test.ts y en el E2E de navegador).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("../src/api.js", () => ({ api: vi.fn() }));
import { api } from "../src/api.js";
import { TeamsPage } from "../src/pages/TeamsPage.js";
import { TeamInvitationsNotice } from "../src/pages/TeamInvitations.js";

const apiMock = api as unknown as ReturnType<typeof vi.fn>;
const ME = { id: "u1", displayName: "Ana", email: "a@a.es", roles: ["user"], twoFactorEnabled: false } as never;

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

const TEAM = {
  id: "t1",
  name: "Rojos",
  memberCount: 2,
  botCount: 1,
  isCaptain: true,
  isMember: true,
  members: [
    { userId: "u1", displayName: "Ana", role: "captain" },
    { userId: "u2", displayName: "Beto", role: "member" },
  ],
  bots: [{ id: "b1", name: "tanque", mine: true }],
};

const CODE = "ABCD-EFGH-JKMN";
const SENT = { id: "i1", email: "c@x.es", createdAt: "2027-01-01T00:00:00Z", expiresAt: "2027-01-15T00:00:00Z" };
const RECEIVED = { id: "r1", teamId: "t9", teamName: "Verdes", invitedBy: "Carla", expiresAt: SENT.expiresAt };

function mock(extra?: (m: string, p: string, b?: unknown) => unknown) {
  apiMock.mockImplementation((m: string, p: string, b?: unknown) => {
    const r = extra?.(m, p, b);
    if (r !== undefined) return Promise.resolve(r);
    if (m === "GET" && p.endsWith("invitations")) return Promise.resolve({ items: [] });
    if (m === "POST" && p.endsWith("/invitations")) return Promise.resolve({ invitation: SENT, code: CODE });
    if (m === "GET" && p.startsWith("/teams"))
      return Promise.resolve({ items: [TEAM, { id: "t2", name: "Ajeno", memberCount: 3, botCount: 0 }] });
    if (m === "GET" && p.startsWith("/bots")) return Promise.resolve({ items: [{ id: "b9", name: "explorador" }] });
    return Promise.resolve({});
  });
}

describe("TeamsPage FC-C", () => {
  it("un fallo de carga NO se traga: alerta con reintento", async () => {
    apiMock.mockImplementation(() => Promise.reject(new Error("API caída")));
    render(<TeamsPage me={ME} />);
    const alert = await screen.findByTestId("teams-load-error");
    expect(alert.textContent).toContain("API caída");
  });

  it("muestra miembros y bots de mi equipo; los ajenos solo con recuentos", async () => {
    mock();
    render(<TeamsPage me={ME} />);
    await screen.findByText("Beto");
    expect(screen.getByText("tanque")).toBeTruthy();
    expect(screen.getByText(/3 miembros · 0 bots/)).toBeTruthy();
  });

  it("invitar por email, quitar miembro, añadir y quitar bot, renombrar y borrar llaman a la API", async () => {
    mock();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<TeamsPage me={ME} />);
    await screen.findByText("Beto");
    fireEvent.change(screen.getByLabelText("invitar-Rojos"), { target: { value: "c@x.es" } });
    fireEvent.click(screen.getByRole("button", { name: "Invitar" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("POST", "/teams/t1/invitations", { email: "c@x.es" }));
    fireEvent.click(screen.getByRole("button", { name: "quitar-miembro-Beto" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("DELETE", "/teams/t1/members/u2"));
    fireEvent.change(screen.getByLabelText("añadir-bot-Rojos"), { target: { value: "b9" } });
    fireEvent.click(screen.getByRole("button", { name: "Añadir bot" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("POST", "/teams/t1/bots", { botId: "b9" }));
    fireEvent.click(screen.getByRole("button", { name: "quitar-bot-tanque" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("DELETE", "/teams/t1/bots/b1"));
    fireEvent.change(screen.getByLabelText("renombrar-Rojos"), { target: { value: "Rojos 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Renombrar" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("PATCH", "/teams/t1", { name: "Rojos 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Borrar equipo" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("DELETE", "/teams/t1"));
  });

  it("un 403 del servidor se anuncia", async () => {
    apiMock.mockImplementation((m: string, p: string) => {
      if (m === "PATCH") return Promise.reject(new Error("Solo el capitán del equipo puede hacer esto"));
      if (p.startsWith("/teams")) return Promise.resolve({ items: [TEAM] });
      return Promise.resolve({ items: [] });
    });
    render(<TeamsPage me={ME} />);
    await screen.findByText("Beto");
    fireEvent.click(screen.getByRole("button", { name: "Renombrar" }));
    expect((await screen.findByTestId("teams-error")).textContent).toMatch(/capitán/);
  });
});

describe("UX-C · C1 conceptos de equipo", () => {
  it("explica que un equipo agrupa bots y que la batalla usa versiones en bandos, no equipos", async () => {
    mock();
    render(<TeamsPage me={ME} />);
    await screen.findByText("Rojos");
    const c = screen.getByTestId("teams-concepts").textContent ?? "";
    expect(c).toMatch(/agrupa personas y bots/);
    expect(c).toMatch(/versiones publicadas de bots/);
    expect(c).toMatch(/bando/);
    expect(c).toMatch(/mismo equipo pueden enfrentarse/);
  });

  it("sin equipos propios dice qué hacer, no deja la página vacía", async () => {
    mock((m, p) => (m === "GET" && p.startsWith("/teams") ? { items: [] } : undefined));
    render(<TeamsPage me={ME} />);
    expect((await screen.findByTestId("teams-empty")).textContent).toMatch(/Crea uno/);
  });
});

describe("TD-041 · invitaciones en la web", () => {
  const page = (over: object) => (m: string, p: string) =>
    m === "GET" && p.startsWith("/teams?") ? { items: [{ ...TEAM, ...over }] } : undefined;
  const ADMIN = { ...(ME as object), roles: ["user", "admin"] } as never;

  it("TD041_WEB_CODE el código se enseña una vez, con el aviso de entregarlo, y se puede cancelar la pendiente", async () => {
    let list: unknown[] = [];
    mock((m, p) => {
      if (m === "POST" && p === "/teams/t1/invitations") list = [SENT];
      if (m === "DELETE" && p === "/teams/t1/invitations/i1") list = [];
      return m === "GET" && p === "/teams/t1/invitations" ? { items: list } : undefined;
    });
    render(<TeamsPage me={ME} />);
    await screen.findByText("Beto");
    expect(screen.getByTestId("team-invite").textContent).toMatch(/no se dice si el correo tiene cuenta/);
    fireEvent.change(screen.getByLabelText("invitar-Rojos"), { target: { value: "c@x.es" } });
    fireEvent.click(screen.getByRole("button", { name: "Invitar" }));
    expect((await screen.findByTestId("invitation-code")).textContent).toBe(CODE);
    expect(screen.getByTestId("invitation-code-card").textContent).toMatch(/Sólo se muestra esta vez/);
    fireEvent.click(await screen.findByRole("button", { name: "cancelar-invitación-c@x.es" }));
    await waitFor(() => expect(screen.queryByTestId("sent-invitations")).toBeNull());
    expect(screen.queryByTestId("invitation-code")).toBeNull();
  });

  it("TD041_WEB_INBOX aceptar manda el código y rechazar no lo pide; un código malo se explica", async () => {
    let wrong = true;
    mock((m, p) => {
      if (m === "GET" && p === "/users/me/team-invitations") return { items: [RECEIVED] };
      if (m === "POST" && p.endsWith("/accept") && wrong)
        return Promise.reject(
          Object.assign(new Error("no"), { status: 403, body: { error: "invitation_code_invalid" } }),
        );
      return undefined;
    });
    render(<TeamsPage me={ME} />);
    const card = await screen.findByTestId("received-invitation-Verdes");
    expect(card.textContent).toMatch(/te invita Carla/);
    fireEvent.change(screen.getByLabelText("código para Verdes"), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: "aceptar Verdes" }));
    expect((await screen.findByTestId("received-invitations-error")).textContent).toMatch(/Pídeselo a quien/);
    expect(apiMock).toHaveBeenCalledWith("POST", "/users/me/team-invitations/r1/accept", { code: CODE });
    wrong = false;
    fireEvent.click(screen.getByRole("button", { name: "aceptar Verdes" }));
    await waitFor(() =>
      expect(screen.getByTestId("received-invitations-status").textContent).toMatch(/Ya eres miembro de «Verdes»/),
    );
    fireEvent.click(screen.getByRole("button", { name: "rechazar Verdes" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("POST", "/users/me/team-invitations/r1/decline"));
  });

  it("TD041_WEB_NOTICE avisa en cualquier pantalla, se va al responder y calla si falla la lectura", async () => {
    let items: unknown[] = [RECEIVED];
    apiMock.mockImplementation(() => Promise.resolve({ items }));
    render(<TeamInvitationsNotice />);
    const notice = await screen.findByTestId("team-invitations-notice");
    expect(notice.querySelector("a")?.getAttribute("href")).toBe("#/teams");
    items = [];
    fireEvent(window, new Event("s9:team-invitations-changed"));
    await waitFor(() => expect(screen.queryByTestId("team-invitations-notice")).toBeNull());
    apiMock.mockImplementation(() => Promise.reject(new Error("caída")));
    fireEvent(window, new Event("s9:team-invitations-changed"));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("team-invitations-notice")).toBeNull();
  });

  it("TD041_WEB_LEAVE un miembro puede abandonar, avisado de lo que pasa; el capitán ve cómo hacerlo", async () => {
    mock(page({ isCaptain: false }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<TeamsPage me={ME} />);
    fireEvent.click(await screen.findByRole("button", { name: "Abandonar equipo" }));
    expect(confirm.mock.calls[0][0]).toMatch(/se retira la inscripción del equipo entero/);
    expect(apiMock).not.toHaveBeenCalledWith("POST", "/teams/t1/leave");
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Abandonar equipo" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("POST", "/teams/t1/leave"));
    expect(screen.queryByTestId("team-invite")).toBeNull();
    cleanup();
    mock();
    render(<TeamsPage me={ME} />);
    await screen.findByText(/nombra antes a otro capitán/);
    expect(screen.queryByRole("button", { name: "Abandonar equipo" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "hacer-capitán-Beto" }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith("PUT", "/teams/t1/captain", { userId: "u2" }));
  });

  it("TD041_WEB_PAGES recorre todas las páginas: el equipo propio puede estar en la segunda", async () => {
    mock((m, p) => {
      if (m !== "GET" || !p.startsWith("/teams?")) return undefined;
      if (p.includes("cursor=a%2Bb")) return { items: [TEAM] };
      return { items: [{ id: "t2", name: "Ajeno", memberCount: 3, botCount: 0 }], nextCursor: "a+b" };
    });
    render(<TeamsPage me={ME} />);
    await screen.findByText("Beto");
    expect(screen.getByText("Ajeno")).toBeTruthy();
  });

  it("TD041_WEB_ADMIN un administrador gestiona un equipo ajeno; quien no lo es no ve el botón", async () => {
    const foreign = page({ isCaptain: false, isMember: false });
    mock(foreign);
    render(<TeamsPage me={ADMIN} />);
    fireEvent.click(await screen.findByRole("button", { name: "gestionar-Rojos" }));
    await screen.findByTestId("team-invite");
    expect(screen.getByRole("button", { name: "quitar-miembro-Beto" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Borrar equipo" })).toBeTruthy();
    // No es miembro: ni lo abandona ni mete bots suyos.
    expect(screen.queryByRole("button", { name: "Abandonar equipo" })).toBeNull();
    expect(screen.queryByLabelText("añadir-bot-Rojos")).toBeNull();
    cleanup();
    mock(foreign);
    render(<TeamsPage me={ME} />);
    await screen.findByText("Rojos");
    expect(screen.queryByRole("button", { name: "gestionar-Rojos" })).toBeNull();
  });
});
