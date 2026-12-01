/**
 * Escritura de asientos (CC-F6-02b) contra un Airtable falso con inyección de fallas en cada paso:
 * guardarAsiento, regenerarAsiento, borrarAsientoDeOrigen, la verificación posterior, la
 * compensación, verificarMesAbierto, la numeración leída y los guards de Maestros.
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

const { guardarAsiento, regenerarAsiento, borrarAsientoDeOrigen, leerAsientosNumerados, leerAsientosDeOrigen, ASIENTO_SERVER_MESSAGES, MIN_INTERVALO_LINEAS_MS } = await import(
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
    const r6 = await guardarAsiento(input(10_00, { lineas: [ars("6.4.1.01", 10_00, 0, 1, { unidadNegocio: "recUN000000000001", proyecto: "recPROY0000000001" }), ars(CUENTAS_SISTEMA.cajaB, 0, 10_00, 2)] }), ACTOR, sinEsperar);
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

  describe("fallas en cada paso: no queda nada y el origen sigue sin asiento", () => {
    const muchas = () => Array.from({ length: 12 }, (_, i) => ars(i < 11 ? "1.1.1.01" : "3.1.1.01", i < 11 ? 1_00 : 0, i < 11 ? 0 : 11_00, i + 1));
    const casos: [string, () => void, "revertido" | "noVerificado"][] = [
      ["al crear el asiento", () => fake.failWhen(isCreate(A.id)), "revertido"],
      ["en el medio de las líneas (2.º lote)", () => fake.failWhen((c, i) => isCreate(L.id)(c) && i === 1), "revertido"],
      ["al vincular el origen (pasar a Vigente)", () => fake.failWhen((c, i) => c.method === "update" && c.tableId === A.id && i === 0), "revertido"],
      ["en la verificación (lectura)", () => fake.failWhen((c) => c.method === "list" && c.tableId === A.id && huboUpdate()), "noVerificado"],
      ["en la verificación (faltan líneas)", () => fake.hide(L.id, () => huboUpdate()), "noVerificado"],
    ];
    it.each(casos)("%s → 503, todo deshecho", async (_n, inyectar, codigo) => {
      inyectar();
      const r = await guardarAsiento(input(0, { lineas: muchas() }), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: false, status: 503, codigo });
      expect(asientos()).toEqual([]);
      expect(lineas()).toEqual([]);
      expect(fake.rows(TABLES.tesoreria.id)[0].fields[TABLES.tesoreria.fields.asientos]).toBeUndefined();
    });

    it("si también falla la compensación → 500 incompleto y se loguean los IDs huérfanos", async () => {
      fake.failWhen((c) => c.method === "update" && c.tableId === A.id);
      fake.fail("delete", L.id);
      const r = await guardarAsiento(input(0, { lineas: muchas() }), ACTOR, sinEsperar);
      expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto", error: ASIENTO_SERVER_MESSAGES.incompleto });
      const log = errorLogs().find((c) => String(c[0]).includes("falló la compensación"));
      expect(log).toBeDefined();
      const ids = (log![1] as { ids: string[] }).ids;
      expect(ids).toEqual(expect.arrayContaining([asientos()[0]?.id ?? "", ...lineas().map((l) => l.id)].filter(Boolean)));
      // Lo que quedó está Anulado y sin vincular: el origen no tiene asiento Vigente.
      expect(vigentesDelOrigen()).toEqual([]);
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

  it("reemplaza el asiento: queda exactamente un Vigente (el nuevo) y el anterior se borra con sus líneas", async () => {
    const { viejo, lineasViejas } = await conAsiento();
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: true, data: { anterior: viejo, limpieza: "ok" } });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([(r as { data: { id: string } }).data.id]);
    expect(asientos().map((a) => a.id)).not.toContain(viejo);
    expect(lineas().map((l) => l.id)).not.toEqual(expect.arrayContaining(lineasViejas));
    expect(lineas().map((l) => l.fields[L.fields.debe] || l.fields[L.fields.haber])).toEqual([250, 250]);
    // El cambio de Vigente es UN pedido: el anterior a Anulado y el nuevo a Vigente juntos.
    const swap = fake.calls.find((c) => c.method === "update" && c.tableId === A.id)!;
    expect((swap.payload as unknown[]).length).toBe(2);
  });

  const casos: [string, () => void][] = [
    ["al crear el asiento nuevo", () => fake.failWhen(isCreate(A.id))],
    ["en las líneas nuevas", () => fake.failWhen(isCreate(L.id))],
    ["en el cambio de Vigente (un pedido)", () => fake.failWhen((c, i) => c.method === "update" && c.tableId === A.id && i === 0)],
    ["en la verificación (lectura que falla una vez)", () => fake.failWhen(unaVez((c) => c.method === "list" && c.tableId === A.id && huboUpdate()))],
    ["en la verificación (faltan líneas nuevas)", () => fake.hide(L.id, (r) => huboUpdate() && (r.fields[L.fields.debe] === 250 || r.fields[L.fields.haber] === 250))],
  ];
  it.each(casos)("falla %s → 503 y el anterior sigue siendo el único Vigente, con sus líneas", async (_n, inyectar) => {
    const { viejo, lineasViejas } = await conAsiento();
    inyectar();
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 503 });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
    expect(asientos().map((a) => a.id)).toEqual([viejo]);
    expect(lineas().map((l) => l.id)).toEqual(lineasViejas);
  });

  it("si falla la vuelta al anterior → 500, no se borra nada y queda exactamente un Vigente (el nuevo)", async () => {
    const { viejo } = await conAsiento();
    fake.failWhen((c) => c.method === "list" && c.tableId === A.id && huboUpdate());
    fake.failWhen((c, i) => c.method === "update" && c.tableId === A.id && i === 1); // la restauración
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    const log = errorLogs().find((c) => String(c[0]).includes("ASIENTO INCOMPLETO"));
    expect(log).toBeDefined();
    expect(log![1]).toMatchObject({ anterior: viejo, restaurado: false });
    expect(vigentesDelOrigen()).toHaveLength(1);
    expect(vigentesDelOrigen()[0].id).not.toBe(viejo);
    expect(asientos().map((a) => a.id)).toContain(viejo);
    expect(lineas()).toHaveLength(4);
  });

  it("la verificación y la relectura fallan siempre → 500 sin borrar nada; queda exactamente un Vigente (el anterior, restaurado)", async () => {
    const { viejo } = await conAsiento();
    fake.failWhen((c) => c.method === "list" && c.tableId === A.id && huboUpdate());
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
    expect(asientos()).toHaveLength(2);
  });

  it("vuelve al anterior pero no puede borrar el nuevo → 503; el nuevo queda Anulado y desvinculado (log)", async () => {
    const { viejo } = await conAsiento();
    fake.failWhen(unaVez((c) => c.method === "list" && c.tableId === A.id && huboUpdate())); // la verificación
    fake.fail("delete", A.id);
    const r = await regenerarAsiento(ref(), input(250_00), ACTOR, sinEsperar);
    expect(r).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
    expect(vigentesDelOrigen().map((a) => a.id)).toEqual([viejo]);
    expect(errorLogs().some((c) => String(c[0]).includes("quedó Anulado y desvinculado sin borrar"))).toBe(true);
    const nuevo = asientos().find((a) => a.id !== viejo)!;
    expect(nuevo.fields[A.fields.estado]).toBe("Anulado");
    expect(nuevo.fields[A.fields.tesoreria]).toBeUndefined();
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

  it("sin asiento Vigente → 404; con dos → 409; otro origen en el input → 400; validación → 400 sin escribir", async () => {
    expect(await regenerarAsiento(ref(), input(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 404, codigo: "sinAsiento" });
    await conAsiento();
    expect(await regenerarAsiento(ref(), input(1_00, { vinculos: { venta: [ventaId], compra: [], tesoreria: [] }, origen: { origen: "Venta" } }), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 400 });
    expect(await regenerarAsiento(ref(), input(1_00, { lineas: [ars("1.1.1.01", 1_00, 0, 1), ars("3.1.1.01", 0, 2_00, 2)] }), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 400, regla: 2 });
    expect(writes()).toEqual([]);
    const otro = fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.tesoreria]: [tesoreriaId], [A.fields.fecha]: "2026-07-01" });
    expect(await regenerarAsiento(ref(), input(), ACTOR, sinEsperar)).toMatchObject({ ok: false, status: 409, codigo: "inconsistente" });
    expect(otro).toBeTruthy();
  });
});

// ── borrarAsientoDeOrigen ────────────────────────────────────────────────────

describe("borrarAsientoDeOrigen", () => {
  it("borra el asiento y sus líneas; el origen queda sin asiento", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    const r = await borrarAsientoDeOrigen(ref(), sinEsperar);
    expect(r).toMatchObject({ ok: true });
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
    expect(await cuentaConLineasDeAsiento(cuentas["1.1.1.01"])).toBe(0);
    // Sin asientos: OK sin escribir.
    fake.calls.length = 0;
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toEqual({ ok: true, data: { ids: [] } });
    expect(writes()).toEqual([]);
  });

  it("falla al desvincular → 503 y el asiento sigue Vigente con sus líneas", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.calls.length = 0;
    fake.failWhen((c, i) => c.method === "update" && c.tableId === A.id && i === 0);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 503 });
    expect(vigentesDelOrigen()).toHaveLength(1);
    expect(lineas()).toHaveLength(2);
  });

  it("falla la verificación (lectura) → se restaura el vínculo y el Estado → 503", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.calls.length = 0;
    fake.failWhen((c) => c.method === "list" && c.tableId === TABLES.tesoreria.id && huboUpdate());
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 503, codigo: "noVerificado" });
    expect(vigentesDelOrigen()).toHaveLength(1);
  });

  it("fallan los borrados de las líneas (también el reintento) → 500 con los IDs; lo que queda está Anulado y desvinculado", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.fail("delete", L.id);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: false, status: 500, codigo: "incompleto" });
    expect(errorLogs().some((c) => String(c[0]).includes("quedaron registros"))).toBe(true);
    expect(vigentesDelOrigen()).toEqual([]);
    expect(asientos().every((a) => a.fields[A.fields.estado] === "Anulado")).toBe(true);
  });

  it("un borrado que falla una vez se reintenta y queda OK", async () => {
    await guardarAsiento(input(), ACTOR, sinEsperar);
    fake.failWhen((c, i) => c.method === "delete" && c.tableId === L.id && i === 0);
    expect(await borrarAsientoDeOrigen(ref(), sinEsperar)).toMatchObject({ ok: true });
    expect(asientos()).toEqual([]);
    expect(lineas()).toEqual([]);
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
