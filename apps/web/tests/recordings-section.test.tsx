// @vitest-environment jsdom
/** MB-045, MB-046 · Pestaña Grabaciones, con la API simulada. El recorrido real está en tests/browser. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

vi.mock("../src/api.js", () => ({ api: vi.fn() }));
import { api } from "../src/api.js";
import { RecordingsSection, type Recording, type RecordingPage } from "../src/pages/admin/RecordingsSection.js";

const apiMock = vi.mocked(api);
const item = (n: number, over: Partial<Recording> = {}): Recording => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  fileName: `broadcast-2026-10-0${n}T10-00-00-000Z.mp4`,
  startedAt: `2026-10-0${n}T10:00:00.000Z`,
  sizeBytes: 1024 * 1024,
  status: "complete",
  durationMs: 61_000,
  width: 1280,
  height: 720,
  protected: false,
  session: null,
  target: null,
  tournament: null,
  battles: [],
  ...over,
});
let page: RecordingPage;
const view = (items: Recording[], over: Partial<RecordingPage> = {}): RecordingPage => ({
  items,
  nextCursor: null,
  total: items.length,
  count: items.length,
  totalBytes: 3 * 1024 ** 3,
  protectedCount: 1,
  protectedBytes: 1024,
  streamerReachable: true,
  folderReadable: true,
  disk: { totalBytes: 100 * 1024 ** 3, freeBytes: 40 * 1024 ** 3 },
  ...over,
});
const sent = (method: string) => apiMock.mock.calls.filter((c) => c[0] === method);
const row = (r: Recording) => within(screen.getAllByTestId("rec-row").find((x) => x.dataset.recording === r.fileName)!);
const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;

let answer: unknown;
beforeEach(() => {
  answer = {};
  apiMock.mockReset();
  apiMock.mockImplementation(async (method) => (method === "GET" ? page : answer) as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("[WEB_REC_DATOS] enseña los datos, avisa de que no hay copia y dice «No se sabe» cuando no se sabe", async () => {
  const full = item(1, {
    session: { id: "s", startedAt: "2026-10-01T09:59:00Z", stoppedAt: null },
    tournament: { id: "t1", name: "Copa" },
    battles: [{ id: "b1", label: "Rojo contra Azul" }],
  });
  const bare = item(2, { durationMs: null, width: null, height: null, status: "incomplete" });
  page = view([full, bare]);
  render(<RecordingsSection />);
  await screen.findByTestId("rec-table");
  expect(screen.getByTestId("rec-no-backup").textContent).toContain("no están en las copias de seguridad");
  expect(screen.getByTestId("rec-summary").textContent).toContain("ocupan 3.0 GiB · disponible en disco 40.0 GiB");
  expect(row(full).getByText("0:01:01")).toBeTruthy();
  expect(row(full).getByText("1280×720")).toBeTruthy();
  expect(row(full).getByText("Rojo contra Azul").getAttribute("href")).toBe("#/battles/b1");
  expect(row(full).getByText("Copa").getAttribute("href")).toBe("#/tournaments/t1");
  expect(row(bare).getAllByText("No se sabe")).toHaveLength(3);
  expect(row(bare).getByText("Incompleta")).toBeTruthy();
});

it("[WEB_REC_BLOQUEOS] protegida y en curso no se pueden marcar ni borrar; la que se graba no se abre", async () => {
  const prot = item(1, { protected: true });
  const live = item(2, { status: "recording" });
  const free = item(3);
  page = view([prot, live, free]);
  render(<RecordingsSection />);
  await screen.findByTestId("rec-table");
  for (const r of [prot, live]) {
    expect(disabled(row(r).getByRole("checkbox"))).toBe(true);
    expect(disabled(row(r).getByRole("button", { name: /^Borrar/ }))).toBe(true);
  }
  expect(disabled(row(live).getByRole("button", { name: /^Ver/ }))).toBe(true);
  expect(disabled(row(prot).getByRole("button", { name: /^Ver/ }))).toBe(false);
  fireEvent.click(screen.getByTestId("rec-select-all"));
  expect(screen.getByTestId("rec-delete-selected").textContent).toContain("(1)");
});

it("[WEB_REC_BORRAR] sin confirmar no se pide nada; al confirmar cuenta lo que no se borró", async () => {
  const [a, b] = [item(1), item(2)];
  page = view([a, b]);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<RecordingsSection />);
  await screen.findByTestId("rec-table");
  fireEvent.click(row(a).getByRole("checkbox"));
  fireEvent.click(row(b).getByRole("checkbox"));
  fireEvent.click(screen.getByTestId("rec-delete-selected"));
  expect(confirm.mock.calls[0][0]).toMatch(/2 grabaciones \(2\.0 MiB\).*No se puede deshacer/);
  expect(sent("POST")).toEqual([]);

  confirm.mockReturnValue(true);
  answer = {
    deleted: [{ id: a.id, fileName: a.fileName, sizeBytes: a.sizeBytes }],
    skipped: [{ id: b.id, fileName: b.fileName, reason: "protected" }],
  };
  page = view([b]);
  fireEvent.click(screen.getByTestId("rec-delete-selected"));
  const result = await screen.findByTestId("rec-result");
  expect(sent("POST")[0].slice(1)).toEqual([
    "/admin/streaming/recordings/delete",
    { ids: [a.id, b.id], confirm: true },
  ]);
  expect(result.textContent).toContain("Borradas: 1");
  expect(result.textContent).toContain(`${b.fileName}: está protegida`);
  await waitFor(() => expect(screen.getAllByTestId("rec-row")).toHaveLength(1));
});

it("[WEB_REC_VER] ver y descargar piden permiso primero; en la dirección no va ningún secreto", async () => {
  const a = item(1);
  page = view([a]);
  const clicked: { href: string; download: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push({ href: this.getAttribute("href")!, download: this.download });
  });
  render(<RecordingsSection />);
  await screen.findByTestId("rec-table");
  fireEvent.click(row(a).getByRole("button", { name: /^Ver/ }));
  const video = await screen.findByTestId("rec-video");
  const url = `/api/v1/admin/streaming/recordings/${a.id}/media`;
  expect(video.getAttribute("src")).toBe(url);
  await waitFor(() => expect(disabled(row(a).getByRole("button", { name: /^Descargar/ }))).toBe(false));
  fireEvent.click(row(a).getByRole("button", { name: /^Descargar/ }));
  await waitFor(() => expect(clicked).toEqual([{ href: `${url}?download=1`, download: a.fileName }]));
  expect(sent("POST").map((c) => c[2])).toEqual([{ purpose: "play" }, { purpose: "download" }]);
});

it("[WEB_REC_FILTROS] los filtros y «Cargar más» van al servidor", async () => {
  page = view([item(1)], { nextCursor: "c1", total: 2 });
  render(<RecordingsSection />);
  await screen.findByTestId("rec-table");
  fireEvent.change(screen.getByTestId("rec-q"), { target: { value: " copa " } });
  fireEvent.change(screen.getByTestId("rec-filter-status"), { target: { value: "incomplete" } });
  fireEvent.click(screen.getByTestId("rec-search"));
  await waitFor(() => expect(sent("GET")).toHaveLength(2));
  expect(sent("GET")[1][1]).toBe("/admin/streaming/recordings?limit=20&q=copa&status=incomplete");
  page = view([item(2)], { total: 2 });
  fireEvent.click(await screen.findByTestId("rec-more"));
  await waitFor(() => expect(screen.getAllByTestId("rec-row")).toHaveLength(2));
  expect(sent("GET")[2][1]).toContain("status=incomplete&cursor=c1");
});

it("[WEB_REC_AVISOS] dice cuándo no responde el streamer y cuándo la lista puede estar anticuada", async () => {
  page = view([item(1)], { streamerReachable: false, folderReadable: false, disk: null });
  render(<RecordingsSection />);
  expect((await screen.findByTestId("rec-no-streamer")).textContent).toContain("«Borrar» está desactivado");
  expect(screen.getByTestId("rec-stale").textContent).toContain("última lista conocida");
  expect(screen.getByTestId("rec-summary").textContent).toContain("disponible en disco No se sabe");
  expect(disabled(row(page.items[0]).getByRole("button", { name: /^Descargar/ }))).toBe(true);
  // Sin streamer no hay quien borre: todo lo de borrar, desactivado y con su motivo.
  const del = row(page.items[0]).getByRole("button", { name: /^Borrar/ });
  expect(disabled(del)).toBe(true);
  expect(document.getElementById(del.getAttribute("aria-describedby")!)?.textContent).toContain("streamer no responde");
  expect(disabled(screen.getByTestId("rec-select-all"))).toBe(true);
  expect((row(page.items[0]).getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
});

it("[WEB_REC_BATALLA] una batalla elegida que no se emitió en ese rato no se da por grabada", async () => {
  const r = item(1, {
    session: { id: "s", startedAt: "2026-10-01T09:59:00Z", stoppedAt: null },
    target: { kind: "battle", id: "b9" },
  });
  page = view([r]);
  render(<RecordingsSection />);
  await screen.findByTestId("rec-table");
  expect(row(r).getByText(/pero no consta en ese rato/).textContent).toContain("No se sabe");
});

it("[WEB_REC_CAMBIO] al proteger avisa a la página, para que retire una simulación que ya no vale", async () => {
  const r = item(1);
  page = view([r]);
  const onChanged = vi.fn();
  render(<RecordingsSection onChanged={onChanged} />);
  await screen.findByTestId("rec-table");
  expect(onChanged).not.toHaveBeenCalled();
  fireEvent.click(row(r).getByRole("button", { name: /^Proteger/ }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
});
