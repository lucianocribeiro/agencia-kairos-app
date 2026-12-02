import { describe, expect, it } from "vitest";

import { TABLES } from "@/lib/airtable/schema";

import { PARAMETROS_NUEVOS, setupVentasContabilidad, UPDATE_SCHEMA_MESSAGE, VENTAS_LINKS } from "../scripts/lib/setup-ventas-contabilidad.mjs";

type Field = { id: string; name: string; type: string; description?: string; options?: Record<string, unknown> };
type Table = { id: string; name: string; primaryFieldId: string; fields: Field[] };
type Rec = { id: string; fields: Record<string, unknown> };
type Link = (typeof VENTAS_LINKS)[number];

const V = TABLES.ventas;
const PC = TABLES.planDeCuentas;
const P = TABLES.parametros.fields;
const BASE = "appxGhn6qLbmWvMke";

let seq = 0;
const newId = (prefix: string) => `${prefix}${String(++seq).padStart(14, "0")}`.slice(0, 17);

/** Ventas y Plan de cuentas (solo el primario); `completa`: con los 2 links y sus inversos con los IDs de schema.ts. */
function base(completa: boolean): Table[] {
  const ventas: Table = { id: V.id, name: "Ventas", primaryFieldId: V.fields.claveArca, fields: [{ id: V.fields.claveArca, name: "Clave ARCA", type: "singleLineText" }] };
  const plan: Table = { id: PC.id, name: "Plan de cuentas", primaryFieldId: PC.fields.codigo, fields: [{ id: PC.fields.codigo, name: "Código", type: "singleLineText" }] };
  if (completa) {
    for (const l of VENTAS_LINKS as Link[]) {
      const id = (V.fields as Record<string, string>)[l.key];
      const inv = (PC.fields as Record<string, string>)[l.inverse];
      ventas.fields.push({ id, name: l.name, type: "multipleRecordLinks", options: { linkedTableId: PC.id, inverseLinkFieldId: inv } });
      plan.fields.push({ id: inv, name: "Ventas", type: "multipleRecordLinks", options: { linkedTableId: V.id, inverseLinkFieldId: id } });
    }
  }
  return [ventas, plan];
}

const paramsCompletos = (valores: Record<string, string> = {}): Rec[] =>
  (PARAMETROS_NUEVOS as { concepto: string }[]).map((p, i) => ({ id: `recPARAM0000000${i}0`, fields: { [P.concepto]: p.concepto, ...(valores[p.concepto] ? { [P.valor]: valores[p.concepto] } : {}) } }));

function fakeAirtable(tables: Table[], params: Rec[], opts: { ventas?: Rec[]; cuentas?: Rec[]; rechazar?: (method: string, url: string, body?: Record<string, unknown>) => boolean } = {}) {
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    // Pedido rechazado por la Meta API / la API de registros: no se aplica nada.
    if (opts.rechazar?.(method, url, body)) return Response.json({ error: { type: "INVALID_REQUEST_UNKNOWN" } }, { status: 422 });
    if (url.includes(`/v0/${BASE}/${TABLES.parametros.id}`)) {
      if (method === "GET") return Response.json({ records: params });
      const created = body.records.map((r: Rec) => ({ id: newId("rec"), fields: r.fields }));
      params.push(...created);
      return Response.json({ records: created });
    }
    if (url.includes(`/v0/${BASE}/${V.id}?`)) return Response.json({ records: opts.ventas ?? [] });
    if (url.includes(`/v0/${BASE}/${PC.id}?`)) return Response.json({ records: opts.cuentas ?? [] });
    if (method === "GET") return Response.json({ tables: structuredClone(tables) });
    const tableId = /tables\/(tbl\w+)\/fields/.exec(url)![1];
    const table = tables.find((t) => t.id === tableId)!;
    const target = tables.find((t) => t.id === body.options.linkedTableId)!;
    const field: Field = { ...body, id: newId("fld") };
    const inverse: Field = { id: newId("fld"), name: table.name, type: "multipleRecordLinks", options: { linkedTableId: table.id, inverseLinkFieldId: field.id } };
    field.options = { ...body.options, inverseLinkFieldId: inverse.id };
    table.fields.push(field);
    target.fields.push(inverse);
    return Response.json(structuredClone(field));
  };
  return { fn: fn as unknown as typeof fetch, calls, tables, params };
}

async function run(fake: ReturnType<typeof fakeAirtable>, mode: "dry-run" | "apply" | "verify") {
  const out: string[] = [];
  const err: string[] = [];
  const code = await setupVentasContabilidad({ token: "patFAKE", baseId: BASE, mode, fetch: fake.fn, sleep: async () => {}, log: (s: string) => out.push(s), error: (s: string) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n"), writes: fake.calls.filter((c) => c.method !== "GET") };
}

describe("setup-ventas-contabilidad · dry-run (por defecto)", () => {
  it("base sin nada: lista exactamente 2 campos, 2 inversos y 2 Parámetros, y no escribe nada", async () => {
    const r = await run(fakeAirtable(base(false), []), "dry-run");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("+ Ventas › «Categoría cuenta» (link a Plan de cuentas)");
    expect(r.out).toContain("+ Ventas › «Cuenta Otros Tributos» (link a Plan de cuentas)");
    expect(r.out).toContain("+ Parámetros › «Cuenta de ingresos por defecto» con el Valor vacío");
    expect(r.out).toContain("+ Parámetros › «Cuenta de egresos por defecto» con el Valor vacío");
    expect(r.out).toContain("Total: 2 campo(s) en Ventas, 2 inverso(s) en Plan de cuentas, 2 registro(s) en Parámetros. Nada más.");
  });

  it("base completa: compara con schema.ts como --verify, sin escribir", async () => {
    const r = await run(fakeAirtable(base(true), paramsCompletos()), "dry-run");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("Nada para crear");
  });
});

describe("setup-ventas-contabilidad · --apply", () => {
  it("crea los 2 links (a Plan de cuentas, multi-link) y los 2 Parámetros SIN Valor; con IDs nuevos pide actualizar schema.ts", async () => {
    const fake = fakeAirtable(base(false), []);
    const r = await run(fake, "apply");
    expect(r.code).toBe(1);
    expect(r.err).toContain(UPDATE_SCHEMA_MESSAGE);
    const campos = r.writes.filter((w) => w.url.endsWith(`/tables/${V.id}/fields`));
    expect(campos.map((w) => w.body)).toEqual(
      (VENTAS_LINKS as Link[]).map((l) => ({ name: l.name, type: "multipleRecordLinks", description: l.description, options: { linkedTableId: PC.id } })),
    );
    const posts = r.writes.filter((w) => w.url.includes(TABLES.parametros.id));
    expect(posts).toHaveLength(1);
    expect(posts[0].method).toBe("POST");
    for (const rec of (posts[0].body as { records: Rec[] }).records) expect(Object.keys(rec.fields).sort()).toEqual([P.concepto, P.descripcion].sort());
    expect(r.writes).toHaveLength(3);
    // Los inversos los creó «Airtable» en Plan de cuentas.
    expect(fake.tables.find((t) => t.id === PC.id)!.fields.filter((f) => f.type === "multipleRecordLinks")).toHaveLength(2);
  });

  it("nunca completa un Parámetro vacío ni pisa uno con Valor (sin PATCH); no duplica lo que existe", async () => {
    const params = paramsCompletos({ "Cuenta de egresos por defecto": "5.1.1.01" });
    const r = await run(fakeAirtable(base(true), params), "apply");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(params.find((p) => p.fields[P.concepto] === "Cuenta de ingresos por defecto")!.fields[P.valor]).toBeUndefined();
  });

  it("solo falta un Parámetro: crea solo ese", async () => {
    const params = paramsCompletos().slice(0, 1);
    const r = await run(fakeAirtable(base(true), params), "apply");
    expect(r.code).toBe(0);
    expect(r.writes).toHaveLength(1);
    expect((r.writes[0].body as { records: Rec[] }).records.map((x) => x.fields[P.concepto])).toEqual(["Cuenta de egresos por defecto"]);
  });

  it("un pedido rechazado a mitad del --apply: corta con un error claro, no escribe nada más, sale con 1; la segunda corrida completa el resto sin duplicar", async () => {
    const tables = base(false);
    const params: Rec[] = [];
    // Primera corrida: la Meta API rechaza el segundo campo («Cuenta Otros Tributos»).
    const fake1 = fakeAirtable(tables, params, { rechazar: (m, _u, b) => m === "POST" && b?.name === "Cuenta Otros Tributos" });
    const r1 = await run(fake1, "apply");
    expect(r1.code).toBe(1);
    expect(r1.err).toContain("✖ Airtable respondió 422 (INVALID_REQUEST_UNKNOWN)");
    expect(r1.err).toContain("hecho antes del error: link «Ventas › Categoría cuenta» creado");
    expect(r1.err).toContain("Corré el script de nuevo: reusa lo que ya existe.");
    // Intentó el primero (aplicado) y el segundo (rechazado); después no escribió nada más (ni Parámetros).
    expect(r1.writes.map((w) => (w.body as { name?: string }).name)).toEqual(["Categoría cuenta", "Cuenta Otros Tributos"]);
    expect(params).toEqual([]);
    expect(tables[0].fields.map((f) => f.name)).toEqual(["Clave ARCA", "Categoría cuenta"]);

    // Segunda corrida sobre la misma base: crea solo lo que falta (sin duplicar «Categoría cuenta»).
    const fake2 = fakeAirtable(tables, params);
    const r2 = await run(fake2, "apply");
    expect(r2.writes.filter((w) => w.url.endsWith("/fields")).map((w) => (w.body as { name: string }).name)).toEqual(["Cuenta Otros Tributos"]);
    expect(r2.writes.filter((w) => w.url.includes(TABLES.parametros.id))).toHaveLength(1);
    expect(tables[0].fields.map((f) => f.name)).toEqual(["Clave ARCA", "Categoría cuenta", "Cuenta Otros Tributos"]);
    expect(tables[1].fields.filter((f) => f.type === "multipleRecordLinks")).toHaveLength(2);
    expect(params.map((p) => p.fields[P.concepto])).toEqual(["Cuenta de ingresos por defecto", "Cuenta de egresos por defecto"]);
    // Termina pidiendo actualizar schema.ts (los IDs del fake son nuevos), como toda primera creación.
    expect(r2.code).toBe(1);
    expect(r2.err).toContain(UPDATE_SCHEMA_MESSAGE);
    // Tercera corrida: nada para crear.
    const r3 = await run(fakeAirtable(tables, params), "apply");
    expect(r3.writes).toEqual([]);
  });

  it("el POST de Parámetros rechazado: los links quedan, los Parámetros no; la segunda corrida crea solo los Parámetros", async () => {
    const tables = base(false);
    const params: Rec[] = [];
    const r1 = await run(fakeAirtable(tables, params, { rechazar: (m, u) => m === "POST" && u.includes(TABLES.parametros.id) }), "apply");
    expect(r1.code).toBe(1);
    expect(r1.err).toContain("hecho antes del error: link «Ventas › Cuenta Otros Tributos» creado");
    expect(params).toEqual([]);
    const r2 = await run(fakeAirtable(tables, params), "apply");
    expect(r2.writes).toHaveLength(1);
    expect(r2.writes[0].url).toContain(TABLES.parametros.id);
    expect(params).toHaveLength(2);
  });

  it("un problema de estructura: no escribe nada", async () => {
    const tables = base(false);
    tables[0].fields.push({ id: "fldMAL00000000000", name: "Categoría cuenta", type: "singleLineText" });
    const r = await run(fakeAirtable(tables, []), "apply");
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain("Ventas › Categoría cuenta es singleLineText, se esperaba multipleRecordLinks");
  });
});

describe("setup-ventas-contabilidad · --verify", () => {
  it("base completa con Parámetros vacíos → 0, solo GET, y acepta el Valor vacío", async () => {
    const r = await run(fakeAirtable(base(true), paramsCompletos()), "verify");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("«Cuenta de ingresos por defecto» = vacío (sin cuenta por defecto)");
  });

  it("un Valor que no sirve: aviso, no falla", async () => {
    const cuentas = [{ id: "recCTA00000000001", fields: { [PC.fields.codigo]: "5.1.1.01", [PC.fields.imputable]: true, [PC.fields.estado]: "Activa" } }];
    const r = await run(fakeAirtable(base(true), paramsCompletos({ "Cuenta de ingresos por defecto": "5.1.1.01", "Cuenta de egresos por defecto": "5.1.1.01" }), { cuentas }), "verify");
    expect(r.code).toBe(0);
    expect(r.out).toContain("⚠ Parámetros › «Cuenta de ingresos por defecto»: la cuenta 5.1.1.01 no es del rubro 4");
    expect(r.out).toContain("✔ Parámetros › «Cuenta de egresos por defecto» = «5.1.1.01»");
  });

  it.each([
    ["falta un link", (t: Table[]) => { t[0].fields = t[0].fields.filter((f) => f.name !== "Cuenta Otros Tributos"); }, "Ventas › «Cuenta Otros Tributos»"],
    ["link a otra tabla", (t: Table[]) => { (t[0].fields.find((f) => f.name === "Categoría cuenta")!.options as Record<string, unknown>).linkedTableId = TABLES.compras.id; }, "Ventas › Categoría cuenta apunta a"],
    ["otro ID que schema.ts", (t: Table[]) => { t[0].fields.find((f) => f.name === "Categoría cuenta")!.id = "fldOTRO0000000000"; }, "ventas.categoriaCuenta: real fldOTRO0000000000 ≠ schema.ts"],
    ["inverso con otro ID", (t: Table[]) => { const f = t[0].fields.find((f) => f.name === "Categoría cuenta")!; const inv = t[1].fields.find((x) => x.id === (f.options as Record<string, string>).inverseLinkFieldId)!; inv.id = "fldINV00000000000"; (f.options as Record<string, unknown>).inverseLinkFieldId = inv.id; }, "planDeCuentas.ventasCategoria: real fldINV00000000000 ≠ schema.ts"],
  ])("%s → 1, solo GET", async (_, mutate, message) => {
    const tables = base(true);
    mutate(tables);
    const r = await run(fakeAirtable(tables, paramsCompletos()), "verify");
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain(message);
  });

  it("falta un Parámetro o está repetido → 1", async () => {
    const r1 = await run(fakeAirtable(base(true), paramsCompletos().slice(1)), "verify");
    expect(r1.code).toBe(1);
    expect(r1.err).toContain("Parámetros › «Cuenta de ingresos por defecto»");
    const r2 = await run(fakeAirtable(base(true), [...paramsCompletos(), { id: "recDUP00000000000", fields: { [P.concepto]: "Cuenta de egresos por defecto" } }]), "verify");
    expect(r2.code).toBe(1);
    expect(r2.err).toContain("«Cuenta de egresos por defecto» está 2 veces");
  });

  it("una Venta con dos cuentas en un link de un solo registro → 1", async () => {
    const ventas = [{ id: "recVENTA000000001", fields: { [V.fields.categoriaCuenta]: ["recA0000000000001", "recB0000000000001"] } }];
    const r = await run(fakeAirtable(base(true), paramsCompletos(), { ventas }), "verify");
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain("recVENTA000000001 (Categoría cuenta)");
  });
});
