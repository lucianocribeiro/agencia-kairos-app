import { execFileSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { TABLES } from "@/lib/airtable/schema";

import { APLICACIONES_CAMPOS, MIN_INTERVAL_MS, setupTesoreriaContabilidad, TESORERIA_CAMPOS, UPDATE_SCHEMA_MESSAGE } from "../scripts/lib/setup-tesoreria-contabilidad.mjs";
import { read, ROOT } from "./source-files";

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

const V = TABLES.ventas.fields;
const C = TABLES.compras.fields;
const TC = TABLES.tiposComprobante;
const AS = TABLES.asientos;
const PESOS_FACTURA = "recTIPOFACTURA001";
const NOTA_CREDITO = "recTIPONOTACRED01";
const CAJA = "recCUENTACAJA0001";
const PROVEEDORES = "recCUENTAPROV0001";
const DEUDORES = "recCUENTADEUD0001";
const RETENCION = "recCUENTARETE0001";
const venta = (id: string, over: Record<string, unknown> = {}): Rec => ({ id, fields: { [V.impTotal]: 10_000_000, [V.moneda]: "$", [V.tipoComprobante]: [PESOS_FACTURA], ...over } });
const compra = (id: string, over: Record<string, unknown> = {}): Rec => ({ id, fields: { [C.impTotal]: 1000, [C.moneda]: "$", [C.tipoComprobante]: [PESOS_FACTURA], ...over } });
interface Datos {
  ventas?: Rec[];
  compras?: Rec[];
  asientos?: Rec[];
  lineas?: Rec[];
}

function fakeAirtable(tables: Table[], opts: Datos & { movimientos?: Rec[]; aplicaciones?: Rec[]; pagina?: number; rechazar?: (method: string) => boolean } = {}) {
  const otras: Record<string, Rec[]> = {
    [TABLES.ventas.id]: opts.ventas ?? [venta("recV")],
    [TABLES.compras.id]: opts.compras ?? [compra("recCo")],
    [TABLES.asientos.id]: opts.asientos ?? [],
    [TABLES.lineasAsiento.id]: opts.lineas ?? [],
    [TC.id]: [{ id: PESOS_FACTURA, fields: { [TC.fields.signo]: 1 } }, { id: NOTA_CREDITO, fields: { [TC.fields.signo]: -1 } }],
    [PC.id]: [
      { id: CAJA, fields: { [PC.fields.codigo]: "1.1.1.01", [PC.fields.moneda]: "ARS" } },
      { id: PROVEEDORES, fields: { [PC.fields.codigo]: "2.1.1.01", [PC.fields.moneda]: "Ambas" } },
      { id: DEUDORES, fields: { [PC.fields.codigo]: "1.1.2.01", [PC.fields.moneda]: "Ambas" } },
      { id: RETENCION, fields: { [PC.fields.codigo]: "1.1.3.12", [PC.fields.moneda]: "ARS" } },
    ],
  };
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
    const otra = Object.keys(otras).find((t) => url.startsWith(`https://api.airtable.com/v0/${BASE}/${t}?`));
    if (method === "GET" && otra) return paginar(otras[otra], url);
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
    // La compra va en otro movimiento: uno solo no mezcla ventas y compras (CC-F6-06b).
    const aplicaciones = [...importes.map((x, i) => fila(`recOK${i}`, { [AI]: x })), fila("recCOMPRA", { [AP.fields.movimientoTesoreria]: ["recM2"], [AP.fields.venta]: undefined, [AP.fields.compra]: ["recCo"] })];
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

describe("setup:tesoreria-contabilidad · cruces entre Aplicaciones y comprobantes (CC-F6-06b)", () => {
  const AI = AP.fields.importeAplicado;
  const aVenta = (id: string, ventaId: string, importe = 10, movimiento = "recM") => fila(id, { [AI]: importe, [AP.fields.venta]: [ventaId], [AP.fields.movimientoTesoreria]: [movimiento] });
  const aCompra = (id: string, compraId: string, importe = 10, movimiento = "recM") => fila(id, { [AI]: importe, [AP.fields.venta]: undefined, [AP.fields.compra]: [compraId], [AP.fields.movimientoTesoreria]: [movimiento] });
  const vigenteDe = (id: string, link: "venta" | "compra", comprobante: string, estado = "Vigente"): Rec => ({ id, fields: { [AS.fields.estado]: estado, [AS.fields[link]]: [comprobante] } });

  it.each<[string, Datos & { aplicaciones: Rec[] }, string]>([
    ["aplicado de más (sumando dos filas)", { ventas: [venta("recV1", { [V.impTotal]: 100 })], aplicaciones: [aVenta("recA1", "recV1", 60), aVenta("recA2", "recV1", 40.01, "recM2")] }, "Venta recV1 (aplicaciones recA1, recA2): lo aplicado (100.01) supera su Total (100.00 ARS)"],
    ["aplicado de más en dólares", { ventas: [venta("recV1", { [V.impTotal]: 100, [V.moneda]: "DOL", [V.tipoCambio]: 1000 })], aplicaciones: [aVenta("recA1", "recV1", 100.01)] }, "supera su Total (100.00 USD)"],
    ["nota de crédito", { ventas: [venta("recNC", { [V.tipoComprobante]: [NOTA_CREDITO] })], aplicaciones: [aVenta("recA1", "recNC")] }, "Venta recNC (aplicaciones recA1): es una nota de crédito"],
    ["compra de contado", { compras: [compra("recC1", { [C.formaDePago]: [CAJA] })], aplicaciones: [aCompra("recA1", "recC1")] }, "Compra recC1 (aplicaciones recA1): es una compra de contado"],
    ["el comprobante no existe", { aplicaciones: [aVenta("recA1", "recFANTASMA")] }, "Venta recFANTASMA (aplicaciones recA1): el comprobante no existe"],
    ["Total indeterminable (moneda no soportada)", { ventas: [venta("recV1", { [V.moneda]: "EUR" })], aplicaciones: [aVenta("recA1", "recV1")] }, "no se puede determinar su Total"],
    ["comprobante nuevo sin asiento", { ventas: [venta("recV1", { [V.categoriaCuenta]: [CAJA] })], aplicaciones: [aVenta("recA1", "recV1")] }, "Venta recV1 (aplicaciones recA1): no tiene asiento Vigente"],
    ["comprobante nuevo con el asiento Anulado", { compras: [compra("recC1", { [C.categoriaCuenta]: [CAJA], [C.formaDePago]: [PROVEEDORES] })], asientos: [vigenteDe("recAS", "compra", "recC1", "Anulado")], aplicaciones: [aCompra("recA1", "recC1")] }, "Compra recC1 (aplicaciones recA1): no tiene asiento Vigente"],
    ["Venta de una Factura A sin asiento", { ventas: [venta("recV1", { [V.comprobantesEmitidos]: ["recFA"] })], aplicaciones: [aVenta("recA1", "recV1")] }, "no tiene asiento Vigente"],
    ["un movimiento mezcla ventas y compras", { aplicaciones: [aVenta("recA1", "recV"), aCompra("recA2", "recCo")] }, "Movimiento recM (aplicaciones recA1, recA2): mezcla ventas y compras"],
    ["un movimiento mezcla monedas", { ventas: [venta("recV1"), venta("recV2", { [V.moneda]: "DOL", [V.tipoCambio]: 1000 })], aplicaciones: [aVenta("recA1", "recV1"), aVenta("recA2", "recV2")] }, "aplica a comprobantes de monedas distintas (ARS y USD)"],
  ])("%s → 1 con los IDs, solo GET", async (_n, datos, texto) => {
    const f = fakeAirtable(base(true), datos);
    const r = await correr("verify", f);
    expect(r.code).toBe(1);
    expect(r.err).toContain("✖ Cruces de Aplicaciones:");
    expect(r.err).toContain(texto);
    expect(escrituras(f)).toEqual([]);
  });

  it("datos sanos (aplicado justo el total, comprobante nuevo con Vigente, dos movimientos) → 0; las tablas se leen por páginas", async () => {
    const ventas = [venta("recV1", { [V.impTotal]: 100, [V.categoriaCuenta]: [CAJA] }), venta("recV2"), venta("recV3")];
    const compras = [compra("recC1", { [C.formaDePago]: [PROVEEDORES], [C.categoriaCuenta]: [CAJA] })];
    const asientos = [vigenteDe("recAS1", "venta", "recV1"), vigenteDe("recAS2", "compra", "recC1")];
    const f = fakeAirtable(base(true), { ventas, compras, asientos, pagina: 1, aplicaciones: [aVenta("recA1", "recV1", 60), aVenta("recA2", "recV1", 40, "recM2"), aCompra("recA3", "recC1", 1000, "recM3")] });
    const r = await correr("verify", f);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("✔ Cruces:");
    expect(f.calls.filter((c) => c.url.includes(`/${TABLES.ventas.id}?`))).toHaveLength(3);
    expect(escrituras(f)).toEqual([]);
  });

  it("no se pueden leer los comprobantes → 1", async () => {
    const f = fakeAirtable(base(true));
    const roto = (async (input: string | URL | Request, init?: RequestInit) => (String(input).includes(`/${TABLES.ventas.id}?`) ? Response.json({ error: { type: "X" } }, { status: 500 }) : f.fetch(input, init))) as typeof fetch;
    const r = await correr("verify", { ...f, fetch: roto });
    expect(r.code).toBe(1);
    expect(r.err).toContain("No se pudieron leer los comprobantes");
  });

  it("Node real carga el script con sus módulos TypeScript, y package.json lo corre con el hook", () => {
    const codigo = 'const m = await import("./scripts/lib/setup-tesoreria-contabilidad.mjs"); console.log(typeof m.setupTesoreriaContabilidad);';
    const salida = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--import", "./scripts/lib/ts-paths.mjs", "--input-type=module", "-e", codigo], { cwd: ROOT, encoding: "utf8" });
    expect(salida.trim()).toBe("function");
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["setup:tesoreria-contabilidad"]).toContain("--import ./scripts/lib/ts-paths.mjs");
  });
});

describe("setup:tesoreria-contabilidad · cobranzas (CC-F6-06c1)", () => {
  const L = TABLES.lineasAsiento.fields;
  /** Una cobranza de $ 100 con $ 10 de retención, como la deja el servicio. */
  function datos(cambios: { movimiento?: Record<string, unknown>; asiento?: Record<string, unknown>; deudores?: number } = {}) {
    const linea = (id: string, orden: number, cuenta: string, debe: number, haber: number, over: Record<string, unknown> = {}): Rec => ({
      id,
      fields: { [L.asiento]: ["recAS"], [L.orden]: orden, [L.cuenta]: [cuenta], [L.debe]: debe, [L.haber]: haber, [L.monedaOriginal]: "ARS", [L.importeMonedaOriginal]: debe + haber, [L.tc]: 1, ...over },
    });
    return {
      movimientos: [{ id: "recM", fields: { [T.fields.tipoContable]: "Cobranza", [T.fields.movimiento]: "Cobranza", [T.fields.fecha]: "2026-10-20", [T.fields.importe]: 90, [T.fields.cliente]: ["recCLI"], [T.fields.cuentaContable]: [CAJA], ...cambios.movimiento } }],
      ventas: [venta("recV", { [V.impTotal]: 100, [V.cliente]: ["recCLI"], [V.categoriaCuenta]: [CAJA] })],
      aplicaciones: [fila("recAP", { [AP.fields.importeAplicado]: 100 })],
      asientos: [
        { id: "recASVENTA", fields: { [AS.fields.estado]: "Vigente", [AS.fields.venta]: ["recV"] } },
        { id: "recAS", fields: { [AS.fields.estado]: "Vigente", [AS.fields.origen]: "Tesorería", [AS.fields.fecha]: "2026-10-20", [AS.fields.tesoreria]: ["recM"], ...cambios.asiento } },
      ],
      lineas: [linea("recL1", 1, CAJA, 90, 0), linea("recL2", 2, RETENCION, 10, 0), linea("recL3", 3, DEUDORES, 0, cambios.deudores ?? 100, { [L.cliente]: ["recCLI"] })],
    };
  }

  it("una cobranza sana → 0, solo GET, y las líneas se leen por páginas", async () => {
    const f = fakeAirtable(base(true), { ...datos(), pagina: 1 });
    const r = await correr("verify", f);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("✔ Cobranzas: 1,");
    expect(f.calls.filter((c) => c.url.includes(`/${TABLES.lineasAsiento.id}?`))).toHaveLength(3);
    expect(escrituras(f)).toEqual([]);
  });

  it.each<[string, Parameters<typeof datos>[0], string]>([
    ["sin asiento Vigente", { asiento: { [AS.fields.estado]: "Anulado" } }, "no tiene asiento Vigente"],
    ["sin Cliente", { movimiento: { [T.fields.cliente]: [] } }, "no tiene un Cliente"],
    ["dos cuentas", { movimiento: { [T.fields.cuentaContable]: [CAJA, DEUDORES] } }, "más de una «Cuenta contable»"],
    ["Deudores por otro importe", { deudores: 99 }, "no coincide con lo acreditado en Deudores (99.00)"],
    ["importe del movimiento distinto", { movimiento: { [T.fields.importe]: 80 } }, "no se puede armar el asiento"],
  ])("%s → 1 con los IDs", async (_n, cambios, texto) => {
    const f = fakeAirtable(base(true), datos(cambios));
    const r = await correr("verify", f);
    expect(r.code).toBe(1);
    expect(r.err).toContain("✖ Cobranzas:");
    expect(r.err).toContain("recM");
    expect(r.err).toContain(texto);
    expect(escrituras(f)).toEqual([]);
  });

  it("un movimiento sin «Tipo contable» (los de siempre) no se revisa y no lee las líneas", async () => {
    const f = fakeAirtable(base(true), { movimientos: [mov("recVIEJO", [])] });
    const r = await correr("verify", f);
    expect(r.code).toBe(0);
    expect(r.out).toContain("✔ Cobranzas: 0,");
    expect(f.calls.filter((c) => c.url.includes(`/${TABLES.lineasAsiento.id}?`))).toHaveLength(0);
  });
});
