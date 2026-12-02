/**
 * Contabilidad › Mayores y Balance (CC-F6-03b) sobre un Airtable falso con datos sintéticos (QA).
 * Importes de las semillas en pesos; los resultados, en centavos enteros.
 *
 * Juego de datos (cierre 06-30): ejercicio 2026 (01/07/2025 a 30/06/2026) y ejercicio 2027.
 *   a1 15/07/2025 Caja 1.000 D / Capital 1.000 H
 *   a2 10/03/2026 Deudores 1.210 D (cliente) / Ingresos 1.210 H
 *   a3 30/06/2026 Gastos adm. 200 D / Caja 200 H
 *   a4 01/07/2026 Banco USD 1.050 D (USD 1 × 1.050) / Deudores 1.050 H (USD, cliente)
 *   a5 15/07/2026 Gastos adm. 50 D / Previsión (regularizadora) 50 H
 *   a6 01/08/2026 Costo 300 D (UN A, proyecto P) / Proveedores 300 H (proveedor)
 *   a7 05/08/2026 Gasto ND 80 D / Caja B 80 H (No documentado)
 *   a8 10/08/2026 Deudores 2.100 D (USD 2 × 1.050, cliente) / Ingresos 2.100 H (UN A)
 *   anulado 02/08/2026 Deudores 999 D / Ingresos 999 H (nunca cuenta)
 *
 * Balance del 01/07/2026 al 31/08/2026, calculado a mano:
 *   Activo: Caja 800 + Banco USD 1.050 + Deudores 2.260 − Previsión 50 = 4.060
 *   Pasivo: Proveedores 300 · PN: Capital 1.000 + resultados anteriores 1.010 + resultado del ejercicio 1.750 = 3.760
 *   Estado de resultados: Ingresos por servicios 2.100, Costo −300, Gastos de administración −50 → 1.750
 *   No documentado: Caja B −80 = resultado −80
 */
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { readFirstSheet } from "@/lib/xlsx/read";
import { createFakeAirtable } from "./fake-airtable";

const SECRET = "a".repeat(44);
const fake = createFakeAirtable();
const cookieJar = new Map<string, string>();

class RedirectSignal extends Error {
  constructor(readonly to: string) {
    super(`REDIRECT ${to}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new RedirectSignal(to);
  },
  unstable_rethrow: (err: unknown) => {
    if (err instanceof RedirectSignal) throw err;
  },
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
  usePathname: () => "/contabilidad/balance",
}));
vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => fake.client }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined) }),
}));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), connection: async () => {} }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SESSION_SECRET: SECRET, AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }) }));

const { SESSION_COOKIE } = await import("@/lib/auth/constants");
const { signSessionToken } = await import("@/lib/auth/token");
const { passwordFingerprint } = await import("@/lib/auth/password-hash");
const { clearUserCache } = await import("@/lib/auth/user-cache");
const saldos = await import("@/lib/contabilidad/saldos");
const mayores = await import("@/lib/contabilidad/mayores");
const { cargarBalance, cargarMayor } = await import("@/lib/contabilidad/server/saldos");
const { MayoresPage } = await import("@/components/contabilidad/server/mayores-page");
const { BalancePage } = await import("@/components/contabilidad/server/balance-page");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const ROUTES = import.meta.glob<Record<string, Handler>>("/app/api/admin/contabilidad/**/route.ts", { eager: true });
const R = (r: string) => `/app/api/admin/contabilidad/${r}/route.ts`;

const T = TABLES;
const A = T.asientos;
const L = T.lineasAsiento;
const P = T.planDeCuentas;
const U = T.usuarios.fields;
const C = (pesos: number) => Math.round(pesos * 100);
const NOW = new Date("2026-08-31T15:00:00Z");

let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash("clave-de-prueba", 4);
});

interface LineaSeed {
  cuenta: string;
  debe?: number;
  haber?: number;
  moneda?: "ARS" | "USD";
  original?: number;
  tc?: number;
  un?: string;
  proyecto?: string;
  cliente?: string;
  proveedor?: string;
  /** Sin «Importe en moneda original» (solo editando Airtable a mano: validarAsiento no lo deja grabar). */
  sinOriginal?: boolean;
}

let ids: Record<string, string>;
let seq = 0;
const creado = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++seq)).toISOString();

function asiento(fecha: string, lineas: LineaSeed[], extra: { clase?: string; estado?: string; concepto?: string; origen?: string } = {}): string {
  const id = fake.seed(A.id, {
    [A.fields.fecha]: fecha,
    [A.fields.concepto]: extra.concepto ?? `QA ${fecha}`,
    [A.fields.origen]: extra.origen ?? "Migración",
    [A.fields.clase]: extra.clase ?? "Normal",
    [A.fields.estado]: extra.estado ?? "Vigente",
  });
  fake.setCreatedTime(A.id, id, creado());
  lineas.forEach((l, i) =>
    fake.seed(L.id, {
      [L.fields.asiento]: [id],
      [L.fields.orden]: i + 1,
      [L.fields.cuenta]: [l.cuenta],
      [L.fields.debe]: l.debe ?? 0,
      [L.fields.haber]: l.haber ?? 0,
      [L.fields.monedaOriginal]: l.moneda ?? "ARS",
      ...(l.sinOriginal ? {} : { [L.fields.importeMonedaOriginal]: l.original ?? (l.debe || l.haber || 0) }),
      [L.fields.tc]: l.tc ?? 1,
      ...(l.un ? { [L.fields.unidadNegocio]: [l.un] } : {}),
      ...(l.proyecto ? { [L.fields.proyecto]: [l.proyecto] } : {}),
      ...(l.cliente ? { [L.fields.cliente]: [l.cliente] } : {}),
      ...(l.proveedor ? { [L.fields.proveedor]: [l.proveedor] } : {}),
    }),
  );
  return id;
}

beforeEach(() => {
  fake.reset();
  cookieJar.clear();
  clearUserCache();
  seq = 0;
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake.linkInverse(L.id, L.fields.asiento, A.id, A.fields.lineas);
  fake.linkInverse(L.id, L.fields.cuenta, P.id, P.fields.lineasDeAsiento);
  fake.linkInverse(L.id, L.fields.unidadNegocio, T.unidadesNegocio.id, T.unidadesNegocio.fields.lineasDeAsiento);
  fake.linkInverse(L.id, L.fields.proyecto, T.proyectos.id, T.proyectos.fields.lineasDeAsiento);
  fake.linkInverse(L.id, L.fields.cliente, T.clientes.id, T.clientes.fields.lineasDeAsiento);
  fake.linkInverse(L.id, L.fields.proveedor, T.proveedores.id, T.proveedores.fields.lineasDeAsiento);

  const user = (nombre: string, rol: string) =>
    fake.seed(T.usuarios.id, {
      [U.nombre]: nombre,
      [U.email]: `${nombre.toLowerCase().replace(/ /g, ".")}@kairos.test`,
      [U.rol]: rol,
      [U.estado]: "Activo",
      [U.debeCambiarPassword]: false,
      [U.passwordHash]: hash,
    });
  fake.seed(T.parametros.id, { [T.parametros.fields.concepto]: "Fecha de cierre del ejercicio", [T.parametros.fields.valor]: "06-30" });
  const cuenta = (codigo: string, nombre: string, o: { imputable?: boolean; moneda?: string; regularizadora?: boolean; rubroEr?: string } = {}) =>
    fake.seed(P.id, {
      [P.fields.codigo]: codigo,
      [P.fields.nombre]: nombre,
      [P.fields.imputable]: o.imputable ?? true,
      [P.fields.estado]: "Activa",
      [P.fields.moneda]: o.moneda ?? "ARS",
      [P.fields.regularizadora]: o.regularizadora ?? false,
      ...(o.rubroEr ? { [P.fields.rubroEr]: o.rubroEr } : {}),
    });
  const titulo = { imputable: false };
  ids = {
    admin: user("Ana Admin", "Admin"),
    eva: user("Eva Empleada", "Empleado"),
    cli: user("Carla Cliente", "Cliente"),
    t1: cuenta("1", "ACTIVO", titulo),
    t11: cuenta("1.1", "Activo corriente", titulo),
    t111: cuenta("1.1.1", "Caja y bancos", titulo),
    caja: cuenta("1.1.1.01", "QA Caja"),
    bancoUsd: cuenta("1.1.1.02", "QA Banco USD", { moneda: "USD" }),
    t112: cuenta("1.1.2", "Créditos", titulo),
    deudores: cuenta("1.1.2.01", "QA Deudores", { moneda: "Ambas" }),
    prevision: cuenta("1.1.2.02", "QA Previsión incobrables", { regularizadora: true }),
    hoja: cuenta("1.3", "QA Título sin cuentas", titulo),
    t2: cuenta("2", "PASIVO", titulo),
    t21: cuenta("2.1", "Pasivo corriente", titulo),
    proveedores: cuenta("2.1.1.01", "QA Proveedores", { moneda: "Ambas" }),
    t3: cuenta("3", "PATRIMONIO NETO", titulo),
    t31: cuenta("3.1", "Aportes", titulo),
    capital: cuenta("3.1.1.01", "QA Capital"),
    t4: cuenta("4", "INGRESOS", titulo),
    t41: cuenta("4.1", "Ingresos por servicios", titulo),
    ingresos: cuenta("4.1.1.01", "QA Honorarios", { rubroEr: "Ingresos por servicios" }),
    t5: cuenta("5", "EGRESOS", titulo),
    t51: cuenta("5.1", "Costo", titulo),
    costo: cuenta("5.1.1.01", "QA Costo de servicios", { rubroEr: "Costo de servicios" }),
    t52: cuenta("5.2", "Administración", titulo),
    gastos: cuenta("5.2.1.01", "QA Gastos de administración", { rubroEr: "Gastos de administración" }),
    t6: cuenta("6", "NO DOCUMENTADO", titulo),
    t61: cuenta("6.1", "Activos ND", titulo),
    cajaB: cuenta("6.1.1.01", "QA Caja B"),
    t64: cuenta("6.4", "Egresos ND", titulo),
    gastoNd: cuenta("6.4.1.01", "QA Gasto ND", { rubroEr: "Otros ingresos y egresos" }),
    unA: fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "QA UN A" }),
    proyP: fake.seed(T.proyectos.id, { [T.proyectos.fields.codigo]: "QA-P", [T.proyectos.fields.nombreCorto]: "Web" }),
    cliente: fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente SA" }),
    proveedor: fake.seed(T.proveedores.id, { [T.proveedores.fields.nombre]: "QA Proveedor SRL" }),
  };
});

function base() {
  return {
    a1: asiento("2025-07-15", [{ cuenta: ids.caja, debe: 1000 }, { cuenta: ids.capital, haber: 1000 }]),
    a2: asiento("2026-03-10", [{ cuenta: ids.deudores, debe: 1210, cliente: ids.cliente }, { cuenta: ids.ingresos, haber: 1210 }], { origen: "Venta" }),
    a3: asiento("2026-06-30", [{ cuenta: ids.gastos, debe: 200 }, { cuenta: ids.caja, haber: 200 }]),
    a4: asiento("2026-07-01", [
      { cuenta: ids.bancoUsd, debe: 1050, moneda: "USD", original: 1, tc: 1050 },
      { cuenta: ids.deudores, haber: 1050, moneda: "USD", original: 1, tc: 1050, cliente: ids.cliente },
    ], { origen: "Tesorería" }),
    a5: asiento("2026-07-15", [{ cuenta: ids.gastos, debe: 50 }, { cuenta: ids.prevision, haber: 50 }]),
    a6: asiento("2026-08-01", [{ cuenta: ids.costo, debe: 300, un: ids.unA, proyecto: ids.proyP }, { cuenta: ids.proveedores, haber: 300, proveedor: ids.proveedor }], { origen: "Compra" }),
    a7: asiento("2026-08-05", [{ cuenta: ids.gastoNd, debe: 80 }, { cuenta: ids.cajaB, haber: 80 }], { clase: "No documentado", origen: "Tesorería" }),
    a8: asiento("2026-08-10", [
      { cuenta: ids.deudores, debe: 2100, moneda: "USD", original: 2, tc: 1050, cliente: ids.cliente },
      { cuenta: ids.ingresos, haber: 2100, moneda: "USD", original: 2, tc: 1050, un: ids.unA },
    ], { origen: "Venta" }),
    anulado: asiento("2026-08-02", [{ cuenta: ids.deudores, debe: 999 }, { cuenta: ids.ingresos, haber: 999 }], { estado: "Anulado" }),
  };
}

const writes = () => fake.calls.filter((c) => c.method !== "list");
type Fila = import("@/lib/contabilidad/saldos").FilaReporte;
type Tabla = import("@/lib/contabilidad/saldos").TablaReporte;
/** Valor de una columna en la fila de una cuenta (por código) o con ese texto en la primera celda. */
function celda(t: Tabla, quien: string, col: string) {
  const i = t.columnas.findIndex((c) => c.key === col);
  const f = t.filas.find((x) => x.codigo === quien) ?? t.filas.find((x) => x.celdas[0] === quien);
  if (!f) throw new Error(`sin fila ${quien}`);
  return f.celdas[i];
}
const totales = (t: Tabla) => t.filas.filter((f) => f.tipo === "total");

async function balance(over: Record<string, string> = {}) {
  const res = await cargarBalance(saldos.queryBalance((k) => ({ desde: "2026-07-01", hasta: "2026-08-31", ...over })[k as "desde"] ?? null), NOW);
  if (!res.ok) throw new Error(res.error);
  return res.data;
}
async function mayor(cuenta: string, over: Record<string, string> = {}, alcance: "pagina" | "todo" = "pagina") {
  const res = await cargarMayor(mayores.queryMayor((k) => ({ cuenta, desde: "2026-07-01", hasta: "2026-08-31", ...over })[k as "desde"] ?? null), alcance, NOW);
  if (!res.ok) throw new Error(res.error);
  return res.data;
}
const col = (cols: readonly { key: string }[], key: string) => cols.findIndex((c) => c.key === key);

// ── Reglas puras ────────────────────────────────────────────────────────────

describe("Saldos · naturaleza, rubro 6 y jerarquía", () => {
  it("naturaleza por rubro: 1 y 5 deudoras; 2, 3 y 4 acreedoras; el 6 sigue a su subgrupo", () => {
    const n = saldos.naturalezaDe;
    expect(["1.1.1.01", "5.2.1.01", "6.1.1.01", "6.4.1.01"].map(n)).toEqual(["deudora", "deudora", "deudora", "deudora"]);
    expect(["2.1.1.01", "3.1.1.01", "4.1.1.01", "6.2.1.01", "6.3.1.01"].map(n)).toEqual(["acreedora", "acreedora", "acreedora", "acreedora", "acreedora"]);
    expect(["1.1", "2", "3.3.1.02", "4.2.1.02", "5.4.1.03"].map(saldos.esDeResultado)).toEqual([false, false, false, true, true]);
    expect(["6.1.1.01", "6.2.1.01", "6.3.1.01", "6.4.1.01"].map(saldos.esDeResultado)).toEqual([false, false, true, true]);
    expect(saldos.grupoDe("6")).toBeNull();
    expect(saldos.saldoNatural(C(100), C(30), "deudora")).toBe(C(70));
    expect(saldos.saldoNatural(C(100), C(30), "acreedora")).toBe(C(-70));
  });

  it("cuentas sin madre en el plan: se informan (nivel > 1 sin ningún prefijo existente); los saltos de nivel no", () => {
    const c = (codigo: string) => ({ codigo });
    expect(saldos.cuentasSinMadre([c("1"), c("1.1"), c("1.1.1.01"), c("3.1.1.01"), c("2.1"), c("2.1.1.01"), c("7")])).toEqual(["2.1", "3.1.1.01"]);
  });

  it("un título suma a sus hijas por código; la regularizadora resta dentro del Activo", () => {
    const cuentas = [
      { id: "r1", codigo: "1", nombre: "ACTIVO", imputable: false, moneda: null, regularizadora: false, rubroEr: null },
      { id: "r2", codigo: "1.1.2.01", nombre: "Deudores", imputable: true, moneda: "ARS", regularizadora: false, rubroEr: null },
      { id: "r3", codigo: "1.1.2.02", nombre: "Previsión", imputable: true, moneda: "ARS", regularizadora: true, rubroEr: null },
    ];
    const ac = saldos.acumularSaldos(cuentas, [
      { cuenta: "r2", fecha: "2026-07-01", debe: C(1000), haber: 0, moneda: "ARS", original: C(1000) },
      { cuenta: "r3", fecha: "2026-07-02", debe: 0, haber: C(100), moneda: "ARS", original: C(100) },
    ], { desde: "2026-07-01", hasta: "2026-07-31" }, { mes: 6, dia: 30 });
    const arbol = saldos.arbolSaldos(cuentas, ac.porCuenta, () => true);
    expect(arbol.map((n) => [n.cuenta.codigo, n.profundidad, saldos.saldoFinal(n.sumas)])).toEqual([
      ["1", 0, C(900)],
      ["1.1.2.01", 1, C(1000)],
      ["1.1.2.02", 1, C(-100)],
    ]);
  });
});

// ── Balance ─────────────────────────────────────────────────────────────────

describe("Balance · sumas y saldos, situación patrimonial y estado de resultados (a mano)", () => {
  it("sumas y saldos: saldo anterior (patrimoniales desde el primer asiento; resultados desde el inicio del ejercicio), Debe/Haber del período y saldo final", async () => {
    base();
    const d = await balance();
    const t = d.sumasYSaldos;
    expect([celda(t, "1.1.1.01", "saldoAnterior"), celda(t, "1.1.1.01", "debe"), celda(t, "1.1.1.01", "saldoDeudor")]).toEqual([C(800), 0, C(800)]);
    expect([celda(t, "1.1.2.01", "saldoAnterior"), celda(t, "1.1.2.01", "debe"), celda(t, "1.1.2.01", "haber"), celda(t, "1.1.2.01", "saldoDeudor")]).toEqual([C(1210), C(2100), C(1050), C(2260)]);
    // Ingresos: lo del ejercicio 2026 (1.210) no es saldo anterior del 2027.
    expect([celda(t, "4.1.1.01", "saldoAnterior"), celda(t, "4.1.1.01", "haber"), celda(t, "4.1.1.01", "saldoAcreedor")]).toEqual([0, C(2100), C(2100)]);
    // Regularizadora: saldo acreedor.
    expect([celda(t, "1.1.2.02", "saldoDeudor"), celda(t, "1.1.2.02", "saldoAcreedor")]).toEqual([null, C(50)]);
    // Título 1.1.2 = Deudores − Previsión; título 1 = todo el Activo.
    expect(celda(t, "1.1.2", "saldoDeudor")).toBe(C(2210));
    expect(celda(t, "1", "saldoDeudor")).toBe(C(4060));
    // Resultados del ejercicio 2026 sin asiento de cierre: fila calculada (ganancia 1.010).
    expect([celda(t, saldos.SALDOS_MESSAGES.resultadosAnteriores, "saldoAnterior"), celda(t, saldos.SALDOS_MESSAGES.resultadosAnteriores, "saldoAcreedor")]).toEqual([C(-1010), C(1010)]);
    const [total] = totales(t);
    expect(total.celdas).toEqual(["Total", 0, C(3500), C(3500), C(4460), C(4460), null]);
    expect(d.controles.map((c) => [c.clave, c.ok, c.diferencia])).toEqual([
      ["debeHaber", true, 0],
      ["saldos", true, 0],
      ["patrimonio", true, 0],
    ]);
    // Solo cuentas con movimiento y sus madres; rubro 6 afuera por defecto; el anulado no cuenta.
    expect(t.filas.some((f) => f.codigo?.startsWith("6"))).toBe(false);
    expect(t.filas.some((f) => f.codigo === "1.3")).toBe(false);
    expect(writes()).toEqual([]);
  });

  it("situación patrimonial al 31/08: Activo = Pasivo + PN, con resultados anteriores y del ejercicio dentro del PN; USD de la cuenta USD", async () => {
    base();
    const t = (await balance()).situacion;
    expect(celda(t, "Total activo", "importe")).toBe(C(4060));
    expect(celda(t, "Total pasivo", "importe")).toBe(C(300));
    expect(celda(t, saldos.SALDOS_MESSAGES.resultadosAnteriores, "importe")).toBe(C(1010));
    expect(celda(t, saldos.SALDOS_MESSAGES.resultadoEjercicio, "importe")).toBe(C(1750));
    expect(celda(t, "Total patrimonio neto", "importe")).toBe(C(3760));
    expect(celda(t, "Total pasivo + patrimonio neto", "importe")).toBe(C(4060));
    expect(celda(t, "1.1.2.02", "importe")).toBe(C(-50));
    expect([celda(t, "1.1.1.02", "importe"), celda(t, "1.1.1.02", "saldoUsd")]).toEqual([C(1050), C(1)]);
    expect(celda(t, "1.1.1.01", "saldoUsd")).toBeNull();
  });

  it("estado de resultados del período, agrupado por Rubro Estado de Resultados (egresos negativos)", async () => {
    base();
    const t = (await balance()).resultados;
    expect(t.filas.map((f) => [f.tipo, f.celdas[0], f.celdas[1]])).toEqual([
      ["subtotal", "Ingresos por servicios", null],
      ["cuenta", "4.1.1.01 QA Honorarios", C(2100)],
      ["subtotal", "Total ingresos por servicios", C(2100)],
      ["subtotal", "Costo de servicios", null],
      ["cuenta", "5.1.1.01 QA Costo de servicios", C(-300)],
      ["subtotal", "Total costo de servicios", C(-300)],
      ["subtotal", "Gastos de administración", null],
      ["cuenta", "5.2.1.01 QA Gastos de administración", C(-50)],
      ["subtotal", "Total gastos de administración", C(-50)],
      ["total", "Resultado del período", C(1750)],
    ]);
    // Un período que empieza más tarde solo toma lo suyo: agosto = 2.100 − 300.
    const agosto = (await balance({ desde: "2026-08-01" })).resultados;
    expect(totales(agosto).at(-1)!.celdas[1]).toBe(C(1800));
  });

  it("acumulación a través del cierre: al 30/06/2026 el resultado del ejercicio 2026 es 1.010 y no hay anteriores", async () => {
    base();
    const d = await balance({ desde: "2025-07-01", hasta: "2026-06-30" });
    expect(celda(d.situacion, saldos.SALDOS_MESSAGES.resultadoEjercicio, "importe")).toBe(C(1010));
    expect(d.situacion.filas.some((f) => f.celdas[0] === saldos.SALDOS_MESSAGES.resultadosAnteriores)).toBe(false);
    expect(celda(d.situacion, "Total activo", "importe")).toBe(C(2010));
    expect(d.controles.every((c) => c.ok)).toBe(true);
    // Al 01/07/2026 los resultados vuelven a 0 y lo del 2026 pasa a «ejercicios anteriores».
    const d2 = await balance({ desde: "2026-07-01", hasta: "2026-07-01" });
    expect(celda(d2.situacion, saldos.SALDOS_MESSAGES.resultadoEjercicio, "importe")).toBe(0);
    expect(celda(d2.situacion, saldos.SALDOS_MESSAGES.resultadosAnteriores, "importe")).toBe(C(1010));
  });

  it("el período tiene que estar en un ejercicio; sin fechas = del inicio del ejercicio actual a hoy", async () => {
    base();
    const res = await cargarBalance(saldos.queryBalance((k) => ({ desde: "2026-06-01", hasta: "2026-07-31" })[k as "desde"] ?? null), NOW);
    expect(res).toMatchObject({ ok: false, status: 400 });
    expect(!res.ok && res.error).toContain("01/07/2026");
    const def = await cargarBalance(saldos.queryBalance(() => null), NOW);
    expect(def.ok && [def.data.range, def.data.ejercicioActual, def.data.vista, def.data.clase]).toEqual([{ desde: "2026-07-01", hasta: "2026-08-31" }, { desde: "2026-07-01", hasta: "2026-08-31" }, "sumas-y-saldos", "normal"]);
    expect(await cargarBalance(saldos.queryBalance((k) => (k === "vista" ? "nada" : null)), NOW)).toMatchObject({ ok: false, status: 400 });
  });

  it("rubro 6: afuera por defecto; con «Todas» va en su propia sección con su resultado y sus controles; «No documentado» solo esa", async () => {
    base();
    const normal = await balance();
    expect(normal.secciones).toEqual(["normal"]);
    const todas = await balance({ clase: "todas" });
    expect(todas.secciones).toEqual(["normal", "noDocumentado"]);
    // Los libros formales no cambian.
    expect(celda(todas.situacion, "Total activo", "importe")).toBe(C(4060));
    const er = todas.resultados.filas.map((f) => [f.tipo, f.celdas[0], f.celdas[1]]);
    expect(er).toContainEqual(["total", "Resultado del período", C(1750)]);
    expect(er).toContainEqual(["total", "Resultado del período (no documentado)", C(-80)]);
    expect(todas.controles.map((c) => `${c.seccion}:${c.clave}:${c.ok}`)).toEqual([
      "normal:debeHaber:true",
      "normal:saldos:true",
      "noDocumentado:debeHaber:true",
      "noDocumentado:saldos:true",
      "normal:patrimonio:true",
      "noDocumentado:patrimonio:true",
    ]);
    const nd = await balance({ clase: "no-documentado" });
    expect(nd.secciones).toEqual(["noDocumentado"]);
    expect(celda(nd.situacion, "Total activo", "importe")).toBe(C(-80));
    expect(celda(nd.situacion, saldos.SALDOS_MESSAGES.resultadoEjercicio, "importe")).toBe(C(-80));
    expect(nd.sumasYSaldos.filas.every((f) => !f.codigo || f.codigo.startsWith("6"))).toBe(true);
  });

  it("controles que fallan: se calculan y muestran con la diferencia en ARS (no bloquean); líneas inválidas avisan", async () => {
    base();
    // Un Vigente desbalanceado (Debe 100, Haber 90): Debe ≠ Haber y saldos ≠.
    asiento("2026-08-20", [{ cuenta: ids.caja, debe: 100 }, { cuenta: ids.capital, haber: 90 }]);
    // Una línea con Debe y Haber en 0 (no cumple lineaActivaValida): no se suma y avisa.
    asiento("2026-08-21", [{ cuenta: ids.caja, debe: 0, haber: 0 }, { cuenta: ids.caja, debe: 5 }, { cuenta: ids.capital, haber: 5 }]);
    const d = await balance();
    const fallan = d.controles.filter((c) => !c.ok);
    expect(fallan.map((c) => [c.clave, c.diferencia])).toEqual([
      ["debeHaber", C(10)],
      ["saldos", C(10)],
      ["patrimonio", C(10)],
    ]);
    expect(saldos.textoDiferencia(fallan[0])).toBe("Total Debe = total Haber: no cierra. Diferencia $ 10,00.");
    expect(d.avisos).toContain(saldos.BALANCE_MESSAGES.lineasInvalidas(1));
    // La vista se arma igual.
    expect(celda(d.situacion, "Total activo", "importe")).toBe(C(4060 + 100 + 5));
  });

  it("cuentas sin madre: aviso visible y la cuenta aparece en la raíz", async () => {
    base();
    // Un código inválido se ignora; sin «2» ni «2.1», Proveedores queda sin madre.
    fake.seed(P.id, { [P.fields.codigo]: "7.1", [P.fields.nombre]: "inválida" });
    fake.rows(P.id).splice(fake.rows(P.id).findIndex((r) => r.id === ids.t2), 1);
    fake.rows(P.id).splice(fake.rows(P.id).findIndex((r) => r.id === ids.t21), 1);
    const d = await balance();
    expect(d.avisos).toContain(saldos.BALANCE_MESSAGES.sinMadre(["2.1.1.01"]));
    expect(d.sumasYSaldos.filas.find((f) => f.codigo === "2.1.1.01")).toMatchObject({ profundidad: 0, padre: null });
    expect(d.controles.every((c) => c.ok)).toBe(true);
  });
});

// ── Mayores ─────────────────────────────────────────────────────────────────

describe("Mayores · saldo anterior, saldo acumulado y totales", () => {
  it("patrimonial: saldo anterior con toda la historia, saldo acumulado por movimiento y pie con totales y saldo final", async () => {
    const a = base();
    const d = await mayor(ids.deudores);
    const s = col(d.columnas, "saldo");
    expect(d.primera!.celdas[col(d.columnas, "concepto")]).toBe(mayores.MAYORES_MESSAGES.saldoAnterior);
    expect(d.primera!.celdas[s]).toBe(C(1210));
    expect(d.movimientos.map((f) => [f.asientoId, f.celdas[col(d.columnas, "debe")], f.celdas[col(d.columnas, "haber")], f.celdas[s]])).toEqual([
      [a.a4, 0, C(1050), C(160)],
      [a.a8, C(2100), 0, C(2260)],
    ]);
    expect(d.movimientos.map((f) => f.celdas[col(d.columnas, "numero")])).toEqual(["2027/1", "2027/5"]);
    expect([d.total!.celdas[col(d.columnas, "debe")], d.total!.celdas[col(d.columnas, "haber")], d.total!.celdas[s]]).toEqual([C(2100), C(1050), C(2260)]);
    expect(d.cuenta).toMatchObject({ codigo: "1.1.2.01", titulo: false, usd: false, naturaleza: "deudora" });
    expect(col(d.columnas, "saldoUsd")).toBe(-1);
    expect(writes()).toEqual([]);
  });

  it("de resultado: el saldo anterior arranca en el inicio del ejercicio; un período que cruza el cierre → 400", async () => {
    base();
    const julioAgosto = await mayor(ids.ingresos);
    expect(julioAgosto.primera!.celdas[col(julioAgosto.columnas, "saldo")]).toBe(0);
    expect(julioAgosto.total!.celdas[col(julioAgosto.columnas, "saldo")]).toBe(C(2100));
    const agosto = await mayor(ids.gastos, { desde: "2026-08-01" });
    // Gastos: 50 en julio (mismo ejercicio) es saldo anterior; los 200 de junio (ejercicio 2026) no.
    expect(agosto.primera!.celdas[col(agosto.columnas, "saldo")]).toBe(C(50));
    const res = await cargarMayor(mayores.queryMayor((k) => ({ cuenta: ids.ingresos, desde: "2026-06-01", hasta: "2026-07-31" })[k as "desde"] ?? null), "pagina", NOW);
    expect(res).toMatchObject({ ok: false, status: 400 });
    expect(!res.ok && res.error).toContain("01/07/2026");
    // Una patrimonial sí puede cruzar el cierre.
    expect((await mayor(ids.caja, { desde: "2026-06-01" })).primera!.celdas[col(julioAgosto.columnas, "saldo")]).toBe(C(1000));
  });

  it("cuenta USD: columna de saldo USD acumulado con el importe original y la misma regla de signo", async () => {
    base();
    const d = await mayor(ids.bancoUsd);
    const u = col(d.columnas, "saldoUsd");
    expect(u).toBeGreaterThan(-1);
    expect([d.primera!.celdas[u], d.movimientos[0].celdas[u], d.total!.celdas[u]]).toEqual([0, C(1), C(1)]);
    expect(d.movimientos[0].celdas[col(d.columnas, "tc")]).toBe(1050);
    expect(d.movimientos[0].celdas[col(d.columnas, "moneda")]).toBe("USD");
  });

  it("título: Mayor agregado de sus cuentas (columna Cuenta); el saldo final coincide con el Balance", async () => {
    base();
    const d = await mayor(ids.t11);
    const s = col(d.columnas, "saldo");
    expect(d.cuenta).toMatchObject({ codigo: "1.1", titulo: true });
    expect(d.primera!.celdas[s]).toBe(C(2010));
    expect(d.movimientos.map((f) => [String(f.celdas[col(d.columnas, "cuenta")]).split(" ")[0], f.celdas[s]])).toEqual([
      ["1.1.1.02", C(3060)],
      ["1.1.2.01", C(2010)],
      ["1.1.2.02", C(1960)],
      ["1.1.2.01", C(4060)],
    ]);
    expect(d.total!.celdas[s]).toBe(C(4060));
  });

  it("filtros de línea (la misma línea): UN, Proyecto, Cliente y Proveedor; Clase como en el Diario", async () => {
    const a = base();
    expect((await mayor(ids.costo, { un: ids.unA, proyecto: ids.proyP })).movimientos.map((f) => f.asientoId)).toEqual([a.a6]);
    expect((await mayor(ids.proveedores, { proveedor: ids.proveedor })).movimientos.map((f) => f.asientoId)).toEqual([a.a6]);
    // Proveedor y UN están en líneas distintas del asiento: ninguna línea de Proveedores cumple las dos.
    expect((await mayor(ids.proveedores, { proveedor: ids.proveedor, un: ids.unA })).movimientos).toEqual([]);
    const cli = await mayor(ids.deudores, { cliente: ids.cliente });
    expect([cli.primera!.celdas[col(cli.columnas, "saldo")], cli.movimientos.length]).toEqual([C(1210), 2]);
    expect((await mayor(ids.ingresos, { un: ids.unA })).movimientos.map((f) => f.asientoId)).toEqual([a.a8]);
    // Rubro 6: con Clase Normal no hay movimientos (y avisa); con «No documentado» sí.
    const normal = await mayor(ids.cajaB);
    expect([normal.movimientos.length, normal.avisos]).toEqual([0, [mayores.MAYORES_MESSAGES.rubro6Normal]]);
    const nd = await mayor(ids.cajaB, { clase: "no-documentado" });
    expect(nd.movimientos.map((f) => f.asientoId)).toEqual([a.a7]);
    expect(nd.total!.celdas[col(nd.columnas, "saldo")]).toBe(C(-80));
  });

  it("validación: cuenta inexistente, hoja no imputable y filtros inválidos → 400; sin cuenta → solo filtros", async () => {
    base();
    const pedir = (cuenta: string | null, over: Record<string, string> = {}) => cargarMayor(mayores.queryMayor((k) => ({ ...(cuenta ? { cuenta } : {}), desde: "2026-07-01", hasta: "2026-08-31", ...over })[k as "desde"] ?? null), "pagina", NOW);
    expect(await pedir("recNOEXISTE000000")).toEqual({ ok: false, status: 400, error: mayores.MAYORES_MESSAGES.cuentaNoExiste });
    expect(await pedir(ids.hoja)).toEqual({ ok: false, status: 400, error: mayores.MAYORES_MESSAGES.noImputable });
    expect(await pedir("nada")).toMatchObject({ ok: false, status: 400 });
    expect(await pedir(ids.caja, { clase: "x" })).toMatchObject({ ok: false, status: 400 });
    const sin = await pedir(null);
    expect(sin.ok && [sin.data.cuenta, sin.data.movimientos.length, sin.data.opciones.cuentas.length > 0]).toEqual([null, 0, true]);
    // Las opciones: imputables y títulos con cuentas debajo (no la hoja no imputable).
    expect(sin.ok && sin.data.opciones.cuentas.map((o) => o.value)).not.toContain(ids.hoja);
    expect(sin.ok && sin.data.opciones.cuentas.find((o) => o.value === ids.t11)?.label).toBe("1.1 Activo corriente (título)");
    // El Excel sin cuenta → 400.
    expect(await cargarMayor(mayores.queryMayor(() => null), "todo", NOW)).toEqual({ ok: false, status: 400, error: mayores.MAYORES_MESSAGES.sinCuenta });
  });

  it("páginas de 50 con el saldo que viene de la página anterior; solo lee las líneas que suman", async () => {
    base();
    for (let i = 0; i < 55; i++) asiento("2026-08-15", [{ cuenta: ids.caja, debe: 1 }, { cuenta: ids.capital, haber: 1 }]);
    const p1 = await mayor(ids.caja);
    const p2 = await mayor(ids.caja, { pagina: "2" });
    const s = col(p1.columnas, "saldo");
    expect([p1.movimientos.length, p2.movimientos.length, p1.paginas, p1.cantidad]).toEqual([50, 5, 2, 55]);
    expect(p1.primera!.celdas[s]).toBe(C(800));
    expect(p2.primera!.celdas[col(p2.columnas, "concepto")]).toBe(mayores.MAYORES_MESSAGES.transporte);
    expect(p2.primera!.celdas[s]).toBe(C(850));
    expect(p2.movimientos.at(-1)!.celdas[s]).toBe(C(855));
    expect(p1.total).toEqual(p2.total);
    // Página inexistente → la última.
    expect((await mayor(ids.caja, { pagina: "9" })).pagina).toBe(2);
    // Lee solo líneas de Caja (no la tabla entera de líneas sin filtro).
    fake.calls.length = 0;
    await mayor(ids.caja);
    const lecturasLineas = fake.calls.filter((c) => c.tableId === L.id);
    expect(lecturasLineas.length).toBe(Math.ceil(58 / 50));
    expect(lecturasLineas.every((c) => /RECORD_ID/.test(String((c as { options?: { filterByFormula?: string } }).options?.filterByFormula ?? "RECORD_ID")))).toBe(true);
  });

  it("tope del Excel: más de 5.000 movimientos → 400 antes de leer líneas", async () => {
    base();
    const linea = fake.rows(P.id).find((r) => r.id === ids.caja)!;
    // Se cargan directo (sin el inverso del fake, que es cuadrático): el conteo sale de los inversos.
    const lineaIds: string[] = [];
    for (let i = 0; i <= mayores.MAX_MOVIMIENTOS_EXCEL; i++) lineaIds.push(`recLQ${String(i).padStart(12, "0")}`);
    fake.rows(A.id).push({ id: "recAQ000000000001", createdTime: "2026-08-01T00:00:00.000Z", fields: { [A.fields.fecha]: "2026-08-02", [A.fields.concepto]: "QA tope", [A.fields.origen]: "Migración", [A.fields.clase]: "Normal", [A.fields.estado]: "Vigente", [A.fields.lineas]: lineaIds } });
    linea.fields[P.fields.lineasDeAsiento] = [...((linea.fields[P.fields.lineasDeAsiento] as string[]) ?? []), ...lineaIds];
    fake.calls.length = 0;
    const res = await cargarMayor(mayores.queryMayor((k) => ({ cuenta: ids.caja, desde: "2026-07-01", hasta: "2026-08-31" })[k as "desde"] ?? null), "todo", NOW);
    expect(res).toEqual({ ok: false, status: 400, error: mayores.MAYORES_MESSAGES.demasiados });
    expect(fake.calls.some((c) => c.tableId === L.id)).toBe(false);
  });
});

// ── Excel = pantalla ────────────────────────────────────────────────────────

async function loginAs(userId: string) {
  cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
}
async function call(file: string, path: string) {
  const cookie = cookieJar.get(SESSION_COOKIE);
  const req = new NextRequest(`http://localhost${path}`, { method: "GET", headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
  return ROUTES[file].GET(req, { params: Promise.resolve({}) });
}
/** Las celdas como las escribe el Excel (dinero en pesos; texto con la sangría de la jerarquía en la 1.ª columna). */
const comoExcel = (cols: readonly { tipo: string }[], filas: readonly Fila[]) =>
  filas.map((f) => f.celdas.map((v, i) => (v === null || v === "" ? null : typeof v === "number" && cols[i].tipo === "money" ? v / 100 : i === 0 && typeof v === "string" && f.profundidad > 0 ? `${"  ".repeat(f.profundidad)}${v}` : v)));
const cuerpoExcel = async (res: Response, ncols: number, desde: number) => readFirstSheet(new Uint8Array(await res.arrayBuffer())).slice(desde).map((r) => Array.from({ length: ncols }, (_, i) => r[i] ?? null));
/** El pie del Excel como filas (columna A): una fila vacía, el título del bloque y sus líneas. */
const pieComoExcel = (ncols: number, bloques: readonly { titulo: string; lineas: readonly string[] }[]) =>
  bloques.flatMap((b) => [[], [b.titulo], ...b.lineas.map((l) => [l])]).map((r) => Array.from({ length: ncols }, (_, i) => r[i] ?? null));

describe("Excel = pantalla", () => {
  it.each([
    { cuenta: "deudores" },
    { cuenta: "t11" },
    { cuenta: "bancoUsd" },
    { cuenta: "costo", un: "unA" },
    { cuenta: "cajaB", clase: "todas" },
  ])("Mayor %o: el Excel = saldo anterior + los movimientos de TODAS las páginas de la API + totales", async (over) => {
    base();
    for (let i = 0; i < 60; i++) asiento("2026-08-20", [{ cuenta: ids.deudores, debe: 1, cliente: ids.cliente }, { cuenta: ids.t11 === ids[over.cuenta] ? ids.caja : ids.capital, haber: 1 }]);
    await loginAs(ids.admin);
    const params = new URLSearchParams({ desde: "2026-07-01", hasta: "2026-08-31", ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, ids[v] ?? v])) });
    const pagina1 = await (await call(R("mayores"), `/api/admin/contabilidad/mayores?${params}`)).json();
    expect(pagina1.ok).toBe(true);
    const movimientos: Fila[] = [...pagina1.movimientos];
    for (let p = 2; p <= pagina1.paginas; p++) {
      const j = await (await call(R("mayores"), `/api/admin/contabilidad/mayores?${params}&pagina=${p}`)).json();
      movimientos.push(...j.movimientos);
    }
    if (over.cuenta === "deudores" || over.cuenta === "t11") expect(pagina1.paginas).toBeGreaterThan(1);
    const res = await call(R("mayores/excel"), `/api/admin/contabilidad/mayores/excel?${params}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="Mayor_[\d.]+_\d{8}_\d{8}\.xlsx"$/);
    const rows = await cuerpoExcel(res, pagina1.columnas.length, 4);
    expect(rows[0]).toEqual(pagina1.columnas.map((c: { label: string }) => c.label));
    const cuerpo = comoExcel(pagina1.columnas, [pagina1.saldoAnterior, ...movimientos, pagina1.total]);
    expect(rows.slice(1, 1 + cuerpo.length)).toEqual(cuerpo);
    // Pie: los avisos de la pantalla (sin controles: el Mayor no tiene).
    const avisos = [...(movimientos.length === 0 ? [mayores.MAYORES_MESSAGES.vacio] : []), ...pagina1.avisos];
    expect(rows.slice(1 + cuerpo.length)).toEqual(pieComoExcel(pagina1.columnas.length, saldos.piePorBloques(avisos, [])));
    expect(writes()).toEqual([]);
  });

  it.each(["sumas-y-saldos", "situacion", "resultados"])("Balance %s: el Excel = la tabla de la pantalla (con «Todas» y controles)", async (vista) => {
    base();
    await loginAs(ids.admin);
    const params = new URLSearchParams({ desde: "2026-07-01", hasta: "2026-08-31", clase: "todas", vista });
    const json = await (await call(R("balance"), `/api/admin/contabilidad/balance?${params}`)).json();
    expect(json.ok).toBe(true);
    const tabla: Tabla = vista === "situacion" ? json.situacion : vista === "resultados" ? json.resultados : json.sumasYSaldos;
    const res = await call(R("balance/excel"), `/api/admin/contabilidad/balance/excel?${params}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`filename="Balance_${saldos.VISTAS_BALANCE.find((v) => v.value === vista)!.archivo}_20260701_20260831.xlsx"`);
    const rows = await cuerpoExcel(res, tabla.columnas.length, 3);
    expect(rows[0]).toEqual(tabla.columnas.map((c) => c.label));
    const cuerpo = comoExcel(tabla.columnas, tabla.filas);
    expect(rows.slice(1, 1 + cuerpo.length)).toEqual(cuerpo);
    // Pie: avisos y TODOS los controles (los que cierran también), después de la tabla.
    expect(rows.slice(1 + cuerpo.length)).toEqual(pieComoExcel(tabla.columnas.length, saldos.piePorBloques(json.avisos, json.controles)));
    expect(rows.slice(1 + cuerpo.length).flat()).toContain(`✓ Libros formales · ${saldos.LABEL_CONTROL.debeHaber} · cierra`);
    expect(writes()).toEqual([]);
  });
});

// ── Acceso ──────────────────────────────────────────────────────────────────

describe("Mayores y Balance · solo Admin", () => {
  it.each(["mayores", "mayores/excel", "balance", "balance/excel"])("GET %s: Empleado y Cliente → 403 sin leer nada contable; sin sesión → 401", async (r) => {
    base();
    for (const who of [ids.eva, ids.cli]) {
      await loginAs(who);
      fake.calls.length = 0;
      const res = await call(R(r), `/api/x?cuenta=${ids.caja}`);
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(fake.calls.some((c) => ([A.id, L.id, P.id] as string[]).includes(c.tableId))).toBe(false);
    }
    cookieJar.clear();
    expect((await call(R(r), "/api/x")).status).toBe(401);
  });

  it("páginas: Empleado → /mis-horas, Cliente → /cliente/horas; Admin ve Mayores y Balance", async () => {
    base();
    for (const [who, to] of [
      [ids.eva, "/mis-horas"],
      [ids.cli, "/cliente/horas"],
    ]) {
      await loginAs(who);
      await expect(MayoresPage({})).rejects.toThrow(`REDIRECT ${to}`);
      await expect(BalancePage({})).rejects.toThrow(`REDIRECT ${to}`);
    }
    await loginAs(ids.admin);
    const m = await MayoresPage({ searchParams: Promise.resolve({ cuenta: ids.deudores, desde: "2026-07-01", hasta: "2026-08-31" }) });
    expect(m.props.initial.movimientos).toHaveLength(2);
    const b = await BalancePage({ searchParams: Promise.resolve({ desde: "2026-07-01", hasta: "2026-08-31" }) });
    expect(b.props.initial.controles.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(writes()).toEqual([]);
  });
});

// ── CC-F6-03b-FIX ───────────────────────────────────────────────────────────

const seedCuenta = (codigo: string, nombre: string, o: { imputable?: boolean; moneda?: string } = {}) =>
  fake.seed(P.id, { [P.fields.codigo]: codigo, [P.fields.nombre]: nombre, [P.fields.imputable]: o.imputable ?? true, [P.fields.estado]: "Activa", [P.fields.moneda]: o.moneda ?? "ARS", [P.fields.regularizadora]: false });
const filasExcel = async (res: Response) => readFirstSheet(new Uint8Array(await res.arrayBuffer())).map((r) => r[0] ?? null);

describe("FIX · títulos mixtos en Mayores (regla de los datos)", () => {
  const cta = (id: string, codigo: string, imputable = true) => ({ id, codigo, nombre: codigo, imputable, moneda: "ARS", regularizadora: false, rubroEr: null });

  it("el título 6 no se ofrece y se rechaza con 400 (servicio y API), con sus subgrupos en el mensaje", async () => {
    base();
    seedCuenta("6.2", "Pasivos ND", { imputable: false });
    seedCuenta("6.3", "Ingresos ND", { imputable: false });
    const sin = await mayor("", {});
    expect(sin.opciones.cuentas.map((o) => o.value)).not.toContain(ids.t6);
    expect(sin.opciones.cuentas.map((o) => o.value)).toEqual(expect.arrayContaining([ids.t61, ids.t64, ids.t1, ids.cajaB]));
    const res = await cargarMayor(mayores.queryMayor((k) => ({ cuenta: ids.t6, desde: "2026-07-01", hasta: "2026-08-31", clase: "todas" })[k as "cuenta"] ?? null), "pagina", NOW);
    expect(res).toEqual({ ok: false, status: 400, error: "El título 6 mezcla subgrupos con distinta naturaleza. Elegí 6.1, 6.2, 6.3, 6.4 o una cuenta." });
    await loginAs(ids.admin);
    for (const r of ["mayores", "mayores/excel"]) {
      const api = await call(R(r), `/api/admin/contabilidad/${r}?cuenta=${ids.t6}&desde=2026-07-01&hasta=2026-07-31&clase=todas`);
      expect(api.status).toBe(400);
      expect((await api.json()).error).toContain("El título 6 mezcla subgrupos");
    }
    expect(writes()).toEqual([]);
  });

  it("el título 6.1 sigue funcionando (una sola naturaleza)", async () => {
    base();
    const d = await mayor(ids.t61, { clase: "todas" });
    expect(d.cuenta).toMatchObject({ codigo: "6.1", titulo: true, naturaleza: "deudora" });
    const i = col(d.columnas, "saldo");
    expect(d.total!.celdas[i]).toBe(C(-80));
  });

  it("regla de los datos, no del código «6»: mezcla de naturaleza o de acumulación → mixto; una sola → no", () => {
    const t6 = cta("t", "6", false);
    expect(saldos.esTituloMixto(t6, [cta("a", "6.1.1.01"), cta("b", "6.2.1.01")])).toBe(true); // deudora vs acreedora
    expect(saldos.esTituloMixto(t6, [cta("a", "6.1.1.01"), cta("b", "6.4.1.01")])).toBe(true); // patrimonial vs resultado
    expect(saldos.esTituloMixto(t6, [cta("a", "6.3.1.01"), cta("b", "6.4.1.01")])).toBe(true);
    expect(saldos.esTituloMixto(t6, [cta("a", "6.1.1.01"), cta("b", "6.1.2.01")])).toBe(false); // un 6 con solo 6.1 sí tiene Mayor
    expect(saldos.esTituloMixto(cta("t", "1", false), [cta("a", "1.1.1.01"), cta("b", "1.1.2.02")])).toBe(false);
    const cuentas = [t6, cta("t1", "6.1", false), cta("t2", "6.2", false), cta("a", "6.1.1.01"), cta("b", "6.2.1.01")];
    expect(mayores.validarCuentaMayor("t", cuentas)).toEqual({ ok: false, error: "El título 6 mezcla subgrupos con distinta naturaleza. Elegí 6.1, 6.2 o una cuenta." });
    expect(mayores.validarCuentaMayor("t", [t6, cta("t1", "6.1", false), cta("a", "6.1.1.01")])).toMatchObject({ ok: true });
  });

  it("Balance: el título 6 no aplica una naturaleza (Sumas y saldos = Debe, Haber y Debe − Haber; no está en Situación patrimonial)", async () => {
    base();
    const d = await balance({ clase: "no-documentado" });
    const t = d.sumasYSaldos;
    expect(["saldoAnterior", "debe", "haber", "saldoDeudor", "saldoAcreedor", "saldoUsd"].map((k) => celda(t, "6", k))).toEqual([0, C(80), C(80), null, null, null]);
    expect(["debe", "haber", "saldoAcreedor"].map((k) => celda(t, "6.1", k))).toEqual([0, C(80), C(80)]);
    expect(["debe", "haber", "saldoDeudor"].map((k) => celda(t, "6.4", k))).toEqual([C(80), 0, C(80)]);
    expect(d.situacion.filas.some((f) => f.codigo === "6")).toBe(false);
  });
});

describe("FIX · signo USD con la naturaleza de la cuenta (un solo helper)", () => {
  it("Pasivo USD con Haber $ 100 (USD 1): +1 USD en Sumas y saldos, Situación patrimonial y Mayor; el Activo USD sigue +", async () => {
    base();
    const deuda = seedCuenta("2.1.1.02", "QA Deuda USD", { moneda: "USD" });
    asiento("2026-07-20", [{ cuenta: ids.caja, debe: 100 }, { cuenta: deuda, haber: 100, moneda: "USD", original: 1, tc: 100 }]);
    const d = await balance();
    expect(celda(d.sumasYSaldos, "2.1.1.02", "saldoUsd")).toBe(C(1));
    expect(celda(d.sumasYSaldos, "2.1.1.02", "saldoAcreedor")).toBe(C(100));
    expect(celda(d.situacion, "2.1.1.02", "saldoUsd")).toBe(C(1));
    expect(celda(d.sumasYSaldos, "1.1.1.02", "saldoUsd")).toBe(C(1));
    expect(celda(d.situacion, "1.1.1.02", "saldoUsd")).toBe(C(1));
    const m = await mayor(deuda);
    const i = col(m.columnas, "saldoUsd");
    expect([m.movimientos[0].celdas[i], m.total!.celdas[i]]).toEqual([C(1), C(1)]);
    expect(saldos.usdConNaturaleza(C(-1), "2.1.1.02")).toBe(C(1));
    expect(saldos.usdConNaturaleza(C(1), "1.1.1.02")).toBe(C(1));
    expect(Object.is(saldos.usdConNaturaleza(0, "2.1.1.02"), 0)).toBe(true);
  });
});

describe("FIX · línea USD sin importe original", () => {
  const aviso = () => saldos.BALANCE_MESSAGES.usdSinOriginal([{ etiqueta: "1.1.1.02 QA Banco USD", lineas: 1 }]);
  const conLinea = () => {
    base();
    asiento("2026-08-15", [{ cuenta: ids.bancoUsd, debe: 500, moneda: "USD", tc: 1050, sinOriginal: true }, { cuenta: ids.caja, haber: 500 }]);
  };

  it("Balance: ARS la suma, USD la excluye, aviso con cuenta y cantidad, controles sobre ARS", async () => {
    conLinea();
    const d = await balance();
    expect(celda(d.sumasYSaldos, "1.1.1.02", "debe")).toBe(C(1550));
    expect(celda(d.sumasYSaldos, "1.1.1.02", "saldoUsd")).toBe(C(1));
    expect(celda(d.situacion, "1.1.1.02", "importe")).toBe(C(1550));
    expect(celda(d.situacion, "1.1.1.02", "saldoUsd")).toBe(C(1));
    expect(d.avisos).toContain(aviso());
    expect(d.controles.every((c) => c.ok)).toBe(true);
  });

  it("Mayor: ARS la suma, USD la excluye, aviso en pantalla y en el pie del Excel", async () => {
    conLinea();
    const m = await mayor(ids.bancoUsd);
    expect(m.total!.celdas[col(m.columnas, "debe")]).toBe(C(1550));
    expect(m.total!.celdas[col(m.columnas, "saldoUsd")]).toBe(C(1));
    expect(m.avisos).toEqual([aviso()]);
    await loginAs(ids.admin);
    const res = await call(R("mayores/excel"), `/api/admin/contabilidad/mayores/excel?cuenta=${ids.bancoUsd}&desde=2026-07-01&hasta=2026-08-31`);
    expect((await filasExcel(res)).slice(-2)).toEqual([saldos.PIE_MESSAGES.avisos, aviso()]);
  });

  it("Balance Excel: el aviso va en el pie, después de la tabla", async () => {
    conLinea();
    await loginAs(ids.admin);
    const filas = await filasExcel(await call(R("balance/excel"), "/api/admin/contabilidad/balance/excel?desde=2026-07-01&hasta=2026-08-31"));
    const iTotal = filas.lastIndexOf("Total");
    expect(filas.indexOf(aviso())).toBeGreaterThan(iTotal);
    expect(filas.indexOf(saldos.PIE_MESSAGES.avisos)).toBeGreaterThan(iTotal);
  });

  it("con Clase Normal, una línea así del rubro 6 no se avisa (no se muestra esa sección)", () => {
    const cuentas = [{ id: "nd", codigo: "6.1.1.02", nombre: "Caja B USD", imputable: true, moneda: "USD", regularizadora: false, rubroEr: null }];
    const ac = saldos.acumularSaldos(cuentas, [{ cuenta: "nd", fecha: "2026-07-02", debe: C(10), haber: 0, moneda: "USD", original: null }], { desde: "2026-07-01", hasta: "2026-07-31" }, { mes: 6, dia: 30 });
    expect(ac.usdSinOriginal.get("nd")).toBe(1);
    expect(ac.porCuenta.get("nd")).toMatchObject({ debe: C(10), usdPeriodo: 0 });
  });
});

describe("FIX · Excel: avisos y controles en el pie", () => {
  it("con una línea inválida: el aviso y los tres controles (que cierran) después de la tabla", async () => {
    base();
    asiento("2026-08-20", [{ cuenta: ids.caja, debe: 10 }, { cuenta: ids.capital, haber: 10 }, { cuenta: ids.ingresos, debe: 5, haber: 5 }]);
    await loginAs(ids.admin);
    const json = await (await call(R("balance"), "/api/admin/contabilidad/balance?desde=2026-07-01&hasta=2026-08-31")).json();
    expect(json.avisos).toContain(saldos.BALANCE_MESSAGES.lineasInvalidas(1));
    const filas = await filasExcel(await call(R("balance/excel"), "/api/admin/contabilidad/balance/excel?desde=2026-07-01&hasta=2026-08-31"));
    const iPie = filas.indexOf(saldos.PIE_MESSAGES.avisos);
    expect(iPie).toBeGreaterThan(filas.lastIndexOf("Total"));
    expect(filas.slice(iPie)).toEqual([
      saldos.PIE_MESSAGES.avisos,
      saldos.BALANCE_MESSAGES.lineasInvalidas(1),
      null,
      saldos.PIE_MESSAGES.controles,
      `✓ ${saldos.LABEL_CONTROL.debeHaber} · cierra`,
      `✓ ${saldos.LABEL_CONTROL.saldos} · cierra`,
      `✓ ${saldos.LABEL_CONTROL.patrimonio} · cierra`,
    ]);
    // Arriba del encabezado quedan solo el título y el período.
    expect(filas.slice(0, 3)).toEqual(["Balance de sumas y saldos", "Del 01/07/2026 al 31/08/2026", null]);
    const mayorFilas = await filasExcel(await call(R("mayores/excel"), `/api/admin/contabilidad/mayores/excel?cuenta=${ids.ingresos}&desde=2026-07-01&hasta=2026-08-31`));
    expect(mayorFilas.slice(-2)).toEqual([saldos.PIE_MESSAGES.avisos, saldos.BALANCE_MESSAGES.lineasInvalidas(1)]);
  });

  it("con un control que falla: la diferencia en $, y los que cierran también, por sección", async () => {
    base();
    asiento("2026-08-20", [{ cuenta: ids.caja, debe: 10 }, { cuenta: ids.capital, haber: 7 }]);
    await loginAs(ids.admin);
    for (const vista of ["sumas-y-saldos", "situacion", "resultados"]) {
      const filas = await filasExcel(await call(R("balance/excel"), `/api/admin/contabilidad/balance/excel?desde=2026-07-01&hasta=2026-08-31&clase=todas&vista=${vista}`));
      const pie = filas.slice(filas.indexOf(saldos.PIE_MESSAGES.controles));
      expect(pie).toContain(`⚠ Libros formales · ${saldos.LABEL_CONTROL.debeHaber}: no cierra. Diferencia $ 3,00.`);
      expect(pie).toContain(`⚠ Libros formales · ${saldos.LABEL_CONTROL.patrimonio}: no cierra. Diferencia $ 3,00.`);
      expect(pie).toContain(`✓ No documentado (rubro 6) · ${saldos.LABEL_CONTROL.debeHaber} · cierra`);
      expect(pie.filter((x) => typeof x === "string" && /^[✓⚠] /.test(x))).toHaveLength(6);
    }
  });
});

describe("FIX · códigos repetidos en el Plan de cuentas (falla cerrado)", () => {
  it("Balance y Mayores responden 409 con los códigos; la página muestra el error y ningún importe", async () => {
    base();
    seedCuenta("1.1.1.01", "QA Caja repetida");
    const msg = saldos.BALANCE_MESSAGES.codigosDuplicados(["1.1.1.01"]);
    expect(msg).toContain("1.1.1.01");
    const b = await cargarBalance(saldos.queryBalance(() => null), NOW);
    expect(b).toEqual({ ok: false, status: 409, error: msg });
    const m = await cargarMayor(mayores.queryMayor(() => null), "pagina", NOW);
    expect(m).toEqual({ ok: false, status: 409, error: msg });
    await loginAs(ids.admin);
    for (const r of ["balance", "balance/excel", "mayores"]) {
      const res = await call(R(r), `/api/admin/contabilidad/${r}`);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(msg);
    }
    // El texto del árbol que devuelve la página (sin renderizar): el error y ningún manager con importes.
    const textos = (n: unknown): string[] => {
      if (typeof n === "string") return [n];
      if (Array.isArray(n)) return n.flatMap(textos);
      if (n && typeof n === "object" && "props" in n) return textos((n as { props: { children?: unknown } }).props.children);
      return [];
    };
    const balancePage = await BalancePage({ searchParams: Promise.resolve({}) });
    expect(textos(balancePage)).toContain(msg);
    expect(JSON.stringify(Object.keys((balancePage as { props: object }).props))).not.toContain("initial");
    expect(textos(await MayoresPage({ searchParams: Promise.resolve({}) }))).toContain(msg);
  });

  it("se comparan como texto: 1.1.1.01 y 1.1.1.010 no se juntan", async () => {
    expect(saldos.codigosDuplicados([{ codigo: "1.1.1.01" }, { codigo: "1.1.1.010" }, { codigo: "1.1.1.1" }])).toEqual([]);
    expect(saldos.codigosDuplicados([{ codigo: "2.1" }, { codigo: "1.1.1.01" }, { codigo: "2.1" }, { codigo: "1.1.1.01" }])).toEqual(["1.1.1.01", "2.1"]);
    base();
    seedCuenta("1.1.1.010", "QA Caja otra");
    const res = await cargarBalance(saldos.queryBalance(() => null), NOW);
    expect(res.ok).toBe(true);
  });
});

// ── CC-F6-03b-FIX2 ──────────────────────────────────────────────────────────

describe("FIX2 · USD sin importe original válido (nulo, ausente, no finito o ≤ 0)", () => {
  const linea = (moneda: string | null, original: number | null | undefined) => ({ cuenta: "c", fecha: "2026-07-02", debe: C(10), haber: 0, moneda, original: original as number | null });
  const cuentasUsd = [{ id: "c", codigo: "1.1.1.02", nombre: "Caja USD", imputable: true, moneda: "USD", regularizadora: false, rubroEr: null }];
  const acumular = (m: ReturnType<typeof linea>) => saldos.acumularSaldos(cuentasUsd, [m], { desde: "2026-07-01", hasta: "2026-07-31" }, { mes: 6, dia: 30 });

  it.each([
    ["USD 0", "USD", 0, true],
    ["USD negativo", "USD", C(-1), true],
    ["USD NaN", "USD", Number.NaN, true],
    ["USD Infinity", "USD", Number.POSITIVE_INFINITY, true],
    ["USD null", "USD", null, true],
    ["USD undefined", "USD", undefined, true],
    ["USD positivo válido", "USD", C(1), false],
    ["ARS con original", "ARS", C(10), false],
    ["sin moneda original", null, C(10), false],
  ] as const)("%s: esUsdSinOriginal = %s, ARS suma siempre", (_n, moneda, original, sin) => {
    const m = linea(moneda, original);
    expect(saldos.esUsdSinOriginal(m)).toBe(sin);
    const ac = acumular(m);
    expect(ac.porCuenta.get("c")!.debe).toBe(C(10));
    expect(ac.porCuenta.get("c")!.usdPeriodo).toBe(moneda === "USD" && !sin ? C(1) : 0);
    expect(ac.usdSinOriginal.get("c") ?? 0).toBe(sin ? 1 : 0);
    expect(saldos.usdDeLinea(m)).toBe(moneda === "USD" && !sin ? C(1) : 0);
  });

  it("comportamiento que se mantiene: sin moneda original o ARS con original → suman en ARS, nada en USD, sin aviso", () => {
    for (const m of [linea(null, C(10)), linea("ARS", C(10))]) {
      const ac = acumular(m);
      expect([ac.porCuenta.get("c")!.debe, ac.porCuenta.get("c")!.usdPeriodo, ac.usdSinOriginal.size]).toEqual([C(10), 0, 0]);
    }
  });

  const aviso = () => saldos.BALANCE_MESSAGES.usdSinOriginal([{ etiqueta: "1.1.1.02 QA Banco USD", lineas: 1 }]);
  it.each([["0", 0], ["negativo", -1]] as const)("original USD %s: ARS y los 3 controles la incluyen, USD la excluye, aviso en pantalla y en el pie (Balance y Mayor)", async (_n, original) => {
    base();
    asiento("2026-08-15", [{ cuenta: ids.bancoUsd, debe: 500, moneda: "USD", original, tc: 1050 }, { cuenta: ids.caja, haber: 500 }]);
    const d = await balance();
    expect(celda(d.sumasYSaldos, "1.1.1.02", "debe")).toBe(C(1550));
    expect(celda(d.sumasYSaldos, "1.1.1.02", "saldoUsd")).toBe(C(1));
    expect(celda(d.situacion, "1.1.1.02", "importe")).toBe(C(1550));
    expect(celda(d.situacion, "1.1.1.02", "saldoUsd")).toBe(C(1));
    expect(d.controles.map((c) => [c.clave, c.ok])).toEqual([["debeHaber", true], ["saldos", true], ["patrimonio", true]]);
    expect(d.avisos).toContain(aviso());
    const m = await mayor(ids.bancoUsd);
    expect(m.total!.celdas[col(m.columnas, "debe")]).toBe(C(1550));
    expect(m.movimientos.map((f) => f.celdas[col(m.columnas, "saldoUsd")])).toEqual([C(1), C(1)]);
    expect(m.avisos).toEqual([aviso()]);
    await loginAs(ids.admin);
    const b = await filasExcel(await call(R("balance/excel"), "/api/admin/contabilidad/balance/excel?desde=2026-07-01&hasta=2026-08-31"));
    expect(b.indexOf(aviso())).toBeGreaterThan(b.lastIndexOf("Total"));
    const mx = await filasExcel(await call(R("mayores/excel"), `/api/admin/contabilidad/mayores/excel?cuenta=${ids.bancoUsd}&desde=2026-07-01&hasta=2026-08-31`));
    expect(mx.slice(-2)).toEqual([saldos.PIE_MESSAGES.avisos, aviso()]);
  });
});

describe("FIX2 · orden: plan antes de «Elegí una cuenta»", () => {
  it("Excel del Mayor sin cuenta y con códigos repetidos → 409 (no 400), como las otras tres entradas", async () => {
    base();
    seedCuenta("1.1.1.01", "QA Caja repetida");
    const msg = saldos.BALANCE_MESSAGES.codigosDuplicados(["1.1.1.01"]);
    await loginAs(ids.admin);
    for (const r of ["mayores/excel", "mayores", "balance", "balance/excel"]) {
      const res = await call(R(r), `/api/admin/contabilidad/${r}`);
      expect([r, res.status, (await res.json()).error]).toEqual([r, 409, msg]);
    }
    expect(await cargarMayor(mayores.queryMayor(() => null), "todo", NOW)).toEqual({ ok: false, status: 409, error: msg });
  });

  it("sin repetidos y sin cuenta → sigue el 400 «Elegí una cuenta», con una sola lectura (el plan)", async () => {
    base();
    const antes = fake.calls.length;
    expect(await cargarMayor(mayores.queryMayor(() => null), "todo", NOW)).toEqual({ ok: false, status: 400, error: mayores.MAYORES_MESSAGES.sinCuenta });
    expect(fake.calls.slice(antes).map((c) => c.tableId)).toEqual([P.id]);
    await loginAs(ids.admin);
    const res = await call(R("mayores/excel"), "/api/admin/contabilidad/mayores/excel");
    expect([res.status, (await res.json()).error]).toEqual([400, mayores.MAYORES_MESSAGES.sinCuenta]);
  });
});

describe("FIX2 · título sin imputables debajo", () => {
  it("tieneMayor false, no se ofrece y la API responde 400", async () => {
    base();
    const cta = (id: string, codigo: string, imputable = true) => ({ id, codigo, nombre: codigo, imputable, moneda: "ARS", regularizadora: false, rubroEr: null });
    const cuentas = [cta("t", "1.3", false), cta("t2", "1.3.1", false), cta("a", "1.1.1.01")];
    expect(mayores.tieneMayor(cuentas[0], cuentas)).toBe(false);
    expect(mayores.validarCuentaMayor("t", cuentas)).toEqual({ ok: false, error: mayores.MAYORES_MESSAGES.noImputable });
    const sin = await mayor("", {});
    expect(sin.opciones.cuentas.map((o) => o.value)).not.toContain(ids.hoja);
    const res = await cargarMayor(mayores.queryMayor((k) => ({ cuenta: ids.hoja })[k as "cuenta"] ?? null), "pagina", NOW);
    expect(res).toEqual({ ok: false, status: 400, error: mayores.MAYORES_MESSAGES.noImputable });
  });
});
