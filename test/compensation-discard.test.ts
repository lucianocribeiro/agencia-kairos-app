/**
 * CC-F6-04b-FIX2: `Compensation.discardVerified` (borrar, releer por ID, reintentar una vez) contra el
 * Airtable falso ESTRICTO (rechaza `fields: []` como el cliente real) y contra el cliente REAL con un
 * `fetch` simulado (el contrato de verdad: listRecords con `fields` y DELETE con `records[]`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { createFakeAirtable } from "./fake-airtable";

const fake = createFakeAirtable();
let cliente: unknown = fake.client;
vi.mock("@/lib/airtable/client", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/airtable/client")>()), getAirtableClient: () => cliente }));

const { Compensation } = await import("@/lib/abm/server/compensation");
const { AirtableClient } = await import("@/lib/airtable/client");

const V = TABLES.ventas;
const CAMPO = V.fields.claveArca;

describe("discardVerified · Airtable falso estricto", () => {
  beforeEach(() => {
    fake.reset();
    cliente = fake.client;
  });
  const sembrar = (n: number) => Array.from({ length: n }, (_, i) => fake.seed(V.id, { [CAMPO]: `clave-${i}` }));

  it("el falso rechaza `fields: []` igual que el cliente real (invalid_input)", async () => {
    await expect(fake.client.get(V.id, "recAAAAAAAAAAAAAA", { fields: [] })).rejects.toMatchObject({ code: "invalid_input", message: "Indicá al menos un campo en `fields`" });
    await expect(fake.client.list(V.id, { fields: [] })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("borrados de verdad → verificados por relectura (con un campo de la tabla) → nada pendiente", async () => {
    const ids = sembrar(3);
    expect(await new Compensation().discardVerified(V.id, ids, CAMPO)).toEqual([]);
    expect(fake.rows(V.id)).toHaveLength(0);
    const relecturas = fake.calls.filter((c) => c.method === "list" && c.tableId === V.id);
    expect(relecturas).toHaveLength(3);
    expect(relecturas.every((c) => JSON.stringify((c.options as { fields: string[] }).fields) === JSON.stringify([CAMPO]))).toBe(true);
  });

  it("el primer DELETE falla → se reintenta una vez y se verifica de nuevo → nada pendiente", async () => {
    const ids = sembrar(2);
    let deletes = 0;
    fake.failWhen((call) => call.method === "delete" && ++deletes === 1, new Error("caída"));
    expect(await new Compensation().discardVerified(V.id, ids, CAMPO)).toEqual([]);
    expect(deletes).toBe(2);
    expect(fake.rows(V.id)).toHaveLength(0);
  });

  it("solo informa lo que de verdad quedó (un registro que nunca se deja borrar)", async () => {
    const [a, b, c] = sembrar(3);
    // 1.er DELETE: aplica a y c y DESPUÉS falla (ambiguo); el reintento (solo b) falla del todo.
    fake.failAfter((call, i) => call.method === "delete" && i === 0, [0, 2]);
    fake.failWhen((call, i) => call.method === "delete" && i === 1, new Error("caída"));
    expect(await new Compensation().discardVerified(V.id, [a, b, c], CAMPO)).toEqual([b]);
    expect(fake.rows(V.id).map((r) => r.id)).toEqual([b]);
    expect((fake.calls.filter((x) => x.method === "delete")[1].payload as string[])).toEqual([b]); // el reintento va solo con lo que quedó
  });

  it("una relectura que falla cuenta como presente (fail-closed), nunca como borrado", async () => {
    const [a] = sembrar(1);
    fake.failWhen((call) => call.method === "delete", new Error("caída"));
    fake.failWhen((call) => call.method === "list", new Error("caída"));
    expect(await new Compensation().discardVerified(V.id, [a], CAMPO)).toEqual([a]);
  });
});

describe("discardVerified · cliente real con fetch simulado", () => {
  /** Una tabla en memoria detrás de la API REST (listRecords con RECORD_ID() y DELETE con records[]). */
  function airtableHttp(ids: string[], opciones: { fallarDeletes?: number; noBorrar?: string[] } = {}) {
    const existentes = new Set(ids);
    let deletes = 0;
    const pedidos: { method: string; body?: unknown; query?: string }[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      pedidos.push({ method, body, query: u.search });
      if (method === "POST" && u.pathname.endsWith("/listRecords")) {
        const id = /RECORD_ID\(\) = "(rec[A-Za-z0-9]{14})"/.exec(String(body.filterByFormula))?.[1];
        const records = id && existentes.has(id) ? [{ id, createdTime: "2026-12-02T00:00:00.000Z", fields: {} }] : [];
        return Response.json({ records });
      }
      if (method === "DELETE") {
        const pedidosIds = u.searchParams.getAll("records[]");
        if (++deletes <= (opciones.fallarDeletes ?? 0)) return Response.json({ error: { type: "SERVER_ERROR" } }, { status: 422 });
        for (const id of pedidosIds) if (!opciones.noBorrar?.includes(id)) existentes.delete(id);
        return Response.json({ records: pedidosIds.map((id) => ({ id, deleted: true })) });
      }
      return Response.json({ error: { type: "NOT_FOUND" } }, { status: 404 });
    });
    cliente = new AirtableClient({ token: "patTEST.token", baseId: "appxGhn6qLbmWvMke", fetch: fetchMock as unknown as typeof fetch, sleep: async () => {}, now: () => 0, baseDelayMs: 1 });
    return { existentes, pedidos };
  }
  const IDS = ["recVENTA000000001", "recVENTA000000002"];

  it("borrados de verdad → la relectura por ID (con `fields` = un campo de la tabla) confirma → nada pendiente (sin falsos «sigue»)", async () => {
    const http = airtableHttp(IDS);
    expect(await new Compensation().discardVerified(V.id, IDS, CAMPO)).toEqual([]);
    const lecturas = http.pedidos.filter((p) => p.method === "POST");
    expect(lecturas).toHaveLength(2);
    expect(lecturas.every((p) => JSON.stringify((p.body as { fields: string[] }).fields) === JSON.stringify([CAMPO]))).toBe(true);
  });

  it("el DELETE falla la primera vez → reintento → verificado", async () => {
    const http = airtableHttp(IDS, { fallarDeletes: 1 });
    expect(await new Compensation().discardVerified(V.id, IDS, CAMPO)).toEqual([]);
    expect(http.pedidos.filter((p) => p.method === "DELETE")).toHaveLength(2);
    expect(http.existentes.size).toBe(0);
  });

  it("un registro que sigue después del reintento se informa (y solo ese)", async () => {
    const http = airtableHttp(IDS, { noBorrar: [IDS[1]] });
    expect(await new Compensation().discardVerified(V.id, IDS, CAMPO)).toEqual([IDS[1]]);
    expect([...http.existentes]).toEqual([IDS[1]]);
  });
});
