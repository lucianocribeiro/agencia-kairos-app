import { describe, expect, it } from "vitest";

import { TABLES } from "@/lib/airtable/schema";

import { APLICACIONES_CAMPOS, MIN_INTERVAL_MS, setupTesoreriaContabilidad, TESORERIA_CAMPOS, UPDATE_SCHEMA_MESSAGE } from "../scripts/lib/setup-tesoreria-contabilidad.mjs";
import { read } from "./source-files";

/**
 * setup:tesoreria-contabilidad (CC-F6-06a) con una Meta API y una API de registros falsas y estrictas
 * (cualquier pedido inesperado lanza): dry-run no escribe; --apply crea exactamente «Tipo contable»,
 * «TC asignado» y «Cuenta contable»; --verify solo hace GET, pagina los datos y falla con cualquier
 * diferencia. Nunca crea «Asiento» ni campos en Aplicaciones, y nunca escribe un registro.
 */
type Field = { id: string; name: string; type: string; description?: string; options?: Record<string, unknown> };
type Table = { id: string; name: string; fields: Field[] };
type Rec = { id: string; fields: Record<string, unknown> };

const T = TABLES.tesoreria;
const PC = TABLES.planDeCuentas;
const AP = TABLES.aplicaciones;
const BASE = "appxGhn6qLbmWvMke";
const NOMBRE_APLICACIONES: Record<string, string> = { importeAplicado: "Importe aplicado", movimientoTesoreria: "Movimiento de Tesorería", venta: "Venta", compra: "Compra" };
const opcionesDe = (s: (typeof TESORERIA_CAMPOS)[number], inverso: string) =>
  s.choices ? { choices: s.choices.map((name, i) => ({ id: `sel${i}`, name })) } : s.precision !== undefined ? { precision: s.precision } : { linkedTableId: PC.id, inverseLinkFieldId: inverso };

/** La base según schema.ts. `completa`: con los 3 campos nuevos y el inverso. */
function base(completa: boolean): Table[] {
  const tesoreria: Table = { id: T.id, name: "Tesorería", fields: [{ id: T.fields.asientos, name: "Asientos", type: "multipleRecordLinks", options: { linkedTableId: TABLES.asientos.id } }] };
  const plan: Table = { id: PC.id, name: "Plan de cuentas", fields: [{ id: PC.fields.codigo, name: "Código", type: "singleLineText" }] };
  const aplicaciones: Table = {
    id: AP.id,
    name: "Aplicaciones",
    fields: APLICACIONES_CAMPOS.map((s) => ({
      id: (AP.fields as Record<string, string>)[s.key],
      name: NOMBRE_APLICACIONES[s.key],
      type: s.type,
      options: s.destino ? { linkedTableId: (TABLES as unknown as Record<string, { id: string }>)[s.destino].id } : { precision: 2 },
    })),
  };
  if (completa) {
    for (const s of TESORERIA_CAMPOS) {
      const id = (T.fields as Record<string, string>)[s.key];
      const inverso = PC.fields.tesoreriaCuentaContable;
      tesoreria.fields.push({ id, name: s.name, type: s.type, options: opcionesDe(s, inverso) });
      if (s.inverse) plan.fields.push({ id: inverso, name: "Tesorería", type: "multipleRecordLinks", options: { linkedTableId: T.id, inverseLinkFieldId: id } });
    }
  }
  return [tesoreria, plan, aplicaciones];
}

function fakeAirtable(tables: Table[], opts: { movimientos?: Rec[]; aplicaciones?: Rec[]; pagina?: number; rechazar?: (method: string) => boolean } = {}) {
  const calls: { method: string; url: string; body?: Record<string, unknown>; at: number }[] = [];
  let seq = 0;
  const paginar = (records: Rec[], url: string) => {
    const size = opts.pagina ?? 100;
    const desde = Number(new URL(url).searchParams.get("offset") ?? 0);
    return Response.json({ records: records.slice(desde, desde + size), ...(desde + size < records.length ? { offset: String(desde + size) } : {}) });
  };
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body, at: Date.now() });
    if (opts.rechazar?.(method)) return Response.json({ error: { type: "INVALID_REQUEST_UNKNOWN" } }, { status: 422 });
    if (method === "GET" && url.startsWith(`https://api.airtable.com/v0/${BASE}/${T.id}?`)) return paginar(opts.movimientos ?? [], url);
    if (method === "GET" && url.startsWith(`https://api.airtable.com/v0/${BASE}/${AP.id}?`)) return paginar(opts.aplicaciones ?? [], url);
    if (method === "GET" && url === `https://api.airtable.com/v0/meta/bases/${BASE}/tables`) return Response.json({ tables: structuredClone(tables) });
    if (method === "POST" && url === `https://api.airtable.com/v0/meta/bases/${BASE}/tables/${T.id}/fields`) {
      const s = TESORERIA_CAMPOS.find((x) => x.name === body.name)!;
      const id = (T.fields as Record<string, string>)[s.key] ?? `fld${String(++seq).padStart(14, "0")}`;
      const field: Field = { ...body, id };
      if (s.inverse) {
        field.options = { linkedTableId: PC.id, inverseLinkFieldId: PC.fields.tesoreriaCuentaContable };
        tables[1].fields.push({ id: PC.fields.tesoreriaCuentaContable, name: "Tesorería", type: "multipleRecordLinks", options: { linkedTableId: T.id, inverseLinkFieldId: id } });
      }
      tables[0].fields.push(field);
      return Response.json(structuredClone(field));
    }
    throw new Error(`pedido inesperado: ${method} ${url}`);
  };
  return { fetch: fn as typeof fetch, calls };
}

async function correr(mode: "dry-run" | "apply" | "verify", fake: ReturnType<typeof fakeAirtable>, schemaSource?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await setupTesoreriaContabilidad({ token: "tok-secreto", baseId: BASE, mode, fetch: fake.fetch, sleep: async () => {}, log: (s) => out.push(s), error: (s) => err.push(s), schemaSource });
  expect([...out, ...err].join("\n")).not.toContain("tok-secreto");
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const escrituras = (f: ReturnType<typeof fakeAirtable>) => f.calls.filter((c) => c.method !== "GET");
const mov = (id: string, cuentas: string[]): Rec => ({ id, fields: { [T.fields.cuentaContable]: cuentas } });
const fila = (id: string, over: Record<string, unknown> = {}): Rec => ({ id, fields: { [AP.fields.importeAplicado]: 10, [AP.fields.movimientoTesoreria]: ["recM"], [AP.fields.venta]: ["recV"], ...over } });

describe("setup:tesoreria-contabilidad (CC-F6-06a)", () => {
  it("dry-run: solo GET; lista los 3 campos y el inverso; nunca «Asiento»", async () => {
    const f = fakeAirtable(base(false));
    const r = await correr("dry-run", f);
    expect(r.code).toBe(0);
    expect(escrituras(f)).toEqual([]);
    for (const n of ["Tipo contable", "TC asignado", "Cuenta contable"]) expect(r.out).toContain(`+ Tesorería › «${n}»`);
    expect(r.out).toContain("Total: 3 campo(s) en Tesorería, 1 inverso(s) en Plan de cuentas.");
    expect(r.out).not.toContain("«Asiento»");
  });

  it("--apply: exactamente 3 creaciones en Tesorería, con opciones, 4 decimales y destino; después --verify → 0; segunda vez no crea nada", async () => {
    const tables = base(false);
    const f = fakeAirtable(tables);
    expect((await correr("apply", f)).code).toBe(0);
    expect(escrituras(f).map((c) => [c.body!.name, c.body!.type, c.body!.options])).toEqual([
      ["Tipo contable", "singleSelect", { choices: [{ name: "Cobranza" }, { name: "Pago a proveedores" }, { name: "Otros" }] }],
      ["TC asignado", "number", { precision: 4 }],
      ["Cuenta contable", "multipleRecordLinks", { linkedTableId: PC.id }],
    ]);
    for (const mode of ["verify", "apply"] as const) {
      const g = fakeAirtable(tables);
      expect((await correr(mode, g)).code).toBe(0);
      expect(escrituras(g)).toEqual([]);
    }
  });

  it("--apply con un schema.ts sin esos IDs → 1 con los IDs reales para copiar", async () => {
    const sinIds = read("lib/airtable/schema.ts").replaceAll(T.fields.tcAsignado, "pendiente");
    const r = await correr("apply", fakeAirtable(base(false)), sinIds);
    expect(r.code).toBe(1);
    expect(r.err).toContain("tesoreria.tcAsignado");
    expect(r.err).toContain(UPDATE_SCHEMA_MESSAGE);
  });

  it("--apply: si Airtable rechaza una creación → 1 y no sigue creando", async () => {
    const f = fakeAirtable(base(false), { rechazar: (m) => m === "POST" });
    expect((await correr("apply", f)).code).toBe(1);
    expect(escrituras(f)).toHaveLength(1);
  });

  const roto = (cambio: (t: Table[]) => void) => {
    const t = base(true);
    cambio(t);
    return t;
  };
  const campo = (t: Table, nombre: string) => t.fields.find((f) => f.name === nombre)!;
  it.each<[string, Table[], string]>([
    ["falta un campo", roto((t) => t[0].fields.splice(t[0].fields.indexOf(campo(t[0], "TC asignado")), 1)), "Tesorería › «TC asignado»"],
    ["otras opciones", roto((t) => (campo(t[0], "Tipo contable").options = { choices: [{ name: "Cobranza" }] })), "opciones"],
    ["otros decimales", roto((t) => (campo(t[0], "TC asignado").options = { precision: 2 })), "2 decimales, se esperaban 4"],
    ["otro destino", roto((t) => (campo(t[0], "Cuenta contable").options = { linkedTableId: TABLES.cuentas.id })), "apunta a"],
    ["sin inverso", roto((t) => t[1].fields.pop()), "no tiene campo inverso"],
    ["otro ID que schema.ts", roto((t) => (campo(t[0], "TC asignado").id = "fldOTRO0000000001")), "tesoreria.tcAsignado: real fldOTRO0000000001"],
    ["existe «Asiento»", roto((t) => t[0].fields.push({ id: "fldASIENTO0000001", name: "Asiento", type: "multipleRecordLinks" })), "«Asiento» no tiene que existir"],
    ["falta «Asientos»", roto((t) => t[0].fields.shift()), "corré setup:asientos"],
    ["falta un campo de Aplicaciones", roto((t) => t[2].fields.pop()), "Aplicaciones › Compra no existe"],
    ["Importe aplicado con otros decimales", roto((t) => (campo(t[2], "Importe aplicado").options = { precision: 0 })), "Aplicaciones › Importe aplicado: 0 decimales"],
  ])("--verify: %s → 1, solo GET", async (_n, tables, texto) => {
    const f = fakeAirtable(tables);
    const r = await correr("verify", f);
    expect(r.code).toBe(1);
    expect(r.err).toContain(texto);
    expect(escrituras(f)).toEqual([]);
  });

  it("--verify pagina los datos: encuentra un movimiento con dos cuentas y filas mal formadas en la última página", async () => {
    const movimientos = [...Array.from({ length: 5 }, (_, i) => mov(`recOK${i}`, ["recC"])), mov("recDOS", ["recC", "recD"])];
    const aplicaciones = [
      ...Array.from({ length: 5 }, (_, i) => fila(`recAPOK${i}`)),
      fila("recLASDOS", { [AP.fields.compra]: ["recCo"] }),
      fila("recNINGUNA", { [AP.fields.venta]: [] }),
      fila("recSINMOV", { [AP.fields.movimientoTesoreria]: [] }),
      fila("recCERO", { [AP.fields.importeAplicado]: 0 }),
    ];
    const f = fakeAirtable(base(true), { movimientos, aplicaciones, pagina: 2 });
    const r = await correr("verify", f);
    expect(r.code).toBe(1);
    expect(r.err).toContain("más de una «Cuenta contable»: recDOS");
    expect(r.err).toContain("recLASDOS, recNINGUNA, recSINMOV, recCERO");
    expect(r.err).not.toContain("recAPOK");
    expect(f.calls.filter((c) => c.url.includes(`/${AP.id}?`))).toHaveLength(5);
    expect(escrituras(f)).toEqual([]);
  });

  const AI = AP.fields.importeAplicado;
  it.each<[string, Record<string, unknown>]>([
    ["importe «10» como texto", { [AI]: "10" }],
    ["importe 0", { [AI]: 0 }],
    ["importe negativo", { [AI]: -5 }],
    ["importe null (lo que JSON hace con NaN)", { [AI]: Number.NaN }],
    ["sin importe", { [AI]: undefined }],
    ["importe con 3 decimales (10.005)", { [AI]: 10.005 }],
    ["importe como lista", { [AI]: [10] }],
    ["Movimiento como texto", { [AP.fields.movimientoTesoreria]: "x" }],
    ["Venta como texto", { [AP.fields.venta]: "x" }],
    ["Venta como objeto {}", { [AP.fields.venta]: {} }],
    ["Venta null", { [AP.fields.venta]: null }],
    ["Compra como texto junto a una Venta válida", { [AP.fields.compra]: "x" }],
    ["Compra como objeto {} junto a una Venta válida", { [AP.fields.compra]: {} }],
    ["dos movimientos", { [AP.fields.movimientoTesoreria]: ["recM", "recN"] }],
  ])("--verify fail closed: %s → 1 con el ID de la fila, solo GET", async (_n, cambio) => {
    const f = fakeAirtable(base(true), { aplicaciones: [fila("recSANA"), fila("recMALA", cambio)] });
    const r = await correr("verify", f);
    expect(r.code).toBe(1);
    expect(r.err).toContain("en centavos: recMALA");
    expect(r.err).not.toContain("recSANA");
    expect(escrituras(f)).toEqual([]);
  });

  it("--verify: un importe infinito (1e999 en el JSON) → 1", async () => {
    const f = fakeAirtable(base(true), { aplicaciones: [fila("recINF", { [AI]: 123456 })] });
    const crudo = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await f.fetch(input, init);
      return new Response((await res.text()).replace("123456", "1e999"), { headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const r = await correr("verify", { ...f, fetch: crudo });
    expect(r.code).toBe(1);
    expect(r.err).toContain("recINF");
  });

  it("--verify: filas válidas pasan (con Venta o con Compra; importes con centavos que no son exactos en binario)", async () => {
    const importes = [10, 0.01, 0.29, 1.15, 10.07, 1234567.89];
    const aplicaciones = [...importes.map((x, i) => fila(`recOK${i}`, { [AI]: x })), fila("recCOMPRA", { [AP.fields.venta]: undefined, [AP.fields.compra]: ["recCo"] })];
    const r = await correr("verify", fakeAirtable(base(true), { aplicaciones }));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${importes.length + 1} aplicaciones, todas bien formadas`);
  });

  it("--verify con datos sanos → 0", async () => {
    const r = await correr("verify", fakeAirtable(base(true), { movimientos: [mov("recA", [])], aplicaciones: [fila("recB")] }));
    expect(r.code).toBe(0);
    expect(r.out).toContain("1 movimientos");
    expect(r.out).toContain("1 aplicaciones");
  });

  it("pedidos espaciados (≤ 4 por segundo) y sin token o base → 1", async () => {
    const esperas: number[] = [];
    await setupTesoreriaContabilidad({ token: "t", baseId: BASE, mode: "verify", fetch: fakeAirtable(base(true)).fetch, sleep: async (ms) => void esperas.push(ms), log: () => {}, error: () => {} });
    expect(esperas.length).toBeGreaterThan(0);
    expect(Math.max(...esperas)).toBeLessThanOrEqual(MIN_INTERVAL_MS);
    expect(await setupTesoreriaContabilidad({ mode: "verify", error: () => {} })).toBe(1);
  });
});
