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
type Registro = { id: string; createdTime: string; fields: Record<string, unknown> };
function fakeAirtable(tables: Table[], params: Rec[], opts: { rejectNumberPrimary?: boolean; asientos?: Registro[]; lineas?: Registro[]; ventas?: Registro[] } = {}) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.asientos.id}?`)) return Response.json({ records: opts.asientos ?? [] });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.lineasAsiento.id}?`)) return Response.json({ records: opts.lineas ?? [] });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.ventas.id}?`)) return Response.json({ records: opts.ventas ?? [] });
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
  const code = await setupAsientos({
    token: "patFAKE",
    baseId: "appxGhn6qLbmWvMke",
    verifyOnly,
    fetch: fake.fn,
    sleep: async () => {},
    log: (s: string) => out.push(s),
    error: (s: string) => err.push(s),
    now: () => Date.parse("2026-07-01T12:00:00.000Z"),
  });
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

  describe("datos (CC-F6-02b-FIX): duplicados = error, restos = aviso; solo GET", () => {
    const AF = TABLES.asientos.fields;
    const LF = TABLES.lineasAsiento.fields;
    const asiento = (id: string, createdTime: string, estado: string, tesoreria: string[] = [], origen = "Tesorería") => ({
      id,
      createdTime,
      fields: { [AF.estado]: estado, [AF.origen]: origen, ...(tesoreria.length ? { [AF.tesoreria]: tesoreria } : {}) },
    });
    const linea = (id: string, asientoId: string | null, debe: number, haber: number) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { ...(asientoId ? { [LF.asiento]: [asientoId] } : {}), [LF.debe]: debe, [LF.haber]: haber } });
    /** Dos líneas balanceadas para cada asiento. */
    const pares = (...ids: string[]) => ids.flatMap((id) => [linea(`recL${id}a`, id, 10, 0), linea(`recL${id}b`, id, 0, 10)]);

    it("un origen con dos Vigentes → 1, con el origen y los IDs (el último es el que gana)", async () => {
      const asientos = [asiento("recA1", "2026-07-01T10:00:00.000Z", "Vigente", ["recT1"]), asiento("recA2", "2026-07-01T11:00:00.000Z", "Vigente", ["recT1"]), asiento("recA3", "2026-07-01T11:00:00.000Z", "Vigente", ["recT2"])];
      const r = await run(fakeAirtable(fullBase(), fullParams(), { asientos, lineas: pares("recA1", "recA2", "recA3") }), true);
      expect(r.code).toBe(1);
      expect(r.writes).toEqual([]);
      expect(r.err).toContain("Orígenes con más de un asiento Vigente");
      expect(r.err).toContain("tesoreria recT1: recA1, recA2");
      expect(r.err).not.toContain("recT2");
    });

    it("borradores huérfanos y líneas sueltas → avisos con los IDs, 0", async () => {
      const asientos = [asiento("recB1", "2026-07-01T11:00:00.000Z", "Anulado"), asiento("recB2", "2026-07-01T11:58:00.000Z", "Anulado"), asiento("recV1", "2026-07-01T10:00:00.000Z", "Vigente", ["recT1"])];
      const lineas = [...pares("recV1"), linea("recL1", null, 1, 0), linea("recLcolgada", "recNOEXISTE0001", 1, 0)];
      const r = await run(fakeAirtable(fullBase(), fullParams(), { asientos, lineas }), true);
      expect(r.code).toBe(0);
      expect(r.writes).toEqual([]);
      expect(r.out).toContain("⚠ Borrador huérfano (no Vigente, sin vincular, de más de 10 minutos): recB1");
      expect(r.out).not.toContain("recB2");
      expect(r.out).toContain("⚠ Línea de asiento sin asiento: recL1");
      expect(r.out).toContain("⚠ Línea de asiento que apunta a un asiento que no existe: recLcolgada");
      expect(r.out).toContain("(hay avisos arriba)");
    });

    it.each([
      ["un Vigente de Tesorería sin link a su origen (y sin líneas)", [asiento("recS1", "2026-07-01T10:00:00.000Z", "Vigente")], [], ["sin el link a su origen: recS1", "menos de 2 líneas: recS1"]],
      ["un Vigente con una sola línea", [asiento("recP1", "2026-07-01T10:00:00.000Z", "Vigente", ["recT1"])], [linea("recL1", "recP1", 0, 0)], ["menos de 2 líneas: recP1"]],
      ["un Vigente desbalanceado", [asiento("recD1", "2026-07-01T10:00:00.000Z", "Vigente", ["recT1"])], [linea("recL1", "recD1", 100, 0), linea("recL2", "recD1", 0, 99.99)], ["Debe ≠ Haber: recD1"]],
    ])("%s → 1, con los IDs; solo GET", async (_n, asientos, lineas, mensajes) => {
      const r = await run(fakeAirtable(fullBase(), fullParams(), { asientos, lineas }), true);
      expect(r.code).toBe(1);
      expect(r.writes).toEqual([]);
      for (const m of mensajes) expect(r.err).toContain(m);
    });

    it.each([
      ["una línea con un importe vacío", [asiento("recI1", "2026-07-01T10:00:00.000Z", "Vigente", [], "Migración")], [linea("recL1", "recI1", 10, 0), { id: "recL2", createdTime: "2026-07-01T10:00:00.000Z", fields: { [TABLES.lineasAsiento.fields.asiento]: ["recI1"], [TABLES.lineasAsiento.fields.haber]: 10 } }], "sin Debe o Haber numérico (no se toma como 0): recI1"],
      ["Origen vacío", [{ id: "recO1", createdTime: "2026-07-01T10:00:00.000Z", fields: { [AF.estado]: "Vigente" } }], pares("recO1"), "Origen vacío o desconocido: recO1"],
      ["Origen desconocido", [asiento("recO2", "2026-07-01T10:00:00.000Z", "Vigente", [], "Otra cosa")], pares("recO2"), "Origen vacío o desconocido: recO2"],
    ])("%s → 1 (fail-closed); solo GET", async (_n, asientos, lineas, mensaje) => {
      const r = await run(fakeAirtable(fullBase(), fullParams(), { asientos, lineas }), true);
      expect(r.code).toBe(1);
      expect(r.writes).toEqual([]);
      expect(r.err).toContain(mensaje);
    });

    it.each([
      ["líneas en [0,0]", [[0, 0], [0, 0]], 1],
      ["negativos balanceados", [[-10, 0], [0, -10]], 1],
      ["los dos lados positivos en una línea", [[10, 10], [0, 0]], 1],
      ["nota de crédito válida", [[0, 121], [121, 0]], 0],
      ["asiento multilínea válido", [[100, 0], [21, 0], [0, 121]], 0],
    ] as [string, [number, number][], number][])("%s → exit %s", async (_n, pares, code) => {
      const asientos = [asiento("recQ1", "2026-07-01T10:00:00.000Z", "Vigente", [], "Migración")];
      const lineas = pares.map(([d, h], i) => linea(`recQL${i}`, "recQ1", d, h));
      const r = await run(fakeAirtable(fullBase(), fullParams(), { asientos, lineas }), true);
      expect(r.code).toBe(code);
      expect(r.writes).toEqual([]);
      if (code === 1) expect(r.err).toContain("una línea inválida (Debe y Haber en 0, los dos positivos, negativos o fuera de rango): recQ1");
    });

    it("Migración, Apertura y Cierre sin registro de origen → 0", async () => {
      const asientos = ["Migración", "Apertura", "Cierre"].map((o, i) => asiento(`recK${i}`, "2026-07-01T10:00:00.000Z", "Vigente", [], o));
      const r = await run(fakeAirtable(fullBase(), fullParams(), { asientos, lineas: pares("recK0", "recK1", "recK2") }), true);
      expect(r.code).toBe(0);
    });

    it("un Vigente de Migración sin link no es error (no tiene registro de origen)", async () => {
      const r = await run(fakeAirtable(fullBase(), fullParams(), { asientos: [asiento("recM1", "2026-07-01T10:00:00.000Z", "Vigente", [], "Migración")], lineas: pares("recM1") }), true);
      expect(r.code).toBe(0);
    });

    describe("CC-F6-04b-FIX: Ventas con «Categoría cuenta» y sin asiento Vigente", () => {
      const VF = TABLES.ventas.fields;
      const venta = (id: string, clave: string, cuenta: boolean) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { [VF.claveArca]: clave, ...(cuenta ? { [VF.categoriaCuenta]: ["recCUENTA0000001"] } : {}) } });
      const deVenta = (id: string, estado: string, ventaId: string) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { [AF.estado]: estado, [AF.origen]: "Venta", [AF.venta]: [ventaId] } });

      it("una Venta con cuenta y sin Vigente (sin asiento, o solo Anulado) → 1 con el ID y la Clave; la vieja sin cuenta no cuenta; solo GET", async () => {
        const ventas = [venta("recVSIN0000000001", "11|2|1|30111111118", true), venta("recVANU0000000002", "11|2|2|30111111118", true), venta("recVOK00000000003", "11|2|3|30111111118", true), venta("recVVIEJA00000004", "11|2|4|30111111118", false)];
        const asientos = [deVenta("recAANU", "Anulado", "recVANU0000000002"), deVenta("recAOK", "Vigente", "recVOK00000000003")];
        const r = await run(fakeAirtable(fullBase(), fullParams(), { ventas, asientos, lineas: pares("recAOK") }), true);
        expect(r.code).toBe(1);
        expect(r.writes).toEqual([]);
        expect(r.err).toContain("Ventas con «Categoría cuenta» y sin asiento Vigente");
        expect(r.err).toContain("  - recVSIN0000000001 · Clave ARCA 11|2|1|30111111118");
        expect(r.err).toContain("  - recVANU0000000002 · Clave ARCA 11|2|2|30111111118");
        expect(r.err).not.toContain("recVOK00000000003");
        expect(r.err).not.toContain("recVVIEJA00000004");
      });

      it("todas con su Vigente, o Ventas viejas sin cuenta ni asiento → 0", async () => {
        const ventas = [venta("recVOK00000000003", "11|2|3|30111111118", true), venta("recVVIEJA00000004", "11|2|4|30111111118", false)];
        const r = await run(fakeAirtable(fullBase(), fullParams(), { ventas, asientos: [deVenta("recAOK", "Vigente", "recVOK00000000003")], lineas: pares("recAOK") }), true);
        expect(r.code).toBe(0);
        expect(r.out).toContain("ninguna Venta con «Categoría cuenta» sin asiento Vigente");
      });

      it("el helper puro (compartido con la app)", async () => {
        const { ventasSinAsientoVigente } = await import("@/lib/contabilidad/integridad");
        const ventas = [{ id: "a", conCuenta: true }, { id: "b", conCuenta: true }, { id: "c", conCuenta: false }];
        expect(ventasSinAsientoVigente(ventas, [{ estado: "Vigente", venta: ["b"] }, { estado: "Anulado", venta: ["a"] }]).map((v) => v.id)).toEqual(["a"]);
      });
    });

    it("sin datos → 0 sin avisos; sin --verify no se revisan los datos", async () => {
      const ok = await run(fakeAirtable(fullBase(), fullParams()), true);
      expect(ok.out).toContain("✔ Datos: 0 asientos y 0 líneas");
      const dup = [asiento("recA1", "2026-07-01T10:00:00.000Z", "Vigente", ["recT1"]), asiento("recA2", "2026-07-01T11:00:00.000Z", "Vigente", ["recT1"])];
      expect((await run(fakeAirtable(fullBase(), fullParams(), { asientos: dup }), false)).code).toBe(0);
    });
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
