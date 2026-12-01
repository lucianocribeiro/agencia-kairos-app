import { describe, expect, it } from "vitest";

import { TABLES } from "@/lib/airtable/schema";

import { EXISTING_TARGETS, PARAMETROS, setupAsientos, TABLE_SPECS, UPDATE_SCHEMA_MESSAGE } from "../scripts/lib/setup-asientos.mjs";

type Field = { id: string; name: string; type: string; options?: Record<string, unknown> };
type Table = { id: string; name: string; primaryFieldId: string; fields: Field[] };
type Spec = (typeof TABLE_SPECS)[number];
type Rec = { id: string; fields: Record<string, string> };

const P = TABLES.parametros.fields;
const EXISTING_NAMES: Record<string, string> = Object.fromEntries(EXISTING_TARGETS.map((k: string) => [k, TABLES[k as keyof typeof TABLES].name]));

let seq = 0;
const newId = (prefix: string) => `${prefix}${String(++seq).padStart(14, "0")}`.slice(0, 17);

/** Tablas existentes (solo con su primario) y Parámetros. */
function existingTables(): Table[] {
  const out = EXISTING_TARGETS.map((k: string) => {
    const t = TABLES[k as keyof typeof TABLES];
    const primary = Object.values(t.fields)[0] as string;
    return { id: t.id, name: t.name, primaryFieldId: primary, fields: [{ id: primary, name: "Primario", type: "singleLineText" }] };
  });
  out.push({ id: TABLES.parametros.id, name: "Parámetros", primaryFieldId: P.concepto, fields: [{ id: P.concepto, name: "Concepto", type: "singleLineText" }] });
  return out;
}

/** La base completa tal como quedó: IDs de schema.ts, tipos del spec y los inversos. */
function fullBase(): Table[] {
  const tables = existingTables();
  const idOf = (key: string) => TABLES[key as keyof typeof TABLES].id;
  for (const spec of TABLE_SPECS as Spec[]) {
    const ids = TABLES[spec.key as keyof typeof TABLES].fields as Record<string, string>;
    tables.push({
      id: idOf(spec.key),
      name: spec.name,
      primaryFieldId: ids[spec.fields[0].key],
      fields: (spec.fields as ({ key: string } & Omit<Field, "id">)[]).map(({ key, ...f }) => ({ ...f, id: ids[key] })),
    });
  }
  for (const spec of TABLE_SPECS as Spec[]) {
    const ids = TABLES[spec.key as keyof typeof TABLES].fields as Record<string, string>;
    const table = tables.find((t) => t.name === spec.name)!;
    for (const link of spec.links) {
      const target = tables.find((t) => t.id === idOf(link.target))!;
      const inverseId = (TABLES[link.target as keyof typeof TABLES].fields as Record<string, string>)[link.inverse];
      table.fields.push({ id: ids[link.key], name: link.name, type: "multipleRecordLinks", options: { linkedTableId: target.id, inverseLinkFieldId: inverseId } });
      target.fields.push({ id: inverseId, name: spec.name, type: "multipleRecordLinks", options: { linkedTableId: table.id, inverseLinkFieldId: ids[link.key] } });
    }
  }
  return tables;
}

const fullParams = (): Rec[] => PARAMETROS.map((p: { concepto: string; valor: string }, i: number) => ({ id: `recPARAM0000000${i}0`, fields: { [P.concepto]: p.concepto, [P.valor]: p.valor } }));

/** Meta API + Parámetros en memoria. `rejectNumberPrimary`: 422 si el primario es un número. */
function fakeAirtable(tables: Table[], params: Rec[], opts: { rejectNumberPrimary?: boolean } = {}) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (url.includes(`/${TABLES.parametros.id}`)) {
      if (method === "GET") return Response.json({ records: params });
      if (method === "POST") {
        const created = body.records.map((r: { fields: Record<string, string> }) => ({ id: newId("rec"), fields: r.fields }));
        params.push(...created);
        return Response.json({ records: created });
      }
      for (const r of body.records) Object.assign(params.find((p) => p.id === r.id)!.fields, r.fields);
      return Response.json({ records: body.records });
    }
    if (method === "GET") return Response.json({ tables: structuredClone(tables) });
    if (url.endsWith("/tables")) {
      if (opts.rejectNumberPrimary && body.fields[0].type === "number") return Response.json({ error: { type: "INVALID_PRIMARY_FIELD_TYPE" } }, { status: 422 });
      const fields = body.fields.map((f: Field) => ({ ...f, id: newId("fld") }));
      const t = { id: newId("tbl"), name: body.name, primaryFieldId: fields[0].id, fields };
      tables.push(t);
      return Response.json(structuredClone(t));
    }
    const tableId = /tables\/(tbl\w+)\/fields/.exec(url)![1];
    const table = tables.find((t) => t.id === tableId)!;
    const field: Field = { ...body, id: newId("fld") };
    if (body.type === "multipleRecordLinks") {
      const target = tables.find((t) => t.id === body.options.linkedTableId)!;
      const inverse: Field = { id: newId("fld"), name: table.name, type: "multipleRecordLinks", options: { linkedTableId: table.id, inverseLinkFieldId: field.id } };
      target.fields.push(inverse);
      field.options = { ...body.options, inverseLinkFieldId: inverse.id };
    }
    table.fields.push(field);
    return Response.json(structuredClone(field));
  };
  return { fn: fn as unknown as typeof fetch, calls, tables, params };
}

async function run(fake: ReturnType<typeof fakeAirtable>, verifyOnly: boolean) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await setupAsientos({ token: "patFAKE", baseId: "appxGhn6qLbmWvMke", verifyOnly, fetch: fake.fn, sleep: async () => {}, log: (s: string) => out.push(s), error: (s: string) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n"), writes: fake.calls.filter((c) => c.method !== "GET") };
}

describe("setup-asientos · --verify", () => {
  it("base completa → 0, solo GET", async () => {
    const r = await run(fakeAirtable(fullBase(), fullParams()), true);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("coinciden con lib/airtable/schema.ts");
    expect(r.out).toContain("«Participación SK» = «0.5»");
  });

  it.each([
    ["falta una tabla", (t: Table[]) => t.splice(t.findIndex((x) => x.name === "Cierres mensuales"), 1), "falta la tabla «Cierres mensuales»"],
    ["falta un campo", (t: Table[]) => { const a = t.find((x) => x.name === "Asientos")!; a.fields = a.fields.filter((f) => f.name !== "Clase"); }, "Asientos: falta el campo «Clase»"],
    ["tipo incorrecto", (t: Table[]) => { t.find((x) => x.name === "Líneas de asiento")!.fields.find((f) => f.name === "Debe")!.type = "currency"; }, "Líneas de asiento › Debe es currency, se esperaba number"],
    ["precisión incorrecta", (t: Table[]) => { t.find((x) => x.name === "Líneas de asiento")!.fields.find((f) => f.name === "TC")!.options = { precision: 2 }; }, "Líneas de asiento › TC tiene precisión 2, se esperaba 4"],
    ["opción de select incorrecta", (t: Table[]) => { t.find((x) => x.name === "Asientos")!.fields.find((f) => f.name === "Origen")!.options = { choices: ["Venta", "Compra", "Tesorería", "Migración", "Apertura"].map((name) => ({ name })) }; }, "Asientos › Origen tiene las opciones"],
    ["link a otra tabla", (t: Table[]) => { (t.find((x) => x.name === "Aplicaciones")!.fields.find((f) => f.name === "Venta")!.options as Record<string, unknown>).linkedTableId = TABLES.compras.id; }, "Aplicaciones › Venta apunta a"],
    ["campo de más en Aplicaciones", (t: Table[]) => { t.find((x) => x.name === "Aplicaciones")!.fields.push({ id: "fldMONEDA00000000", name: "Moneda", type: "singleSelect" }); }, "Aplicaciones: campo no previsto «Moneda»"],
    ["campo calculado", (t: Table[]) => { t.find((x) => x.name === "Asientos")!.fields.push({ id: "fldNUMERO00000000", name: "N°", type: "formula" }); }, "es calculado (formula)"],
    ["un inverso con otro ID", (t: Table[]) => { const f = t.find((x) => x.name === "Asientos")!.fields.find((f) => f.name === "Venta")!; (f.options as Record<string, unknown>).inverseLinkFieldId = "fldOTRO0000000000"; }, "ventas.asientos: real fldOTRO0000000000 ≠ schema.ts"],
  ])("%s → 1, solo GET", async (_, mutate, message) => {
    const tables = fullBase();
    mutate(tables);
    const r = await run(fakeAirtable(tables, fullParams()), true);
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain(message);
    expect(r.err).toContain("IDs reales:");
  });

  it("Parámetros: falta uno o tiene otro valor → 1, solo GET", async () => {
    const params = fullParams();
    params[0].fields[P.valor] = "12-31";
    params.pop();
    const r = await run(fakeAirtable(fullBase(), params), true);
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain("«Fecha de cierre del ejercicio» vale «12-31», se esperaba «06-30»");
    expect(r.err).toContain("Parámetros no tiene «Participación SK»");
  });
});

describe("setup-asientos · creación idempotente", () => {
  it("base completa → 0 sin ninguna escritura (correrlo de nuevo no cambia nada)", async () => {
    const r = await run(fakeAirtable(fullBase(), fullParams()), false);
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
  });

  it("base sin tablas contables: crea las 4 tablas, los 13 links y los 2 Parámetros; pide actualizar schema.ts; la segunda corrida no escribe nada", async () => {
    const fake = fakeAirtable(existingTables(), []);
    const r = await run(fake, false);
    expect(r.code).toBe(1);
    expect(r.err).toContain(UPDATE_SCHEMA_MESSAGE);
    const tablePosts = r.writes.filter((w) => w.url.endsWith("/tables"));
    expect(tablePosts.map((w) => (w.body as { name: string }).name)).toEqual(["Asientos", "Líneas de asiento", "Aplicaciones", "Cierres mensuales"]);
    // Primarios: Concepto, Orden (número), Importe aplicado (número), Mes.
    expect(tablePosts.map((w) => (w.body as { fields: Field[] }).fields[0].name)).toEqual(["Concepto", "Orden", "Importe aplicado", "Mes"]);
    for (const w of tablePosts) for (const f of (w.body as { fields: Field[] }).fields) expect(["formula", "rollup", "lookup", "count", "createdTime", "autoNumber"]).not.toContain(f.type);
    const links = r.writes.filter((w) => w.url.endsWith("/fields"));
    expect(links).toHaveLength(13);
    for (const l of links) expect(l.body).toMatchObject({ type: "multipleRecordLinks" });
    expect(fake.params.map((p) => [p.fields[P.concepto], p.fields[P.valor]])).toEqual([["Fecha de cierre del ejercicio", "06-30"], ["Participación SK", "0.5"]]);
    // 11 inversos en las tablas existentes, con el nombre de la tabla contable.
    const inversos = fake.tables.filter((t) => Object.values(EXISTING_NAMES).includes(t.name)).flatMap((t) => t.fields.filter((f) => f.type === "multipleRecordLinks").map((f) => `${t.name} › ${f.name}`));
    expect(inversos).toHaveLength(11);
    expect(inversos).toContain("Plan de cuentas › Líneas de asiento");
    expect(inversos).toContain("Ventas › Aplicaciones");

    const again = await run(fakeAirtable(fake.tables, fake.params), false);
    expect(again.writes).toEqual([]);
  });

  it("reusa una tabla que ya existe y crea solo los campos que le faltan", async () => {
    const tables = fullBase();
    const lineas = tables.find((t) => t.name === "Líneas de asiento")!;
    lineas.fields = lineas.fields.filter((f) => f.name !== "TC" && f.name !== "Proveedor");
    const r = await run(fakeAirtable(tables, fullParams()), false);
    expect(r.writes.filter((w) => w.url.endsWith("/tables"))).toEqual([]);
    expect(r.writes.map((w) => (w.body as { name: string }).name)).toEqual(["TC", "Proveedor"]);
    expect(r.writes[0].body).toEqual({ name: "TC", type: "number", options: { precision: 4 } });
  });

  it("si Airtable rechaza un número como primario, usa el primario de texto y el número queda como campo común", async () => {
    const fake = fakeAirtable(existingTables(), [], { rejectNumberPrimary: true });
    const r = await run(fake, false);
    const lineas = fake.tables.find((t) => t.name === "Líneas de asiento")!;
    expect(lineas.fields.find((f) => f.id === lineas.primaryFieldId)!.name).toBe("Línea");
    expect(lineas.fields.some((f) => f.name === "Orden" && f.type === "number")).toBe(true);
    expect(r.out).toContain("con el primario de texto «Línea»");
  });

  it("Parámetros: completa un Valor vacío pero nunca pisa uno distinto", async () => {
    const params = fullParams();
    params[0].fields[P.valor] = "";
    params[1].fields[P.valor] = "0.6";
    const fake = fakeAirtable(fullBase(), params);
    const r = await run(fake, false);
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatchObject({ method: "PATCH", body: { records: [{ id: params[0].id, fields: { [P.valor]: "06-30" } }] } });
    expect(fake.params[1].fields[P.valor]).toBe("0.6");
    expect(r.code).toBe(1);
    expect(r.err).toContain("«Participación SK» vale «0.6», se esperaba «0.5»");
  });

  it("sin token o base → 1 sin pedidos", async () => {
    const fake = fakeAirtable(fullBase(), fullParams());
    expect(await setupAsientos({ token: "", baseId: "appxGhn6qLbmWvMke", fetch: fake.fn, error: () => {} })).toBe(1);
    expect(fake.calls).toEqual([]);
  });
});
