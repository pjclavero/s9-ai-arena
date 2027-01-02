/** MB-045 · El fichero se cierra siempre, acabe como acabe la respuesta (sin esperar al recolector de basura). */
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { sendFile } from "./file-range.js";

const SIZE = 50 * 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), "mb045-range-"));
let server: Server;
/** Ficheros abiertos por la ruta que aún no ha cerrado nadie. */
const abiertos = new Set<FileHandle>();

beforeAll(async () => {
  const path = join(dir, "v");
  writeFileSync(path, "");
  truncateSync(path, SIZE);
  const app = express();
  app.get("/v", async (req, res) => {
    const fh: FileHandle = await open(path, "r");
    abiertos.add(fh);
    const close = fh.close.bind(fh);
    fh.close = () => {
      abiertos.delete(fh); // el flujo también lo cierra: cerrar dos veces no hace nada
      return close();
    };
    await sendFile(req, res, fh, { size: SIZE, mtimeMs: 1000 });
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true });
});
beforeEach(() => {
  abiertos.clear();
});

const ask = (method: string, headers: Record<string, string>, cancelAfter = Infinity) =>
  new Promise<{ status: number; bytes: number }>((resolve, reject) => {
    let bytes = 0;
    const port = (server.address() as AddressInfo).port;
    const req = get({ host: "127.0.0.1", port, path: "/v", method, headers, agent: false }, (res) => {
      const end = () => resolve({ status: res.statusCode!, bytes });
      res.on("data", (c: Buffer) => {
        bytes += c.length;
        if (bytes > cancelAfter) req.destroy();
      });
      res.on("close", end);
      res.on("error", end);
    });
    req.on("error", reject);
  });

it.each([
  ["entero", "GET", {}, 200, SIZE],
  ["un tramo", "GET", { Range: "bytes=5-14" }, 206, 10],
  ["fuera del fichero", "GET", { Range: `bytes=${SIZE}-` }, 416, 0],
  ["HEAD", "HEAD", {}, 200, 0],
])("[RANGO_CIERRA] %s", async (_what, method, headers, status, bytes) => {
  expect(await ask(method, headers as Record<string, string>)).toEqual({ status, bytes });
  await expect.poll(() => abiertos.size, { timeout: 1000 }).toBe(0);
});

it("[RANGO_CANCELA] si el cliente corta a medias, se cierra y el servidor sigue atendiendo", async () => {
  const r = await ask("GET", {}, 1024 * 1024);
  expect(r.bytes).toBeLessThan(SIZE);
  await expect.poll(() => abiertos.size, { timeout: 1000 }).toBe(0);
  expect((await ask("GET", { Range: "bytes=0-0" })).status).toBe(206);
});
