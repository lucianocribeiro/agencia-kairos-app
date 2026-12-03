/**
 * CC-F6-06c1: Cobranzas, servidor. Las rutas reales (pendientes y alta) + servicio + motor contable contra el
 * Airtable falso estricto, con falla inyectada en cada paso. Datos sintéticos.
 */
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { AirtableError } from "@/lib/airtable/errors";
import { lineasDe, sembrarContabilidad } from "./contable-fixture";
import { createFakeAirtable } from "./fake-airtable";

const SECRET = "a".repeat(44);
const fake = createFakeAirtable();
const cookieJar = new Map<string, string>();
/** Pausa a medida: corre antes de cada llamada al cliente. */
let pausa: ((metodo: string, args: unknown[]) => Promise<void> | void) | null = null;
const cliente = new Proxy(fake.client, {
  get(target, key: string) {
    const f = (target as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[key];
    return async (...args: unknown[]) => {
      await pausa?.(key, args);
      return f.apply(target, args);
    };
  },
});
const meses = vi.hoisted(() => ({ llamadas: [] as string[], cerrado: null as string | null }));

vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => cliente }));
vi.mock("@/lib/contabilidad/server/cierre", () => ({
  verificarMesAbierto: async (fecha: string) => {
    meses.llamadas.push(fecha);
    return meses.cerrado ? { ok: false as const, error: meses.cerrado } : { ok: true as const };
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined) }),
}));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), connection: async () => {} }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SESSION_SECRET: SECRET, AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }) }));

const { SESSION_COOKIE } = await import("@/lib/auth/constants");
const { signSessionToken } = await import("@/lib/auth/token");
const { passwordFingerprint } = await import("@/lib/auth/password-hash");
const { clearUserCache } = await import("@/lib/auth/user-cache");
const pendientesRoute = await import("@/app/api/admin/tesoreria/pendientes/route");
const cobranzasRoute = await import("@/app/api/admin/tesoreria/cobranzas/route");
const tesoreriaRoute = await import("@/app/api/admin/tesoreria/route");
const movimientoRoute = await import("@/app/api/admin/tesoreria/[id]/route");
const balanceRoute = await import("@/app/api/admin/contabilidad/balance/route");
const { COBRANZA_MESSAGES: M, MAX_PEDIDOS, olvidarPedidos, pendientesDeCobranza, registrarCobranza, VIGENCIA_EN_CURSO_MS, VIGENCIA_PEDIDO_MS } = await import("@/lib/contabilidad/server/cobranzas");
const { APLICACIONES_MESSAGES } = await import("@/lib/contabilidad/server/aplicaciones");
const { guardarAsiento } = await import("@/lib/contabilidad/server/asientos");
const { WRITE_MESSAGES } = await import("@/lib/abm/server/compensation");
const { MOVIMIENTO_CONTABLE_MESSAGES } = await import("@/lib/contabilidad/server/movimientos-contables");
const { MAX_VENTAS_POR_COBRANZA } = await import("@/lib/contabilidad/cobranzas");
const { leerFilaGuardada } = await import("@/lib/contabilidad/aplicaciones");
const { problemasDeCobranzas } = await import("@/lib/contabilidad/verificar-cobranzas");
const { toCuenta } = await import("@/lib/contabilidad/server/asientos");
const { cargarMovimientos } = await import("@/lib/reportes/server/load");
const { calcularSaldos } = await import("@/lib/reportes/saldos");
const { TIPOS_OPERACION } = await import("@/lib/tipos-operacion");
const { AUTH_MESSAGES, AuthError } = await import("@/lib/auth/guards");

const T = TABLES;
const V = T.ventas.fields;
const F = T.tesoreria.fields;
const AP = T.aplicaciones;
const A = T.asientos.fields;
const L = T.lineasAsiento.fields;
const U = T.usuarios.fields;
const FECHA = "2026-10-20";

let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash("clave-de-prueba", 4);
});

let ids: Record<string, string>;
let cuentas: Record<string, string>;
beforeEach(() => {
  fake.reset();
  pausa = null;
  meses.llamadas.length = 0;
  meses.cerrado = null;
  cookieJar.clear();
  clearUserCache();
  olvidarPedidos();
  vi.spyOn(console, "error").mockImplementation(() => {});
  cuentas = sembrarContabilidad(fake);
  fake.linkInverse(T.ventas.id, V.cliente, T.clientes.id, T.clientes.fields.ventas);
  fake.linkInverse(T.tesoreria.id, F.cliente, T.clientes.id, T.clientes.fields.tesoreria);
  const tipo = (codigo: number, signo: number) => fake.seed(T.tiposComprobante.id, { [T.tiposComprobante.fields.codigo]: codigo, [T.tiposComprobante.fields.signo]: signo });
  const user = (email: string, rol: string) =>
    fake.seed(T.usuarios.id, { [U.nombre]: email, [U.email]: email, [U.rol]: rol, [U.sigla]: email.slice(0, 2).toUpperCase(), [U.estado]: "Activo", [U.debeCambiarPassword]: false, [U.passwordHash]: hash });
  const nuevoCliente = (nombre: string) => fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: nombre, [T.clientes.fields.estado]: "Activo" });
  ids = {
    admin: user("ana@kairos.test", "Admin"),
    empleado: user("eva@kairos.test", "Empleado"),
    rolCliente: user("cli@kairos.test", "Cliente"),
    factC: tipo(11, 1),
    ncC: tipo(13, -1),
    clienteA: nuevoCliente("QA Cliente A"),
    clienteB: nuevoCliente("QA Cliente B"),
    cuentaVieja: fake.seed(T.cuentas.id, { [T.cuentas.fields.nombre]: "Banco viejo", [T.cuentas.fields.moneda]: "ARS", [T.cuentas.fields.saldoInicial]: 100 }),
  };
});

async function loginAs(userId: string) {
  cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
}
function req(method: string, url: string, body?: unknown) {
  const cookie = cookieJar.get(SESSION_COOKIE);
  return new NextRequest(`http://localhost${url}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    headers: { "content-type": "application/json", ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}) },
  });
}
const json = async (res: Response) => ({ status: res.status, headers: res.headers, json: (await res.json()) as Record<string, any> }); // eslint-disable-line @typescript-eslint/no-explicit-any
const ctx = { params: Promise.resolve({}) };
const pendientes = async (qs: string) => json(await pendientesRoute.GET(req("GET", `/api/admin/tesoreria/pendientes?${qs}`), ctx));
const post = async (body: unknown) => json(await cobranzasRoute.POST(req("POST", "/api/admin/tesoreria/cobranzas", body), ctx));

let n = 0;
let u = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++u).padStart(12, "0")}`;
const txt = (centavos: number) => (centavos / 100).toFixed(2).replace(".", ",");

function ventaSinAsiento(over: Record<string, unknown> = {}) {
  n++;
  return fake.seed(T.ventas.id, {
    [V.fecha]: "2026-10-05",
    [V.tipo]: "11 - Factura C",
    [V.tipoComprobante]: [ids.factC],
    [V.puntoVenta]: 2,
    [V.numeroDesde]: n,
    [V.moneda]: "$",
    [V.impTotal]: 1000,
    [V.cliente]: [ids.clienteA],
    ...over,
  });
}
/** Una Venta con su asiento Vigente (Deudores / Otros ingresos), como la deja la contabilidad de Ventas. */
async function venta(opciones: { total?: number; usd?: number; cliente?: string; over?: Record<string, unknown> } = {}) {
  const cl = opciones.cliente ?? ids.clienteA;
  const total = opciones.total ?? 1000;
  const tc = opciones.usd;
  const id = ventaSinAsiento({ [V.impTotal]: total, [V.cliente]: [cl], [V.categoriaCuenta]: [cuentas["4.2.1.03"]], ...(tc ? { [V.moneda]: "DOL", [V.tipoCambio]: tc } : {}), ...opciones.over });
  const original = Math.round(total * 100);
  const ars = tc ? Math.round(total * tc * 100) : original;
  const sin = { unidadNegocio: null, proyecto: null, cliente: null, proveedor: null };
  const r = await guardarAsiento(
    {
      fecha: "2026-10-05",
      concepto: "Venta",
      origen: { origen: "Venta" },
      vinculos: { venta: [id], compra: [], tesoreria: [] },
      lineas: [
        { ...sin, orden: 1, cuenta: cuentas["1.1.2.01"], debe: ars, haber: 0, monedaOriginal: tc ? "USD" : "ARS", importeOriginal: original, tc: tc ?? 1, cliente: cl },
        { ...sin, orden: 2, cuenta: cuentas["4.2.1.03"], debe: 0, haber: ars, monedaOriginal: "ARS", importeOriginal: ars, tc: 1 },
      ],
    },
    { email: "ana@kairos.test" },
    { sleep: async () => {} },
  );
  if (!r.ok) throw new Error(r.error);
  return id;
}

/** El cuerpo de una cobranza; importes en centavos. */
function cuerpo(aplicaciones: [string, number][], extra: Record<string, unknown> = {}) {
  const total = aplicaciones.reduce((s, [, i]) => s + i, 0);
  return { requestId: uuid(), fecha: FECHA, clienteId: ids.clienteA, cuentaId: cuentas["1.1.1.03"], importe: txt(total), aplicaciones: aplicaciones.map(([ventaId, importe]) => ({ ventaId, importe: txt(importe) })), ...extra };
}
const ret = (codigo: string, centavos: number) => ({ cuentaId: cuentas[codigo], importe: txt(centavos) });

const movimientos = () => fake.rows(T.tesoreria.id);
const aplicaciones = () => fake.rows(AP.id);
const asientosDeTesoreria = () => fake.rows(T.asientos.id).filter((a) => ((a.fields[A.tesoreria] as string[] | undefined) ?? []).length > 0);
const campos = (tableId: string, id: string) => fake.rows(tableId).find((r) => r.id === id)?.fields;
const codigoDe = (id: string) => Object.entries(cuentas).find(([, v]) => v === id)![0];
const lineas = (asientoId: string) => lineasDe(fake, asientoId).map((l) => [codigoDe((l.fields[L.cuenta] as string[])[0]), l.fields[L.debe] ?? 0, l.fields[L.haber] ?? 0, l.fields[L.monedaOriginal], l.fields[L.importeMonedaOriginal], l.fields[L.tc]]);
const escrituras = (desde: number) => fake.calls.slice(desde).filter((c) => c.method !== "list");
/** Lo que no puede cambiar si una cobranza falla. */
const foto = () => JSON.stringify([T.tesoreria.id, T.asientos.id, T.lineasAsiento.id, AP.id, T.ventas.id].map((t) => fake.rows(t).map((r) => [r.id, r.fields])));

/** Los problemas que `--verify` informaría sobre lo que quedó en la base falsa. */
function verificar() {
  const uno = (v: unknown) => (Array.isArray(v) ? ((v[0] as string) ?? null) : null);
  const lista = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
  const filas = aplicaciones().map((r) => leerFilaGuardada(r.id, { importe: r.fields[AP.fields.importeAplicado], movimiento: r.fields[AP.fields.movimientoTesoreria], venta: r.fields[AP.fields.venta], compra: r.fields[AP.fields.compra] })!);
  return problemasDeCobranzas(
    movimientos().filter((m) => m.fields[F.tipoContable] === "Cobranza").map((m) => ({ id: m.id, fecha: m.fields[F.fecha], movimiento: m.fields[F.movimiento], importe: m.fields[F.importe], tcAsignado: m.fields[F.tcAsignado], cuentaContable: lista(m.fields[F.cuentaContable]), cliente: lista(m.fields[F.cliente]) })),
    {
      aplicaciones: filas,
      cuentas: fake.rows(T.planDeCuentas.id).map((r) => toCuenta({ ...r })),
      ventas: fake.rows(T.ventas.id).map((r) => ({ tipo: "venta" as const, id: r.id, moneda: r.fields[V.moneda], tipoCambio: r.fields[V.tipoCambio], impTotal: r.fields[V.impTotal], signo: uno(r.fields[V.tipoComprobante]) === ids.ncC ? -1 : 1, conCuenta: true, cliente: uno(r.fields[V.cliente]) })),
      asientos: asientosDeTesoreria().map((a) => ({
        id: a.id,
        movimiento: uno(a.fields[A.tesoreria])!,
        fecha: a.fields[A.fecha],
        origen: a.fields[A.origen],
        estado: a.fields[A.estado],
        lineas: lineasDe(fake, a.id).map((l) => ({ orden: l.fields[L.orden] as number, cuenta: uno(l.fields[L.cuenta]), debe: (l.fields[L.debe] as number) ?? null, haber: (l.fields[L.haber] as number) ?? null, monedaOriginal: l.fields[L.monedaOriginal] as string, importeOriginal: l.fields[L.importeMonedaOriginal] as number, tc: l.fields[L.tc] as number, unidadNegocio: uno(l.fields[L.unidadNegocio]), proyecto: uno(l.fields[L.proyecto]), cliente: uno(l.fields[L.cliente]), proveedor: uno(l.fields[L.proveedor]) })),
      })),
    },
  );
}

async function cobrar(body: Record<string, unknown>) {
  await loginAs(ids.admin);
  const r = await post(body);
  expect(r.json.error).toBeUndefined();
  expect(r.status).toBe(201);
  return r.json;
}
async function rechazo(body: Record<string, unknown>, status: number, error?: string) {
  await loginAs(ids.admin);
  const antes = foto();
  const m = fake.calls.length;
  const r = await post(body);
  expect(r.status).toBe(status);
  if (error) expect(r.json.error).toBe(error);
  expect(escrituras(m)).toEqual([]);
  expect(foto()).toBe(antes);
  return r.json;
}

// ── Pendientes ───────────────────────────────────────────────────────────────

describe("GET /api/admin/tesoreria/pendientes", () => {
  it("separa las cobrables (centavos, en su moneda) de las no disponibles con motivo; no-store; una sola lectura de Aplicaciones; no escribe", async () => {
    const parcial = await venta({ total: 1000 });
    const usd = await venta({ total: 100, usd: 1000.5 });
    const cancelada = await venta({ total: 50 });
    const nc = await venta({ total: 10, over: { [V.tipoComprobante]: [ids.ncC] } });
    const vieja = ventaSinAsiento();
    await venta({ cliente: ids.clienteB });
    await cobrar(cuerpo([[parcial, 40_000], [cancelada, 5_000]]));
    const m = fake.calls.length;
    const r = await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(r.json.cliente).toEqual({ id: ids.clienteA, nombre: "QA Cliente A" });
    expect(r.json.ventas.map((v: any) => [v.id, v.moneda, v.tc, v.total, v.aplicado, v.saldo])).toEqual([ // eslint-disable-line @typescript-eslint/no-explicit-any
      [parcial, "ARS", 1, 100_000, 40_000, 60_000],
      [usd, "USD", 1000.5, 10_000, 0, 10_000],
    ]);
    expect(r.json.ventas[0].comprobante).toMatch(/^Factura C 00002-\d{8}$/);
    expect(Object.fromEntries(r.json.noDisponibles.map((v: any) => [v.id, v.motivo]))).toEqual({ [cancelada]: "Sin saldo pendiente", [nc]: "Nota de crédito", [vieja]: "Sin asiento" }); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(fake.calls.slice(m).filter((c) => c.tableId === AP.id)).toHaveLength(1);
    expect(escrituras(m)).toEqual([]);
  });

  it("Empleado y Cliente → 403; sin sesión → 401", async () => {
    for (const id of [ids.empleado, ids.rolCliente]) {
      await loginAs(id);
      expect((await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`)).status).toBe(403);
      expect((await post(cuerpo([]))).status).toBe(403);
    }
    cookieJar.clear();
    expect((await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`)).status).toBe(401);
  });

  it.each([["tipo=pago"], ["tipo=otros"], [""]])("«%s» → 400 «Tipo no disponible todavía»", async (qs) => {
    await loginAs(ids.admin);
    const r = await pendientes(`${qs}&cliente=${ids.clienteA}`);
    expect([r.status, r.json.error]).toEqual([400, "Tipo no disponible todavía"]);
  });

  it("sin cliente → 400; cliente que no existe → 404", async () => {
    await loginAs(ids.admin);
    expect((await pendientes("tipo=cobranza")).status).toBe(400);
    expect((await pendientes("tipo=cobranza&cliente=recNOEXISTE000001")).status).toBe(404);
  });

  it("una fila de Aplicaciones mal formada → 500 con su ID; Aplicaciones ilegible → 503", async () => {
    await venta();
    const mala = fake.seed(AP.id, { [AP.fields.importeAplicado]: 0 });
    await loginAs(ids.admin);
    const r = await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`);
    expect([r.status, r.json.error]).toEqual([500, APLICACIONES_MESSAGES.malFormada(mala)]);
    fake.fail("list", AP.id);
    const s = await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`);
    expect([s.status, s.json.error]).toEqual([503, APLICACIONES_MESSAGES.listaNoLeida]);
  });
});

// ── Alta ─────────────────────────────────────────────────────────────────────

describe("POST /api/admin/tesoreria/cobranzas", () => {
  it("pesos en pesos: movimiento (C2), asiento, Aplicaciones, respuesta y --verify limpio", async () => {
    const v = await venta({ total: 1000 });
    const r = await cobrar(cuerpo([[v, 100_000]], { descripcion: "  Transferencia  " }));
    expect(r).toMatchObject({ moneda: "ARS", diferencia: null, ventas: [{ ventaId: v, aplicado: 100_000, saldo: 0, estado: "Cancelada" }] });
    expect(campos(T.tesoreria.id, r.movimientoId)).toMatchObject({ [F.fecha]: FECHA, [F.movimiento]: "Cobranza", [F.importe]: 1000, [F.cliente]: [ids.clienteA], [F.tipoContable]: "Cobranza", [F.cuentaContable]: [cuentas["1.1.1.03"]], [F.descripcion]: "Transferencia" });
    for (const f of [F.cuenta, F.tipoOperacion, F.tcAsignado, F.tipoCambio]) expect(campos(T.tesoreria.id, r.movimientoId)![f]).toBeUndefined();
    expect(campos(T.asientos.id, r.asientoId)).toMatchObject({ [A.estado]: "Vigente", [A.origen]: "Tesorería", [A.clase]: "Normal", [A.fecha]: FECHA, [A.concepto]: "Cobranza · QA Cliente A · Transferencia", [A.tesoreria]: [r.movimientoId] });
    expect(lineas(r.asientoId)).toEqual([
      ["1.1.1.03", 1000, 0, "ARS", 1000, 1],
      ["1.1.2.01", 0, 1000, "ARS", 1000, 1],
    ]);
    expect(aplicaciones().map((a) => [a.fields[AP.fields.venta], a.fields[AP.fields.importeAplicado]])).toEqual([[[v], 1000]]);
    expect(meses.llamadas).toContain(FECHA);
    expect(verificar()).toEqual([]);
  });

  it("con retenciones, parcial y varias Ventas (en orden de ID)", async () => {
    const a = await venta({ total: 1000 });
    const b = await venta({ total: 500 });
    const r = await cobrar(cuerpo([[b, 50_000], [a, 40_000]], { importe: txt(83_000), retenciones: [ret("1.1.3.12", 5_000), ret("1.1.3.51", 2_000)] }));
    expect(r.ventas).toEqual([
      { ventaId: a, aplicado: 40_000, saldo: 60_000, estado: "Pendiente" },
      { ventaId: b, aplicado: 50_000, saldo: 0, estado: "Cancelada" },
    ]);
    expect(lineas(r.asientoId).map((l) => l.slice(0, 3))).toEqual([
      ["1.1.1.03", 830, 0],
      ["1.1.3.12", 50, 0],
      ["1.1.3.51", 20, 0],
      ["1.1.2.01", 0, 400],
      ["1.1.2.01", 0, 500],
    ]);
    expect(verificar()).toEqual([]);
  });

  it.each<[string, string, number, number, "ganancia" | "perdida", string]>([
    ["USD cobrada en pesos, TC mayor: ganancia", "1.1.1.03", 12_000_000, 1200, "ganancia", "4.2.1.02"],
    ["USD cobrada en pesos, TC menor: pérdida", "1.1.1.03", 9_000_000, 900, "perdida", "5.4.1.03"],
    ["USD cobrada en dólares, TC del día mayor: ganancia", "1.1.1.04", 10_000, 1200, "ganancia", "4.2.1.02"],
    ["USD cobrada en dólares, TC del día menor: pérdida", "1.1.1.04", 10_000, 900, "perdida", "5.4.1.03"],
  ])("%s", async (_n, caja, importe, tc, lado, cuentaDif) => {
    const v = await venta({ total: 100, usd: 1000 });
    const r = await cobrar(cuerpo([[v, 10_000]], { cuentaId: cuentas[caja], importe: txt(importe), tcAsignado: String(tc) }));
    expect(r.moneda).toBe("USD");
    expect(r.diferencia).toEqual({ importe: Math.abs(tc - 1000) * 100 * 100, lado });
    const ls = lineas(r.asientoId);
    expect(ls.find((l) => l[0] === "1.1.2.01")).toEqual(["1.1.2.01", 0, 100_000, "USD", 100, 1000]);
    expect(ls.find((l) => l[0] === cuentaDif)).toBeDefined();
    expect(campos(T.tesoreria.id, r.movimientoId)).toMatchObject({ [F.tcAsignado]: tc, [F.importe]: importe / 100 });
    expect(r.ventas).toEqual([{ ventaId: v, aplicado: 10_000, saldo: 0, estado: "Cancelada" }]);
    expect(verificar()).toEqual([]);
  });

  it("pesos cobrados en dólares: entra dentro de la tolerancia (D2) y se rechaza fuera de ella", async () => {
    const v = await venta({ total: 100_000 });
    const base = { cuentaId: cuentas["1.1.1.04"], tcAsignado: "1033,3333" };
    // 100.000 / 1033,3333 = 96,77 US$ → 99.995,66: quedan $ 4,34, dentro de $ 5,17.
    await rechazo(cuerpo([[v, 10_000_000]], { ...base, importe: "96,76" }), 400);
    const r = await cobrar(cuerpo([[v, 10_000_000]], { ...base, importe: "96,77" }));
    expect(r.ventas[0].saldo).toBe(0);
    expect(r.diferencia).not.toBeNull();
    expect(verificar()).toEqual([]);
  });

  it("verificarMesAbierto: se consulta con la fecha y un mes cerrado → 409 sin escribir", async () => {
    const v = await venta();
    meses.cerrado = "El mes está cerrado.";
    await rechazo(cuerpo([[v, 100]]), 409, "El mes está cerrado.");
  });

  it("validaciones, cada una sin escribir nada", async () => {
    const v = await venta({ total: 1000 });
    const otra = await venta({ cliente: ids.clienteB });
    const vieja = ventaSinAsiento();
    const nc = await venta({ over: { [V.tipoComprobante]: [ids.ncC] } });
    const usd = await venta({ total: 100, usd: 1000 });
    const ok = () => cuerpo([[v, 100]]);
    await rechazo({ ...ok(), requestId: "123" }, 400, M.requestId);
    await rechazo({ ...ok(), fecha: "2026-02-30" }, 400, M.fecha);
    await rechazo({ ...ok(), clienteId: "recNOEXISTE000001" }, 400, M.clienteNoExiste);
    for (const [codigo, mensaje] of [["6.1.1.01", M.cuentaNoCaja("6.1.1.01")], ["1.1.2.01", M.cuentaNoCaja("1.1.2.01")]]) await rechazo({ ...ok(), cuentaId: cuentas[codigo] }, 400, mensaje);
    for (const importe of ["0", "-1", "1,005", "abc", 100]) await rechazo({ ...ok(), importe }, 400, M.importe);
    await rechazo(cuerpo([]), 400, M.importe);
    await rechazo(cuerpo([], { importe: "1" }), 400, M.sinVentas);
    await rechazo({ ...ok(), aplicaciones: [{ ventaId: "x", importe: "1" }] }, 400, M.formato);
    await rechazo(cuerpo([["recNOEXISTE000001", 100]]), 404, M.ventaNoExiste);
    await rechazo(cuerpo([[otra, 100]]), 409, M.ventaDeOtroCliente);
    expect((await rechazo(cuerpo([[vieja, 100]]), 409)).error).toContain("sin asiento");
    expect((await rechazo(cuerpo([[nc, 100]]), 409)).error).toContain("nota de crédito");
    await rechazo(cuerpo([[v, 100], [usd, 100]]), 400, M.monedas);
    for (const codigo of ["1.1.3.01", "2.1.3.03", "1.1.1.01"]) expect((await rechazo({ ...ok(), retenciones: [ret(codigo, 10)] }, 400)).error).toContain("retenciones sufridas");
    for (const importe of ["0", "-1", "0,001"]) await rechazo({ ...ok(), retenciones: [{ cuentaId: cuentas["1.1.3.12"], importe }] }, 400, M.retencionImporte);
    await rechazo(cuerpo([[v, 100]], { aplicaciones: [{ ventaId: v, importe: "0" }] }), 400, M.aplicadoImporte);
    expect((await rechazo(cuerpo([[v, 100_001]]), 409)).error).toContain("supera su saldo");
    await rechazo(cuerpo([[v, 100], [v, 100]]), 400, M.repetida);
    await rechazo({ ...ok(), tcAsignado: "1000" }, 400, M.tcSobra);
    await rechazo(cuerpo([[usd, 100]]), 400);
    await rechazo(cuerpo([[usd, 100]], { tcAsignado: "1000,12345" }), 400);
    await rechazo({ ...ok(), importe: "2" }, 400); // no coincide dinero con aplicado
    await rechazo({ ...ok(), descripcion: "x".repeat(2001) }, 400, M.descripcion);
    await rechazo(cuerpo(Array.from({ length: MAX_VENTAS_POR_COBRANZA + 1 }, (): [string, number] => [v, 1])), 400, M.demasiadasVentas);
  });

  it("cuenta inactiva o en «Ambas» → 400", async () => {
    const v = await venta();
    const P = T.planDeCuentas.fields;
    campos(T.planDeCuentas.id, cuentas["1.1.1.03"])![P.estado] = "Inactiva";
    await rechazo(cuerpo([[v, 100]]), 400, M.cuentaNoUsable("1.1.1.03"));
    campos(T.planDeCuentas.id, cuentas["1.1.1.01"])![P.moneda] = "Ambas";
    await rechazo(cuerpo([[v, 100]], { cuentaId: cuentas["1.1.1.01"] }), 400, M.cuentaMoneda("1.1.1.01"));
  });

  it("el saldo que vale es el de ahora: lo ya cobrado no se puede volver a cobrar", async () => {
    const v = await venta({ total: 100 });
    await cobrar(cuerpo([[v, 6_000]]));
    expect((await rechazo(cuerpo([[v, 4_001]]), 409)).error).toContain("supera su saldo");
    await cobrar(cuerpo([[v, 4_000]]));
    expect((await rechazo(cuerpo([[v, 1]]), 409)).error).toContain("sin saldo");
    expect(verificar()).toEqual([]);
  });

  it("20 Ventas en una cobranza", async () => {
    const vs: string[] = [];
    for (let i = 0; i < 20; i++) vs.push(await venta({ total: 10 }));
    const r = await cobrar(cuerpo(vs.map((v): [string, number] => [v, 1_000])));
    expect(r.ventas).toHaveLength(20);
    expect(aplicaciones()).toHaveLength(20);
    expect(verificar()).toEqual([]);
  }, 60_000);
});

// ── Repetidos y concurrencia ────────────────────────────────────────────────

describe("requestId (C4) y concurrencia", () => {
  it("repetido: devuelve el primer resultado y no crea nada; con otros datos → 409", async () => {
    const v = await venta();
    const body = cuerpo([[v, 100]]);
    const primero = await cobrar(body);
    const m = fake.calls.length;
    const segundo = await cobrar(body);
    expect(segundo).toEqual(primero);
    expect(escrituras(m)).toEqual([]);
    await rechazo({ ...body, importe: "2", aplicaciones: [{ ventaId: v, importe: "2" }] }, 409, M.repetido);
    expect(movimientos()).toHaveLength(1);
  });

  it("repetido mientras el primero está en curso → 409; vence a los 10 minutos", async () => {
    const v = await venta();
    const body = cuerpo([[v, 100]]);
    let reloj = 0;
    const opciones = { now: () => reloj, deps: { sleep: async () => {} } };
    const [a, b] = await Promise.all([registrarCobranza(body, { email: "a@x" }, opciones), registrarCobranza(body, { email: "a@x" }, opciones)]);
    expect([a.ok, b.ok ? 0 : b.status]).toEqual([true, 409]);
    reloj = VIGENCIA_PEDIDO_MS - 1;
    expect((await registrarCobranza(body, { email: "a@x" }, opciones)).ok).toBe(true);
    expect(movimientos()).toHaveLength(1);
    reloj = VIGENCIA_PEDIDO_MS + 1;
    expect((await registrarCobranza(body, { email: "a@x" }, opciones)).ok).toBe(true);
    expect(movimientos()).toHaveLength(2);
  });

  it("un rechazo sin escrituras libera el identificador", async () => {
    const v = await venta();
    const body = cuerpo([[v, 100]]);
    meses.cerrado = "cerrado";
    await rechazo(body, 409);
    meses.cerrado = null;
    await cobrar(body);
  });

  it("dos cobranzas a la vez sobre la misma Venta se serializan: la segunda ve la primera y se rechaza por saldo", async () => {
    const v = await venta({ total: 100 });
    await loginAs(ids.admin);
    pausa = () => new Promise((r) => setTimeout(r, 1));
    const rs = await Promise.all([post(cuerpo([[v, 8_000]])), post(cuerpo([[v, 8_000]]))]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(rs.find((r) => r.status === 409)!.json.error).toContain("supera su saldo");
    expect(movimientos()).toHaveLength(1);
    expect(aplicaciones()).toHaveLength(1);
    expect(verificar()).toEqual([]);
  }, 30_000);
});

// ── Fallas ───────────────────────────────────────────────────────────────────

describe("falla en cada paso: no queda nada huérfano y no se borra nada ajeno", () => {
  const definitiva = () => new AirtableError({ code: "invalid_request", status: 422, message: "rechazado" });
  const ambigua = () => new AirtableError({ code: "server_error", status: 500, message: "sin respuesta" });
  const alCrear = (tableId: string, n = 0) => (c: { method: string; tableId: string }, i: number) => c.method === "create" && c.tableId === tableId && i === n;

  /** Una cobranza previa (ajena) y dos Ventas nuevas; las reglas de falla se cuentan desde acá. */
  async function escenario(cantidad = 2) {
    const vieja = await venta({ total: 10 });
    await cobrar(cuerpo([[vieja, 1_000]]));
    const vs: string[] = [];
    for (let i = 0; i < cantidad; i++) vs.push(await venta({ total: 10 }));
    const antes = foto();
    fake.calls.length = 0;
    return { vs, antes, body: cuerpo(vs.map((v): [string, number] => [v, 1_000])) };
  }
  async function fallar(body: Record<string, unknown>) {
    await loginAs(ids.admin);
    return post(body);
  }

  it("alta del movimiento rechazada → 503 y no se escribe nada; se puede reintentar con el mismo identificador", async () => {
    const e = await escenario();
    let una = true;
    fake.failWhen((c) => c.method === "create" && c.tableId === T.tesoreria.id && una && !(una = false), definitiva());
    const r = await fallar(e.body);
    expect([r.status, r.json.error]).toEqual([503, M.noGuardada]);
    expect(foto()).toBe(e.antes);
    await cobrar(e.body);
  });

  it("alta del movimiento sin respuesta pero aplicada → 500 nombrando el candidato; no se borra; repetir no crea otro", async () => {
    const e = await escenario();
    fake.failAfter(alCrear(T.tesoreria.id), "todo", ambigua());
    const r = await fallar(e.body);
    expect(r.status).toBe(500);
    const nuevo = movimientos().at(-1)!.id;
    expect(movimientos()).toHaveLength(2);
    expect(r.json.error).toBe(M.movimientoIncierto([nuevo]));
    const m = fake.calls.length;
    expect((await fallar(e.body)).json.error).toBe(r.json.error);
    expect(escrituras(m)).toEqual([]);
    expect(verificar().join()).toContain(`Cobranza ${nuevo}: no tiene asiento Vigente`);
  });

  it.each<[string, () => void]>([
    ["falla el alta del asiento", () => fake.failWhen(alCrear(T.asientos.id), definitiva())],
    ["falla un lote de líneas", () => fake.failWhen(alCrear(T.lineasAsiento.id), definitiva())],
    ["las líneas se guardan alteradas (el borrador no se activa)", () => fake.alterarAlCrear(T.lineasAsiento.id, (f) => ({ ...f, [L.debe]: 1 }))],
    ["falla el primer lote de Aplicaciones", () => fake.failWhen(alCrear(AP.id), definitiva())],
  ])("%s → 503 sin movimiento, asiento ni Aplicaciones nuevos", async (_n, romper) => {
    const e = await escenario();
    romper();
    const r = await fallar(e.body);
    expect(r.status).toBe(503);
    expect(movimientos()).toHaveLength(1);
    expect(asientosDeTesoreria()).toHaveLength(1);
    expect(aplicaciones()).toHaveLength(1);
    expect(verificar()).toEqual([]);
  });

  it("la activación del asiento responde error pero se aplicó → la relectura la confirma y la cobranza queda entera", async () => {
    const e = await escenario();
    fake.failAfter((c, i) => c.method === "update" && c.tableId === T.asientos.id && i === 0, "todo", ambigua());
    expect((await fallar(e.body)).status).toBe(201);
    expect(verificar()).toEqual([]);
  });

  it("no se puede saber cómo quedó el asiento → 500 con el movimiento, que NO se borra", async () => {
    const e = await escenario();
    let activado = false;
    fake.failAfter((c, i) => c.method === "update" && c.tableId === T.asientos.id && i === 0 && (activado = true), "todo", ambigua());
    fake.failWhen((c) => activado && c.method !== "delete" && c.tableId === T.asientos.id, ambigua());
    const r = await fallar(e.body);
    expect(r.status).toBe(500);
    const nuevo = movimientos().at(-1)!.id;
    expect(movimientos()).toHaveLength(2);
    expect(r.json.error).toContain(nuevo);
    expect(fake.calls.filter((c) => c.method === "delete" && c.tableId === T.tesoreria.id)).toEqual([]);
  });

  it("falla a mitad de las Aplicaciones (2.º lote): se borra el 1.º, el asiento y el movimiento; la cobranza previa queda intacta", async () => {
    const e = await escenario(12);
    fake.failWhen(alCrear(AP.id, 1), definitiva());
    const r = await fallar(e.body);
    expect(r.status).toBe(503);
    expect(foto()).toBe(e.antes);
  }, 30_000);

  it("Aplicaciones aplicadas sin respuesta → 500 con el movimiento: no se borra nada a ciegas", async () => {
    const e = await escenario();
    fake.failAfter(alCrear(AP.id), "todo", ambigua());
    const r = await fallar(e.body);
    expect(r.status).toBe(500);
    const nuevo = movimientos().at(-1)!.id;
    expect(r.json.error).toContain(nuevo);
    expect(r.json.error).toContain("sin confirmar");
    expect(movimientos()).toHaveLength(2);
    expect(asientosDeTesoreria()).toHaveLength(2);
    expect(aplicaciones()).toHaveLength(3);
    expect(fake.calls.filter((c) => c.method === "delete")).toEqual([]);
  });

  it("la relectura final no coincide (el importe del movimiento cambió) → se deshace todo → 503", async () => {
    const e = await escenario();
    // Cambia el movimiento justo después de crear las Aplicaciones.
    let hecho = false;
    pausa = (metodo, args) => {
      if (!hecho && metodo === "get" && args[0] === T.tesoreria.id && JSON.stringify(args[2]).includes(F.tipoContable)) {
        hecho = true;
        movimientos().at(-1)!.fields[F.importe] = 999;
      }
    };
    const r = await fallar(e.body);
    expect(hecho).toBe(true);
    expect([r.status, r.json.error]).toEqual([503, M.noGuardada]);
    expect(foto()).toBe(e.antes);
  });

  it("la relectura final no se puede hacer → se deshace todo → 503", async () => {
    const e = await escenario();
    let una = true;
    fake.failWhen((c) => c.tableId === T.tesoreria.id && JSON.stringify(c.options ?? "").includes(F.tipoContable) && JSON.stringify(c.options).includes("RECORD_ID") && una && !(una = false), ambigua());
    const r = await fallar(e.body);
    expect(r.status).toBe(503);
    expect(foto()).toBe(e.antes);
  });

  it("una aplicación ajena aparece en el movimiento → no se borra ni ella ni el movimiento → 500 con los IDs", async () => {
    const e = await escenario(1);
    const ajena = "recAJENA000000001";
    let hecho = false;
    pausa = (metodo, args) => {
      if (!hecho && metodo === "get" && args[0] === T.tesoreria.id && JSON.stringify(args[2]).includes(F.tipoContable)) {
        hecho = true;
        fake.seed(AP.id, { [AP.fields.importeAplicado]: 1, [AP.fields.movimientoTesoreria]: [movimientos().at(-1)!.id], [AP.fields.venta]: [e.vs[0]] }, ajena);
      }
    };
    const r = await fallar(e.body);
    expect(r.status).toBe(500);
    expect(r.json.error).toContain(ajena);
    expect(aplicaciones().map((a) => a.id)).toContain(ajena);
    expect(movimientos()).toHaveLength(2);
    expect(asientosDeTesoreria()).toHaveLength(1);
  });

  it.each<[string, () => void]>([
    ["no se pueden borrar las Aplicaciones", () => fake.failWhen((c) => c.method === "delete" && c.tableId === AP.id, ambigua())],
    ["no se puede borrar el asiento", () => fake.failWhen((c) => c.method === "delete" && c.tableId === T.asientos.id, ambigua())],
    ["no se puede borrar el movimiento", () => fake.failWhen((c) => c.method === "delete" && c.tableId === T.tesoreria.id, ambigua())],
  ])("falla la compensación: %s → 500 con el movimiento y --verify; repetir devuelve lo mismo", async (_n, romper) => {
    const e = await escenario();
    let una = true;
    fake.failWhen((c) => c.tableId === T.tesoreria.id && JSON.stringify(c.options ?? "").includes(F.tipoContable) && JSON.stringify(c.options).includes("RECORD_ID") && una && !(una = false), ambigua());
    romper();
    const r = await fallar(e.body);
    expect(r.status).toBe(500);
    expect(r.json.error).toContain("setup:tesoreria-contabilidad -- --verify");
    const m = fake.calls.length;
    expect((await fallar(e.body)).json.error).toBe(r.json.error);
    expect(escrituras(m)).toEqual([]);
    // La cobranza previa sigue entera.
    expect(movimientos()[0].fields[F.importe]).toBe(10);
  }, 30_000);
});

// ── Propiedad: saldos y Balance ─────────────────────────────────────────────

describe("propiedad: después de cada cobranza el saldo baja lo aplicado y la contabilidad cuadra", () => {
  it("importes y TC generados, en las cuatro combinaciones de moneda", async () => {
    let semilla = 12_345;
    const azar = (max: number) => {
      semilla = (semilla * 48_271) % 2_147_483_647;
      return (semilla % max) + 1;
    };
    for (let i = 0; i < 16; i++) {
      const ventaUsd = i % 2 === 0;
      const cajaUsd = i % 4 >= 2;
      const tcVenta = ventaUsd ? (azar(15_000_000) + 1_000_000) / 10_000 : undefined;
      const total = azar(1_000_000) + 100_000;
      const v = await venta({ total: total / 100, usd: tcVenta });
      const aplicado = azar(total);
      const tc = ventaUsd || cajaUsd ? (azar(15_000_000) + 1_000_000) / 10_000 : null;
      let dinero: number;
      let retencion = 0;
      if (ventaUsd) dinero = cajaUsd ? aplicado : Math.round(aplicado * tc!);
      else if (cajaUsd) dinero = Math.max(1, Math.round(aplicado / tc!));
      else {
        retencion = aplicado > 1 ? azar(aplicado - 1) : 0;
        dinero = aplicado - retencion;
      }
      // Pesos cobrados en dólares: lo aplicado es el que corresponde a los dólares (dentro de la tolerancia).
      const aplica = !ventaUsd && cajaUsd ? Math.min(total, Math.round(dinero * tc!)) : aplicado;
      if (!ventaUsd && cajaUsd && Math.abs(aplica - dinero * tc!) > tc! / 2) continue;
      const r = await cobrar(cuerpo([[v, aplica]], { cuentaId: cuentas[cajaUsd ? "1.1.1.04" : "1.1.1.03"], importe: txt(dinero), ...(tc ? { tcAsignado: String(tc).replace(".", ",") } : {}), ...(retencion ? { retenciones: [ret("1.1.3.12", retencion)] } : {}) }));
      expect(r.ventas[0].saldo).toBe(total - aplica);
      const p = await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`);
      expect(p.json.ventas.find((x: any) => x.id === v)?.saldo ?? 0).toBe(total - aplica); // eslint-disable-line @typescript-eslint/no-explicit-any
      const ls = lineasDe(fake, r.asientoId);
      const suma = (f: string) => ls.reduce((s, l) => s + Math.round(((l.fields[f] as number) ?? 0) * 100), 0);
      expect(suma(L.debe)).toBe(suma(L.haber));
    }
    await loginAs(ids.admin);
    const b = await json(await balanceRoute.GET(req("GET", "/api/admin/contabilidad/balance?desde=2026-07-01&hasta=2026-10-31"), ctx));
    expect(b.status).toBe(200);
    expect(b.json.controles.filter((c: any) => !c.ok)).toEqual([]); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(verificar()).toEqual([]);
  }, 60_000);
});

// ── --verify ─────────────────────────────────────────────────────────────────

describe("problemasDeCobranzas", () => {
  async function una() {
    const v = await venta({ total: 1000 });
    const r = await cobrar(cuerpo([[v, 100_000]], { importe: "900", retenciones: [ret("1.1.3.12", 10_000)] }));
    expect(verificar()).toEqual([]);
    return { v, r, mov: campos(T.tesoreria.id, r.movimientoId)!, linea: (i: number) => lineasDe(fake, r.asientoId)[i].fields };
  }
  type C = Awaited<ReturnType<typeof una>>;
  it.each<[string, (c: C) => void, string]>([
    ["sin asiento Vigente", (c) => void (campos(T.asientos.id, c.r.asientoId)![A.estado] = "Anulado"), "no tiene asiento Vigente"],
    ["sin Cuenta contable", (c) => void delete c.mov[F.cuentaContable], "no tiene «Cuenta contable»"],
    ["Cuenta contable que no es de Caja y Bancos", (c) => void (c.mov[F.cuentaContable] = [cuentas["1.1.2.01"]]), "no es de Caja y Bancos"],
    ["sin Cliente", (c) => void delete c.mov[F.cliente], "no tiene un Cliente"],
    ["Venta de otro cliente", (c) => void (campos(T.ventas.id, c.v)![V.cliente] = [ids.clienteB]), "es de otro cliente"],
    ["sin Aplicaciones", () => void aplicaciones().splice(0), "no tiene Aplicaciones"],
    ["Aplicación cambiada a mano", () => void (aplicaciones()[0].fields[AP.fields.importeAplicado] = 999), "no coincide con lo acreditado en Deudores"],
    ["importe del movimiento cambiado", (c) => void (c.mov[F.importe] = 500), "no se puede armar el asiento"],
    ["línea cambiada a mano", (c) => void (c.linea(0)[L.cuenta] = [cuentas["1.1.1.05"]]), "línea 1: Cuenta"],
    ["fecha distinta", (c) => void (c.mov[F.fecha] = "2026-10-21"), "la fecha del asiento"],
  ])("%s → informado con los IDs", async (_n, romper, texto) => {
    const c = await una();
    romper(c);
    const problemas = verificar().join("\n");
    expect(problemas).toContain(texto);
    expect(problemas).toContain(c.r.movimientoId);
  });
});

// ── Pantallas y reportes viejos (C5) ────────────────────────────────────────

describe("la Tesorería y los reportes de siempre con un movimiento contable (C5)", () => {
  it("la lista no lo cuenta en saldos ni totales, lo muestra aparte, y no deja editarlo ni borrarlo", async () => {
    const v = await venta();
    await loginAs(ids.admin);
    const lista = async () => json(await tesoreriaRoute.GET(req("GET", `/api/admin/tesoreria?cuenta=${ids.cuentaVieja}&desde=2026-10-01&hasta=2026-10-31`), ctx));
    const antes = (await lista()).json;
    const r = await cobrar(cuerpo([[v, 100_000]]));
    const despues = await lista();
    expect(despues.status).toBe(200);
    for (const k of ["filas", "totales", "saldoActual", "cantidad"]) expect(despues.json[k]).toEqual(antes[k]);
    expect(despues.json.contables).toEqual([expect.objectContaining({ id: r.movimientoId, tipoContable: "Cobranza", cuenta: expect.stringContaining("1.1.1.03"), moneda: "ARS", importe: 100_000, cliente: "QA Cliente A", fecha: FECHA })]);
    const m = fake.calls.length;
    const c = { params: Promise.resolve({ id: r.movimientoId }) };
    const p = await json(await movimientoRoute.PATCH(req("PATCH", `/api/admin/tesoreria/${r.movimientoId}`, { cuenta: ids.cuentaVieja }), c));
    const d = await json(await movimientoRoute.DELETE(req("DELETE", `/api/admin/tesoreria/${r.movimientoId}`), c));
    for (const x of [p, d]) expect([x.status, x.json.error]).toEqual([409, MOVIMIENTO_CONTABLE_MESSAGES.noSeEdita]);
    expect(escrituras(m)).toEqual([]);
  });

  it("Saldos y Resultados no cambian: no cuenta en ninguna cuenta vieja, ni como cobrado, ni suma a resultados", async () => {
    const v = await venta({ total: 100, usd: 1000 });
    await cobrar(cuerpo([[v, 10_000]], { cuentaId: cuentas["1.1.1.04"], importe: "100", tcAsignado: "1200" }));
    const { items, ctx: c } = await cargarMovimientos();
    expect(items.map((x) => [x.cuenta, x.tipo, x.socio, x.suma, x.impacto, x.cuentaSocio])).toEqual([[null, null, null, "N", 0, 0]]);
    const tipos = [{ id: "recTIPOCOBRO00001", nombre: TIPOS_OPERACION.cobroCliente }];
    const s = calcularSaldos(FECHA, { cuentas: c.cuentas, clientes: [{ id: ids.clienteA, nombre: "QA", sigla: "QA", activo: true }], proveedores: [], tipos }, [], items);
    expect(s.cuentas.map((x) => [x.entradas, x.salidas, x.saldoActual])).toEqual([[0, 0, 10_000]]);
    expect(s.clientes!.map((x) => x.cobrado)).toEqual([0]);
  });
});

// ── CC-F6-06c1-FIX1 ─────────────────────────────────────────────────────────

const definitiva = () => new AirtableError({ code: "invalid_request", status: 422, message: "rechazado" });
const ambigua = () => new AirtableError({ code: "network_error", message: "sin respuesta" });
const crea = (tableId: string) => {
  let una = true;
  return (c: { method: string; tableId: string }) => c.method === "create" && c.tableId === tableId && una && !(una = false);
};
const ANA = { email: "ana@kairos.test" };
const BETO = { email: "beto@kairos.test" };
const rapido = { deps: { sleep: async () => {} } };

describe("B-01: el requestId es de cada actor", () => {
  const otroAdmin = () =>
    fake.seed(T.usuarios.id, { [U.nombre]: "Beto", [U.email]: BETO.email, [U.rol]: "Admin", [U.sigla]: "BE", [U.estado]: "Activo", [U.debeCambiarPassword]: false, [U.passwordHash]: hash });

  it("A completa; B repite identificador y cuerpo → no recibe NADA de A: su pedido se valida solo y lo frena el saldo", async () => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 10_000]]);
    const deA = await cobrar(body);
    await loginAs(otroAdmin());
    const m = fake.calls.length;
    const r = await post(body);
    expect(r.status).toBe(409);
    expect(r.json.error).toContain("sin saldo pendiente");
    expect(JSON.stringify(r.json)).not.toContain(deA.movimientoId);
    expect(JSON.stringify(r.json)).not.toContain(deA.asientoId);
    expect(Object.keys(r.json)).toEqual(["error"]);
    expect(escrituras(m)).toEqual([]);
    // El mismo actor sigue recibiendo su primer resultado.
    expect(await cobrar(body)).toEqual(deA);
  });

  it("si el saldo alcanza, el pedido de B es otra cobranza, con sus propios IDs", async () => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 4_000]]);
    const a = await registrarCobranza(body, ANA, rapido);
    const b = await registrarCobranza(body, BETO, rapido);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(b.data.movimientoId).not.toBe(a.data.movimientoId);
    expect(movimientos()).toHaveLength(2);
    expect(await registrarCobranza(body, BETO, rapido)).toEqual(b);
    expect(await registrarCobranza(body, { email: "ANA@kairos.test" }, rapido)).toEqual(a);
    expect(movimientos()).toHaveLength(2);
  });

  it("con A en curso, B no ve «ya se está registrando»: espera su turno y lo frena el saldo", async () => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 10_000]]);
    const [a, b] = await Promise.all([registrarCobranza(body, ANA, rapido), registrarCobranza(body, BETO, rapido)]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    if (!b.ok) {
      expect(b.status).toBe(409);
      expect(b.error).not.toBe(M.enCurso);
      expect(b.error).toContain("sin saldo pendiente");
    }
    expect(movimientos()).toHaveLength(1);
  });

  it("A termina en 500 después de escribir (nada quedó): A recibe lo mismo; B, con el mismo identificador, registra la suya", async () => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 10_000]]);
    fake.failWhen(crea(T.asientos.id), ambigua());
    const a = await registrarCobranza(body, ANA, rapido);
    expect(a.ok ? 0 : a.status).toBe(500);
    expect(await registrarCobranza(body, ANA, rapido)).toEqual(a);
    expect((await registrarCobranza(body, BETO, rapido)).ok).toBe(true);
    expect(movimientos()).toHaveLength(1);
  });

  it("A deja una cobranza incompleta: B no recibe el resultado de A sino el rechazo por el estado del Cliente", async () => {
    const a1 = await venta({ total: 100 });
    const a2 = await venta({ total: 100 });
    const body = cuerpo([[a1, 10_000], [a2, 10_000]]);
    fake.failAfter(crea(T.aplicaciones.id), 1, ambigua());
    const a = await registrarCobranza(body, ANA, rapido);
    expect(a.ok ? 0 : a.status).toBe(500);
    const b = await registrarCobranza(body, BETO, rapido);
    expect(b.ok ? 0 : b.status).toBe(409);
    if (!a.ok && !b.ok) {
      expect(b.error).not.toBe(a.error);
      expect(b.error).toContain("cobranza incompleta");
    }
  });
});

describe("M-01: con una cobranza incompleta no se le vuelve a cobrar al Cliente", () => {
  /** Una cobranza de 2 Ventas cuyas Aplicaciones quedan sin confirmar. `aplicadas`: cuántas guardó Airtable. */
  async function incierta(aplicadas: 0 | 1) {
    const v1 = await venta({ total: 100 });
    const v2 = await venta({ total: 100 });
    const libre = await venta({ total: 100 });
    const ajena = await venta({ total: 100, cliente: ids.clienteB });
    if (aplicadas === 1) fake.failAfter(crea(AP.id), 1, ambigua());
    else {
      // El alta se rechaza y después no se puede releer el movimiento: no se sabe si quedó algo.
      let rechazada = false;
      let una = true;
      fake.failWhen((c) => c.method === "create" && c.tableId === AP.id && !rechazada && (rechazada = true), definitiva());
      fake.failWhen((c) => rechazada && una && c.tableId === T.tesoreria.id && JSON.stringify(c.options ?? "").includes(F.aplicaciones) && !(una = false), ambigua());
    }
    await loginAs(ids.admin);
    const body = cuerpo([[v1, 5_000], [v2, 5_000]]);
    const r = await post(body);
    expect(r.status).toBe(500);
    expect(r.json.error).toContain("sin confirmar");
    expect(aplicaciones()).toHaveLength(aplicadas);
    return { v1, v2, libre, ajena, body, movimiento: movimientos().at(-1)!.id };
  }

  it.each<[0 | 1, string]>([
    [0, "no tiene Aplicaciones"],
    [1, "lo aplicado (50.00) no coincide con lo acreditado en Deudores (100.00)"],
  ])("con %i aplicación guardada: nuevo identificador, misma u otra Venta → 409 con el movimiento, sin escribir", async (aplicadas, motivo) => {
    const e = await incierta(aplicadas);
    for (const v of [e.v1, e.libre]) {
      const r = await rechazo(cuerpo([[v, 1_000]]), 409);
      expect(r.error).toBe(M.clienteIncompleto([{ movimientoId: e.movimiento, motivo }]));
      expect(r.error).toContain("setup:tesoreria-contabilidad -- --verify");
    }
    // Tampoco cuando el identificador original ya venció o se olvidó (otra instancia).
    olvidarPedidos();
    await rechazo(e.body, 409);
    // Otro Cliente no está bloqueado.
    await cobrar(cuerpo([[e.ajena, 1_000]], { clienteId: ids.clienteB }));
    const p = await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`);
    expect(p.json.cobranzasIncompletas).toEqual([{ movimientoId: e.movimiento, motivo }]);
    expect((await pendientes(`tipo=cobranza&cliente=${ids.clienteB}`)).json.cobranzasIncompletas).toEqual([]);
  });

  it("reparado (se borra el movimiento con lo suyo) → la cobranza siguiente funciona", async () => {
    const e = await incierta(1);
    for (const a of aplicaciones().filter((x) => (x.fields[AP.fields.movimientoTesoreria] as string[])[0] === e.movimiento)) await fake.client.delete(AP.id, [a.id]);
    const suyo = asientosDeTesoreria().find((a) => (a.fields[A.tesoreria] as string[])[0] === e.movimiento)!;
    await fake.client.delete(T.lineasAsiento.id, lineasDe(fake, suyo.id).map((l) => l.id));
    await fake.client.delete(T.asientos.id, [suyo.id]);
    await fake.client.delete(T.tesoreria.id, [e.movimiento]);
    await cobrar(cuerpo([[e.v1, 5_000]]));
    expect((await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`)).json.cobranzasIncompletas).toEqual([]);
    expect(verificar()).toEqual([]);
  });

  it.each<[string, (asientoId: string) => void, string]>([
    ["el asiento quedó Anulado", (a) => void (campos(T.asientos.id, a)![A.estado] = "Anulado"), "no tiene asiento Vigente"],
    ["se borraron las Aplicaciones", () => void aplicaciones().splice(0), "no tiene Aplicaciones"],
    ["una Aplicación cambiada", () => void (aplicaciones()[0].fields[AP.fields.importeAplicado] = 1), "lo aplicado (1.00) no coincide con lo acreditado en Deudores"],
  ])("una cobranza que después se rompe (%s) también bloquea", async (_n, romper, motivo) => {
    const v = await venta({ total: 100 });
    const otra = await venta({ total: 100 });
    const r = await cobrar(cuerpo([[v, 5_000]]));
    romper(r.asientoId);
    expect((await rechazo(cuerpo([[otra, 100]]), 409)).error).toContain(`movimiento ${r.movimientoId} (${motivo}`);
  });

  it("cobranzas completas y movimientos de siempre del Cliente nunca bloquean; dos a la vez sobre Ventas distintas entran las dos", async () => {
    fake.seed(T.tesoreria.id, { [F.cliente]: [ids.clienteA], [F.movimiento]: "Cobranza", [F.importe]: 5 });
    const vs = [await venta(), await venta(), await venta()];
    await cobrar(cuerpo([[vs[0], 100]]));
    await loginAs(ids.admin);
    pausa = () => new Promise((r) => setTimeout(r, 1));
    const rs = await Promise.all([post(cuerpo([[vs[1], 100]])), post(cuerpo([[vs[2], 100]]))]);
    expect(rs.map((r) => r.status)).toEqual([201, 201]);
  }, 30_000);

  it("si no se pueden leer las cobranzas del Cliente → 503 sin escribir; en pendientes, 503", async () => {
    const v = await venta();
    await cobrar(cuerpo([[v, 100]]));
    fake.failWhen((c) => c.tableId === T.tesoreria.id && JSON.stringify(c.options ?? "").includes(F.asientos), ambigua());
    await rechazo(cuerpo([[v, 100]]), 503, M.noLeido);
    expect((await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`)).status).toBe(503);
  });

  it("Aplicaciones aplicadas enteras pero sin respuesta: la cobranza está completa (no bloquea) y el saldo ya la descuenta", async () => {
    const v = await venta({ total: 100 });
    fake.failAfter(crea(AP.id), "todo", ambigua());
    await loginAs(ids.admin);
    expect((await post(cuerpo([[v, 6_000]]))).status).toBe(500);
    expect(verificar()).toEqual([]);
    expect((await rechazo(cuerpo([[v, 6_000]]), 409)).error).toContain("supera su saldo");
    const p = await pendientes(`tipo=cobranza&cliente=${ids.clienteA}`);
    expect([p.json.cobranzasIncompletas, p.json.ventas[0].saldo]).toEqual([[], 4_000]);
  });
});

describe("M-02: alta del asiento sin confirmar", () => {
  /** Un borrador Anulado y sin vincular sembrado a mano. */
  const borrador = (over: Record<string, unknown> = {}) => fake.seed(T.asientos.id, { [A.origen]: "Tesorería", [A.estado]: "Anulado", [A.fecha]: FECHA, [A.concepto]: "Cobranza · QA Cliente A", ...over });
  async function intentar() {
    const v = await venta({ total: 100 });
    // Borradores parecidos que NO son de este intento.
    const otros = [borrador({ [A.fecha]: "2026-10-19" }), borrador({ [A.concepto]: "Cobranza · QA Cliente B" }), borrador({ [A.origen]: "Venta" })];
    const antes = fake.rows(T.asientos.id).map((a) => a.id);
    await loginAs(ids.admin);
    return { v, otros, antes, nuevos: () => fake.rows(T.asientos.id).filter((a) => !antes.includes(a.id)), enviar: () => post(cuerpo([[v, 1_000]])) };
  }
  const sinBorrarAjenos = (e: Awaited<ReturnType<typeof intentar>>) => expect(fake.rows(T.asientos.id).map((a) => a.id)).toEqual(expect.arrayContaining(e.antes));

  it("respuesta perdida con el borrador creado → 500 con su ID; el movimiento se borra (nada lo vincula); no dice que no se guardó nada", async () => {
    const e = await intentar();
    fake.failAfter(crea(T.asientos.id), "todo", ambigua());
    const r = await e.enviar();
    expect(r.status).toBe(500);
    const [nuevo] = e.nuevos();
    expect([nuevo.fields[A.estado], nuevo.fields[A.tesoreria]]).toEqual(["Anulado", undefined]);
    expect(movimientos()).toHaveLength(0);
    expect(r.json.error).toBe(M.conBorrador((fake.calls.find((c) => c.method === "delete" && c.tableId === T.tesoreria.id)!.payload as string[])[0], [nuevo.id]));
    expect(r.json.error).not.toMatch(/No se guardó|No se modificó/);
    expect(r.json.error).toContain("setup:asientos -- --verify");
    for (const id of e.otros) expect(r.json.error).not.toContain(id);
    expect(fake.calls.filter((c) => c.method === "delete" && c.tableId === T.asientos.id)).toEqual([]);
    sinBorrarAjenos(e);
  });

  it("respuesta perdida y sin borrador → 500 que dice que no se encontró ninguno", async () => {
    const e = await intentar();
    fake.failWhen(crea(T.asientos.id), ambigua());
    const r = await e.enviar();
    expect(r.status).toBe(500);
    expect(r.json.error).toContain("no encontramos ningún borrador");
    expect(e.nuevos()).toEqual([]);
    expect(movimientos()).toHaveLength(0);
    sinBorrarAjenos(e);
  });

  it("no se pueden buscar los borradores → 500 que lo dice", async () => {
    const e = await intentar();
    fake.failWhen(crea(T.asientos.id), ambigua());
    fake.failWhen((c) => c.tableId === T.asientos.id && JSON.stringify(c.options ?? "").includes(A.origen) && String((c.options as { filterByFormula?: unknown }).filterByFormula).includes("Anulado"), ambigua());
    const r = await e.enviar();
    expect([r.status, r.json.error.includes("no pudimos buscar")]).toEqual([500, true]);
  });

  it("el borrador no se puede descartar (las líneas se rechazan y el borrado falla) → 500 con su ID", async () => {
    const e = await intentar();
    fake.failWhen(crea(T.lineasAsiento.id), definitiva());
    fake.failWhen((c) => c.method === "delete" && c.tableId === T.asientos.id, ambigua());
    const r = await e.enviar();
    expect(r.status).toBe(500);
    expect(r.json.error).toContain(e.nuevos()[0].id);
  }, 30_000);

  it("además no se puede borrar el movimiento → el 500 nombra el movimiento y el borrador", async () => {
    const e = await intentar();
    fake.failAfter(crea(T.asientos.id), "todo", ambigua());
    fake.failWhen((c) => c.method === "delete" && c.tableId === T.tesoreria.id, ambigua());
    const r = await e.enviar();
    expect(r.status).toBe(500);
    expect(r.json.error).toContain(movimientos()[0].id);
    expect(r.json.error).toContain(e.nuevos()[0].id);
    // Y ese movimiento bloquea la siguiente (M-01).
    expect((await rechazo(cuerpo([[e.v, 1_000]]), 409)).error).toContain(movimientos()[0].id);
  });

  it("rechazo definitivo del alta del asiento → 503, como antes, y se puede reintentar", async () => {
    const e = await intentar();
    fake.failWhen(crea(T.asientos.id), definitiva());
    const r = await e.enviar();
    expect([r.status, r.json.error]).toEqual([503, WRITE_MESSAGES.revertido]);
    expect(movimientos()).toHaveLength(0);
    expect((await e.enviar()).status).toBe(201);
  });
});

describe("B-01v2: sin identidad no se hace nada", () => {
  const actores: [string, unknown][] = [
    ["actor undefined", undefined],
    ["actor null", null],
    ["email undefined", {}],
    ["email null", { email: null }],
    ["email numérico", { email: 7 }],
    ["email vacío", { email: "" }],
    ["email en blanco", { email: "   " }],
  ];

  it.each(actores)("%s → AuthError 401, sin leer, sin escribir y sin dejar nada recordado", async (_n, actor) => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 1_000]]);
    const m = fake.calls.length;
    const antes = foto();
    meses.llamadas.length = 0; // las Ventas de arriba también lo consultan
    const error = await registrarCobranza(body, actor as never, rapido).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AuthError);
    expect([(error as InstanceType<typeof AuthError>).status, (error as Error).message]).toEqual([401, AUTH_MESSAGES.noSession]);
    expect(fake.calls.length).toBe(m);
    expect(meses.llamadas).toEqual([]);
    expect(foto()).toBe(antes);
    // Con tope 1, una entrada recordada por el rechazo no dejaría lugar para este pedido.
    expect((await registrarCobranza(body, ANA, { ...rapido, maxPedidos: 1 })).ok).toBe(true);
  });

  it("dos llamadas con el actor en blanco nunca comparten un resultado: las dos se rechazan, también mientras la primera está pendiente", async () => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 1_000]]);
    const rs = await Promise.allSettled([registrarCobranza(body, { email: " " }, rapido), registrarCobranza(body, { email: " " }, rapido)]);
    expect(rs.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(movimientos()).toHaveLength(0);
  });

  it("un email válido con mayúsculas y espacios es la misma clave", async () => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 1_000]]);
    const a = await registrarCobranza(body, ANA, rapido);
    expect(a.ok).toBe(true);
    expect(await registrarCobranza(body, { email: "  Ana@KAIROS.test " }, rapido)).toEqual(a);
    expect(movimientos()).toHaveLength(1);
  });
});

describe("M-01v2: la guarda exige todos los asientos y todas las líneas", () => {
  async function conCobranza() {
    const v = await venta({ total: 100 });
    const otra = await venta({ total: 100 });
    const r = await cobrar(cuerpo([[v, 5_000]]));
    return { otra, r, pend: () => pendientes(`tipo=cobranza&cliente=${ids.clienteA}`) };
  }
  async function bloqueada(e: Awaited<ReturnType<typeof conCobranza>>) {
    await rechazo(cuerpo([[e.otra, 100]]), 503, M.cobranzaSinLeer);
    const p = await e.pend();
    expect([p.status, p.json]).toEqual([503, { error: M.cobranzaSinLeer }]);
    const directo = await pendientesDeCobranza("cobranza", ids.clienteA);
    expect(directo.ok ? 0 : directo.status).toBe(503);
  }

  it.each(["Vigente", "Anulado"])("el movimiento referencia dos asientos (el segundo %s) y vuelve uno solo → 503 sin escribir; también en pendientes", async (estado) => {
    const e = await conCobranza();
    const segundo = fake.seed(T.asientos.id, { [A.estado]: estado, [A.origen]: "Tesorería", [A.tesoreria]: [e.r.movimientoId] });
    expect(campos(T.tesoreria.id, e.r.movimientoId)![F.asientos]).toContain(segundo);
    fake.hide(T.asientos.id, (a) => a.id === segundo);
    await bloqueada(e);
  });

  it("vuelve el asiento pero le falta una línea → 503 sin escribir; también en pendientes", async () => {
    const e = await conCobranza();
    const [linea] = lineasDe(fake, e.r.asientoId);
    fake.hide(T.lineasAsiento.id, (l) => l.id === linea.id);
    await bloqueada(e);
  });

  it("falta el único asiento → 503 (no se informa como cobranza sin asiento)", async () => {
    const e = await conCobranza();
    fake.hide(T.asientos.id, (a) => a.id === e.r.asientoId);
    await bloqueada(e);
  });

  it("con todos los registros, una cobranza completa no bloquea", async () => {
    const e = await conCobranza();
    expect((await e.pend()).json.cobranzasIncompletas).toEqual([]);
    await cobrar(cuerpo([[e.otra, 100]]));
  });
});

describe("L-01v2: la memoria de pedidos tiene vida máxima y tope", () => {
  /** Retiene la n-ésima lectura del Cliente hasta que se la suelte (con o sin error). */
  function retener(...cuales: number[]) {
    let n = 0;
    const sueltas = new Map<number, (e?: Error) => void>();
    pausa = (metodo, args) => {
      if (metodo !== "get" || args[0] !== T.clientes.id) return;
      const i = n++;
      if (!cuales.includes(i)) return;
      return new Promise<void>((ok, mal) => void sueltas.set(i, (e) => (e ? mal(e) : ok())));
    };
    return async (i: number, e?: Error) => {
      await vi.waitFor(() => expect(sueltas.has(i)).toBe(true));
      sueltas.get(i)!(e);
    };
  }
  const reloj = () => {
    const r = { t: 0, opciones: { now: () => r.t, deps: { sleep: async () => {} } } };
    return r;
  };

  it("un pedido en curso vence a los 15 minutos de empezar; antes sigue en curso y después es uno nuevo, que valida contra lo guardado", async () => {
    expect(VIGENCIA_EN_CURSO_MS).toBe(15 * 60 * 1000);
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 10_000]]);
    const c = reloj();
    const soltar = retener(0);
    const primero = registrarCobranza(body, ANA, c.opciones);
    c.t = VIGENCIA_EN_CURSO_MS - 1;
    const antes = await registrarCobranza(body, ANA, c.opciones);
    expect(antes.ok ? "" : antes.error).toBe(M.enCurso);
    c.t = VIGENCIA_EN_CURSO_MS;
    const nuevo = registrarCobranza(body, ANA, c.opciones);
    await soltar(0);
    const [a, b] = await Promise.all([primero, nuevo]);
    expect(a.ok).toBe(true);
    expect(b.ok ? "" : b.error).toContain("sin saldo pendiente");
    expect(movimientos()).toHaveLength(1);
  });

  it("el original vencido que termina tarde no borra la entrada del pedido nuevo", async () => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 1_000]]);
    const c = reloj();
    const soltar = retener(0, 1);
    const primero = registrarCobranza(body, ANA, c.opciones).then(() => "ok", () => "error");
    c.t = VIGENCIA_EN_CURSO_MS;
    const nuevo = registrarCobranza(body, ANA, c.opciones);
    await soltar(0, new Error("se cayó"));
    expect(await primero).toBe("error");
    const tercero = await registrarCobranza(body, ANA, c.opciones);
    expect(tercero.ok ? "" : tercero.error).toBe(M.enCurso);
    await soltar(1);
    expect((await nuevo).ok).toBe(true);
    expect(movimientos()).toHaveLength(1);
  });

  it("los terminados conservan sus 10 minutos", async () => {
    const v = await venta({ total: 100 });
    const body = cuerpo([[v, 1_000]]);
    const c = reloj();
    const a = await registrarCobranza(body, ANA, c.opciones);
    c.t = VIGENCIA_PEDIDO_MS - 1;
    expect(await registrarCobranza(body, ANA, c.opciones)).toEqual(a);
    expect(movimientos()).toHaveLength(1);
    c.t = VIGENCIA_PEDIDO_MS;
    expect((await registrarCobranza(body, ANA, c.opciones)).ok).toBe(true);
    expect(movimientos()).toHaveLength(2);
  });

  it("con el tope lleno sale el terminado más viejo; los demás se siguen recordando", async () => {
    const v = await venta({ total: 100 });
    const [x, y, z] = [0, 1, 2].map(() => cuerpo([[v, 100]]));
    const c = reloj();
    const o = { ...c.opciones, maxPedidos: 2 };
    const rx = await registrarCobranza(x, ANA, o);
    c.t = 1;
    const ry = await registrarCobranza(y, ANA, o);
    c.t = 2;
    const rz = await registrarCobranza(z, ANA, o); // sale x
    expect(await registrarCobranza(y, ANA, o)).toEqual(ry);
    expect(await registrarCobranza(z, ANA, o)).toEqual(rz);
    expect(movimientos()).toHaveLength(3);
    expect(await registrarCobranza(x, ANA, o)).not.toEqual(rx); // ya no se recordaba: es nuevo
    expect(movimientos()).toHaveLength(4);
  });

  it("con el tope lleno sale primero el vencido: el terminado vigente se conserva", async () => {
    const c = reloj();
    const o = { ...c.opciones, maxPedidos: 2 };
    const deA = await venta({ total: 100 });
    const deB = await venta({ total: 100, cliente: ids.clienteB });
    const enB = () => cuerpo([[deB, 100]], { clienteId: ids.clienteB });
    const soltar = retener(0);
    const colgado = registrarCobranza(cuerpo([[deA, 100]]), ANA, o).catch(() => "error"); // en curso desde t = 0
    await new Promise((r) => setTimeout(r, 0));
    c.t = VIGENCIA_PEDIDO_MS;
    const terminado = enB();
    const rt = await registrarCobranza(terminado, ANA, o); // recordado hasta t = 20 minutos
    c.t = VIGENCIA_EN_CURSO_MS;
    expect((await registrarCobranza(enB(), ANA, o)).ok).toBe(true); // ocupa el lugar del vencido
    expect(await registrarCobranza(terminado, ANA, o)).toEqual(rt);
    expect(movimientos()).toHaveLength(2);
    await soltar(0, new Error("se cayó"));
    expect(await colgado).toBe("error");
  });

  it("con el tope (5.000) ocupado entero por pedidos en curso, el siguiente → 503 sin leer; ninguno se desaloja antes de vencer", async () => {
    expect(MAX_PEDIDOS).toBe(5000);
    const v = await venta({ total: 100 });
    const c = reloj();
    const soltar = retener(0);
    const enCurso = Array.from({ length: MAX_PEDIDOS }, () => cuerpo([[v, 1]]));
    // El primero queda retenido con el candado del Cliente; los demás esperan en fila sin leer.
    const pendientesDe = enCurso.map((b) => registrarCobranza(b, ANA, c.opciones).then(() => "ok", () => "error"));
    await new Promise((r) => setTimeout(r, 0));
    const m = fake.calls.length;
    const sobra = cuerpo([[v, 1]]);
    expect(await registrarCobranza(sobra, ANA, c.opciones)).toEqual({ ok: false, status: 503, error: M.demasiadosPedidos });
    expect(fake.calls.length).toBe(m);
    const primero = await registrarCobranza(enCurso[0], ANA, c.opciones);
    expect(primero.ok ? "" : primero.error).toBe(M.enCurso);
    // Vencidos todos, hay lugar otra vez. Se suelta la fila con el mes cerrado, para que terminen sin escribir.
    meses.cerrado = "cerrado";
    c.t = VIGENCIA_EN_CURSO_MS;
    const despues = registrarCobranza(sobra, ANA, c.opciones);
    await soltar(0, new Error("se cayó"));
    expect((await despues).ok).toBe(false);
    await Promise.all(pendientesDe);
    expect(movimientos()).toHaveLength(0);
  }, 60_000);
});
