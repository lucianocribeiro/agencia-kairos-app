import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TABLES } from "@/lib/airtable/schema";

import { EXISTING_TARGETS, PARAMETROS, setupAsientos, TABLE_SPECS, UPDATE_SCHEMA_MESSAGE } from "../scripts/lib/setup-asientos.mjs";
import { ROOT } from "./source-files";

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
function fakeAirtable(
  tables: Table[],
  params: Rec[],
  opts: { rejectNumberPrimary?: boolean; asientos?: Registro[]; lineas?: Registro[]; ventas?: Registro[]; compras?: Registro[]; tipos?: Registro[]; proyectos?: Registro[]; plan?: Registro[] } = {},
) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.asientos.id}?`)) return Response.json({ records: opts.asientos ?? [] });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.lineasAsiento.id}?`)) return Response.json({ records: opts.lineas ?? [] });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.ventas.id}?`)) return Response.json({ records: opts.ventas ?? [] });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.compras.id}?`)) return Response.json({ records: opts.compras ?? [] });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.tiposComprobante.id}?`)) return Response.json({ records: opts.tipos ?? [] });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.proyectos.id}?`)) return Response.json({ records: opts.proyectos ?? [] });
    if (method === "GET" && url.includes(`/v0/appxGhn6qLbmWvMke/${TABLES.planDeCuentas.id}?`)) return Response.json({ records: opts.plan ?? [] });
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

    describe("CC-F6-05b: Compras con «Categoría cuenta» y sin asiento Vigente", () => {
      const CF = TABLES.compras.fields;
      const compra = (id: string, clave: string, cuenta: boolean) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { [CF.claveArca]: clave, ...(cuenta ? { [CF.categoriaCuenta]: ["recCUENTA0000001"] } : {}) } });
      const deCompra = (id: string, estado: string, compraId: string) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { [AF.estado]: estado, [AF.origen]: "Compra", [AF.compra]: [compraId] } });
      const lineas = (asiento: string) =>
        [1, 2].map((orden) => ({ id: `recL${asiento}${orden}`, createdTime: "2026-07-01T10:00:00.000Z", fields: { [TABLES.lineasAsiento.fields.asiento]: [asiento], [TABLES.lineasAsiento.fields.orden]: orden, [TABLES.lineasAsiento.fields.debe]: orden === 1 ? 1000 : 0, [TABLES.lineasAsiento.fields.haber]: orden === 1 ? 0 : 1000 } }));

      it("una Compra con cuenta y sin Vigente (sin asiento o solo Anulado) → exit 1 con el ID y la Clave; la vieja sin cuenta y la que tiene Vigente no; solo GET", async () => {
        const compras = [
          compra("recCSIN0000000001", "11|2|1|30333333338", true),
          compra("recCANU0000000002", "11|2|2|30333333338", true),
          compra("recCOK00000000003", "11|2|3|30333333338", true),
          compra("recCVIEJA00000004", "11|2|4|30333333338", false),
        ];
        const asientos = [deCompra("recAANU", "Anulado", "recCANU0000000002"), deCompra("recAOK", "Vigente", "recCOK00000000003")];
        const r = await run(fakeAirtable(fullBase(), fullParams(), { compras, asientos, lineas: lineas("recAOK") }), true);
        expect(r.code).toBe(1);
        expect(r.writes).toEqual([]);
        expect(r.err).toContain("Compras con «Categoría cuenta» y sin asiento Vigente");
        expect(r.err).toContain("  - recCSIN0000000001 · Clave ARCA 11|2|1|30333333338");
        expect(r.err).toContain("  - recCANU0000000002 · Clave ARCA 11|2|2|30333333338");
        expect(r.err).not.toContain("  - recCOK00000000003");
        expect(r.err).not.toContain("recCVIEJA00000004");
      });

      it("todas con su Vigente o viejas sin cuenta → 0 y lo dice", async () => {
        const ok = compraConsistente();
        const r = await run(fakeAirtable(fullBase(), fullParams(), { compras: [ok.compra, compra("recCVIEJA00000004", "11|2|4|30333333338", false)], asientos: [ok.asiento], lineas: ok.lineas, ...contextoCompra }), true);
        expect(r.err).toBe("");
        expect(r.code).toBe(0);
        expect(r.out).toContain("ninguna Compra con «Categoría cuenta» sin asiento Vigente y todas las que lo tienen coinciden con su asiento");
      });

      // CC-F6-05c: una Compra con su asiento COHERENTE (escrito a mano: Total 1.210, IVA 210, Neto 1.000).
      const LF = TABLES.lineasAsiento.fields;
      const PC = TABLES.planDeCuentas.fields;
      const cuenta = (id: string, codigo: string, moneda = "ARS") => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { [PC.codigo]: codigo, [PC.imputable]: true, [PC.estado]: "Activa", [PC.moneda]: moneda } });
      const contextoCompra = {
        tipos: [
          { id: "recTIPOFACTURA001", createdTime: "2026-07-01T10:00:00.000Z", fields: { [TABLES.tiposComprobante.fields.signo]: 1 } },
          { id: "recTIPONOTACRED01", createdTime: "2026-07-01T10:00:00.000Z", fields: { [TABLES.tiposComprobante.fields.signo]: -1 } },
        ],
        proyectos: [{ id: "recPROYECTO000001", createdTime: "2026-07-01T10:00:00.000Z", fields: { [TABLES.proyectos.fields.unidadNegocio]: ["recUNDELPROYECT1"] } }],
        plan: [cuenta("recCPROV000000001", "2.1.1.01", "Ambas"), cuenta("recCIVACRED000001", "1.1.3.01"), cuenta("recCGASTO00000001", "5.2.1.04"), cuenta("recCOTRA00000001", "5.2.1.07"), cuenta("recCCAJA00000001", "1.1.1.01")],
      };
      function compraConsistente(over: { compra?: Record<string, unknown>; lineas?: Record<number, Record<string, unknown>> } = {}) {
        const c = {
          id: "recCOK00000000003",
          createdTime: "2026-07-01T10:00:00.000Z",
          fields: {
            [CF.claveArca]: "11|2|3|30333333338",
            [CF.categoriaCuenta]: ["recCGASTO00000001"],
            [CF.formaDePago]: ["recCPROV000000001"],
            [CF.tipoComprobante]: ["recTIPOFACTURA001"],
            [CF.fecha]: "2026-07-01",
            [CF.moneda]: "$",
            [CF.impTotal]: 1210,
            [CF.totalIva]: 210,
            [CF.proyecto]: ["recPROYECTO000001"],
            [CF.proveedor]: ["recPROVEEDOR00001"],
            ...over.compra,
          },
        };
        const linea = (orden: number, cuentaId: string, debe: number, haber: number, extra: Record<string, unknown> = {}) => ({
          id: `recLCOK${orden}`,
          createdTime: "2026-07-01T10:00:00.000Z",
          fields: { [LF.asiento]: ["recAOK"], [LF.orden]: orden, [LF.cuenta]: [cuentaId], [LF.debe]: debe, [LF.haber]: haber, [LF.monedaOriginal]: "ARS", [LF.importeMonedaOriginal]: debe || haber, [LF.tc]: 1, ...extra, ...(over.lineas?.[orden] ?? {}) },
        });
        return {
          compra: c,
          asiento: deCompra("recAOK", "Vigente", "recCOK00000000003"),
          lineas: [
            linea(1, "recCGASTO00000001", 1000, 0, { [LF.unidadNegocio]: ["recUNDELPROYECT1"], [LF.proyecto]: ["recPROYECTO000001"] }),
            linea(2, "recCIVACRED000001", 210, 0),
            linea(3, "recCPROV000000001", 0, 1210, { [LF.proveedor]: ["recPROVEEDOR00001"] }),
          ],
        };
      }
      const verificarCompra = (c: ReturnType<typeof compraConsistente>, plan = contextoCompra.plan) =>
        run(fakeAirtable(fullBase(), fullParams(), { compras: [c.compra], asientos: [c.asiento], lineas: c.lineas, ...contextoCompra, plan }), true);

      it.each<[string, Parameters<typeof compraConsistente>[0], string]>([
        ["la compra cambió de cuenta y el asiento no", { compra: { [CF.categoriaCuenta]: ["recCOTRA00000001"] } }, "línea 1: Cuenta recCGASTO00000001 (la compra pide recCOTRA00000001)"],
        ["cambió la Forma de pago (a Caja: sin Proveedor)", { compra: { [CF.formaDePago]: ["recCCAJA00000001"] } }, "línea 3: Cuenta recCPROV000000001 (la compra pide recCCAJA00000001); línea 3: Proveedor recPROVEEDOR00001 (la compra pide (vacío))"],
        ["cambió el Proveedor", { compra: { [CF.proveedor]: ["recPROVEEDOR00002"] } }, "línea 3: Proveedor recPROVEEDOR00001 (la compra pide recPROVEEDOR00002)"],
        ["cambió el Proyecto (y su UN)", { compra: { [CF.proyecto]: [] } }, "línea 1: UN recUNDELPROYECT1 (la compra pide (vacío)); línea 1: Proyecto recPROYECTO000001 (la compra pide (vacío))"],
        ["un Debe alterado", { lineas: { 2: { [LF.debe]: 200 } } }, "línea 2: Debe 20000 (la compra pide 21000)"],
        ["sin Forma de pago guardada", { compra: { [CF.formaDePago]: [] } }, "no se puede armar el asiento que corresponde a la compra: Falta forma de pago: elegí con qué se paga la compra."],
      ])("CC-F6-05c: asiento que no coincide con su compra (%s) → 1 con los IDs; solo GET", async (_n, over, detalle) => {
        const r = await verificarCompra(compraConsistente(over));
        expect(r.code).toBe(1);
        expect(r.writes).toEqual([]);
        expect(r.err).toContain("Compras cuyo asiento Vigente no coincide con la compra");
        expect(r.err).toContain(`  - compra recCOK00000000003 · Clave ARCA 11|2|3|30333333338 · asiento recAOK: ${detalle}`);
      });

      it("CC-F6-05c: una cuenta que después pasó a Inactiva o a pedir UN no es diferencia; una Nota de crédito con las líneas invertidas coincide", async () => {
        const plan = contextoCompra.plan.map((p) => (p.id === "recCGASTO00000001" ? { ...p, fields: { ...p.fields, [PC.estado]: "Inactiva", [PC.requiereUn]: true, [PC.requiereProyecto]: true, [PC.imputable]: false } } : p));
        expect((await verificarCompra(compraConsistente(), plan)).code).toBe(0);
        const nc = compraConsistente({ compra: { [CF.tipoComprobante]: ["recTIPONOTACRED01"] }, lineas: { 1: { [LF.debe]: 0, [LF.haber]: 1000 }, 2: { [LF.debe]: 0, [LF.haber]: 210 }, 3: { [LF.debe]: 1210, [LF.haber]: 0 } } });
        expect((await verificarCompra(nc)).code).toBe(0);
      });
    });

    describe("CC-F6-04b-FIX: Ventas con «Categoría cuenta» y sin asiento Vigente", () => {
      const VF = TABLES.ventas.fields;
      const venta = (id: string, clave: string, cuenta: boolean) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { [VF.claveArca]: clave, ...(cuenta ? { [VF.categoriaCuenta]: ["recCUENTA0000001"] } : {}) } });
      const deVenta = (id: string, estado: string, ventaId: string) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { [AF.estado]: estado, [AF.origen]: "Venta", [AF.venta]: [ventaId] } });
      // CC-F6-04c: una Venta con su asiento COHERENTE (escrito a mano: Total 1.210, IVA 210, Neto 1.000, pesos).
      const LF = TABLES.lineasAsiento.fields;
      const PC = TABLES.planDeCuentas.fields;
      const cuenta = (id: string, codigo: string) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", fields: { [PC.codigo]: codigo, [PC.imputable]: true, [PC.estado]: "Activa", [PC.moneda]: "ARS" } });
      const contexto = {
        tipos: [{ id: "recTIPOFACTURA001", createdTime: "2026-07-01T10:00:00.000Z", fields: { [TABLES.tiposComprobante.fields.signo]: 1 } }],
        proyectos: [{ id: "recPROYECTO000001", createdTime: "2026-07-01T10:00:00.000Z", fields: { [TABLES.proyectos.fields.unidadNegocio]: ["recUNDELPROYECT1"] } }],
        plan: [cuenta("recCDEUDORES00001", "1.1.2.01"), cuenta("recCIVADEBITO0001", "2.1.3.01"), cuenta("recCUENTA0000001", "4.1.1.04"), cuenta("recCOTRA00000001", "4.1.1.05")],
      };
      const linea4 = (id: string, asiento: string, orden: number, cuentaId: string, debe: number, haber: number, extra: Record<string, unknown> = {}) => ({
        id,
        createdTime: "2026-07-01T10:00:00.000Z",
        fields: { [LF.asiento]: [asiento], [LF.orden]: orden, [LF.cuenta]: [cuentaId], [LF.debe]: debe, [LF.haber]: haber, [LF.monedaOriginal]: "ARS", [LF.importeMonedaOriginal]: debe || haber, [LF.tc]: 1, ...extra },
      });
      function consistente(over: { venta?: Record<string, unknown>; lineas?: Record<number, Record<string, unknown>> } = {}) {
        const venta = {
          id: "recVOK00000000003",
          createdTime: "2026-07-01T10:00:00.000Z",
          fields: {
            [VF.claveArca]: "11|2|3|30111111118",
            [VF.categoriaCuenta]: ["recCUENTA0000001"],
            [VF.tipoComprobante]: ["recTIPOFACTURA001"],
            [VF.fecha]: "2026-07-01",
            [VF.moneda]: "$",
            [VF.tipoCambio]: 1,
            [VF.impTotal]: 1210,
            [VF.totalIva]: 210,
            [VF.proyecto]: ["recPROYECTO000001"],
            [VF.cliente]: ["recCLIENTE0000001"],
            ...over.venta,
          },
        };
        const base = [
          linea4("recLOK1", "recAOK", 1, "recCDEUDORES00001", 1210, 0, { [LF.cliente]: ["recCLIENTE0000001"] }),
          linea4("recLOK2", "recAOK", 2, "recCUENTA0000001", 0, 1000, { [LF.unidadNegocio]: ["recUNDELPROYECT1"], [LF.proyecto]: ["recPROYECTO000001"] }),
          linea4("recLOK3", "recAOK", 3, "recCIVADEBITO0001", 0, 210),
        ];
        const lineas = base.map((l, i) => ({ ...l, fields: { ...l.fields, ...(over.lineas?.[i + 1] ?? {}) } }));
        return { venta, asiento: deVenta("recAOK", "Vigente", "recVOK00000000003"), lineas };
      }

      it("una Venta con cuenta y sin Vigente (sin asiento, o solo Anulado) → 1 con el ID y la Clave; la vieja sin cuenta no cuenta; solo GET", async () => {
        const ok = consistente();
        const ventas = [venta("recVSIN0000000001", "11|2|1|30111111118", true), venta("recVANU0000000002", "11|2|2|30111111118", true), ok.venta, venta("recVVIEJA00000004", "11|2|4|30111111118", false)];
        const asientos = [deVenta("recAANU", "Anulado", "recVANU0000000002"), ok.asiento];
        const r = await run(fakeAirtable(fullBase(), fullParams(), { ventas, asientos, lineas: ok.lineas, ...contexto }), true);
        expect(r.code).toBe(1);
        expect(r.writes).toEqual([]);
        expect(r.err).toContain("Ventas con «Categoría cuenta» y sin asiento Vigente");
        expect(r.err).toContain("  - recVSIN0000000001 · Clave ARCA 11|2|1|30111111118");
        expect(r.err).toContain("  - recVANU0000000002 · Clave ARCA 11|2|2|30111111118");
        expect(r.err).not.toContain("recVOK00000000003");
        expect(r.err).not.toContain("recVVIEJA00000004");
      });

      it("todas con su Vigente (que coincide con la venta), o Ventas viejas sin cuenta ni asiento → 0", async () => {
        const ok = consistente();
        const ventas = [ok.venta, venta("recVVIEJA00000004", "11|2|4|30111111118", false)];
        const r = await run(fakeAirtable(fullBase(), fullParams(), { ventas, asientos: [ok.asiento], lineas: ok.lineas, ...contexto }), true);
        expect(r.code).toBe(0);
        expect(r.out).toContain("ninguna Venta con «Categoría cuenta» o de una Factura A sin asiento Vigente y todas las que lo tienen coinciden con su asiento");
      });

      it.each<[string, Parameters<typeof consistente>[0], string]>([
        ["la venta cambió de cuenta y el asiento no (edición a medias)", { venta: { [VF.categoriaCuenta]: ["recCOTRA00000001"] } }, "línea 2: Cuenta recCUENTA0000001 (la venta pide recCOTRA00000001)"],
        ["la venta cambió de Cliente y el asiento no", { venta: { [VF.cliente]: ["recCLIENTE0000002"] } }, "línea 1: Cliente recCLIENTE0000001 (la venta pide recCLIENTE0000002)"],
        ["la venta cambió de Proyecto (y su UN) y el asiento no", { venta: { [VF.proyecto]: [] } }, "línea 2: UN recUNDELPROYECT1 (la venta pide (vacío)); línea 2: Proyecto recPROYECTO000001 (la venta pide (vacío))"],
        ["la venta tiene una UN propia distinta", { venta: { [VF.unidadNegocio]: ["recOTRAUN0000001"] } }, "línea 2: UN recUNDELPROYECT1 (la venta pide recOTRAUN0000001)"],
        ["un Debe distinto (importe)", { lineas: { 1: { [LF.debe]: 1200 } } }, "línea 1: Debe 120000 (la venta pide 121000)"],
        ["un Haber distinto", { lineas: { 3: { [LF.haber]: 200 } } }, "línea 3: Haber 20000 (la venta pide 21000)"],
        ["la moneda original", { lineas: { 1: { [LF.monedaOriginal]: "USD" } } }, "línea 1: Moneda original USD (la venta pide ARS)"],
        ["el TC", { lineas: { 1: { [LF.tc]: 2 } } }, "línea 1: TC 2 (la venta pide 1)"],
        ["el importe original", { lineas: { 2: { [LF.importeMonedaOriginal]: 999 } } }, "línea 2: Importe original 99900 (la venta pide 100000)"],
        ["un Proveedor que no va", { lineas: { 3: { [LF.proveedor]: ["recPROVEEDOR00001"] } } }, "línea 3: Proveedor recPROVEEDOR00001 (la venta pide (vacío))"],
      ])("CC-F6-04c: asiento que no coincide con su venta (%s) → 1 con los IDs; solo GET", async (_n, over, detalle) => {
        const c = consistente(over);
        const r = await run(fakeAirtable(fullBase(), fullParams(), { ventas: [c.venta], asientos: [c.asiento], lineas: c.lineas, ...contexto }), true);
        expect(r.code).toBe(1);
        expect(r.writes).toEqual([]);
        expect(r.err).toContain("Ventas cuyo asiento Vigente no coincide con la venta");
        expect(r.err).toContain(`  - venta recVOK00000000003 · Clave ARCA 11|2|3|30111111118 · asiento recAOK: ${detalle}`);
      });

      it("CC-F6-04d: una Venta de una Factura A emitida (link «Comprobantes emitidos») sin cuenta y sin Vigente → 1 con el ID, la Clave y la factura; solo GET", async () => {
        const deFactura = { id: "recVFACTURA000001", createdTime: "2026-07-01T10:00:00.000Z", fields: { [VF.claveArca]: "1|7|5|30111111118", [VF.comprobantesEmitidos]: ["recFACTURAEMITID1"] } };
        const vieja = venta("recVVIEJA00000004", "11|2|4|30111111118", false);
        const r = await run(fakeAirtable(fullBase(), fullParams(), { ventas: [deFactura, vieja], asientos: [deVenta("recAANU", "Anulado", "recVFACTURA000001")] }), true);
        expect(r.code).toBe(1);
        expect(r.writes).toEqual([]);
        expect(r.err).toContain("Ventas de una Factura A emitida sin asiento Vigente");
        expect(r.err).toContain("  - recVFACTURA000001 · Clave ARCA 1|7|5|30111111118 · factura recFACTURAEMITID1");
        expect(r.err).not.toContain("recVVIEJA00000004");
      });

      it("CC-F6-04d: la Venta de una Factura A CON su asiento Vigente (y coherente) no se marca → 0", async () => {
        const ok = consistente({ venta: { [VF.comprobantesEmitidos]: ["recFACTURAEMITID1"] } });
        const r = await run(fakeAirtable(fullBase(), fullParams(), { ventas: [ok.venta], asientos: [ok.asiento], lineas: ok.lineas, ...contexto }), true);
        expect(r.code).toBe(0);
      });

      it("CC-F6-04c: una línea de menos → 1; una cuenta que después pasó a Inactiva o a pedir UN NO es diferencia → 0", async () => {
        const c = consistente();
        const menos = await run(fakeAirtable(fullBase(), fullParams(), { ventas: [c.venta], asientos: [c.asiento], lineas: c.lineas.slice(0, 2), ...contexto }), true);
        expect(menos.code).toBe(1);
        expect(menos.err).toContain("asiento recAOK: tiene 2 líneas y la venta pide 3");
        const plan = contexto.plan.map((p) => (p.id === "recCUENTA0000001" ? { ...p, fields: { ...p.fields, [PC.estado]: "Inactiva", [PC.requiereUn]: true, [PC.requiereProyecto]: true } } : p));
        const inactiva = await run(fakeAirtable(fullBase(), fullParams(), { ventas: [c.venta], asientos: [c.asiento], lineas: c.lineas, ...contexto, plan }), true);
        expect(inactiva.code).toBe(0);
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

describe("CC-F6-04c · scripts/lib/ts-paths.mjs (Node real, como `npm run setup:asientos`)", () => {
  it("con el hook, Node carga el comparador TS de la app (alias @/ y .ts sin extensión) y lo usa", () => {
    const codigo = [
      'const m = await import("./lib/contabilidad/verificar-ventas.ts");',
      'const r = m.compararLineas([{ orden: 1, cuenta: "recA", debe: 100, haber: 0, monedaOriginal: "ARS", importeOriginal: 100, tc: 1, unidadNegocio: null, proyecto: null, cliente: null, proveedor: null }], []);',
      "console.log(typeof m.diferenciasAsientoVenta, JSON.stringify(r));",
    ].join("\n");
    const salida = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", "./scripts/lib/ts-paths.mjs", "--input-type=module", "-e", codigo], { cwd: ROOT, encoding: "utf8" });
    expect(salida.trim()).toBe('function ["tiene 0 líneas y la venta pide 1"]');
  });

  it("CC-F6-05c: Node real también carga el comparador de Compras", () => {
    const codigo = 'const m = await import("./lib/contabilidad/verificar-compras.ts"); console.log(typeof m.diferenciasAsientoCompra, typeof m.lineasEsperadasCompra);';
    const salida = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", "./scripts/lib/ts-paths.mjs", "--input-type=module", "-e", codigo], { cwd: ROOT, encoding: "utf8" });
    expect(salida.trim()).toBe("function function");
  });

  it("package.json corre setup:asientos con el hook", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["setup:asientos"]).toContain("--import ./scripts/lib/ts-paths.mjs");
  });
});
