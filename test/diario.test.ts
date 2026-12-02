/**
 * Contabilidad › Diario (CC-F6-03a) sobre un Airtable falso con datos sintéticos (QA): numeración y
 * orden a través del cierre del ejercicio (30/06 → 01/07), cada filtro y combinados, la Clase por
 * defecto (rubro 6 afuera), totales Debe = Haber, notas de crédito, líneas en USD, asientos de más de
 * dos líneas, paginación (y que solo se leen las líneas de la página), resultado vacío, Excel = pantalla,
 * acceso solo Admin (rutas 403 / páginas que redirigen) y menú. El Diario nunca escribe.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { readFirstSheet } from "@/lib/xlsx/read";
import { createFakeAirtable } from "./fake-airtable";
import { ROOT } from "./source-files";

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
  usePathname: () => "/contabilidad/diario",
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
const diario = await import("@/lib/contabilidad/diario");
const { inicioEjercicio, numerarAsientos } = await import("@/lib/contabilidad/numeracion");
const { cargarDiario, cargarAsiento, diarioToSheet } = await import("@/lib/contabilidad/server/diario");
const { leerAsientosNumerados } = await import("@/lib/contabilidad/server/asientos");
const { DiarioPage } = await import("@/components/contabilidad/server/diario-page");
const { AsientoPage } = await import("@/components/contabilidad/server/asiento-page");
const { NAV_BY_ROLE, CONTABILIDAD_NAV } = await import("@/components/shell/nav-config");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const ROUTES = import.meta.glob<Record<string, Handler>>("/app/api/admin/contabilidad/**/route.ts", { eager: true });
const HTTP = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const LISTA = "/app/api/admin/contabilidad/diario/route.ts";
const EXCEL = "/app/api/admin/contabilidad/diario/excel/route.ts";
const UNO = "/app/api/admin/contabilidad/asientos/[id]/route.ts";

const T = TABLES;
const A = T.asientos;
const L = T.lineasAsiento;
const P = T.planDeCuentas;
const UN = T.unidadesNegocio;
const PR = T.proyectos;
const U = T.usuarios.fields;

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
  orden: number;
}
interface AsientoSeed {
  fecha: string;
  concepto: string;
  origen?: string;
  clase?: string;
  estado?: string;
  creado: string;
  lineas: LineaSeed[];
}

let ids: Record<string, string>;
let seq = 0;

function asiento(s: AsientoSeed): string {
  const id = fake.seed(A.id, {
    [A.fields.fecha]: s.fecha,
    [A.fields.concepto]: s.concepto,
    [A.fields.origen]: s.origen ?? "Venta",
    [A.fields.clase]: s.clase ?? "Normal",
    [A.fields.estado]: s.estado ?? "Vigente",
  });
  fake.setCreatedTime(A.id, id, s.creado);
  // Las líneas se siembran en orden inverso: el Diario las ordena por «Orden».
  for (const l of [...s.lineas].reverse()) {
    fake.seed(L.id, {
      [L.fields.asiento]: [id],
      [L.fields.orden]: l.orden,
      [L.fields.cuenta]: [l.cuenta],
      [L.fields.debe]: l.debe ?? 0,
      [L.fields.haber]: l.haber ?? 0,
      [L.fields.monedaOriginal]: l.moneda ?? "ARS",
      [L.fields.importeMonedaOriginal]: l.original ?? (l.debe || l.haber || 0),
      [L.fields.tc]: l.tc ?? 1,
      ...(l.un ? { [L.fields.unidadNegocio]: [l.un] } : {}),
      ...(l.proyecto ? { [L.fields.proyecto]: [l.proyecto] } : {}),
      ...(l.cliente ? { [L.fields.cliente]: [l.cliente] } : {}),
      ...(l.proveedor ? { [L.fields.proveedor]: [l.proveedor] } : {}),
    });
  }
  return id;
}

const creado = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++seq)).toISOString();

beforeEach(() => {
  fake.reset();
  cookieJar.clear();
  clearUserCache();
  seq = 0;
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake.linkInverse(L.id, L.fields.asiento, A.id, A.fields.lineas);
  fake.linkInverse(L.id, L.fields.cuenta, P.id, P.fields.lineasDeAsiento);
  fake.linkInverse(L.id, L.fields.unidadNegocio, UN.id, UN.fields.lineasDeAsiento);
  fake.linkInverse(L.id, L.fields.proyecto, PR.id, PR.fields.lineasDeAsiento);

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
  const cuenta = (codigo: string, nombre: string, imputable = true) =>
    fake.seed(P.id, { [P.fields.codigo]: codigo, [P.fields.nombre]: nombre, [P.fields.imputable]: imputable, [P.fields.estado]: "Activa", [P.fields.moneda]: "Ambas" });
  ids = {
    admin: user("Ana Admin", "Admin"),
    eva: user("Eva Empleada", "Empleado"),
    cli: user("Carla Cliente", "Cliente"),
    activo: cuenta("1", "ACTIVO", false),
    banco: cuenta("1.1.1.02", "QA Banco"),
    bancoUsd: cuenta("1.1.1.10", "QA Banco USD"),
    deudores: cuenta("1.1.3.01", "QA Deudores por ventas"),
    iva: cuenta("2.1.3.01", "QA IVA Débito Fiscal"),
    ventas: cuenta("4.1.1.01", "QA Ingresos por servicios"),
    gasto: cuenta("5.2.1.01", "QA Gastos generales"),
    nd: cuenta("6.1.1.01", "QA Caja no documentada"),
    ndGasto: cuenta("6.4.1.01", "QA Gasto no documentado"),
    unA: fake.seed(UN.id, { [UN.fields.nombre]: "QA UN Agencia" }),
    unB: fake.seed(UN.id, { [UN.fields.nombre]: "QA UN Software" }),
    proyA: fake.seed(PR.id, { [PR.fields.codigo]: "QA-P1", [PR.fields.nombreCorto]: "Web" }),
    proyB: fake.seed(PR.id, { [PR.fields.codigo]: "QA-P2", [PR.fields.nombreCorto]: "App" }),
    cliente: fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente SA", [T.clientes.fields.sigla]: "QC" }),
    proveedor: fake.seed(T.proveedores.id, { [T.proveedores.fields.nombre]: "QA Proveedor SRL" }),
  };
});

/** El juego de datos base: cruza el cierre del ejercicio (30/06/2026 → 01/07/2026). */
function base() {
  const a = {
    // Ejercicio 2026 (01/07/2025 a 30/06/2026)
    viejo: asiento({ fecha: "2025-08-10", concepto: "QA venta agosto", creado: creado(), lineas: [{ cuenta: ids.deudores, debe: 121, cliente: ids.cliente, orden: 1 }, { cuenta: ids.ventas, haber: 100, un: ids.unA, proyecto: ids.proyA, orden: 2 }, { cuenta: ids.iva, haber: 21, orden: 3 }] }),
    // Dos el 30/06: el número sigue el createdTime (el creado después lleva el número mayor).
    junioB: asiento({ fecha: "2026-06-30", concepto: "QA venta 30/06 (B)", creado: "2026-06-30T15:00:00.000Z", lineas: [{ cuenta: ids.deudores, debe: 242, cliente: ids.cliente, orden: 1 }, { cuenta: ids.ventas, haber: 200, un: ids.unB, proyecto: ids.proyB, orden: 2 }, { cuenta: ids.iva, haber: 42, orden: 3 }] }),
    junioA: asiento({ fecha: "2026-06-30", concepto: "QA venta 30/06 (A)", creado: "2026-06-30T12:00:00.000Z", lineas: [{ cuenta: ids.deudores, debe: 50, cliente: ids.cliente, orden: 1 }, { cuenta: ids.ventas, haber: 50, un: ids.unA, proyecto: ids.proyB, orden: 2 }] }),
    // Ejercicio 2027
    julio: asiento({ fecha: "2026-07-01", concepto: "QA compra 01/07", origen: "Compra", creado: creado(), lineas: [{ cuenta: ids.gasto, debe: 300, un: ids.unB, proyecto: ids.proyA, orden: 1 }, { cuenta: ids.banco, haber: 300, proveedor: ids.proveedor, orden: 2 }] }),
    // Nota de crédito: lados invertidos.
    nc: asiento({ fecha: "2026-07-05", concepto: "QA nota de crédito", creado: creado(), lineas: [{ cuenta: ids.ventas, debe: 100, un: ids.unA, proyecto: ids.proyA, orden: 1 }, { cuenta: ids.iva, debe: 21, orden: 2 }, { cuenta: ids.deudores, haber: 121, cliente: ids.cliente, orden: 3 }] }),
    // Cobranza en USD: 100 USD × 1.050,5 = 105.050,00.
    usd: asiento({ fecha: "2026-07-10", concepto: "QA cobranza USD", origen: "Tesorería", creado: creado(), lineas: [{ cuenta: ids.bancoUsd, debe: 105050, moneda: "USD", original: 100, tc: 1050.5, orden: 1 }, { cuenta: ids.deudores, haber: 105050, moneda: "USD", original: 100, tc: 1050.5, cliente: ids.cliente, orden: 2 }] }),
    // No documentado (rubro 6, Tesorería «Otros»).
    nd: asiento({ fecha: "2026-07-12", concepto: "QA gasto no documentado", origen: "Tesorería", clase: "No documentado", creado: creado(), lineas: [{ cuenta: ids.ndGasto, debe: 80, un: ids.unA, orden: 1 }, { cuenta: ids.nd, haber: 80, orden: 2 }] }),
    // Anulado: nunca aparece ni lleva número.
    anulado: asiento({ fecha: "2026-07-02", concepto: "QA anulado", estado: "Anulado", creado: creado(), lineas: [{ cuenta: ids.deudores, debe: 10, orden: 1 }, { cuenta: ids.ventas, haber: 10, orden: 2 }] }),
  };
  return a;
}

const q = (over: Partial<Record<keyof import("@/lib/contabilidad/diario").QueryDiario, string>> = {}) =>
  diario.queryDiario((k) => ({ desde: "2025-07-01", hasta: "2026-12-31", ...over })[k as "desde"] ?? null);

async function cargar(over: Parameters<typeof q>[0] = {}, alcance: "pagina" | "todo" = "pagina") {
  const res = await cargarDiario(q(over), alcance, new Date("2026-12-01T12:00:00Z"));
  if (!res.ok) throw new Error(res.error);
  return res.data;
}
const conceptos = (d: { items: { concepto: string }[] }) => d.items.map((a) => a.concepto);
const writes = () => fake.calls.filter((c) => c.method !== "list");

// ── Numeración y orden ──────────────────────────────────────────────────────

describe("Diario · numeración y orden a través del cierre del ejercicio", () => {
  it("inicioEjercicio: día siguiente al cierre del ejercicio anterior (también 02-28 en año bisiesto)", () => {
    const junio = { mes: 6, dia: 30 };
    expect(inicioEjercicio("2026-06-30", junio)).toBe("2025-07-01");
    expect(inicioEjercicio("2026-07-01", junio)).toBe("2026-07-01");
    expect(inicioEjercicio("2027-01-15", junio)).toBe("2026-07-01");
    const febrero = { mes: 2, dia: 28 };
    expect(inicioEjercicio("2028-02-29", febrero)).toBe("2028-02-29");
    expect(inicioEjercicio("2028-02-28", febrero)).toBe("2027-03-01");
    const diciembre = { mes: 12, dia: 31 };
    expect(inicioEjercicio("2026-12-31", diciembre)).toBe("2026-01-01");
  });

  it("orden por Fecha y createdTime; número por ejercicio: 30/06 cierra 2026 y 01/07 arranca 2027 en 1", async () => {
    const a = base();
    const d = await cargar({ clase: "todas" });
    expect(d.items.map((x) => [x.numero, x.fecha, x.id])).toEqual([
      ["2026/1", "2025-08-10", a.viejo],
      ["2026/2", "2026-06-30", a.junioA],
      ["2026/3", "2026-06-30", a.junioB],
      ["2027/1", "2026-07-01", a.julio],
      ["2027/2", "2026-07-05", a.nc],
      ["2027/3", "2026-07-10", a.usd],
      ["2027/4", "2026-07-12", a.nd],
    ]);
    expect(d.items.map((x) => x.id)).not.toContain(a.anulado);
  });

  it("un período que arranca a mitad del ejercicio numera igual que la tabla entera (lee desde el inicio del ejercicio)", async () => {
    const a = base();
    const d = await cargar({ desde: "2026-06-30", hasta: "2026-07-05", clase: "todas" });
    expect(d.items.map((x) => [x.id, x.numero])).toEqual([
      [a.junioA, "2026/2"],
      [a.junioB, "2026/3"],
      [a.julio, "2027/1"],
      [a.nc, "2027/2"],
    ]);
    const todos = await leerAsientosNumerados();
    if (!todos.ok) throw new Error(todos.error);
    for (const x of d.items) {
      const ref = todos.data.find((t) => t.id === x.id)!;
      expect(x.numero).toBe(`${ref.ejercicio}/${ref.numero}`);
    }
  });

  it("leerAsientosNumerados(rango) pide la Fecha desde el inicio del ejercicio con fórmula; sin rango, igual que antes", async () => {
    base();
    const conRango = await leerAsientosNumerados({ desde: "2026-07-03", hasta: "2026-07-03" });
    const sinRango = await leerAsientosNumerados();
    if (!conRango.ok || !sinRango.ok) throw new Error("error");
    const formulas = fake.calls.filter((c) => c.method === "list" && c.tableId === A.id).map((c) => String((c.options as { filterByFormula?: unknown }).filterByFormula ?? ""));
    expect(formulas[0]).toContain('IS_AFTER({fldH0w9VewyQRiMW1}, "2026-06-30")');
    expect(formulas[0]).toContain('IS_BEFORE({fldH0w9VewyQRiMW1}, "2026-07-04")');
    expect(formulas[0]).toContain("BLANK()");
    expect(formulas[1]).toBe(""); // sin rango: la tabla entera, como siempre
    expect(conRango.data.map((x) => x.fecha)).toEqual(["2026-07-01", "2026-07-02"]); // 01/07 (Vigente) y el Anulado del 02/07
    expect(sinRango.data).toHaveLength(8);
  });

  it("un Vigente sin Fecha sigue siendo un error con rango; un Parámetro inválido → 500 con el mensaje", async () => {
    base();
    fake.seed(A.id, { [A.fields.concepto]: "QA sin fecha", [A.fields.estado]: "Vigente", [A.fields.origen]: "Migración", [A.fields.clase]: "Normal" });
    const res = await cargarDiario(q(), "pagina");
    expect(res).toMatchObject({ ok: false, status: 500 });
    fake.reset();
    fake.seed(T.parametros.id, { [T.parametros.fields.concepto]: "Fecha de cierre del ejercicio", [T.parametros.fields.valor]: "02-29" });
    const res2 = await cargarDiario(q(), "pagina");
    expect(res2).toMatchObject({ ok: false, status: 500, error: expect.stringContaining("02-29") });
  });

  it("numerarAsientos y el Diario coinciden (pureza): mismo orden que compararAsientos", () => {
    const cab = (id: string, fecha: string, createdTime: string) => ({ id, fecha, createdTime, estado: "Vigente", concepto: "", origen: "Venta", clase: "Normal", lineas: [], origenId: null, numero: null, ejercicio: null });
    const lista = [cab("recB0000000000002", "2026-07-01", "2026-07-01T10:00:00Z"), cab("recB0000000000001", "2026-06-30", "2026-07-02T10:00:00Z"), cab("recA0000000000001", "2026-07-01", "2026-07-01T10:00:00Z")];
    const filtrados = diario.filtrarAsientos(lista, { desde: "2026-01-01", hasta: "2026-12-31" }, { origen: null, clase: "todas", cuenta: null, un: null, proyecto: null }, null);
    expect(filtrados.map((x) => x.id)).toEqual(["recB0000000000001", "recA0000000000001", "recB0000000000002"]);
    const n = numerarAsientos(lista, "06-30");
    if (!n.ok) throw new Error(n.error);
    expect(filtrados.map((x) => n.data.get(x.id))).toEqual([
      { ejercicio: 2026, numero: 1 },
      { ejercicio: 2027, numero: 1 },
      { ejercicio: 2027, numero: 2 },
    ]);
  });
});

// ── Filtros ─────────────────────────────────────────────────────────────────

describe("Diario · filtros", () => {
  it("Clase por defecto = Normal: el rubro 6 (No documentado) queda afuera; se puede pedir solo ese o todas", async () => {
    const a = base();
    const normal = await cargar();
    expect(normal.filtros.clase).toBe("normal");
    expect(normal.items.map((x) => x.id)).not.toContain(a.nd);
    expect(normal.items.every((x) => x.clase === "Normal")).toBe(true);
    expect((await cargar({ clase: "no-documentado" })).items.map((x) => x.id)).toEqual([a.nd]);
    expect((await cargar({ clase: "todas" })).items.map((x) => x.id)).toContain(a.nd);
    expect((await cargar({ clase: "todas" })).cantidad).toBe(normal.cantidad + 1);
  });

  it("Fecha desde/hasta (las dos incluidas); sin fechas → mes actual", async () => {
    base();
    expect(conceptos(await cargar({ desde: "2026-07-01", hasta: "2026-07-05" }))).toEqual(["QA compra 01/07", "QA nota de crédito"]);
    expect(conceptos(await cargar({ desde: "2026-06-30", hasta: "2026-06-30" }))).toEqual(["QA venta 30/06 (A)", "QA venta 30/06 (B)"]);
    const sinFechas = await cargarDiario(diario.queryDiario(() => null), "pagina", new Date("2026-07-15T12:00:00Z"));
    if (!sinFechas.ok) throw new Error(sinFechas.error);
    expect(sinFechas.data.range).toEqual({ desde: "2026-07-01", hasta: "2026-07-31" });
    expect(conceptos(sinFechas.data)).toEqual(["QA compra 01/07", "QA nota de crédito", "QA cobranza USD"]);
  });

  it("Origen", async () => {
    base();
    expect(conceptos(await cargar({ origen: "Compra" }))).toEqual(["QA compra 01/07"]);
    expect(conceptos(await cargar({ origen: "Tesorería" }))).toEqual(["QA cobranza USD"]);
    expect(conceptos(await cargar({ origen: "Tesorería", clase: "todas" }))).toEqual(["QA cobranza USD", "QA gasto no documentado"]);
    expect((await cargar({ origen: "Apertura" })).items).toEqual([]);
  });

  it("Cuenta: el asiento entero (todas sus líneas) si alguna línea es de esa cuenta", async () => {
    base();
    const d = await cargar({ cuenta: ids.bancoUsd });
    expect(conceptos(d)).toEqual(["QA cobranza USD"]);
    expect(d.items[0].lineas).toHaveLength(2);
    expect(conceptos(await cargar({ cuenta: ids.iva }))).toEqual(["QA venta agosto", "QA venta 30/06 (B)", "QA nota de crédito"]);
    expect(conceptos(await cargar({ cuenta: ids.nd }))).toEqual([]); // rubro 6 con la Clase por defecto
    expect(conceptos(await cargar({ cuenta: ids.nd, clase: "todas" }))).toEqual(["QA gasto no documentado"]);
  });

  it("UN y Proyecto", async () => {
    base();
    expect(conceptos(await cargar({ un: ids.unB }))).toEqual(["QA venta 30/06 (B)", "QA compra 01/07"]);
    expect(conceptos(await cargar({ proyecto: ids.proyB }))).toEqual(["QA venta 30/06 (A)", "QA venta 30/06 (B)"]);
  });

  it("combinados: los filtros de línea se cumplen en la MISMA línea; con Fecha, Origen y Clase", async () => {
    base();
    // UN A + Proyecto B: solo la línea de ventas del 30/06 (A). (La venta de agosto tiene UN A con Proyecto A.)
    expect(conceptos(await cargar({ un: ids.unA, proyecto: ids.proyB }))).toEqual(["QA venta 30/06 (A)"]);
    // Cuenta Ventas + UN A + Proyecto A: agosto y la nota de crédito.
    expect(conceptos(await cargar({ cuenta: ids.ventas, un: ids.unA, proyecto: ids.proyA }))).toEqual(["QA venta agosto", "QA nota de crédito"]);
    // Cuenta Gasto + UN A: ninguna línea cumple las dos (el gasto es de UN B).
    expect(conceptos(await cargar({ cuenta: ids.gasto, un: ids.unA }))).toEqual([]);
    expect(conceptos(await cargar({ cuenta: ids.deudores, desde: "2026-07-01", hasta: "2026-07-31", origen: "Venta" }))).toEqual(["QA nota de crédito"]);
    expect(conceptos(await cargar({ un: ids.unA, clase: "todas", origen: "Tesorería" }))).toEqual(["QA gasto no documentado"]);
  });

  it("valores inválidos → 400 (origen, clase, IDs, página, fechas)", async () => {
    base();
    for (const over of [{ origen: "Otro" }, { clase: "x" }, { cuenta: "abc" }, { un: "rec1" }, { proyecto: "x" }, { pagina: "0" }, { pagina: "1.5" }, { desde: "2026-02-30", hasta: "2026-03-01" }, { desde: "2026-03-01", hasta: "2026-02-01" }]) {
      const res = await cargarDiario(q(over), "pagina");
      expect(res, JSON.stringify(over)).toMatchObject({ ok: false, status: 400 });
    }
  });

  it("un Maestro de filtro que no existe → sin resultados (no error)", async () => {
    base();
    expect((await cargar({ cuenta: "recNOEXISTE000000" })).items).toEqual([]);
  });
});

// ── Líneas, totales y vista ─────────────────────────────────────────────────

describe("Diario · líneas, totales, notas de crédito y USD", () => {
  it("toda vista balancea: Σ Debe = Σ Haber en centavos enteros, más de dos líneas en orden de «Orden»", async () => {
    const a = base();
    const d = await cargar({ clase: "todas" });
    for (const x of d.items) {
      expect(Number.isInteger(x.totalDebe)).toBe(true);
      expect(x.totalDebe).toBe(x.totalHaber);
      expect(x.totalDebe).toBe(x.lineas.reduce((s, l) => s + l.debe, 0));
      expect(x.incompleto).toBe(false);
    }
    const viejo = d.items.find((x) => x.id === a.viejo)!;
    expect(viejo.lineas.map((l) => [l.cuenta, l.debe, l.haber])).toEqual([
      ["1.1.3.01 QA Deudores por ventas", 12100, 0],
      ["4.1.1.01 QA Ingresos por servicios", 0, 10000],
      ["2.1.3.01 QA IVA Débito Fiscal", 0, 2100],
    ]);
    expect(viejo.lineas[0].tercero).toBe("QA Cliente SA");
    expect(viejo.lineas[1]).toMatchObject({ un: "QA UN Agencia", proyecto: "QA-P1 Web" });
    expect(viejo.totalDebe).toBe(12100);
  });

  it("nota de crédito: lados invertidos (Ventas al Debe, Deudores al Haber) y balancea", async () => {
    const a = base();
    const nc = (await cargar()).items.find((x) => x.id === a.nc)!;
    expect(nc.lineas.map((l) => [l.cuenta.split(" ")[0], l.debe, l.haber])).toEqual([
      ["4.1.1.01", 10000, 0],
      ["2.1.3.01", 2100, 0],
      ["1.1.3.01", 0, 12100],
    ]);
    expect([nc.totalDebe, nc.totalHaber]).toEqual([12100, 12100]);
  });

  it("USD: moneda, importe original y TC por línea; Debe/Haber en pesos", async () => {
    const a = base();
    const usd = (await cargar()).items.find((x) => x.id === a.usd)!;
    expect(usd.lineas.map((l) => [l.moneda, l.importeOriginal, l.tc, l.debe, l.haber])).toEqual([
      ["USD", 10000, 1050.5, 10505000, 0],
      ["USD", 10000, 1050.5, 0, 10505000],
    ]);
    const filas = diario.filasDiario([usd]);
    const col = (k: string) => diario.COLUMNAS_DIARIO.findIndex((c) => c.key === k);
    expect(diario.mostrarCelda("rate", filas[0].celdas[col("tc")])).toBe("1.050,5");
    expect(diario.mostrarCelda("money", filas[0].celdas[col("debe")])).toBe("105.050,00");
    expect(diario.mostrarCelda("money", filas[0].celdas[col("importeOriginal")])).toBe("100,00");
    expect(filas[0].celdas[col("fecha")]).toBe("10/07/2026");
  });

  it("una línea con un importe faltante marca el asiento como incompleto (nunca se toma como 0 en silencio)", () => {
    const cab = { id: "recX0000000000001", createdTime: "2026-01-01T00:00:00Z", fecha: "2026-07-01", concepto: "x", origen: "Venta", estado: "Vigente", clase: "Normal", lineas: ["recL0000000000001", "recL0000000000002", "recL0000000000003"], origenId: null, numero: 1, ejercicio: 2027 };
    const l = (id: string, debe: number | null, haber: number | null) => ({ id, asiento: [cab.id], orden: 1, cuenta: null, debe, haber, moneda: "ARS", importeOriginal: null, tc: 1, un: null, proyecto: null, cliente: null, proveedor: null });
    const refs = { cuentas: new Map(), unidades: new Map(), proyectos: new Map(), clientes: new Map(), proveedores: new Map() };
    expect(diario.armarAsiento(cab, [l("recL0000000000001", 100, 0), l("recL0000000000002", 0, 100)], refs).incompleto).toBe(true); // falta una línea
    expect(diario.armarAsiento(cab, [l("recL0000000000001", 100, 0), l("recL0000000000002", null, 100), l("recL0000000000003", 0, 0)], refs).incompleto).toBe(true);
    expect(diario.armarAsiento({ ...cab, lineas: cab.lineas.slice(0, 2) }, [l("recL0000000000001", 100, 0), l("recL0000000000002", 0, 100)], refs).incompleto).toBe(false);
  });

  it("totalesLineas suma centavos enteros; lineasQueCumplen intersecta; paginar recorta", () => {
    expect(diario.totalesLineas([{ debe: 1, haber: 0 }, { debe: 2, haber: 0 }, { debe: 0, haber: 3 }])).toEqual({ debe: 3, haber: 3 });
    expect(diario.lineasQueCumplen([null, null])).toBeNull();
    expect([...diario.lineasQueCumplen([new Set(["a", "b", "c"]), null, new Set(["b", "c", "d"])])!]).toEqual(["b", "c"]);
    const p = diario.paginar(Array.from({ length: 120 }, (_, i) => i), 3);
    expect(p).toMatchObject({ pagina: 3, paginas: 3, cantidad: 120 });
    expect(p.items).toEqual(Array.from({ length: 20 }, (_, i) => 100 + i));
    expect(diario.paginar([], 1)).toEqual({ items: [], pagina: 1, paginas: 1, cantidad: 0 });
    expect(diario.paginar([1, 2], 9)).toMatchObject({ pagina: 1, items: [1, 2] });
  });
});

// ── Paginación y costo ──────────────────────────────────────────────────────

describe("Diario · paginación (50 por página) y lecturas", () => {
  function muchos(n: number) {
    for (let i = 0; i < n; i++) {
      const dia = String(1 + (i % 28)).padStart(2, "0");
      asiento({ fecha: `2026-08-${dia}`, concepto: `QA ${String(i).padStart(3, "0")}`, creado: creado(), lineas: [{ cuenta: ids.deudores, debe: 10 + i, orden: 1 }, { cuenta: ids.ventas, haber: 10 + i, orden: 2 }] });
    }
  }

  it("55 asientos → página 1 con 50 y página 2 con 5, en orden; una página que no existe → la última", async () => {
    muchos(55);
    const p1 = await cargar({ desde: "2026-08-01", hasta: "2026-08-31" });
    expect([p1.items.length, p1.pagina, p1.paginas, p1.cantidad]).toEqual([50, 1, 2, 55]);
    const p2 = await cargar({ desde: "2026-08-01", hasta: "2026-08-31", pagina: "2" });
    expect([p2.items.length, p2.pagina]).toEqual([5, 2]);
    expect(p2.items.map((x) => x.numero)).toEqual(["2027/51", "2027/52", "2027/53", "2027/54", "2027/55"]);
    const p9 = await cargar({ desde: "2026-08-01", hasta: "2026-08-31", pagina: "9" });
    expect(p9.pagina).toBe(2);
    const fechas = [...p1.items, ...p2.items].map((x) => x.fecha!);
    expect(fechas).toEqual([...fechas].sort());
  });

  it("solo se leen las líneas de los asientos de la página (nunca la tabla de líneas entera) y no se escribe nada", async () => {
    muchos(55);
    fake.calls.length = 0;
    const p2 = await cargar({ desde: "2026-08-01", hasta: "2026-08-31", pagina: "2" });
    const lecturasLineas = fake.calls.filter((c) => c.method === "list" && c.tableId === L.id);
    expect(lecturasLineas.length).toBe(1); // 10 líneas → 1 pedido
    const formula = String((lecturasLineas[0].options as { filterByFormula?: unknown }).filterByFormula);
    const pedidas = [...formula.matchAll(/rec[A-Za-z0-9]{14}/g)].map((m) => m[0]).sort();
    expect(pedidas).toEqual(p2.items.flatMap((x) => x.lineas.map((l) => l.id)).sort());
    expect(lecturasLineas.every((c) => (c.options as { filterByFormula?: unknown }).filterByFormula)).toBe(true);
    // Un filtro de línea lee el inverso del Maestro (1 pedido), no las líneas.
    fake.calls.length = 0;
    await cargar({ desde: "2026-08-01", hasta: "2026-08-31", cuenta: ids.ventas });
    expect(fake.calls.filter((c) => c.method === "list" && c.tableId === P.id && String((c.options as { filterByFormula?: unknown }).filterByFormula ?? "").includes(ids.ventas))).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "list" && c.tableId === L.id)).toHaveLength(2); // las 100 líneas de los 50 asientos de la página: 2 pedidos de 50
    expect(writes()).toEqual([]);
  });

  it("resultado vacío: sin asientos, una sola página y el Excel con el aviso", async () => {
    base();
    const d = await cargar({ desde: "2024-01-01", hasta: "2024-01-31" });
    expect(d).toMatchObject({ items: [], cantidad: 0, pagina: 1, paginas: 1 });
    const sheet = diarioToSheet(d);
    expect(sheet.rows.at(-1)).toEqual([diario.DIARIO_MESSAGES.vacio]);
  });
});

// ── Excel = pantalla ────────────────────────────────────────────────────────

async function loginAs(userId: string) {
  cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
}
async function call(file: string, method: string, path = "/api/x", params: Record<string, string> = {}) {
  const cookie = cookieJar.get(SESSION_COOKIE);
  const req = new NextRequest(`http://localhost${path}`, { method, headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
  return ROUTES[file][method](req, { params: Promise.resolve(params) });
}

describe("Diario · el Excel es la pantalla", () => {
  it.each([{}, { clase: "todas" }, { cuenta: "deudores" }, { un: "unA", proyecto: "proyB" }, { origen: "Tesorería", clase: "todas" }, { desde: "2026-07-01", hasta: "2026-07-31" }])("mismos filtros %o → mismas filas (todas las páginas de la API = el Excel)", async (over) => {
    base();
    await loginAs(ids.admin);
    const params = new URLSearchParams({ desde: "2025-07-01", hasta: "2026-12-31", ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, ids[v as string] ?? (v as string)])) });
    const json = await (await call(LISTA, "GET", `/api/admin/contabilidad/diario?${params}`)).json();
    expect(json.ok).toBe(true);
    const res = await call(EXCEL, "GET", `/api/admin/contabilidad/diario/excel?${params}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="Diario_\d{8}_\d{8}\.xlsx"$/);
    const rows = readFirstSheet(new Uint8Array(await res.arrayBuffer()));
    expect(rows[0][0]).toBe("Diario");
    expect(rows[3]).toEqual(diario.COLUMNAS_DIARIO.map((c) => c.label));
    const esperado = diario.filasDiario(json.items).map((f) =>
      f.celdas.map((v, i) => (v === null || v === "" ? null : typeof v === "number" && diario.COLUMNAS_DIARIO[i].tipo === "money" ? v / 100 : v)),
    );
    const cuerpo = rows.slice(4).map((r) => diario.COLUMNAS_DIARIO.map((_, i) => r[i] ?? null));
    if (json.items.length === 0) expect(cuerpo).toEqual([[diario.DIARIO_MESSAGES.vacio, ...Array(diario.COLUMNAS_DIARIO.length - 1).fill(null)]]);
    else expect(cuerpo).toEqual(esperado);
    expect(writes()).toEqual([]);
  });

  it("el Excel trae TODOS los asientos filtrados (no solo la página); la pantalla, la página", async () => {
    for (let i = 0; i < 52; i++) asiento({ fecha: "2026-09-01", concepto: `QA ${i}`, creado: creado(), lineas: [{ cuenta: ids.deudores, debe: 1, orden: 1 }, { cuenta: ids.ventas, haber: 1, orden: 2 }] });
    const pantalla = await cargar({ desde: "2026-09-01", hasta: "2026-09-30" });
    const excel = await cargar({ desde: "2026-09-01", hasta: "2026-09-30" }, "todo");
    expect(pantalla.items).toHaveLength(50);
    expect(excel.items).toHaveLength(52);
    expect(diario.filasDiario(excel.items).slice(0, diario.filasDiario(pantalla.items).length)).toEqual(diario.filasDiario(pantalla.items));
  });

  it("más de 5.000 asientos para el Excel → 400 con el mensaje, sin leer líneas; la pantalla sigue paginando", async () => {
    // Se cargan directo (sin el link inverso del fake, que es cuadrático): asientos sin líneas alcanzan para el tope.
    for (let i = 0; i <= diario.MAX_ASIENTOS_EXCEL; i++) {
      fake.rows(A.id).push({ id: `recT${String(i).padStart(13, "0")}`, createdTime: "2026-09-01T00:00:00.000Z", fields: { [A.fields.fecha]: "2026-09-02", [A.fields.concepto]: `QA ${i}`, [A.fields.origen]: "Venta", [A.fields.clase]: "Normal", [A.fields.estado]: "Vigente" } });
    }
    fake.calls.length = 0;
    const res = await cargarDiario(q({ desde: "2026-09-01", hasta: "2026-09-30" }), "todo");
    expect(res).toEqual({ ok: false, status: 400, error: diario.DIARIO_MESSAGES.demasiados });
    expect(diario.DIARIO_MESSAGES.demasiados).toContain("5.000");
    expect(fake.calls.some((c) => c.tableId === L.id)).toBe(false);
    const pantalla = await cargar({ desde: "2026-09-01", hasta: "2026-09-30" });
    expect([pantalla.items.length, pantalla.cantidad, pantalla.paginas]).toEqual([50, 5001, 101]);
  });
});

// ── Un asiento ──────────────────────────────────────────────────────────────

describe("Ver asiento · detalle por ID", () => {
  it("Vigente: número, fecha, concepto, origen (texto: no hay ruta de detalle), líneas y totales", async () => {
    const a = base();
    const res = await cargarAsiento(a.junioB);
    if (!res.ok) throw new Error(res.error);
    expect(res.data.asiento).toMatchObject({ numero: "2026/3", fecha: "2026-06-30", concepto: "QA venta 30/06 (B)", origen: "Venta", origenRuta: null, estado: "Vigente", totalDebe: 24200, totalHaber: 24200 });
    expect(res.data.asiento.lineas.map((l) => l.cuenta.split(" ")[0])).toEqual(["1.1.3.01", "4.1.1.01", "2.1.3.01"]);
  });

  it("Anulado: sin número; inexistente o ID inválido → 404", async () => {
    const a = base();
    const anulado = await cargarAsiento(a.anulado);
    expect(anulado.ok && anulado.data.asiento).toMatchObject({ numero: null, estado: "Anulado" });
    expect(await cargarAsiento("recNOEXISTE000000")).toMatchObject({ ok: false, status: 404 });
    expect(await cargarAsiento("nada")).toMatchObject({ ok: false, status: 404 });
  });

  it("GET /api/admin/contabilidad/asientos/:id (Admin) devuelve el mismo detalle; sin escribir", async () => {
    const a = base();
    await loginAs(ids.admin);
    const res = await call(UNO, "GET", "/api/x", { id: a.usd });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = await res.json();
    const directo = await cargarAsiento(a.usd);
    expect(json.asiento).toEqual(directo.ok && directo.data.asiento);
    expect(writes()).toEqual([]);
  });

  it("ninguna ruta de detalle de origen existe hoy: el origen va como texto", () => {
    expect(Object.values(diario.RUTA_DETALLE_ORIGEN).every((r) => r === null)).toBe(true);
    expect(diario.rutaOrigen("Venta", "recV0000000000001")).toBeNull();
  });
});

// ── Acceso y menú ───────────────────────────────────────────────────────────

/** Los textos de un árbol de elementos (sin renderizar). */
function textoDe(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textoDe).join(" ");
  if (node && typeof node === "object" && "props" in node) return textoDe((node as { props: { children?: unknown } }).props.children);
  return "";
}

describe("Contabilidad · solo Admin", () => {
  const endpoints = Object.entries(ROUTES).flatMap(([file, mod]) => HTTP.filter((m) => typeof mod[m] === "function").map((m) => ({ file, method: m })));

  it("las rutas son exactamente GET diario, diario/excel, asientos/[id], mayores, mayores/excel, balance y balance/excel (todas GET)", () => {
    const extra = ["mayores", "mayores/excel", "balance", "balance/excel"].map((r) => `GET /app/api/admin/contabilidad/${r}/route.ts`);
    expect(endpoints.map((e) => `${e.method} ${e.file}`).sort()).toEqual([`GET ${EXCEL}`, `GET ${LISTA}`, `GET ${UNO}`, ...extra].sort());
  });

  it.each(endpoints)("$method $file: Empleado y Cliente → 403 (no-store) sin leer asientos; sin sesión → 401", async ({ file, method }) => {
    base();
    for (const who of [ids.eva, ids.cli]) {
      await loginAs(who);
      fake.calls.length = 0;
      const res = await call(file, method, "/api/x?desde=2026-07-01&hasta=2026-07-31", { id: ids.admin });
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(fake.calls.some((c) => ([A.id, L.id, P.id] as string[]).includes(c.tableId))).toBe(false);
    }
    cookieJar.clear();
    expect((await call(file, method)).status).toBe(401);
    expect(writes()).toEqual([]);
  });

  it("páginas: Empleado → /mis-horas, Cliente → /cliente/horas; Admin ve el Diario y el asiento", async () => {
    const a = base();
    for (const [who, to] of [
      [ids.eva, "/mis-horas"],
      [ids.cli, "/cliente/horas"],
    ]) {
      await loginAs(who);
      await expect(DiarioPage({})).rejects.toThrow(`REDIRECT ${to}`);
      await expect(AsientoPage({ params: Promise.resolve({ id: a.usd }) })).rejects.toThrow(`REDIRECT ${to}`);
    }
    await loginAs(ids.admin);
    const el = await DiarioPage({ searchParams: Promise.resolve({ desde: "2026-07-01", hasta: "2026-07-31" }) });
    expect(el.props.initial.items.map((x: { concepto: string }) => x.concepto)).toEqual(["QA compra 01/07", "QA nota de crédito", "QA cobranza USD"]);
    const err = await DiarioPage({ searchParams: Promise.resolve({ clase: "nada" }) });
    expect(textoDe(err)).toContain(diario.DIARIO_MESSAGES.filtro);
    const page = await AsientoPage({ params: Promise.resolve({ id: a.usd }) });
    expect(textoDe(page)).toContain("Asiento 2027/3");
    expect(writes()).toEqual([]);
  });

  it("menú: «Contabilidad» solo en Admin, con Diario, Mayores y Balance (sin links muertos) y una página por link", () => {
    const grupo = NAV_BY_ROLE.Admin.find((i) => i.label === "Contabilidad");
    expect(grupo).toMatchObject({ href: "/contabilidad" });
    expect(grupo && "children" in grupo && grupo.children.map((c) => c.href)).toEqual(["/contabilidad/diario", "/contabilidad/mayores", "/contabilidad/balance"]);
    expect(CONTABILIDAD_NAV.map((c) => c.label)).toEqual(["Diario", "Mayores", "Balance"]);
    for (const role of ["Empleado", "Cliente"] as const) expect(JSON.stringify(NAV_BY_ROLE[role])).not.toContain("/contabilidad");
    for (const href of ["/contabilidad", ...CONTABILIDAD_NAV.map((c) => c.href)]) expect(existsSync(join(ROOT, "app/(admin)", href, "page.tsx")), href).toBe(true);
  });
});
