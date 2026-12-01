/**
 * Escritura de asientos (CC-F6-02b, CC-F6-02b-FIX) contra un Airtable falso con inyección de fallas en
 * cada paso, también lotes aplicados en parte y errores ambiguos (aplicado y respondido con error):
 * guardarAsiento, regenerarAsiento, borrarAsientoDeOrigen, la verificación posterior línea por línea,
 * las cuentas que cambian en el medio, la convergencia (gana el más nuevo), la concurrencia,
 * verificarMesAbierto, la numeración leída y los guards de Maestros.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RawValues } from "@/lib/abm/fields";
import { REFERENCED_MESSAGE } from "@/lib/airtable/integrity";
import { REFERENCE_FIELDS, TABLES } from "@/lib/airtable/schema";
import type { Linea } from "@/lib/contabilidad/asientos";
import { CUENTAS_SISTEMA } from "@/lib/contabilidad/cuentas-sistema";
import { PLAN_DE_CUENTAS_MESSAGES } from "@/lib/contabilidad/plan-de-cuentas";
import { parseCsv, rowToFields } from "../scripts/lib/setup-plan-de-cuentas.mjs";
import { createFakeAirtable } from "./fake-airtable";
import { ROOT } from "./source-files";

const fake = createFakeAirtable();
const h = vi.hoisted(() => ({ cerrado: false, fechas: [] as string[] }));
vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => fake.client }));
vi.mock("@/lib/contabilidad/server/cierre", () => ({
  verificarMesAbierto: async (fecha: string) => {
    h.fechas.push(fecha);
    return h.cerrado ? { ok: false, error: "El mes está cerrado." } : { ok: true };
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), connection: async () => {} }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SESSION_SECRET: "a".repeat(44), AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }) }));

const {
  guardarAsiento,
  regenerarAsiento,
  borrarAsientoDeOrigen,
  reconciliarOrigen,
  origenesOcupados,
  leerAsientosNumerados,
  leerAsientosDeOrigen,
  ASIENTO_SERVER_MESSAGES,
  MIN_INTERVALO_LINEAS_MS,
} = await import(
  "@/lib/contabilidad/server/asientos"
);
const { cuentaConLineasDeAsiento, conflictoCambioMoneda } = await import("@/lib/contabilidad/server/plan-de-cuentas");
const { deleteMaestro, deleteCheckMaestro, updateMaestro } = await import("@/lib/abm/server/maestros-service");
const { MAESTRO_CONFIGS } = await import("@/lib/abm/server/maestros-config");

const A = TABLES.asientos;
const L = TABLES.lineasAsiento;
const PC = TABLES.planDeCuentas;
const ROWS = parseCsv(readFileSync(join(ROOT, "scripts/data/plan-de-cuentas.csv"), "utf8"));
const ACTOR = { email: "qa@example.com" };
const sinEsperar = { sleep: async () => {} };

let cuentas: Record<string, string> = {};
let tesoreriaId = "";
let ventaId = "";

function registrarInversos() {
  const par = (src: { id: string }, link: string, dst: { id: string }, inv: string) => fake.linkInverse(src.id, link, dst.id, inv);
  par(A, A.fields.venta, TABLES.ventas, TABLES.ventas.fields.asientos);
  par(A, A.fields.compra, TABLES.compras, TABLES.compras.fields.asientos);
  par(A, A.fields.tesoreria, TABLES.tesoreria, TABLES.tesoreria.fields.asientos);
  par(L, L.fields.asiento, A, A.fields.lineas);
  par(L, L.fields.cuenta, PC, PC.fields.lineasDeAsiento);
  par(L, L.fields.unidadNegocio, TABLES.unidadesNegocio, TABLES.unidadesNegocio.fields.lineasDeAsiento);
  par(L, L.fields.proyecto, TABLES.proyectos, TABLES.proyectos.fields.lineasDeAsiento);
  par(L, L.fields.cliente, TABLES.clientes, TABLES.clientes.fields.lineasDeAsiento);
  par(L, L.fields.proveedor, TABLES.proveedores, TABLES.proveedores.fields.lineasDeAsiento);
}

beforeEach(() => {
  fake.reset();
  h.cerrado = false;
  h.fechas.length = 0;
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  registrarInversos();
  cuentas = {};
  for (const row of ROWS) cuentas[row.codigo] = fake.seed(PC.id, rowToFields(row, PC.fields));
  fake.seed(TABLES.parametros.id, { [TABLES.parametros.fields.concepto]: "Fecha de cierre del ejercicio", [TABLES.parametros.fields.valor]: "06-30" });
  tesoreriaId = fake.seed(TABLES.tesoreria.id, { [TABLES.tesoreria.fields.descripcion]: "QA" });
  ventaId = fake.seed(TABLES.ventas.id, {});
});

const base = { unidadNegocio: null, proyecto: null, cliente: null, proveedor: null };
const ars = (codigo: string, debe: number, haber: number, orden: number, extra: Partial<Linea> = {}): Linea => ({
  cuenta: cuentas[codigo],
  debe,
  haber,
  monedaOriginal: "ARS",
  importeOriginal: debe || haber,
  tc: 1,
  ...base,
  orden,
  ...extra,
});
const input = (importe = 100_00, extra: Partial<Parameters<typeof guardarAsiento>[0]> = {}) => ({
  fecha: "2026-07-15",
  concepto: "QA asiento",
  origen: { origen: "Tesorería", tipoTesoreria: "Otros" } as const,
  vinculos: { venta: [], compra: [], tesoreria: [tesoreriaId] },
  lineas: [ars("1.1.1.01", importe, 0, 1), ars("3.1.1.01", 0, importe, 2)],
  ...extra,
});
const ref = () => ({ tabla: "tesoreria" as const, id: tesoreriaId });
const asientos = () => fake.rows(A.id);
const lineas = () => fake.rows(L.id);
const writes = () => fake.calls.filter((c) => c.method !== "list");
const vigentesDelOrigen = () => asientos().filter((a) => a.fields[A.fields.estado] === "Vigente" && ((a.fields[A.fields.tesoreria] as string[]) ?? []).includes(tesoreriaId));
const isCreate = (tableId: string) => (c: { method: string; tableId: string }) => c.method === "create" && c.tableId === tableId;
const huboUpdate = () => fake.calls.some((c) => c.method === "update" && c.tableId === A.id);
/** Una falla que ocurre una sola vez (transitoria). */
const unaVez = (pred: (c: { method: string; tableId: string }, i: number) => boolean) => {
  let hecho = false;
  return (c: { method: string; tableId: string }, i: number) => (!hecho && pred(c, i) ? (hecho = true) : false);
};
/**
 * Siembra un asiento Vigente SANO del origen QA (CC-F6-02b-FIX3): Origen Tesorería, link al origen y 2
 * líneas balanceadas vinculadas solo a él. Así puede ganar la convergencia («gana el más nuevo sano»).
 */
const sembrarVigente = (fecha: string, extra: Record<string, unknown> = {}) => {
  const id = fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.origen]: "Tesorería", [A.fields.tesoreria]: [tesoreriaId], [A.fields.fecha]: fecha, ...extra });
  for (const [debe, haber, orden] of [
    [10, 0, 1],
    [0, 10, 2],
  ])
    fake.seed(L.id, { [L.fields.orden]: orden, [L.fields.asiento]: [id], [L.fields.cuenta]: [cuentas["1.1.1.01"]], [L.fields.debe]: debe, [L.fields.haber]: haber, [L.fields.monedaOriginal]: "ARS", [L.fields.importeMonedaOriginal]: debe || haber, [L.fields.tc]: 1 });
  return id;
};
const errorLogs = () => (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls;

// ── guardarAsiento ───────────────────────────────────────────────────────────

describe("guardarAsiento", () => {
  it("guarda el asiento Vigente con Clase, Creado por, el link al origen y sus líneas", async () => {
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: true, data: { lineas: 2 } });
    const [a] = asientos();
    expect(a.fields).toMatchObject({
      [A.fields.concepto]: "QA asiento",
      [A.fields.fecha]: "2026-07-15",
      [A.fields.origen]: "Tesorería",
      [A.fields.estado]: "Vigente",
      [A.fields.clase]: "Normal",
      [A.fields.creadoPor]: ACTOR.email,
      [A.fields.tesoreria]: [tesoreriaId],
    });
    expect(lineas().map((l) => l.fields)).toEqual([
      { [L.fields.orden]: 1, [L.fields.asiento]: [a.id], [L.fields.cuenta]: [cuentas["1.1.1.01"]], [L.fields.debe]: 100, [L.fields.haber]: 0, [L.fields.monedaOriginal]: "ARS", [L.fields.importeMonedaOriginal]: 100, [L.fields.tc]: 1 },
      { [L.fields.orden]: 2, [L.fields.asiento]: [a.id], [L.fields.cuenta]: [cuentas["3.1.1.01"]], [L.fields.debe]: 0, [L.fields.haber]: 100, [L.fields.monedaOriginal]: "ARS", [L.fields.importeMonedaOriginal]: 100, [L.fields.tc]: 1 },
    ]);
    expect(await cuentaConLineasDeAsiento(cuentas["1.1.1.01"])).toBe(1);
    const numerados = await leerAsientosNumerados();
    expect(numerados).toMatchObject({ ok: true, data: [{ id: a.id, numero: 1, ejercicio: 2027 }] });
  });

  it("rubro 6 con Tesorería «Otros» → Clase «No documentado»; USD guarda moneda, importe original y TC", async () => {
    const un = fake.seed(TABLES.unidadesNegocio.id, { [TABLES.unidadesNegocio.fields.nombre]: "QA UN" });
    const proyecto = fake.seed(TABLES.proyectos.id, { [TABLES.proyectos.fields.codigo]: "QA - P" });
    const r6 = await guardarAsiento(input(10_00, { lineas: [ars("6.4.1.01", 10_00, 0, 1, { unidadNegocio: un, proyecto }), ars(CUENTAS_SISTEMA.cajaB, 0, 10_00, 2)] }), ACTOR, sinEsperar);
    expect(r6).toMatchObject({ ok: true });
    expect(asientos()[0].fields[A.fields.clase]).toBe("No documentado");
    const usdLinea: Linea = { ...ars("1.1.1.02", 1_050_500_00, 0, 1), monedaOriginal: "USD", importeOriginal: 1_000_00, tc: 1050.5 };
    const otraTesoreria = fake.seed(TABLES.tesoreria.id, {});
    const r = await guardarAsiento(input(0, { vinculos: { venta: [], compra: [], tesoreria: [otraTesoreria] }, lineas: [usdLinea, ars("3.1.1.01", 0, 1_050_500_00, 2)] }), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: true });
    const l = lineas().find((x) => (x.fields[L.fields.cuenta] as string[])[0] === cuentas["1.1.1.02"])!;
    expect(l.fields).toMatchObject({ [L.fields.debe]: 1_050_500, [L.fields.monedaOriginal]: "USD", [L.fields.importeMonedaOriginal]: 1_000, [L.fields.tc]: 1050.5 });
  });

  it("un segundo asiento para el mismo origen → 409 yaTieneAsiento, sin escribir nada", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const antes = writes().length;
    const r = await guardarAsiento(input(200_00), ACTOR, sinEsperar);
    expect(r).toEqual({ ok: false, status: 409, codigo: "yaTieneAsiento", error: ASIENTO_SERVER_MESSAGES.yaTieneAsiento });
    expect(writes().length).toBe(antes);
    expect(asientos()).toHaveLength(1);
  });

  it("validación (400 con la regla y la línea) y links (400) antes de escribir; origen inexistente → 404", async () => {
    const desbalanceado = await guardarAsiento(input(100_00, { lineas: [ars("1.1.1.01", 100_00, 0, 1), ars("3.1.1.01", 0, 99_00, 2)] }), ACTOR, sinEsperar);
    expect(desbalanceado).toMatchObject({ ok: false, status: 400, codigo: "validacion", regla: 2 });
    const mezcla = await guardarAsiento(input(100_00, { lineas: [ars(CUENTAS_SISTEMA.cajaB, 100_00, 0, 1), ars("3.1.1.01", 0, 100_00, 2)] }), ACTOR, sinEsperar);
    expect(mezcla).toMatchObject({ ok: false, status: 400, codigo: "validacion", regla: 4 });
    const sinCliente = await guardarAsiento(input(100_00, { lineas: [ars(CUENTAS_SISTEMA.deudoresPorVentas, 100_00, 0, 1), ars("3.1.1.01", 0, 100_00, 2)] }), ACTOR, sinEsperar);
    expect(sinCliente).toMatchObject({ ok: false, status: 400, regla: 8, linea: 1 });
    const dos = await guardarAsiento(input(100_00, { vinculos: { venta: [ventaId], compra: [], tesoreria: [tesoreriaId] } }), ACTOR, sinEsperar);
    expect(dos).toMatchObject({ ok: false, status: 400, codigo: "vinculos" });
    const sinOrigen = await guardarAsiento(input(100_00, { vinculos: { venta: [], compra: [], tesoreria: ["recNOEXISTE000001"] } }), ACTOR, sinEsperar);
    expect(sinOrigen).toMatchObject({ ok: false, status: 404, codigo: "sinOrigen" });
    expect(await guardarAsiento(input(100_00, { fecha: "2026-02-30" }), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 400 });
    expect(await guardarAsiento(input(100_00, { concepto: "  " }), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 400 });
    expect(writes()).toEqual([]);
  });

  it("cualquier cantidad de líneas: lotes de 10 a no más de 4 pedidos por segundo", async () => {
    let reloj = 1_000_000;
    const esperas: number[] = [];
    const momentos: number[] = [];
    fake.failWhen((c) => {
      if (isCreate(L.id)(c)) momentos.push(reloj);
      return false;
    });
    const muchas = Array.from({ length: 25 }, (_, i) => ars(i < 24 ? "1.1.1.01" : "3.1.1.01", i < 24 ? 1_00 : 0, i < 24 ? 0 : 24_00, i + 1));
    const r = await guardarAsiento(input(0, { lineas: muchas }), ACTOR, { now: () => reloj, sleep: async (ms) => void (esperas.push(ms), (reloj += ms)) });
    expect(r).toMatchObject({ ok: true, data: { lineas: 25 } });
    expect(fake.calls.filter(isCreate(L.id)).map((c) => (c.payload as unknown[]).length)).toEqual([10, 10, 5]);
    expect(esperas).toEqual([MIN_INTERVALO_LINEAS_MS, MIN_INTERVALO_LINEAS_MS]);
    for (let i = 1; i < momentos.length; i++) expect(momentos[i] - momentos[i - 1]).toBeGreaterThanOrEqual(MIN_INTERVALO_LINEAS_MS);
    expect(lineas()).toHaveLength(25);
  });

  it("un TC con más de 4 decimales se rechaza antes de escribir (regla 7)", async () => {
    const usd: Linea = { ...ars("1.1.1.02", 123_46, 0, 1), monedaOriginal: "USD", importeOriginal: 100_00, tc: 1.23456 };
    const r = await guardarAsiento(input(0, { lineas: [usd, ars("3.1.1.01", 0, 123_46, 2)] }), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 400, regla: 7, linea: 1 });
    expect(writes()).toEqual([]);
  });

  describe("fallas en cada paso: fail-closed, nunca queda un Vigente a medio armar", () => {
    const muchas = () => Array.from({ length: 12 }, (_, i) => ars(i < 11 ? "1.1.1.01" : "3.1.1.01", i < 11 ? 1_00 : 0, i < 11 ? 0 : 11_00, i + 1));
    const casos: [string, () => void, "revertido" | "noVerificado"][] = [
      ["al crear el asiento", () => fake.failWhen(isCreate(A.id)), "revertido"],
      ["en el medio de las líneas (2.º lote)", () => fake.failWhen((c, i) => isCreate(L.id)(c) && i === 1), "revertido"],
      ["2.º lote de líneas aplicado en parte (4 de 2) y con error", () => fake.failAfter((c, i) => isCreate(L.id)(c) && i === 1, 1), "revertido"],
      ["1.er lote de líneas aplicado en parte (4 de 10) y con error", () => fake.failAfter((c, i) => isCreate(L.id)(c) && i === 0, 4), "revertido"],
      ["1.er lote de líneas aplicado entero y con error (ambiguo)", () => fake.failAfter((c, i) => isCreate(L.id)(c) && i === 0, "todo"), "revertido"],
      ["al activar (el pedido no se aplica)", () => fake.failWhen((c, i) => c.method === "update" && c.tableId === A.id && i === 0), "revertido"],
      ["la verificación encuentra un TC distinto en una línea", () => fake.alterarAlCrear(L.id, (f, i) => (i === 3 ? { ...f, [L.fields.tc]: 1.0001 } : f)), "noVerificado"],
      ["la verificación encuentra un importe distinto en una línea", () => fake.alterarAlCrear(L.id, (f, i) => (i === 0 ? { ...f, [L.fields.debe]: 1.01 } : f)), "noVerificado"],
      ["la verificación encuentra otro importe original", () => fake.alterarAlCrear(L.id, (f, i) => (i === 1 ? { ...f, [L.fields.importeMonedaOriginal]: 2 } : f)), "noVerificado"],
      ["la verificación no encuentra todas las líneas", () => fake.hide(L.id, (r) => r.fields[L.fields.orden] === 3), "noVerificado"],
    ];
    it.each(casos)("%s → 503, no queda nada", async (_n, inyectar, codigo) => {
      inyectar();
      const r = await guardarAsiento(input(0, { lineas: muchas() }), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: false, status: 503, codigo });
      expect(asientos()).toEqual([]);
      expect(lineas()).toEqual([]);
      expect(fake.rows(TABLES.tesoreria.id)[0].fields[TABLES.tesoreria.fields.asientos]).toBeUndefined();
    });

    it("activación aplicada pero respondida con error (ambigua) → se relee: quedó bien → OK", async () => {
      fake.failAfter((c, i) => c.method === "update" && c.tableId === A.id && i === 0, "todo");
      expect(await guardarAsiento(input(), ACTOR, sinEsperar)).toMatchObject({ ok: true });
      expect(vigentesDelOrigen()).toHaveLength(1);
    });

    it("una lectura de la verificación que falla una vez se reintenta → OK", async () => {
      fake.failWhen(unaVez((c) => c.method === "list" && c.tableId === A.id && huboUpdate()));
      expect(await guardarAsiento(input(), ACTOR, sinEsperar)).toMatchObject({ ok: true });
      expect(vigentesDelOrigen()).toHaveLength(1);
    });

    it("sin poder releer el asiento activado: se intenta anular 3 veces; sin confirmarlo → 500 con los IDs (nunca OK)", async () => {
      fake.failWhen((c) => c.method === "list" && c.tableId === A.id && huboUpdate());
      expect(await guardarAsiento(input(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
      expect(fake.calls.filter((c) => c.method === "update" && c.tableId === A.id)).toHaveLength(1 + 3);
      const log = errorLogs().find((c) => String(c[0]).includes("ASIENTO INCOMPLETO"));
      expect(log![1]).toMatchObject({ asiento: asientos()[0].id, origen: tesoreriaId });
      expect(JSON.stringify(errorLogs())).not.toContain(ACTOR.email);
    });

    it("alta del asiento aplicada pero respondida con error: no hay Vigente, queda un borrador huérfano que informa --verify; log sin datos personales", async () => {
      fake.failAfter(isCreate(A.id), "todo");
      const r = await guardarAsiento(input(), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: false, status: 503, codigo: "revertido" });
      expect(vigentesDelOrigen()).toEqual([]);
      expect(asientos()).toHaveLength(1);
      expect(asientos()[0].fields).toMatchObject({ [A.fields.estado]: "Anulado" });
      expect(asientos()[0].fields[A.fields.tesoreria]).toBeUndefined();
      expect(lineas()).toEqual([]);
      expect(errorLogs().some((c) => String(c[0]).includes("borrador huérfano"))).toBe(true);
      const todo = JSON.stringify(errorLogs());
      expect(todo).not.toContain(ACTOR.email);
      expect(todo).not.toContain("QA asiento");
    });

    it("si no se pueden borrar los restos → 503 igual (no hay Vigente) y se loguean solo los IDs", async () => {
      fake.failWhen((c, i) => c.method === "update" && c.tableId === A.id && i === 0);
      fake.fail("delete", L.id);
      const r = await guardarAsiento(input(0, { lineas: muchas() }), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: false, status: 503, codigo: "revertido" });
      const log = errorLogs().find((c) => String(c[0]).includes("quedaron registros sin borrar"));
      expect((log![1] as { ids: string[] }).ids).toEqual(expect.arrayContaining(lineas().map((l) => l.id)));
      expect(vigentesDelOrigen()).toEqual([]);
      expect(JSON.stringify(errorLogs())).not.toContain(ACTOR.email);
    });
  });

  describe("una cuenta cambia entre la validación y la activación (409, no queda nada Vigente)", () => {
    const P = PC.fields;
    const cambios: [string, Record<string, unknown>, RegExp][] = [
      ["pasa a Inactiva", { [P.estado]: "Inactiva" }, /1\.1\.1\.01.*inactiva/],
      ["cambia de Moneda", { [P.moneda]: "USD" }, /1\.1\.1\.01.*solo acepta líneas en USD/],
      ["deja de ser Imputable", { [P.imputable]: false }, /1\.1\.1\.01.*no es imputable/],
    ];
    it.each(cambios)("guardar: la cuenta %s", async (_n, campos, mensaje) => {
      fake.failWhen((c, i) => {
        if (isCreate(L.id)(c) && i === 0) Object.assign(fake.rows(PC.id).find((r) => r.id === cuentas["1.1.1.01"])!.fields, campos);
        return false;
      });
      const r = await guardarAsiento(input(), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: false, status: 409, codigo: "cuentaModificada" });
      expect((r as { error: string }).error).toMatch(mensaje);
      expect((r as { error: string }).error).toMatch(/^La cuenta 1\.1\.1\.01 cambió mientras se guardaba el asiento/);
      expect(asientos()).toEqual([]);
      expect(lineas()).toEqual([]);
    });

    it.each(cambios)("regenerar: la cuenta %s → el anterior sigue siendo el único Vigente", async (_n, campos) => {
      await guardarAsiento(input(), ACTOR, sinEsperar);
      const viejo = asientos()[0].id;
      fake.calls.length = 0;
      fake.failWhen((c, i) => {
        if (isCreate(L.id)(c) && i === 0) Object.assign(fake.rows(PC.id).find((r) => r.id === cuentas["1.1.1.01"])!.fields, campos);
        return false;
      });
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 409, codigo: "cuentaModificada" });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
      expect(asientos()).toHaveLength(1);
    });
  });
});

// ── regenerarAsiento ─────────────────────────────────────────────────────────

describe("regenerarAsiento", () => {
  async function conAsiento() {
    await guardarAsiento(input(100_00), ACTOR, sinEsperar);
    const viejo = asientos()[0].id;
    fake.calls.length = 0;
    return { viejo, lineasViejas: lineas().map((l) => l.id) };
  }
  const swap = (c: { method: string; tableId: string }, i: number) => c.method === "update" && c.tableId === A.id && i === 0;

  it("reemplaza el asiento: queda exactamente un Vigente (el nuevo) y el anterior se borra con sus líneas", async () => {
    const { viejo, lineasViejas } = await conAsiento();
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: true, data: { anterior: viejo, limpieza: "ok" } });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([(r as { data: { id: string } }).data.id]);
    expect(asientos().map((a) => a.id)).not.toContain(viejo);
    expect(lineas().map((l) => l.id)).not.toEqual(expect.arrayContaining(lineasViejas));
    expect(lineas().map((l) => l.fields[L.fields.debe] || l.fields[L.fields.haber])).toEqual([250, 250]);
  });

  describe("el pedido de cambio (anterior → Anulado, nuevo → Vigente) en cada estado posible", () => {
    it("no se aplicó nada → 503; el anterior sigue siendo el único Vigente, con sus líneas", async () => {
      const { viejo, lineasViejas } = await conAsiento();
      fake.failWhen(swap);
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503, codigo: "revertido" });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
      expect(lineas().map((l) => l.id)).toEqual(lineasViejas);
    });

    it("solo se aplicó el anterior (cero Vigentes) → se restaura el anterior (es seguro) → 503", async () => {
      const { viejo, lineasViejas } = await conAsiento();
      fake.failAfter(swap, 1);
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503, codigo: "revertido" });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
      expect(asientos()).toHaveLength(1);
      expect(lineas().map((l) => l.id)).toEqual(lineasViejas);
    });

    it("solo se aplicó el nuevo (dos Vigentes) → converge: gana el más nuevo → OK", async () => {
      const { viejo } = await conAsiento();
      fake.failAfter(swap, [1]);
      const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: true, data: { anterior: viejo } });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([(r as { data: { id: string } }).data.id]);
      expect(asientos().map((a) => a.id)).not.toContain(viejo);
    });

    it("se aplicaron los dos pero respondió con error (ambiguo) → se relee → OK", async () => {
      await conAsiento();
      fake.failAfter(swap, "todo");
      const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: true });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([(r as { data: { id: string } }).data.id]);
    });

    it("una línea nueva distinta de la enviada se detecta en el borrador: el cambio nunca se manda y el anterior sigue → 503", async () => {
      const { viejo } = await conAsiento();
      fake.alterarAlCrear(L.id, (f, i) => (i === 0 ? { ...f, [L.fields.tc]: 2 } : f));
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
      expect(fake.calls.filter((c) => c.method === "update" && c.tableId === A.id)).toEqual([]);
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
      expect(asientos()).toHaveLength(1);
    });

    /** En el pedido de cambio, el nuevo queda además vinculado a una Venta (activado mal vinculado). */
    const malVinculado = () =>
      fake.failWhen((c, i) => {
        if (swap(c, i)) {
          const nuevo = (c as { payload: { id: string }[] }).payload[1].id;
          fake.rows(A.id).find((r) => r.id === nuevo)!.fields[A.fields.venta] = [ventaId];
        }
        return false;
      });

    it("el nuevo quedó Vigente pero mal vinculado → se anula, se restaura el anterior → 503", async () => {
      const { viejo } = await conAsiento();
      malVinculado();
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
      expect(asientos()).toHaveLength(1);
    });

    it("…y la restauración del anterior falla → 500 con log; nunca dos Vigentes", async () => {
      await conAsiento();
      malVinculado();
      fake.failWhen((c, i) => c.method === "update" && c.tableId === A.id && i >= 2); // restaurar el anterior
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
      expect(vigentesDelOrigen().length).toBeLessThanOrEqual(1);
      expect(errorLogs().some((c) => String(c[0]).includes("no se pudo restaurar el asiento anterior"))).toBe(true);
    });
  });

  it("fallas antes del cambio (asiento nuevo, líneas) → 503 y el anterior no se tocó", async () => {
    for (const inyectar of [() => fake.failWhen(isCreate(A.id)), () => fake.failAfter(isCreate(L.id), 1)]) {
      fake.reset();
      registrarInversos();
      for (const row of ROWS) cuentas[row.codigo] = fake.seed(PC.id, rowToFields(row, PC.fields));
      tesoreriaId = fake.seed(TABLES.tesoreria.id, {});
      const { viejo, lineasViejas } = await conAsiento();
      inyectar();
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503 });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
      expect(lineas().map((l) => l.id)).toEqual(lineasViejas);
    }
  });

  it("nunca restaura a ciegas: si otro asiento Vigente apareció mientras tanto → 409 y no se restaura el anterior", async () => {
    const { viejo } = await conAsiento();
    let ajeno = "";
    // Solo se aplica el anterior → habría que restaurarlo, pero en el medio otra instancia dejó otro Vigente.
    fake.failAfter((c, i) => {
      if (!swap(c, i)) return false;
      ajeno = sembrarVigente("2026-07-20");
      return true;
    }, 1);
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 409, codigo: "concurrente", error: ASIENTO_SERVER_MESSAGES.concurrente });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([ajeno]);
    expect(asientos().find((a) => a.id === viejo)!.fields[A.fields.estado]).toBe("Anulado");
  });

  it("si falla solo la limpieza del anterior → OK con limpieza pendiente; el anterior queda Anulado y desvinculado", async () => {
    const { viejo } = await conAsiento();
    fake.fail("delete", A.id);
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: true, data: { limpieza: "pendiente" } });
    const anterior = asientos().find((a) => a.id === viejo)!;
    expect(anterior.fields[A.fields.estado]).toBe("Anulado");
    expect(anterior.fields[A.fields.tesoreria]).toBeUndefined();
    expect(vigentesDelOrigen()).toHaveLength(1);
  });

  it("sin Vigente → 404; otro origen en el input → 400; validación → 400 sin escribir; con dos Vigentes primero converge", async () => {
    expect(await regenerarAsiento(ref(), input(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 404, codigo: "sinAsiento" });
    await conAsiento();
    expect(await regenerarAsiento(ref(), input(1_00, { vinculos: { venta: [ventaId], compra: [], tesoreria: [] }, origen: { origen: "Venta" } }), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 400 });
    expect(await regenerarAsiento(ref(), input(1_00, { lineas: [ars("1.1.1.01", 1_00, 0, 1), ars("3.1.1.01", 0, 2_00, 2)] }), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 400, regla: 2 });
    expect(writes()).toEqual([]);
    const otro = sembrarVigente("2026-07-01");
    const r = await regenerarAsiento(ref(), input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: true, data: { anterior: otro } });
    expect(vigentesDelOrigen()).toHaveLength(1);
  });
});

// ── borrarAsientoDeOrigen ────────────────────────────────────────────────────

describe("borrarAsientoDeOrigen", () => {
  const detach = (c: { method: string; tableId: string }) => c.method === "update" && c.tableId === A.id;

  it("borra el asiento y sus líneas; el origen queda sin asiento", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const r = await borrarAsientoDeOrigen(ref(), sinEsperar);
    expect(r).toMatchObject({ ok: true });
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
    expect(await cuentaConLineasDeAsiento(cuentas["1.1.1.01"])).toBe(0);
    fake.calls.length = 0;
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toEqual({ ok: true, data: { ids: [] } });
    expect(writes()).toEqual([]);
  });

  it("desvincular falla una vez → se reintenta → OK", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.calls.length = 0;
    fake.failWhen((c, i) => detach(c) && i === 0);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: true });
    expect(asientos()).toEqual([]);
  });

  it("desvincular falla siempre → 503 y el asiento sigue Vigente con sus líneas", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.calls.length = 0;
    fake.failWhen(detach);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 503 });
    expect(vigentesDelOrigen()).toHaveLength(1);
    expect(lineas()).toHaveLength(2);
  });

  it("dos Vigentes, el lote se aplica en parte y el reintento falla → se restaura lo desvinculado y converge: un Vigente → 503", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const segundo = sembrarVigente("2026-07-16");
    fake.calls.length = 0;
    fake.failAfter((c, i) => detach(c) && i === 0, 1);
    fake.failWhen((c, i) => detach(c) && i === 1);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 503 });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([segundo]);
  });

  it("el lote se aplica entero pero responde con error (ambiguo) → se relee → OK", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.calls.length = 0;
    fake.failAfter((c, i) => detach(c) && i === 0, "todo");
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: true });
    expect(asientos()).toEqual([]);
  });

  it("el escenario de la auditoría: mientras se borra A, otro request deja B Vigente → B no se toca, A NO se restaura → 409", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const a = asientos()[0].id;
    fake.calls.length = 0;
    let b = "";
    fake.failWhen((c, i) => {
      if (detach(c) && i === 0) b = sembrarVigente("2026-07-20");
      return false;
    });
    const r = await borrarAsientoDeOrigen(ref(), sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 409, codigo: "concurrente" });
    expect(vigentesDelOrigen().map((x) => x.id)).toEqual([b]);
    expect(asientos().map((x) => x.id)).not.toContain(a);
  });

  it("…y si además A no se pudo desvincular: no se restaura nada y converge (gana B, el más nuevo) → 409", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.calls.length = 0;
    let b = "";
    fake.failWhen((c, i) => {
      if (detach(c) && i === 0) b = sembrarVigente("2026-07-20");
      return detach(c) && i <= 1;
    });
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 409, codigo: "concurrente" });
    expect(vigentesDelOrigen().map((x) => x.id)).toEqual([b]);
  });

  it("fallan los borrados de las líneas (también el reintento) → 500 con los IDs; lo que queda está Anulado y desvinculado", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.fail("delete", L.id);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(errorLogs().some((c) => String(c[0]).includes("ASIENTO INCOMPLETO"))).toBe(true);
    expect(vigentesDelOrigen()).toEqual([]);
    expect(asientos().every((x) => x.fields[A.fields.estado] === "Anulado")).toBe(true);
  });

  it("un borrado que falla una vez se reintenta y queda OK", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.failWhen((c, i) => c.method === "delete" && c.tableId === L.id && i === 0);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: true });
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
  });
});

// ── Convergencia y concurrencia ──────────────────────────────────────────────

describe("reconciliarOrigen: gana el más nuevo", () => {
  const vigente = (fecha: string, createdTime: string) => {
    const id = sembrarVigente(fecha);
    fake.setCreatedTime(A.id, id, createdTime);
    return id;
  };

  it("deja el más nuevo (createdTime, después ID) y anula y desvincula los demás; relee y verifica", async () => {
    const viejo = vigente("2026-07-01", "2026-07-01T10:00:00.000Z");
    const nuevo = vigente("2026-07-01", "2026-07-02T10:00:00.000Z");
    const empate = vigente("2026-07-01", "2026-07-02T10:00:00.000Z"); // mismo createdTime, ID mayor
    const r = await reconciliarOrigen(ref(), sinEsperar);
    expect(r).toEqual({ ok: true, vigente: empate, anulados: [viejo, nuevo] });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([empate]);
    for (const id of [viejo, nuevo]) {
      const a = asientos().find((x) => x.id === id)!;
      expect(a.fields[A.fields.estado]).toBe("Anulado");
      expect(a.fields[A.fields.tesoreria]).toBeUndefined();
    }
  });

  it("muchos perdedores: lecturas de candidatos y lotes de 10 a ≤ 4 pedidos/s", async () => {
    for (let i = 0; i < 13; i++) vigente("2026-07-01", `2026-07-01T10:00:${String(i).padStart(2, "0")}.000Z`);
    const esperas: number[] = [];
    let reloj = 0;
    const r = await reconciliarOrigen(ref(), { now: () => reloj, sleep: async (ms) => void (esperas.push(ms), (reloj += ms)) });
    expect(r).toMatchObject({ ok: true });
    expect(fake.calls.filter((c) => c.method === "update").map((c) => (c.payload as unknown[]).length)).toEqual([10, 2]);
    // 13 lecturas de líneas de candidatos + 2 lotes de anulación + 1 lectura del Vigente que queda
    // (también se chequea su salud), todos espaciados.
    expect(esperas).toHaveLength(13 + 2 + 1 - 1);
    expect(esperas.every((ms) => ms === MIN_INTERVALO_LINEAS_MS)).toBe(true);
    expect(vigentesDelOrigen()).toHaveLength(1);
  });

  it("un lote que se aplica en parte se completa en la siguiente vuelta; sin Vigentes o con uno no escribe", async () => {
    vigente("2026-07-01", "2026-07-01T10:00:00.000Z");
    vigente("2026-07-01", "2026-07-01T11:00:00.000Z");
    vigente("2026-07-01", "2026-07-01T12:00:00.000Z");
    fake.failAfter((c, i) => c.method === "update" && i === 0, 1);
    expect(await reconciliarOrigen(ref(), sinEsperar)).toMatchObject({ ok: true });
    expect(vigentesDelOrigen()).toHaveLength(1);
    fake.calls.length = 0;
    expect(await reconciliarOrigen(ref(), sinEsperar)).toMatchObject({ ok: true, anulados: [] });
    expect(writes()).toEqual([]);
  });

  it("si no puede anular → ok: false y lo loguea (queda para --verify)", async () => {
    vigente("2026-07-01", "2026-07-01T10:00:00.000Z");
    vigente("2026-07-01", "2026-07-01T11:00:00.000Z");
    fake.fail("update", A.id);
    expect(await reconciliarOrigen(ref(), sinEsperar)).toMatchObject({ ok: false });
    expect(errorLogs().some((c) => String(c[0]).includes("siguen quedando varios Vigentes"))).toBe(true);
  });
});

describe("concurrencia", () => {
  it("dos guardar a la vez para el mismo origen: uno OK, el otro 409; un solo Vigente; el candado se libera", async () => {
    const [x, y] = await Promise.all([guardarAsiento(input(), ACTOR, sinEsperar), guardarAsiento(input(200_00), ACTOR, sinEsperar)]);
    expect([x.ok, y.ok].sort()).toEqual([false, true]);
    expect([x, y].find((r) => !r.ok)).toMatchObject({ status: 409, codigo: "yaTieneAsiento" });
    expect(vigentesDelOrigen()).toHaveLength(1);
    expect(origenesOcupados()).toBe(0);
  });

  it("dos regenerar a la vez: los dos terminan y queda un solo Vigente", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const [x, y] = await Promise.all([regenerarAsiento(ref(), input(200_00), ACTOR, sinEsperar), regenerarAsiento(ref(), input(300_00), ACTOR, sinEsperar)]);
    expect(x.ok && y.ok).toBe(true);
    expect(vigentesDelOrigen()).toHaveLength(1);
    expect(vigentesDelOrigen()[0].id).toBe((y as { data: { id: string } }).data.id);
    expect(asientos()).toHaveLength(1);
  });

  it("regenerar + borrar a la vez: se ejecutan en orden; al final cero Vigentes y nada suelto", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const [x, y] = await Promise.all([regenerarAsiento(ref(), input(200_00), ACTOR, sinEsperar), borrarAsientoDeOrigen(ref(), sinEsperar)]);
    expect(x.ok && y.ok).toBe(true);
    expect(vigentesDelOrigen()).toEqual([]);
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
    expect(origenesOcupados()).toBe(0);
  });

  it("borrar + guardar a la vez: nunca dos Vigentes", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const [x, y] = await Promise.all([borrarAsientoDeOrigen(ref(), sinEsperar), guardarAsiento(input(500_00), ACTOR, sinEsperar)]);
    expect(x.ok && y.ok).toBe(true);
    expect(vigentesDelOrigen()).toHaveLength(1);
  });

  it("otra instancia (sin candado compartido) activa un asiento más nuevo y sano en el medio → el propio pierde → 409; el propio se anula y se CONSERVA", async () => {
    let ajeno = "";
    fake.failWhen((c, i) => {
      if (c.method === "update" && c.tableId === A.id && i === 0) ajeno = sembrarVigente("2026-07-15");
      return false;
    });
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 409, codigo: "concurrente" });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([ajeno]);
    const propio = asientos().find((a) => a.id !== ajeno)!;
    expect(propio.fields[A.fields.estado]).toBe("Anulado");
    expect(propio.fields[A.fields.tesoreria]).toBeUndefined();
    expect(fake.calls.filter((c) => c.method === "delete" && c.tableId === A.id)).toEqual([]);
  });

  it("…y si el ajeno es más viejo, gana el propio y el ajeno queda Anulado y desvinculado", async () => {
    let ajeno = "";
    fake.failWhen((c, i) => {
      if (c.method === "update" && c.tableId === A.id && i === 0) {
        ajeno = sembrarVigente("2026-07-15");
        fake.setCreatedTime(A.id, ajeno, "2020-01-01T00:00:00.000Z");
      }
      return false;
    });
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: true });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([(r as { data: { id: string } }).data.id]);
    expect(asientos().find((a) => a.id === ajeno)!.fields[A.fields.estado]).toBe("Anulado");
  });

  it("el candado se libera también cuando la operación falla o lanza", async () => {
    fake.fail("list", PC.id);
    await expect(guardarAsiento(input(), ACTOR, sinEsperar)).rejects.toThrow();
    expect(origenesOcupados()).toBe(0);
  });
});

// ── Mes abierto, lecturas ────────────────────────────────────────────────────

describe("verificarMesAbierto: las tres escrituras pasan por ahí", () => {
  it("guardar, regenerar y borrar lo llaman y, con el mes cerrado, no escriben nada (409)", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(h.fechas).toEqual(["2026-07-15"]);
    fake.calls.length = 0;
    h.cerrado = true;
    const otra = fake.seed(TABLES.tesoreria.id, {});
    expect(await guardarAsiento(input(1_00, { vinculos: { venta: [], compra: [], tesoreria: [otra] } }), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 409, codigo: "mesCerrado" });
    expect(await regenerarAsiento(ref(), input(5_00, { fecha: "2026-08-01" }), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 409, codigo: "mesCerrado" });
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 409, codigo: "mesCerrado" });
    expect(writes()).toEqual([]);
    expect(h.fechas).toEqual(["2026-07-15", "2026-07-15", "2026-07-15", "2026-07-15"]);
  });
});

describe("leerAsientosNumerados y leerAsientosDeOrigen", () => {
  it("numera por ejercicio; un Parámetro inválido es un error", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const otra = fake.seed(TABLES.tesoreria.id, {});
    await guardarAsiento(input(1_00, { fecha: "2026-06-30", vinculos: { venta: [], compra: [], tesoreria: [otra] } }), ACTOR, sinEsperar);
    const r = await leerAsientosNumerados();
    expect(r.ok && r.data.map((a) => [a.fecha, a.ejercicio, a.numero])).toEqual([
      ["2026-06-30", 2026, 1],
      ["2026-07-15", 2027, 1],
    ]);
    fake.rows(TABLES.parametros.id)[0].fields[TABLES.parametros.fields.valor] = "30/06";
    expect(await leerAsientosNumerados()).toMatchObject({ ok: false });
  });

  it("solo devuelve asientos que de verdad apuntan al origen", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    expect((await leerAsientosDeOrigen(ref()))!.map((a) => a.estado)).toEqual(["Vigente"]);
    expect(await leerAsientosDeOrigen({ tabla: "tesoreria", id: "recNOEXISTE000001" })).toBeNull();
  });
});

// ── Guards (Step 4) ──────────────────────────────────────────────────────────

describe("guards de Maestros con líneas de asiento", () => {
  it("Plan de cuentas: una cuenta con líneas no se borra (409 con la cantidad); sin líneas, sí", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const caja = cuentas["1.1.1.01"];
    const mensaje = PLAN_DE_CUENTAS_MESSAGES.conLineas(1);
    expect(mensaje).toBe("No se puede borrar: la cuenta tiene 1 línea de asiento. Pasala a Inactiva.");
    expect(await deleteCheckMaestro("plan-de-cuentas", caja)).toMatchObject({ ok: true, data: { blocked: true, message: mensaje } });
    expect(await deleteMaestro("plan-de-cuentas", caja)).toEqual({ ok: false, status: 409, error: mensaje });
    expect(fake.rows(PC.id).some((r) => r.id === caja)).toBe(true);
    expect(PLAN_DE_CUENTAS_MESSAGES.conLineas(3)).toContain("3 líneas de asiento");
    const sinLineas = cuentas["5.1.1.04"];
    expect(await deleteMaestro("plan-de-cuentas", sinLineas)).toEqual({ ok: true, data: { id: sinLineas } });
  });

  it("Plan de cuentas: la Moneda no cambia si la cuenta tiene líneas (409); sin cambio de moneda, se edita", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const caja = cuentas["1.1.1.01"];
    const f = fake.rows(PC.id).find((r) => r.id === caja)!.fields;
    const P = PC.fields;
    const form = (over: Record<string, unknown>) =>
      ({
        codigo: f[P.codigo],
        nombre: f[P.nombre],
        tipo: f[P.tipo],
        imputable: f[P.imputable] === true,
        rubroEr: f[P.rubroEr] ?? "",
        requiereUn: f[P.requiereUn] === true,
        requiereProyecto: f[P.requiereProyecto] === true,
        moneda: f[P.moneda],
        regularizadora: f[P.regularizadora] === true,
        estado: f[P.estado],
        observaciones: f[P.observaciones] ?? "",
        ...over,
      }) as unknown as RawValues;
    const r = await updateMaestro("plan-de-cuentas", caja, form({ moneda: "Ambas" }));
    expect(r).toMatchObject({ ok: false, status: 409, error: PLAN_DE_CUENTAS_MESSAGES.monedaConLineas(1) });
    expect(f[P.moneda]).toBe("ARS");
    expect(await updateMaestro("plan-de-cuentas", caja, form({ observaciones: "QA" }))).toMatchObject({ ok: true });
    expect(await conflictoCambioMoneda(cuentas["5.1.1.04"], "USD", "ARS")).toBeNull();
  });

  it("Clientes, Proveedores, Proyectos y Unidades de negocio con líneas no se borran (409 con la cantidad)", async () => {
    const cliente = fake.seed(TABLES.clientes.id, { [TABLES.clientes.fields.nombre]: "QA Cliente", [TABLES.clientes.fields.estado]: "Activo" });
    const proveedor = fake.seed(TABLES.proveedores.id, { [TABLES.proveedores.fields.cuit]: "20123456786" });
    const proyecto = fake.seed(TABLES.proyectos.id, { [TABLES.proyectos.fields.codigo]: "QA - P" });
    const un = fake.seed(TABLES.unidadesNegocio.id, { [TABLES.unidadesNegocio.fields.nombre]: "QA UN" });
    const lineasQa = [
      ars(CUENTAS_SISTEMA.deudoresPorVentas, 300_00, 0, 1, { cliente }),
      ars(CUENTAS_SISTEMA.proveedores, 0, 100_00, 2, { proveedor }),
      ars("4.1.1.01", 0, 100_00, 3, { unidadNegocio: un, proyecto }),
      ars("4.1.1.02", 0, 100_00, 4, { unidadNegocio: un, proyecto }),
    ];
    expect(await guardarAsiento(input(0, { lineas: lineasQa }), ACTOR, sinEsperar)).toMatchObject({ ok: true });
    expect(await deleteMaestro("clientes", cliente)).toEqual({ ok: false, status: 409, error: "No se puede borrar: tiene 1 línea de asiento. Pasalo a Inactivo." });
    expect(await deleteMaestro("proveedores", proveedor)).toEqual({ ok: false, status: 409, error: "No se puede borrar: tiene 1 línea de asiento. Desactivalo o dejalo como está." });
    // Proyectos no se borran desde la app (405); el inverso queda igual como segunda barrera.
    expect(await deleteMaestro("proyectos", proyecto)).toMatchObject({ ok: false, status: 405 });
    expect(MAESTRO_CONFIGS.proyectos.references).toContain(TABLES.proyectos.fields.lineasDeAsiento);
    expect(MAESTRO_CONFIGS.proyectos.referencedMessage!([{ fieldId: TABLES.proyectos.fields.lineasDeAsiento, count: 2 }])).toBe(
      "No se puede borrar: tiene 2 líneas de asiento. Desactivalo o dejalo como está.",
    );
    expect(MAESTRO_CONFIGS.proveedores.referencedMessage!([{ fieldId: TABLES.proveedores.fields.compras, count: 1 }])).toBe(REFERENCED_MESSAGE);
    expect(await deleteMaestro("unidades-de-negocio", un)).toEqual({ ok: false, status: 409, error: "No se puede borrar: tiene 2 líneas de asiento. Desactivalo o dejalo como está." });
    // Sin líneas: se borran como siempre.
    await borrarAsientoDeOrigen(ref(), sinEsperar);
    expect(await deleteMaestro("unidades-de-negocio", un)).toEqual({ ok: true, data: { id: un } });
    expect(await deleteMaestro("proveedores", proveedor)).toEqual({ ok: true, data: { id: proveedor } });
  });

  it("Ventas, Compras y Tesorería NO se bloquean por sus asientos (F6-04/05/06 los arrastran)", () => {
    for (const t of ["ventas", "compras", "tesoreria"] as const) {
      expect(REFERENCE_FIELDS[t] as readonly string[]).not.toContain(TABLES[t].fields.asientos);
      expect(REFERENCE_FIELDS[t] as readonly string[]).not.toContain(TABLES[t].fields.aplicaciones);
    }
    expect(MAESTRO_CONFIGS.clientes.references).toContain(TABLES.clientes.fields.lineasDeAsiento);
  });
});

// ── CC-F6-02b-FIX2 ───────────────────────────────────────────────────────────

describe("FIX2 · líneas verificadas ANTES de activar (nunca se anula un Vigente por una línea)", () => {
  const updatesA = () => fake.calls.filter((c) => c.method === "update" && c.tableId === A.id);
  const casos: [string, (f: Record<string, unknown>) => Record<string, unknown>][] = [
    ["TC", (f) => ({ ...f, [L.fields.tc]: 1.5 })],
    ["Debe", (f) => ({ ...f, [L.fields.debe]: Number(f[L.fields.debe]) + 0.01 })],
    ["Haber", (f) => ({ ...f, [L.fields.haber]: 0.01 })],
    ["Importe en moneda original", (f) => ({ ...f, [L.fields.importeMonedaOriginal]: 99 })],
    ["Cuenta", (f) => ({ ...f, [L.fields.cuenta]: [cuentas["1.1.1.03"] ?? cuentas["1.1.1.02"]] })],
    ["Orden", (f) => ({ ...f, [L.fields.orden]: 7 })],
  ];
  it.each(casos)("%s distinto → el borrador se descarta, la activación nunca se manda, nunca hay Vigente", async (_n, alterar) => {
    fake.alterarAlCrear(L.id, (f, i) => (i === 0 ? alterar(f) : f));
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
    expect(updatesA()).toEqual([]);
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
  });

  describe("los 4 links opcionales (UN, Proyecto, Cliente, Proveedor) también se comparan", () => {
    let links: { unidadNegocio: string; proyecto: string; cliente: string; proveedor: string };
    let otros: typeof links;
    const nuevos = () => ({
      unidadNegocio: fake.seed(TABLES.unidadesNegocio.id, { [TABLES.unidadesNegocio.fields.nombre]: "QA UN" }),
      proyecto: fake.seed(TABLES.proyectos.id, { [TABLES.proyectos.fields.codigo]: "QA - P" }),
      cliente: fake.seed(TABLES.clientes.id, { [TABLES.clientes.fields.nombre]: "QA Cliente" }),
      proveedor: fake.seed(TABLES.proveedores.id, { [TABLES.proveedores.fields.cuit]: "20123456786" }),
    });
    const conLinks = () => input(100_00, { lineas: [ars("1.1.1.01", 100_00, 0, 1, links), ars("3.1.1.01", 0, 100_00, 2)] });
    const campo = { unidadNegocio: L.fields.unidadNegocio, proyecto: L.fields.proyecto, cliente: L.fields.cliente, proveedor: L.fields.proveedor };

    beforeEach(() => {
      links = nuevos();
      otros = nuevos();
    });

    it("se guardan y se conservan los 4", async () => {
      expect(await guardarAsiento(conLinks(), ACTOR, sinEsperar)).toMatchObject({ ok: true });
      expect(lineas()[0].fields).toMatchObject({ [campo.unidadNegocio]: [links.unidadNegocio], [campo.proyecto]: [links.proyecto], [campo.cliente]: [links.cliente], [campo.proveedor]: [links.proveedor] });
      expect(lineas()[1].fields[campo.cliente]).toBeUndefined();
    });

    for (const k of ["unidadNegocio", "proyecto", "cliente", "proveedor"] as const) {
      it(`${k}: si se pierde → se descarta el borrador`, async () => {
        fake.alterarAlCrear(L.id, (f, i) => {
          if (i !== 0) return f;
          const { [campo[k]]: _fuera, ...resto } = f;
          void _fuera;
          return resto;
        });
        expect(await guardarAsiento(conLinks(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
        expect(updatesA()).toEqual([]);
        expect(asientos()).toEqual([]);
      });
      it(`${k}: si cambia → se descarta el borrador`, async () => {
        fake.alterarAlCrear(L.id, (f, i) => (i === 0 ? { ...f, [campo[k]]: [otros[k]] } : f));
        expect(await guardarAsiento(conLinks(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
        expect(asientos()).toEqual([]);
      });
      it(`${k}: si no se mandó y vuelve con valor → se descarta el borrador`, async () => {
        fake.alterarAlCrear(L.id, (f, i) => (i === 1 ? { ...f, [campo[k]]: [otros[k]] } : f));
        expect(await guardarAsiento(conLinks(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503 });
        expect(asientos()).toEqual([]);
      });
    }
  });

  it("un Vigente innecesario cuya anulación falla 3 veces → 500 con los IDs, nunca OK", async () => {
    // La activación queda además vinculada a una Venta: hay que anularla, y la anulación no se aplica nunca.
    fake.failWhen((c, i) => {
      if (c.method === "update" && c.tableId === A.id && i === 0) {
        const id = (c.payload as { id: string }[])[0].id;
        fake.rows(A.id).find((r) => r.id === id)!.fields[A.fields.venta] = [ventaId];
      }
      return c.method === "update" && c.tableId === A.id && i >= 1;
    });
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(updatesA()).toHaveLength(1 + 3);
    const log = errorLogs().find((c) => String(c[0]).includes("ASIENTO INCOMPLETO"));
    expect(log![1]).toMatchObject({ asiento: asientos()[0].id, origen: tesoreriaId });
  });

  it("relectura final antes del OK: si otra operación dejó un Vigente más nuevo → 409 (regenerar)", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const viejo = asientos()[0].id;
    fake.calls.length = 0;
    let ajeno = "";
    fake.failWhen((c) => {
      // Mientras se borra el asiento anterior, otra instancia activa un asiento más nuevo.
      if (c.method === "delete" && c.tableId === A.id && !ajeno) ajeno = sembrarVigente("2026-07-20");
      return false;
    });
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 409, codigo: "concurrente" });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([ajeno]);
    expect(asientos().map((a) => a.id)).not.toContain(viejo);
  });
});

describe("FIX2 · descartarBorrador no pierde líneas desconocidas", () => {
  it("si el borrador no se puede releer: no se borra NADA (ni líneas ni asiento), se loguean los IDs (FIX4)", async () => {
    fake.alterarAlCrear(L.id, (f, i) => (i === 0 ? { ...f, [L.fields.tc]: 3 } : f)); // falla la verificación del borrador
    fake.failWhen((c, i) => c.method === "list" && c.tableId === A.id && i >= 1); // la relectura del descarte falla 2 veces
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
    expect(asientos()).toHaveLength(1);
    expect(asientos()[0].fields[A.fields.estado]).toBe("Anulado");
    expect(asientos()[0].fields[A.fields.tesoreria]).toBeUndefined();
    expect(lineas()).toHaveLength(2);
    expect(fake.calls.filter((c) => c.method === "delete")).toEqual([]);
    const log = errorLogs().find((c) => String(c[0]).includes("no se pudo releer el borrador; no se borra nada"));
    expect(log![1]).toMatchObject({ asiento: asientos()[0].id });
    expect((log![1] as { lineas: string[] }).lineas).toHaveLength(2);
    const todo = JSON.stringify(errorLogs());
    expect(todo).not.toContain(ACTOR.email);
    expect(todo).not.toContain("QA asiento");
  });
});

describe("FIX2 · borrar: relectura final y borrados en cada estado", () => {
  it("un asiento ajeno se crea y activa entre el último chequeo y el borrado → no se toca, 409", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const nuestro = asientos()[0].id;
    let ajeno = "";
    fake.failWhen((c) => {
      if (c.method === "delete" && c.tableId === L.id && !ajeno) ajeno = sembrarVigente("2026-07-20");
      return false;
    });
    const r = await borrarAsientoDeOrigen(ref(), sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 409, codigo: "concurrente" });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([ajeno]);
    expect(asientos().map((a) => a.id)).not.toContain(nuestro);
  });

  const estados: [string, () => void][] = [
    ["no se aplica nada (y el reintento sí)", () => fake.failWhen((c, i) => c.method === "delete" && c.tableId === L.id && i === 0)],
    ["se aplica en parte y responde error", () => fake.failAfter((c, i) => c.method === "delete" && c.tableId === L.id && i === 0, 1)],
    ["se aplica entero y responde error (ambiguo)", () => fake.failAfter((c, i) => c.method === "delete" && c.tableId === L.id && i === 0, "todo")],
    ["el delete del asiento se aplica entero y responde error", () => fake.failAfter((c, i) => c.method === "delete" && c.tableId === A.id && i === 0, "todo")],
  ];
  it.each(estados)("borrarAsientoDeOrigen, delete que %s → se relee y queda todo borrado", async (_n, inyectar) => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    inyectar();
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: true });
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
  });

  it.each(estados)("descartarBorrador (borrador que no se activa), delete que %s → no queda nada", async (_n, inyectar) => {
    fake.alterarAlCrear(L.id, (f, i) => (i === 0 ? { ...f, [L.fields.tc]: 3 } : f));
    inyectar();
    expect(await guardarAsiento(input(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503 });
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
  });

  it("si el delete de las líneas no se aplica nunca → borrar 500 con IDs; no queda ningún Vigente", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.failAfter((c) => c.method === "delete" && c.tableId === L.id, 0);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(vigentesDelOrigen()).toEqual([]);
  });
});

// ── CC-F6-02b-FIX3 ───────────────────────────────────────────────────────────

describe("FIX3 · descartarBorrador falla cerrado: nunca borra un asiento Vigente o vinculado", () => {
  const deletes = () => fake.calls.filter((c) => c.method === "delete");
  /** La 3.ª lectura del origen (la de confirmarAntesDeOk) muta antes el asiento propio, que sigue Vigente. */
  const mutarAntesDeConfirmar = (mutar: (f: Record<string, unknown>) => void) =>
    fake.failWhen((c, i) => {
      if (c.method === "list" && c.tableId === TABLES.tesoreria.id && i === 2) {
        const propio = fake.rows(A.id).find((r) => r.fields[A.fields.estado] === "Vigente");
        if (propio) mutar(propio.fields);
      }
      return false;
    });

  it.each([
    ["el link al origen desaparece", (f: Record<string, unknown>) => void delete f[A.fields.tesoreria]],
    ["el link al origen cambia a otro registro", (f: Record<string, unknown>) => void (f[A.fields.tesoreria] = [fake.seed(TABLES.tesoreria.id, {})])],
  ])("confirmarAntesDeOk: %s con el asiento Vigente → se anula y se conserva con sus líneas; ningún delete", async (_n, mutar) => {
    mutarAntesDeConfirmar(mutar);
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 409, codigo: "concurrente" });
    expect(asientos()).toHaveLength(1);
    expect(asientos()[0].fields[A.fields.estado]).toBe("Anulado");
    expect(lineas()).toHaveLength(2);
    expect(deletes()).toEqual([]);
  });

  it("…y si la anulación falla 3 veces → 500, el asiento se conserva Vigente, ningún delete", async () => {
    mutarAntesDeConfirmar((f) => void delete f[A.fields.tesoreria]);
    fake.failWhen((c, i) => c.method === "update" && c.tableId === A.id && i >= 1);
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(asientos()[0].fields[A.fields.estado]).toBe("Vigente");
    expect(lineas()).toHaveLength(2);
    expect(deletes()).toEqual([]);
    const log = errorLogs().find((c) => String(c[0]).includes("ASIENTO INCOMPLETO"));
    expect(log![1]).toMatchObject({ asiento: asientos()[0].id, origen: tesoreriaId });
  });

  it("«ganó otro asiento» y no se puede anular el propio → 500; ningún delete", async () => {
    fake.failWhen((c, i) => {
      if (c.method === "update" && c.tableId === A.id && i === 0) sembrarVigente("2026-07-15");
      return c.method === "update" && c.tableId === A.id && i >= 1;
    });
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(deletes()).toEqual([]);
  });

  it("un borrador que alguien pasó a Vigente (o vinculó) antes del descarte → no se borra nada (ni líneas ni asiento)", async () => {
    fake.alterarAlCrear(L.id, (f, i) => (i === 0 ? { ...f, [L.fields.tc]: 3 } : f)); // el borrador no verifica
    fake.failWhen((c, i) => {
      // Al leer las líneas para verificar, alguien edita el borrador a mano en Airtable.
      if (c.method === "list" && c.tableId === L.id && i === 0) {
        const a = fake.rows(A.id)[0];
        a.fields[A.fields.estado] = "Vigente";
        a.fields[A.fields.tesoreria] = [tesoreriaId];
      }
      return false;
    });
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
    expect(deletes()).toEqual([]);
    expect(asientos()).toHaveLength(1);
    expect(lineas()).toHaveLength(2);
    expect(errorLogs().some((c) => String(c[0]).includes("no está Anulado y sin vincular; no se borra nada"))).toBe(true);
  });
});

describe("FIX3 · reconciliarOrigen: gana el más nuevo SANO", () => {
  const conTiempo = (id: string, createdTime: string) => (fake.setCreatedTime(A.id, id, createdTime), id);
  const viejoSano = () => conTiempo(sembrarVigente("2026-07-01"), "2026-07-01T10:00:00.000Z");
  const estado = (id: string) => asientos().find((a) => a.id === id)!.fields[A.fields.estado];
  /** Un Vigente más nuevo vinculado al origen, con las líneas que se pasen. */
  const nuevo = (lineasNuevas: [unknown, unknown][], extra: Record<string, unknown> = {}) => {
    const id = conTiempo(fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.origen]: "Tesorería", [A.fields.tesoreria]: [tesoreriaId], ...extra }), "2026-07-02T10:00:00.000Z");
    lineasNuevas.forEach(([debe, haber], i) => fake.seed(L.id, { [L.fields.orden]: i + 1, [L.fields.asiento]: [id], [L.fields.debe]: debe, [L.fields.haber]: haber }));
    return id;
  };

  it.each([
    ["sin líneas", () => nuevo([])],
    ["con una sola línea", () => nuevo([[10, 0]])],
    ["desbalanceado", () => nuevo([[10, 0], [0, 9.99]])],
    ["con un importe no numérico", () => nuevo([["10", 0], [0, 10]])],
    ["sin el link a su origen (Origen Venta, vinculado por Tesorería)", () => nuevo([[10, 0], [0, 10]], { [A.fields.origen]: "Venta" })],
  ])("viejo sano + nuevo %s → queda el viejo, el nuevo se anula y desvincula", async (_n, crearNuevo) => {
    const viejo = viejoSano();
    const malo = crearNuevo();
    const r = await reconciliarOrigen(ref(), sinEsperar);
    expect(r).toEqual({ ok: true, vigente: viejo, anulados: [malo] });
    expect(estado(malo)).toBe("Anulado");
    expect(asientos().find((a) => a.id === malo)!.fields[A.fields.tesoreria]).toBeUndefined();
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
  });

  it("viejo sano + nuevo sano → queda el nuevo", async () => {
    const viejo = viejoSano();
    const reciente = conTiempo(sembrarVigente("2026-07-02"), "2026-07-02T10:00:00.000Z");
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: true, vigente: reciente, anulados: [viejo] });
  });

  it("dos sanos con el mismo createdTime → desempata el ID (gana el mayor)", async () => {
    const x = conTiempo(sembrarVigente("2026-07-01"), "2026-07-01T10:00:00.000Z");
    const y = conTiempo(sembrarVigente("2026-07-01"), "2026-07-01T10:00:00.000Z");
    const [menor, mayor] = [x, y].sort();
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: true, vigente: mayor, anulados: [menor] });
  });

  it("ninguno sano → no se anula nada, ok: false y se loguean los IDs", async () => {
    const a = nuevo([]);
    const b = conTiempo(fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.origen]: "Tesorería", [A.fields.tesoreria]: [tesoreriaId] }), "2026-07-03T10:00:00.000Z");
    fake.calls.length = 0;
    const r = await reconciliarOrigen(ref(), sinEsperar);
    expect(r).toEqual({ ok: false, anulados: [] });
    expect(writes()).toEqual([]);
    expect([estado(a), estado(b)]).toEqual(["Vigente", "Vigente"]);
    const log = errorLogs().find((c) => String(c[0]).includes("ningún Vigente sano"));
    expect((log![1] as { vigentes: string[] }).vigentes.sort()).toEqual([a, b].sort());
  });

  it("líneas que no se pueden leer → ese candidato no es sano (no se adivina)", async () => {
    const viejo = viejoSano();
    const reciente = conTiempo(sembrarVigente("2026-07-02"), "2026-07-02T10:00:00.000Z");
    // Una línea del más nuevo no vuelve en la lectura: no se puede confirmar que esté sano.
    fake.hide(L.id, (r) => (r.fields[L.fields.asiento] as string[] | undefined)?.[0] === reciente && r.fields[L.fields.orden] === 2);
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: true, vigente: viejo, anulados: [reciente] });
  });

  it("si la lectura de líneas falla para todos → ninguno sano → no se anula nada", async () => {
    viejoSano();
    conTiempo(sembrarVigente("2026-07-02"), "2026-07-02T10:00:00.000Z");
    fake.fail("list", L.id);
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: false, anulados: [] });
    expect(vigentesDelOrigen()).toHaveLength(2);
  });
});

describe("FIX3 · el borrador tiene que estar exactamente «Anulado» antes de activar", () => {
  it.each([
    ["Estado vacío", (f: Record<string, unknown>) => void delete f[A.fields.estado]],
    ["Estado inválido", (f: Record<string, unknown>) => void (f[A.fields.estado] = "Otro")],
  ])("%s → 503, la activación nunca se manda y no se borra (no está Anulado)", async (_n, mutar) => {
    fake.failWhen((c, i) => {
      if (isCreate(L.id)(c) && i === 0) mutar(fake.rows(A.id)[0].fields);
      return false;
    });
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
    expect(fake.calls.filter((c) => c.method === "update" && c.tableId === A.id)).toEqual([]);
    expect(fake.calls.filter((c) => c.method === "delete")).toEqual([]);
    expect(asientos()).toHaveLength(1);
    expect(vigentesDelOrigen()).toEqual([]);
  });
});

describe("FIX3 · ok: false de la convergencia nunca termina en OK ni destruye nada", () => {
  it("regenerar sobre un origen con dos Vigentes no sanos → 500, nada anulado ni borrado", async () => {
    for (const fecha of ["2026-07-01", "2026-07-02"]) fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.origen]: "Tesorería", [A.fields.tesoreria]: [tesoreriaId], [A.fields.fecha]: fecha });
    fake.calls.length = 0;
    expect(await regenerarAsiento(ref(), input(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(writes()).toEqual([]);
    expect(vigentesDelOrigen()).toHaveLength(2);
  });

  it("guardar cuando aparece un Vigente ajeno NO sano en el medio → el propio (sano) gana y el ajeno se anula; nunca OK con dos", async () => {
    let ajeno = "";
    fake.failWhen((c, i) => {
      if (c.method === "update" && c.tableId === A.id && i === 0) ajeno = fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.origen]: "Tesorería", [A.fields.tesoreria]: [tesoreriaId] });
      return false;
    });
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: true });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([(r as { data: { id: string } }).data.id]);
    expect(asientos().find((a) => a.id === ajeno)!.fields[A.fields.estado]).toBe("Anulado");
  });
});

// ── CC-F6-02b-FIX4 ───────────────────────────────────────────────────────────

describe("FIX4 · borrarAsientoDeOrigen relee cada objetivo por ID justo antes de borrar", () => {
  /**
   * Muta el asiento en la 1.ª lectura de Asientos después del desvinculado: la relectura del origen ya no
   * lo trae (no lee Asientos), así que esa es la confirmación por ID del borrado, justo antes del delete.
   */
  const mutarAntesDelBorrado = (mutar: (f: Record<string, unknown>) => void) => {
    let objetivo = "";
    let lecturas = 0;
    fake.failWhen((c) => {
      if (c.method === "list" && c.tableId === A.id && fake.calls.some((x) => x.method === "update" && x.tableId === A.id)) {
        lecturas++;
        if (lecturas === 1) {
          const r = fake.rows(A.id).find((x) => x.id === objetivo)!;
          mutar(r.fields);
        }
      }
      return false;
    });
    return (id: string) => (objetivo = id);
  };
  const casos: [string, (f: Record<string, unknown>) => void][] = [
    ["Vigente y sin vincular", (f) => void ((f[A.fields.estado] = "Vigente"), delete f[A.fields.tesoreria])],
    ["Vigente y vinculado a otro origen", (f) => void ((f[A.fields.estado] = "Vigente"), (f[A.fields.tesoreria] = [fake.seed(TABLES.tesoreria.id, {})]))],
    ["Anulado pero vinculado", (f) => void (f[A.fields.venta] = [ventaId])],
    ["con Estado vacío", (f) => void delete f[A.fields.estado]],
    ["con Estado inválido", (f) => void (f[A.fields.estado] = "Otro")],
  ];
  it.each(casos)("%s → no se borra ni él ni sus líneas, se loguean los IDs y no es OK", async (_n, mutar) => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const id = asientos()[0].id;
    const susLineas = lineas().map((l) => l.id);
    fake.calls.length = 0;
    mutarAntesDelBorrado(mutar)(id);
    const r = await borrarAsientoDeOrigen(ref(), sinEsperar);
    expect(r.ok).toBe(false);
    expect(asientos().map((a) => a.id)).toContain(id);
    expect(lineas().map((l) => l.id)).toEqual(susLineas);
    const borrados = fake.calls.filter((c) => c.method === "delete").flatMap((c) => c.payload as string[]);
    expect(borrados).not.toContain(id);
    for (const l of susLineas) expect(borrados).not.toContain(l);
    const log = errorLogs().find((c) => String(c[0]).includes("no se pudieron confirmar como Anulados y sin vincular"));
    expect(log![1]).toMatchObject({ origen: tesoreriaId, asientos: [id] });
  });

  it("un borrar normal sigue borrando todo", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: true });
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
  });
});

describe("FIX4 · reconciliarOrigen: un solo Vigente también se chequea; las lecturas son todo o nada", () => {
  const unico = (lineasNuevas: [unknown, unknown][]) => {
    const id = fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.origen]: "Tesorería", [A.fields.tesoreria]: [tesoreriaId] });
    lineasNuevas.forEach(([debe, haber], i) => fake.seed(L.id, { [L.fields.orden]: i + 1, [L.fields.asiento]: [id], [L.fields.debe]: debe, [L.fields.haber]: haber }));
    return id;
  };
  it.each([
    ["sin líneas", [] as [unknown, unknown][]],
    ["con una línea", [[10, 0]] as [unknown, unknown][]],
    ["desbalanceado", [[10, 0], [0, 9]] as [unknown, unknown][]],
    ["con importes faltantes", [[null, 0], [0, 10]] as [unknown, unknown][]],
    ["con importes en 0", [[0, 0], [0, 0]] as [unknown, unknown][]],
  ])("un solo Vigente %s → ok: false, sin escribir, IDs al log", async (_n, ls) => {
    const id = unico(ls);
    fake.calls.length = 0;
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: false, anulados: [] });
    expect(writes()).toEqual([]);
    expect(errorLogs().some((c) => JSON.stringify(c).includes(id))).toBe(true);
  });

  it("un solo Vigente con líneas ilegibles → ok: false, sin escribir; un solo Vigente sano → ok: true; ninguno → vigente null sin leer candidatos", async () => {
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: true, vigente: null, anulados: [] });
    expect(fake.calls.filter((c) => c.method === "list" && c.tableId === L.id)).toEqual([]);
    const sano = sembrarVigente("2026-07-01");
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: true, vigente: sano, anulados: [] });
    fake.fail("list", L.id);
    fake.calls.length = 0;
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: false, anulados: [] });
    expect(writes()).toEqual([]);
  });

  /** Falla la lectura de líneas del asiento `id` (por la fórmula del pedido). */
  const lecturaDe = (id: string) => (c: { method: string; tableId: string; options?: unknown }) => {
    const lineasDelAsiento = fake.rows(L.id).filter((l) => (l.fields[L.fields.asiento] as string[])?.[0] === id).map((l) => l.id);
    return c.method === "list" && c.tableId === L.id && lineasDelAsiento.some((x) => String((c.options as { filterByFormula?: unknown })?.filterByFormula ?? "").includes(x));
  };

  it("dos sanos; la lectura de líneas del más NUEVO falla siempre → no se anula nada (ok: false)", async () => {
    const viejo = sembrarVigente("2026-07-01");
    fake.setCreatedTime(A.id, viejo, "2026-07-01T10:00:00.000Z");
    const nuevo = sembrarVigente("2026-07-02");
    fake.setCreatedTime(A.id, nuevo, "2026-07-02T10:00:00.000Z");
    fake.failWhen(lecturaDe(nuevo));
    fake.calls.length = 0;
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: false, anulados: [] });
    expect(writes()).toEqual([]);
    expect(vigentesDelOrigen()).toHaveLength(2);
  });

  it("…con una falla transitoria que el reintento resuelve → la convergencia sigue normal (gana el más nuevo)", async () => {
    const viejo = sembrarVigente("2026-07-01");
    fake.setCreatedTime(A.id, viejo, "2026-07-01T10:00:00.000Z");
    const nuevo = sembrarVigente("2026-07-02");
    fake.setCreatedTime(A.id, nuevo, "2026-07-02T10:00:00.000Z");
    fake.failWhen(unaVez(lecturaDe(nuevo)));
    expect(await reconciliarOrigen(ref(), sinEsperar)).toEqual({ ok: true, vigente: nuevo, anulados: [viejo] });
  });
});

describe("FIX4 · restaurar el anterior es una activación: exige salud", () => {
  async function conAsiento() {
    await guardarAsiento(input(100_00), ACTOR, sinEsperar);
    const viejo = asientos()[0].id;
    fake.calls.length = 0;
    return viejo;
  }
  const swap = (c: { method: string; tableId: string }, i: number) => c.method === "update" && c.tableId === A.id && i === 0;
  const restauraciones = (viejo: string) =>
    fake.calls.filter((c) => c.method === "update" && c.tableId === A.id && (c.payload as { id: string; fields: Record<string, unknown> }[]).some((r) => r.id === viejo && r.fields[A.fields.estado] === "Vigente"));

  it("las líneas del anterior se borraron antes de restaurar → no se restaura (500), el origen queda como está", async () => {
    const viejo = await conAsiento();
    // Solo se aplica lo del anterior (cero Vigentes) y, en ese momento, alguien borra sus líneas.
    fake.failAfter((c, i) => {
      if (!swap(c, i)) return false;
      const rows = fake.rows(L.id);
      for (let k = rows.length - 1; k >= 0; k--) if ((rows[k].fields[L.fields.asiento] as string[])?.[0] === viejo) rows.splice(k, 1);
      return true;
    }, 1);
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(restauraciones(viejo)).toEqual([]);
    expect(vigentesDelOrigen()).toEqual([]);
    expect(errorLogs().some((c) => String(c[0]).includes("no se puede restaurar"))).toBe(true);
  });

  it("…y si sus líneas no se pueden leer → tampoco se restaura (500)", async () => {
    const viejo = await conAsiento();
    const lineasViejas = lineas().map((l) => l.id);
    fake.failAfter(swap, 1);
    fake.failWhen((c) => c.method === "list" && c.tableId === L.id && lineasViejas.some((x) => String((c.options as { filterByFormula?: unknown })?.filterByFormula ?? "").includes(x)));
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 500 });
    expect(restauraciones(viejo)).toEqual([]);
  });

  it("…con el anterior sano, se restaura como siempre (503)", async () => {
    const viejo = await conAsiento();
    fake.failAfter(swap, 1);
    expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503 });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
  });
});

describe("FIX4 · anular confirma exactamente «Anulado»", () => {
  it.each([
    ["vacío", (f: Record<string, unknown>) => void delete f[A.fields.estado]],
    ["inválido", (f: Record<string, unknown>) => void (f[A.fields.estado] = "Otro")],
  ])("si la relectura después de anular muestra un Estado %s → no confirmado, 3 intentos, 500", async (_n, mutar) => {
    // La activación queda además vinculada a una Venta (hay que anularla) y cada relectura posterior muestra otro Estado.
    let objetivo = "";
    fake.failWhen((c, i) => {
      if (c.method === "update" && c.tableId === A.id && i === 0) {
        objetivo = (c.payload as { id: string }[])[0].id;
        fake.rows(A.id).find((r) => r.id === objetivo)!.fields[A.fields.venta] = [ventaId];
      }
      if (c.method === "list" && c.tableId === A.id && fake.calls.filter((x) => x.method === "update" && x.tableId === A.id).length >= 2) {
        mutar(fake.rows(A.id).find((r) => r.id === objetivo)!.fields);
      }
      return false;
    });
    const r = await guardarAsiento(input(), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(fake.calls.filter((c) => c.method === "update" && c.tableId === A.id)).toHaveLength(1 + 3);
  });
});

// ── CC-F6-02b-FIX5 ───────────────────────────────────────────────────────────

describe("FIX5 · restaurar exige Origen y links exactos y escribe los tres links", () => {
  type Payload = { id: string; fields: Record<string, unknown> }[];
  /** Todo pedido que vuelve `id` a Vigente (sobre el log completo de escrituras). */
  const aVigente = (id: string) => writes().filter((c) => c.method === "update" && c.tableId === A.id && (c.payload as Payload).some((r) => r.id === id && r.fields[A.fields.estado] === "Vigente"));
  const fila = (id: string) => asientos().find((a) => a.id === id)!;
  const conCompra = () => fake.seed(TABLES.compras.id, {});
  /** Las alteraciones que hace «a mano» otra persona sobre el asiento anterior, antes de restaurarlo. */
  const mutaciones: [string, (f: Record<string, unknown>) => void][] = [
    ["Origen vacío", (f) => void delete f[A.fields.origen]],
    ["Origen cambiado a otro válido (Venta)", (f) => void (f[A.fields.origen] = "Venta")],
    ["un link de más a una Venta", (f) => void (f[A.fields.venta] = [ventaId])],
    ["un link de más a una Compra", (f) => void (f[A.fields.compra] = [conCompra()])],
  ];

  describe("restaurarSiSeguro (regenerarAsiento con el cambio aplicado a medias)", () => {
    async function conAsiento() {
      await guardarAsiento(input(100_00), ACTOR, sinEsperar);
      const viejo = asientos()[0].id;
      fake.calls.length = 0;
      return viejo;
    }
    const swap = (c: { method: string; tableId: string }, i: number) => c.method === "update" && c.tableId === A.id && i === 0;

    it.each(mutaciones)("%s → no se restaura (ningún pedido a Vigente), 500, el origen queda como está", async (_n, mutar) => {
      const viejo = await conAsiento();
      // Se aplica solo la mitad del anterior (Anulado y desvinculado) y, en ese momento, alguien lo altera.
      fake.failAfter((c, i) => {
        if (!swap(c, i)) return false;
        mutar(fila(viejo).fields);
        return true;
      }, 1);
      const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
      expect(aVigente(viejo)).toEqual([]);
      expect(vigentesDelOrigen()).toEqual([]);
      expect(fila(viejo).fields[A.fields.estado]).toBe("Anulado");
      expect(errorLogs().some((c) => String(c[0]).includes("el Origen o los links del asiento no coinciden"))).toBe(true);
    });

    it("el anterior conservó solo el link de su origen (Anulado a medias) y está sano → se restaura y el PATCH vacía los otros dos links", async () => {
      const viejo = await conAsiento();
      // El pedido de cambio no se aplica, pero el anterior quedó Anulado conservando el link a su origen.
      fake.failWhen((c, i) => {
        if (!swap(c, i)) return false;
        fila(viejo).fields[A.fields.estado] = "Anulado";
        return true;
      });
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503 });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
      const pedidos = aVigente(viejo);
      expect(pedidos).toHaveLength(1);
      expect((pedidos[0].payload as Payload).find((p) => p.id === viejo)!.fields).toEqual({
        [A.fields.estado]: "Vigente",
        [A.fields.venta]: [],
        [A.fields.compra]: [],
        [A.fields.tesoreria]: [tesoreriaId],
      });
    });

    it("una restauración normal y sana sigue funcionando (503) y escribe los tres links", async () => {
      const viejo = await conAsiento();
      fake.failAfter(swap, 1);
      expect(await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 503 });
      expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
      const f = (aVigente(viejo)[0].payload as Payload).find((p) => p.id === viejo)!.fields;
      expect(f).toEqual({ [A.fields.estado]: "Vigente", [A.fields.venta]: [], [A.fields.compra]: [], [A.fields.tesoreria]: [tesoreriaId] });
    });
  });

  describe("la vuelta atrás de borrarAsientoDeOrigen", () => {
    const detach = (c: { method: string; tableId: string }) => c.method === "update" && c.tableId === A.id;
    /** Dos Vigentes; el primer lote aplica solo el primero (desvinculado) y el reintento falla → hay que restaurarlo. */
    async function aMedias(mutar?: (f: Record<string, unknown>) => void) {
      await guardarAsiento(input(), ACTOR, sinEsperar);
      sembrarVigente("2026-07-16");
      fake.calls.length = 0;
      let desvinculado = "";
      fake.failAfter((c, i) => {
        if (!(detach(c) && i === 0)) return false;
        desvinculado = (c as unknown as { payload: Payload }).payload[0].id;
        if (mutar) mutar(fila(desvinculado).fields);
        return true;
      }, 1);
      fake.failWhen((c, i) => detach(c) && i === 1);
      const r = await borrarAsientoDeOrigen(ref(), sinEsperar);
      return { r, desvinculado };
    }

    it.each(mutaciones)("%s → no se restaura (ningún pedido a Vigente), 500, el origen queda como está", async (_n, mutar) => {
      const { r, desvinculado } = await aMedias(mutar);
      expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
      expect(aVigente(desvinculado)).toEqual([]);
      expect(fila(desvinculado).fields[A.fields.estado]).toBe("Anulado");
      expect(vigentesDelOrigen().map((a) => a.id)).not.toContain(desvinculado);
      expect(vigentesDelOrigen()).toHaveLength(1);
      expect(errorLogs().some((c) => String(c[0]).includes("el Origen o los links del asiento no coinciden"))).toBe(true);
    });

    it("el desvinculado (links vacíos, el estado de un cambio a medias) está sano → se restaura y el PATCH escribe los tres links (503)", async () => {
      const { r, desvinculado } = await aMedias();
      expect(r).toMatchObject({ ok: false, status: 503 });
      const pedidos = aVigente(desvinculado);
      expect(pedidos.length).toBeGreaterThanOrEqual(1);
      expect((pedidos[0].payload as Payload).find((p) => p.id === desvinculado)!.fields).toEqual({
        [A.fields.estado]: "Vigente",
        [A.fields.venta]: [],
        [A.fields.compra]: [],
        [A.fields.tesoreria]: [tesoreriaId],
      });
      expect(vigentesDelOrigen()).toHaveLength(1);
    });
  });
});
