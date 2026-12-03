import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { BATCH_SIZE, CSV_HEADER, diffRecords, ESTADOS, FIELDS, MIN_INTERVAL_MS, MONEDAS, NAMES, parseCsv, RUBROS_ER, rowToFields, setupPlanDeCuentas, TIPOS, UPDATE_SCHEMA_MESSAGE } from "../scripts/lib/setup-plan-de-cuentas.mjs";
import { ROOT } from "./source-files";

const T = TABLES.planDeCuentas;
const F = T.fields;
const CSV = readFileSync(join(ROOT, "scripts/data/plan-de-cuentas.csv"), "utf8");
const ROWS = parseCsv(CSV);

/** La tabla real tal como la devuelve la Meta API (tipos y opciones del script, IDs de schema.ts). */
function table(over: { id?: string; tipoChoices?: string[]; checkboxAsText?: boolean } = {}) {
  const byName = Object.fromEntries(Object.entries(NAMES).map(([key, name]) => [name, F[key as keyof typeof F]]));
  const fields = FIELDS.map((f: { name: string; type: string; options?: { choices?: { name: string }[] } }) => {
    let type = f.type;
    let options = f.options;
    if (f.name === "Tipo" && over.tipoChoices) options = { choices: over.tipoChoices.map((name) => ({ name })) };
    if (f.name === "Imputable" && over.checkboxAsText) type = "singleLineText";
    return { id: byName[f.name], name: f.name, type, options };
  });
  return { id: over.id ?? T.id, name: "Plan de cuentas", primaryFieldId: F.codigo, fields };
}

/** Airtable falso: Meta API + registros, con los creates guardados. */
function fakeAirtable(opts: { tables?: unknown[]; records?: { id: string; fields: Record<string, unknown> }[]; failCreateBatch?: number } = {}) {
  const tables = opts.tables ?? [];
  const records = [...(opts.records ?? [])];
  const calls: { method: string; url: string; body?: { records?: { fields: Record<string, unknown> }[]; typecast?: boolean; name?: string } }[] = [];
  let createBatches = 0;
  let n = 0;
  const fn = async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: u, body });
    if (u.includes("/meta/bases/")) {
      if (method === "GET") return Response.json({ tables });
      const created = table({ id: "tblNUEVANUEVA0000" });
      tables.push(created);
      return Response.json(created);
    }
    if (method === "GET") {
      const offset = Number(new URL(u).searchParams.get("offset") ?? 0);
      const page = records.slice(offset, offset + 100);
      return Response.json({ records: page, ...(offset + 100 < records.length ? { offset: String(offset + 100) } : {}) });
    }
    createBatches++;
    if (opts.failCreateBatch === createBatches) return Response.json({ error: { type: "SERVER_ERROR" } }, { status: 503 });
    const out = body.records.map((r: { fields: Record<string, unknown> }) => ({ id: `rec${String(++n).padStart(14, "0")}`, fields: r.fields }));
    records.push(...out);
    return Response.json({ records: out });
  };
  return { fn: fn as unknown as typeof fetch, calls, records };
}

async function run(fake: ReturnType<typeof fakeAirtable>, verifyOnly: boolean, extra: { csvText?: string; schemaSource?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const code = await setupPlanDeCuentas({
    token: "patFAKE",
    baseId: "appxGhn6qLbmWvMke",
    verifyOnly,
    fetch: fake.fn,
    log: (s: string) => out.push(s),
    error: (s: string) => err.push(s),
    sleep: async (ms: number) => void sleeps.push(ms),
    ...extra,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), sleeps };
}
const loaded = () => ROWS.map((r, i) => ({ id: `recSEED${String(i).padStart(10, "0")}`, fields: rowToFields(r, F) }));

describe("setup-plan-de-cuentas · CSV", () => {
  it("parsea las 131 filas (98 imputables) con S/N como booleanos", () => {
    expect(ROWS).toHaveLength(131);
    expect(ROWS.filter((r: { imputable: boolean }) => r.imputable)).toHaveLength(98);
    expect(ROWS[0]).toEqual({ codigo: "1", nombre: "ACTIVO", tipo: "Activo", imputable: false, rubroEr: "", requiereUn: false, requiereProyecto: false, moneda: "ARS", regularizadora: false, estado: "Activa" });
  });

  it("rechaza encabezado distinto, columnas de más o S/N inválidos", () => {
    expect(() => parseCsv("codigo|cuenta\n")).toThrow(/encabezado/);
    expect(() => parseCsv(`${CSV_HEADER}\n1|A|Activo|N\n`)).toThrow(/10 columnas/);
    expect(() => parseCsv(`${CSV_HEADER}\n1|A|Activo|X||N|N|ARS|N|Activa\n`)).toThrow(/S o N/);
  });

  it("fila → campos por ID: sin vacíos ni checkbox en falso", () => {
    const r = ROWS.find((x) => x.codigo === "4.1.1.01")!;
    expect(rowToFields(r, F)).toEqual({ [F.codigo]: "4.1.1.01", [F.nombre]: "Honorarios por consultoría", [F.tipo]: "Ingreso", [F.imputable]: true, [F.rubroEr]: "Ingresos por servicios", [F.requiereUn]: true, [F.requiereProyecto]: true, [F.moneda]: "ARS", [F.estado]: "Activa" });
  });

  it("los campos y opciones del script coinciden con schema.ts (sin campos calculados)", () => {
    // Los inversos los crean setup:asientos («Líneas de asiento», CC-F6-02a), setup:ventas-contabilidad (CC-F6-04a), setup:compras-contabilidad (CC-F6-05a) y setup:tesoreria-contabilidad (CC-F6-06a), no este script.
    const inversos = ["lineasDeAsiento", "ventasCategoria", "ventasOtrosTributos", "comprasCategoria", "comprasFormaDePago", "comprasOtrosTributos", "tesoreriaCuentaContable"];
    expect(Object.keys(NAMES).sort()).toEqual(Object.keys(F).filter((k) => !inversos.includes(k)).sort());
    expect(TIPOS).toEqual(T.choices.tipo);
    expect(RUBROS_ER).toEqual(T.choices.rubroEr);
    expect(RUBROS_ER).toHaveLength(8);
    expect(MONEDAS).toEqual(T.choices.moneda);
    expect(ESTADOS).toEqual(T.choices.estado);
    expect(FIELDS[0]).toMatchObject({ name: "Código", type: "singleLineText" });
    for (const f of FIELDS) expect(["formula", "rollup", "lookup", "count", "multipleLookupValues"]).not.toContain(f.type);
    expect(FIELDS.filter((f: { type: string }) => f.type === "checkbox").map((f: { name: string }) => f.name)).toEqual(["Imputable", "Requiere UN", "Requiere Proyecto", "Regularizadora"]);
  });
});

describe("setup-plan-de-cuentas · corrida", () => {
  it("--verify sin la tabla → 1, solo GET", async () => {
    const fake = fakeAirtable();
    const r = await run(fake, true);
    expect(r.code).toBe(1);
    expect(r.err).toContain("no existe");
    expect(fake.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("sin la tabla: la crea con todos los campos y opciones y carga las 131 en lotes de 10, sin typecast, espaciados", async () => {
    const fake = fakeAirtable();
    const r = await run(fake, false);
    const meta = fake.calls.find((c) => c.method === "POST" && c.url.includes("/meta/"))!;
    expect(meta.body).toMatchObject({ name: "Plan de cuentas", fields: FIELDS });
    const creates = fake.calls.filter((c) => c.method === "POST" && !c.url.includes("/meta/"));
    expect(creates).toHaveLength(14);
    expect(creates.every((c) => c.body!.records!.length <= BATCH_SIZE && c.body!.typecast === false)).toBe(true);
    expect(fake.records).toHaveLength(131);
    expect(r.out).toContain("Registros creados: 131");
    // la tabla nueva tiene otro ID que schema.ts → pide actualizarlo
    expect(r.code).toBe(1);
    expect(r.err).toContain(UPDATE_SCHEMA_MESSAGE);
    expect(r.sleeps.length).toBeGreaterThan(10);
    expect(r.sleeps.every((ms) => ms <= MIN_INTERVAL_MS)).toBe(true);
  });

  it("tabla cargada y coincidente: --verify → 0 sin escribir; corrida normal → 0 escrituras (idempotente)", async () => {
    for (const verifyOnly of [true, false]) {
      const fake = fakeAirtable({ tables: [table()], records: loaded() });
      const r = await run(fake, verifyOnly);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
      expect(r.out).toContain("131 cuentas, 98 imputables");
    }
  });

  it("faltan algunas: crea solo esas; nunca pisa un registro existente aunque difiera del CSV", async () => {
    const records = loaded().slice(5);
    records[0].fields[F.nombre] = "QA nombre cambiado";
    const fake = fakeAirtable({ tables: [table()], records });
    const r = await run(fake, false);
    const creates = fake.calls.filter((c) => c.method === "POST");
    expect(creates.flatMap((c) => c.body!.records!.map((x) => x.fields[F.codigo]))).toEqual(["1", "1.1", "1.1.1", "1.1.1.01", "1.1.1.02"]);
    expect(fake.calls.some((c) => c.method === "PATCH" || c.method === "PUT" || c.method === "DELETE")).toBe(false);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Nombre es «QA nombre cambiado», el CSV dice");
  });

  it("--verify informa faltantes, sobrantes, repetidos y valores distintos, sin escribir", async () => {
    const records = loaded().slice(1);
    records[0].fields[F.imputable] = true;
    records.push({ id: "recQAQAQAQAQAQAQA", fields: { [F.codigo]: "5.9.9.99", [F.nombre]: "QA" } });
    records.push({ id: "recQAQAQAQAQAQAQB", fields: { [F.codigo]: "5.9.9.99", [F.nombre]: "QA" } });
    const fake = fakeAirtable({ tables: [table()], records });
    const r = await run(fake, true);
    expect(r.code).toBe(1);
    expect(r.err).toContain("1: falta en la tabla");
    expect(r.err).toContain("1.1: Imputable es «true», el CSV dice «false»");
    expect(r.err).toContain("5.9.9.99: está en la tabla y no en el CSV");
    expect(r.err).toContain("el código «5.9.9.99» está 2 veces");
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("estructura distinta (opciones o tipo) → 1 sin cargar nada", async () => {
    for (const t of [table({ tipoChoices: ["Activo", "Pasivo"] }), table({ checkboxAsText: true })]) {
      const fake = fakeAirtable({ tables: [t] });
      const r = await run(fake, false);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/no es la esperada/);
      expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
    }
  });

  it("un lote que falla corta la carga (sin reintentar) y avisa que se puede volver a correr", async () => {
    const fake = fakeAirtable({ tables: [table()], failCreateBatch: 3 });
    const r = await run(fake, false);
    expect(r.code).toBe(1);
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(3);
    expect(fake.records).toHaveLength(20);
    expect(r.err).toContain("Registros creados en esta corrida: 20");
  });

  it("IDs de schema.ts distintos → 1 con los IDs reales", async () => {
    const fake = fakeAirtable({ tables: [table({ id: "tblOTRAOTRA000000" })], records: loaded() });
    const r = await run(fake, true);
    expect(r.code).toBe(1);
    expect(r.err).toContain("IDs reales:");
    expect(r.err).toContain("tblOTRAOTRA000000");
  });

  it("diffRecords: vacío con el CSV cargado", () => {
    expect(diffRecords(loaded(), ROWS, F)).toEqual([]);
  });

  it("nunca imprime el token", async () => {
    const fake = fakeAirtable({ tables: [table()], records: loaded() });
    const r = await run(fake, true);
    expect(`${r.out}${r.err}`).not.toContain("patFAKE");
  });
});
