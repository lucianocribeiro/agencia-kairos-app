import { afterEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";

import { ASIGNACION, COMPRAS_LINKS, MIN_INTERVAL_MS, setupComprasContabilidad, UPDATE_SCHEMA_MESSAGE } from "../scripts/lib/setup-compras-contabilidad.mjs";

/**
 * setup:compras-contabilidad (CC-F6-05a) con una Meta API y una API de registros falsas: dry-run no
 * escribe; --apply crea exactamente los 3 links (con sus inversos) y «Asignación»; --verify falla con
 * un campo que falta, otro tipo u opciones, otro ID que schema.ts o una Compra con dos cuentas; nunca
 * se escribe un Parámetro.
 */
type Field = { id: string; name: string; type: string; description?: string; options?: Record<string, unknown> };
type Table = { id: string; name: string; primaryFieldId: string; fields: Field[] };
type Rec = { id: string; fields: Record<string, unknown> };
type Link = (typeof COMPRAS_LINKS)[number];

const C = TABLES.compras;
const PC = TABLES.planDeCuentas;
const P = TABLES.parametros.fields;
const BASE = "appxGhn6qLbmWvMke";
const EGRESOS = "Cuenta de egresos por defecto";

let seq = 0;
const newId = (prefix: string) => `${prefix}${String(++seq).padStart(14, "0")}`.slice(0, 17);

/** Compras (primario + «Asientos») y Plan de cuentas; `completa`: con los 3 links, sus inversos y «Asignación» con los IDs de schema.ts. */
function base(completa: boolean): Table[] {
  const compras: Table = {
    id: C.id,
    name: "Compras",
    primaryFieldId: C.fields.claveArca,
    fields: [
      { id: C.fields.claveArca, name: "Clave ARCA", type: "singleLineText" },
      { id: C.fields.asientos, name: "Asientos", type: "multipleRecordLinks", options: { linkedTableId: TABLES.asientos.id } },
    ],
  };
  const plan: Table = { id: PC.id, name: "Plan de cuentas", primaryFieldId: PC.fields.codigo, fields: [{ id: PC.fields.codigo, name: "Código", type: "singleLineText" }] };
  if (completa) {
    for (const l of COMPRAS_LINKS as Link[]) {
      const id = (C.fields as Record<string, string>)[l.key];
      const inv = (PC.fields as Record<string, string>)[l.inverse];
      compras.fields.push({ id, name: l.name, type: "multipleRecordLinks", options: { linkedTableId: PC.id, inverseLinkFieldId: inv } });
      plan.fields.push({ id: inv, name: "Compras", type: "multipleRecordLinks", options: { linkedTableId: C.id, inverseLinkFieldId: id } });
    }
    compras.fields.push({ id: C.fields.asignacion, name: "Asignación", type: "singleSelect", options: { choices: ASIGNACION.choices.map((name: string, i: number) => ({ id: `sel${i}`, name })) } });
  }
  return [compras, plan];
}

const paramEgresos = (valor?: string): Rec[] => [{ id: "recPARAMEGRESOS01", fields: { [P.concepto]: EGRESOS, ...(valor ? { [P.valor]: valor } : {}) } }];

function fakeAirtable(tables: Table[], params: Rec[], opts: { compras?: Rec[]; cuentas?: Rec[]; pagina?: number; rechazar?: (method: string, url: string, body?: Record<string, unknown>) => boolean } = {}) {
  const calls: { method: string; url: string; body?: Record<string, unknown>; at: number }[] = [];
  /** Lista paginada por offset como la API de registros (páginas de `opts.pagina`, por defecto todo en una). */
  const paginar = (records: Rec[], url: string) => {
    const size = opts.pagina ?? Infinity;
    const desde = Number(new URL(url).searchParams.get("offset") ?? 0);
    const hasta = desde + size;
    return Response.json({ records: records.slice(desde, hasta), ...(hasta < records.length ? { offset: String(hasta) } : {}) });
  };
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body, at: Date.now() });
    if (opts.rechazar?.(method, url, body)) return Response.json({ error: { type: "INVALID_REQUEST_UNKNOWN" } }, { status: 422 });
    if (url.includes(`/v0/${BASE}/${TABLES.parametros.id}`)) {
      if (method === "GET") return Response.json({ records: params });
      throw new Error("el script nunca escribe Parámetros");
    }
    if (url.includes(`/v0/${BASE}/${C.id}?`)) return paginar(opts.compras ?? [], url);
    if (url.includes(`/v0/${BASE}/${PC.id}?`)) return paginar(opts.cuentas ?? [], url);
    if (method === "GET") return Response.json({ tables: structuredClone(tables) });
    const tableId = /tables\/(tbl\w+)\/fields/.exec(url)![1];
    const table = tables.find((t) => t.id === tableId)!;
    const field: Field = { ...body, id: newId("fld") };
    if (body.type === "multipleRecordLinks") {
      const target = tables.find((t) => t.id === body.options.linkedTableId)!;
      const inverse: Field = { id: newId("fld"), name: table.name, type: "multipleRecordLinks", options: { linkedTableId: table.id, inverseLinkFieldId: field.id } };
      field.options = { ...body.options, inverseLinkFieldId: inverse.id };
      target.fields.push(inverse);
    } else if (body.type === "singleSelect") {
      field.options = { choices: body.options.choices.map((c: { name: string }, i: number) => ({ id: `selNEW${i}`, name: c.name, color: "grayLight2" })) };
    }
    table.fields.push(field);
    return Response.json(structuredClone(field));
  };
  return { fn: fn as unknown as typeof fetch, calls, tables, params };
}

async function run(fake: ReturnType<typeof fakeAirtable>, mode: "dry-run" | "apply" | "verify", sleep: (ms: number) => Promise<void> = async () => {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await setupComprasContabilidad({ token: "patFAKE", baseId: BASE, mode, fetch: fake.fn, sleep, log: (s: string) => out.push(s), error: (s: string) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n"), writes: fake.calls.filter((c) => c.method !== "GET") };
}

describe("setup-compras-contabilidad · dry-run (por defecto)", () => {
  it("base sin nada: lista exactamente 4 campos y 3 inversos, ningún Parámetro, y no escribe nada", async () => {
    const r = await run(fakeAirtable(base(false), paramEgresos()), "dry-run");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("+ Compras › «Categoría cuenta» (link a Plan de cuentas)");
    expect(r.out).toContain("+ Compras › «Forma de pago» (link a Plan de cuentas)");
    expect(r.out).toContain("+ Compras › «Cuenta Otros Tributos» (link a Plan de cuentas)");
    expect(r.out).toContain("+ Compras › «Asignación» (single select: Corporativo, SK, LR; sin valor en los registros existentes)");
    expect(r.out.match(/\+ Plan de cuentas › inverso de/g)).toHaveLength(3);
    expect(r.out).toContain("Total: 4 campo(s) en Compras, 3 inverso(s) en Plan de cuentas. Ningún registro ni Parámetro se escribe");
    expect(r.out).not.toContain("Parámetros › «");
  });

  it("base completa: compara con schema.ts como --verify, sin escribir", async () => {
    const r = await run(fakeAirtable(base(true), paramEgresos()), "dry-run");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("Nada para crear");
  });
});

describe("setup-compras-contabilidad · --apply", () => {
  it("crea exactamente los 3 links (multi-link a Plan de cuentas) y «Asignación» (3 opciones); ningún registro ni Parámetro; con IDs nuevos pide actualizar schema.ts", async () => {
    const fake = fakeAirtable(base(false), paramEgresos());
    const r = await run(fake, "apply");
    expect(r.code).toBe(1);
    expect(r.err).toContain(UPDATE_SCHEMA_MESSAGE);
    expect(r.writes.every((w) => w.method === "POST" && w.url.endsWith(`/meta/bases/${BASE}/tables/${C.id}/fields`))).toBe(true);
    expect(r.writes.map((w) => w.body)).toEqual([
      ...(COMPRAS_LINKS as Link[]).map((l) => ({ name: l.name, type: "multipleRecordLinks", description: l.description, options: { linkedTableId: PC.id } })),
      { name: "Asignación", type: "singleSelect", description: ASIGNACION.description, options: { choices: [{ name: "Corporativo" }, { name: "SK" }, { name: "LR" }] } },
    ]);
    // Los 3 inversos los creó «Airtable» en Plan de cuentas; el Parámetro sigue sin Valor.
    expect(fake.tables.find((t) => t.id === PC.id)!.fields.filter((f) => f.type === "multipleRecordLinks")).toHaveLength(3);
    expect(fake.params[0].fields[P.valor]).toBeUndefined();
    // Los IDs reales que pide copiar a schema.ts: los 4 de Compras y los 3 inversos.
    expect(r.err.match(/real fld\w+ ≠ schema\.ts/g)).toHaveLength(7);
  });

  it("base completa: nada para crear, sin escrituras (nunca completa el Parámetro vacío)", async () => {
    const fake = fakeAirtable(base(true), paramEgresos());
    const r = await run(fake, "apply");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(fake.params[0].fields[P.valor]).toBeUndefined();
  });

  it("un pedido rechazado a mitad: corta con un error claro y sale con 1; la segunda corrida crea solo lo que falta", async () => {
    const tables = base(false);
    const r1 = await run(fakeAirtable(tables, paramEgresos(), { rechazar: (m, _u, b) => m === "POST" && b?.name === "Forma de pago" }), "apply");
    expect(r1.code).toBe(1);
    expect(r1.err).toContain("✖ Airtable respondió 422 (INVALID_REQUEST_UNKNOWN)");
    expect(r1.err).toContain("hecho antes del error: link «Compras › Categoría cuenta» creado");
    expect(r1.writes.map((w) => (w.body as { name?: string }).name)).toEqual(["Categoría cuenta", "Forma de pago"]);
    const r2 = await run(fakeAirtable(tables, paramEgresos()), "apply");
    expect(r2.writes.map((w) => (w.body as { name: string }).name)).toEqual(["Forma de pago", "Cuenta Otros Tributos", "Asignación"]);
    expect(tables[0].fields.map((f) => f.name)).toEqual(["Clave ARCA", "Asientos", "Categoría cuenta", "Forma de pago", "Cuenta Otros Tributos", "Asignación"]);
    const r3 = await run(fakeAirtable(tables, paramEgresos()), "apply");
    expect(r3.writes).toEqual([]);
  });

  it("un problema de estructura: no escribe nada", async () => {
    const tables = base(false);
    tables[0].fields.push({ id: "fldMAL00000000000", name: "Asignación", type: "singleLineText" });
    const r = await run(fakeAirtable(tables, paramEgresos()), "apply");
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain("Compras › Asignación es singleLineText, se esperaba singleSelect");
  });
});

describe("setup-compras-contabilidad · --verify", () => {
  it("base completa con el Parámetro vacío → 0, solo GET", async () => {
    const r = await run(fakeAirtable(base(true), paramEgresos()), "verify");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.out).toContain("«Cuenta de egresos por defecto» = vacío (sin cuenta por defecto)");
    expect(r.out).toContain("✔ Datos: 0 compras");
  });

  it("el Parámetro con un Valor que no sirve: aviso, no falla; con uno válido lo muestra", async () => {
    const cuentas = [{ id: "recCTA00000000001", fields: { [PC.fields.codigo]: "4.1.1.01", [PC.fields.imputable]: true, [PC.fields.estado]: "Activa" } }];
    const r1 = await run(fakeAirtable(base(true), paramEgresos("4.1.1.01"), { cuentas }), "verify");
    expect(r1.code).toBe(0);
    expect(r1.out).toContain("⚠ Parámetros › «Cuenta de egresos por defecto»: la cuenta 4.1.1.01 no es del rubro 5");
    const buena = [{ id: "recCTA00000000002", fields: { [PC.fields.codigo]: "5.2.1.06", [PC.fields.imputable]: true, [PC.fields.estado]: "Activa" } }];
    const r2 = await run(fakeAirtable(base(true), paramEgresos("5.2.1.06"), { cuentas: buena }), "verify");
    expect(r2.out).toContain("✔ Parámetros › «Cuenta de egresos por defecto» = «5.2.1.06»");
  });

  it.each([
    ["falta un link", (t: Table[]) => { t[0].fields = t[0].fields.filter((f) => f.name !== "Forma de pago"); }, "Compras › «Forma de pago»"],
    ["falta «Asignación»", (t: Table[]) => { t[0].fields = t[0].fields.filter((f) => f.name !== "Asignación"); }, "Compras › «Asignación» (single select)"],
    ["«Asignación» de otro tipo", (t: Table[]) => { const f = t[0].fields.find((f) => f.name === "Asignación")!; f.type = "multipleSelects"; }, "Compras › Asignación es multipleSelects, se esperaba singleSelect"],
    ["«Asignación» con otras opciones", (t: Table[]) => { (t[0].fields.find((f) => f.name === "Asignación")!.options as { choices: { name: string }[] }).choices.pop(); }, "Compras › Asignación: opciones «Corporativo, SK», se esperaban «Corporativo, SK, LR»"],
    ["link de otro tipo", (t: Table[]) => { t[0].fields.find((f) => f.name === "Cuenta Otros Tributos")!.type = "singleLineText"; }, "Compras › Cuenta Otros Tributos es singleLineText, se esperaba multipleRecordLinks"],
    ["link a otra tabla", (t: Table[]) => { (t[0].fields.find((f) => f.name === "Categoría cuenta")!.options as Record<string, unknown>).linkedTableId = TABLES.ventas.id; }, "Compras › Categoría cuenta apunta a"],
    ["otro ID que schema.ts", (t: Table[]) => { t[0].fields.find((f) => f.name === "Forma de pago")!.id = "fldOTRO0000000000"; }, "compras.formaDePago: real fldOTRO0000000000 ≠ schema.ts"],
    ["inverso con otro ID", (t: Table[]) => { const f = t[0].fields.find((f) => f.name === "Forma de pago")!; const inv = t[1].fields.find((x) => x.id === (f.options as Record<string, string>).inverseLinkFieldId)!; inv.id = "fldINV00000000000"; (f.options as Record<string, unknown>).inverseLinkFieldId = inv.id; }, "planDeCuentas.comprasFormaDePago: real fldINV00000000000 ≠ schema.ts"],
    ["sin «Asientos»", (t: Table[]) => { t[0].fields = t[0].fields.filter((f) => f.name !== "Asientos"); }, "Compras › «Asientos»"],
  ])("%s → 1, solo GET", async (_, mutate, message) => {
    const tables = base(true);
    mutate(tables);
    const r = await run(fakeAirtable(tables, paramEgresos()), "verify");
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain(message);
  });

  it("falta el Parámetro de egresos o está repetido → 1 (y nunca lo crea)", async () => {
    const r1 = await run(fakeAirtable(base(true), []), "verify");
    expect(r1.code).toBe(1);
    expect(r1.err).toContain("Parámetros › «Cuenta de egresos por defecto» no existe");
    const r2 = await run(fakeAirtable(base(true), []), "apply");
    expect(r2.code).toBe(1);
    expect(r2.writes).toEqual([]);
    const r3 = await run(fakeAirtable(base(true), [...paramEgresos(), { id: "recDUP00000000000", fields: { [P.concepto]: EGRESOS } }]), "verify");
    expect(r3.code).toBe(1);
    expect(r3.err).toContain("«Cuenta de egresos por defecto» está 2 veces");
  });

  it.each(COMPRAS_LINKS as Link[])("una Compra con dos cuentas en «$name» → 1", async (l) => {
    const compras = [{ id: "recCOMPRA00000001", fields: { [(C.fields as Record<string, string>)[l.key]]: ["recA0000000000001", "recB0000000000001"] } }];
    const r = await run(fakeAirtable(base(true), paramEgresos(), { compras }), "verify");
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain(`recCOMPRA00000001 (${l.name})`);
  });
});

describe("setup-compras-contabilidad · paginación y espaciado (CC-F6-05a-FIX)", () => {
  afterEach(() => vi.useRealTimers());

  const cuenta = (n: number) => ({ id: `recCTA${String(n).padStart(11, "0")}`, fields: { [PC.fields.codigo]: `5.2.1.${String(n).padStart(2, "0")}`, [PC.fields.imputable]: true, [PC.fields.estado]: "Activa" } });
  const compra = (n: number, cuentas = 1) => ({ id: `recCOMPRA${String(n).padStart(8, "0")}`, fields: { [C.fields.formaDePago]: Array.from({ length: cuentas }, (_, i) => `recX${String(n * 10 + i).padStart(13, "0")}`) } });

  it("--verify lee todas las páginas: una Compra con dos cuentas en la página 2 (de 3) se detecta; el Parámetro se encuentra en la página 2 del Plan", async () => {
    const compras = [compra(1), compra(2), compra(3), compra(4, 2), compra(5)];
    const cuentas = [cuenta(1), cuenta(2), cuenta(6)];
    const fake = fakeAirtable(base(true), paramEgresos("5.2.1.06"), { compras, cuentas, pagina: 2 });
    const r = await run(fake, "verify");
    expect(r.code).toBe(1);
    expect(r.writes).toEqual([]);
    expect(r.err).toContain("recCOMPRA00000004 (Forma de pago)");
    expect(r.out).toContain("✔ Parámetros › «Cuenta de egresos por defecto» = «5.2.1.06»");
    const pedidos = (tabla: string) => fake.calls.filter((c) => c.url.includes(`/v0/${BASE}/${tabla}?`)).map((c) => new URL(c.url).searchParams.get("offset"));
    expect(pedidos(C.id)).toEqual([null, "2", "4"]);
    expect(pedidos(PC.id)).toEqual([null, "2"]);
  });

  it("sin problemas en ninguna página → 0 y cuenta todas las compras", async () => {
    const compras = [compra(1), compra(2), compra(3)];
    const r = await run(fakeAirtable(base(true), paramEgresos(), { compras, pagina: 2 }), "verify");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("✔ Datos: 3 compras");
  });

  it(`respeta ${MIN_INTERVAL_MS} ms entre pedidos (reloj observable): duerme lo que falta y nunca pide antes`, async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-02T12:00:00Z") });
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      vi.advanceTimersByTime(ms);
    };
    const fake = fakeAirtable(base(false), paramEgresos(), { compras: [compra(1), compra(2), compra(3)], pagina: 1 });
    const r = await run(fake, "apply", sleep);
    expect(r.code).toBe(1); // IDs nuevos → «Actualizá schema.ts»
    expect(fake.calls.length).toBeGreaterThan(5);
    const gaps = fake.calls.slice(1).map((c, i) => c.at - fake.calls[i].at);
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(MIN_INTERVAL_MS);
    // Sin tiempo propio entre pedidos (el reloj solo avanza al dormir), cada espera es el intervalo completo.
    expect(sleeps).toHaveLength(fake.calls.length - 1);
    for (const ms of sleeps) expect(ms).toBe(MIN_INTERVAL_MS);
  });
});
