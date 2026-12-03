/**
 * CC-F6-06b: el servicio de Aplicaciones, el Saldo pendiente de las listas y las guardas de edición y
 * borrado de una Venta o Compra aplicada. Rutas reales + servicios + motor contable contra el Airtable falso
 * estricto. Datos sintéticos.
 */
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { cuitSintetico } from "./arca-fixture";
import { lineasDe, sembrarContabilidad, vigentesDeCompra, vigentesDeVenta } from "./contable-fixture";
import { createFakeAirtable } from "./fake-airtable";

const SECRET = "a".repeat(44);
const fake = createFakeAirtable();
const cookieJar = new Map<string, string>();

/** Pausa a medida: corre antes de cada llamada al cliente (tests de concurrencia). */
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

vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => cliente }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined) }),
}));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), connection: async () => {} }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SESSION_SECRET: SECRET, AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }) }));

const { SESSION_COOKIE } = await import("@/lib/auth/constants");
const { signSessionToken } = await import("@/lib/auth/token");
const { passwordFingerprint } = await import("@/lib/auth/password-hash");
const { clearUserCache } = await import("@/lib/auth/user-cache");
const listRoute = await import("@/app/api/admin/comprobantes/[tabla]/route");
const itemRoute = await import("@/app/api/admin/comprobantes/[tabla]/[id]/route");
const servicio = await import("@/lib/contabilidad/server/aplicaciones");
const { APLICACION_MESSAGES } = await import("@/lib/contabilidad/aplicaciones");
const { SALDO_NOTAS } = await import("@/lib/contabilidad/saldo-comprobante");
const { COMPROBANTE_MESSAGES } = await import("@/lib/ventas-compras/server/comprobantes");

const { APLICACIONES_MESSAGES: M, aplicacionesDeComprobantes, borrarAplicacionesDeMovimiento, crearAplicaciones, leerAplicaciones, AplicacionMalFormada } = servicio;

const T = TABLES;
const V = T.ventas.fields;
const C = T.compras.fields;
const AP = T.aplicaciones;
const U = T.usuarios.fields;
const L = T.lineasAsiento.fields;
const CUIT_A = cuitSintetico("30", 86000001);
const CUIT_P = cuitSintetico("30", 86000002);

let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash("clave-de-prueba", 4);
});

let ids: Record<string, string>;
let cuentas: Record<string, string>;
beforeEach(() => {
  fake.reset();
  pausa = null;
  cookieJar.clear();
  clearUserCache();
  vi.spyOn(console, "error").mockImplementation(() => {});
  cuentas = sembrarContabilidad(fake);
  const tipo = (codigo: number, signo: number) => fake.seed(T.tiposComprobante.id, { [T.tiposComprobante.fields.codigo]: codigo, [T.tiposComprobante.fields.signo]: signo });
  const user = (email: string, rol: string) =>
    fake.seed(T.usuarios.id, { [U.nombre]: email, [U.email]: email, [U.rol]: rol, [U.sigla]: email.slice(0, 2).toUpperCase(), [U.estado]: "Activo", [U.debeCambiarPassword]: false, [U.passwordHash]: hash });
  const un = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "Consultoría" });
  const un2 = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "Capacitación" });
  const clienteA = fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente A", [T.clientes.fields.sigla]: "QA", [T.clientes.fields.estado]: "Activo", [T.clientes.fields.cuit]: CUIT_A });
  const clienteP = fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente P", [T.clientes.fields.sigla]: "QP", [T.clientes.fields.estado]: "Activo" });
  const proyecto = (codigo: string, c: string) =>
    fake.seed(T.proyectos.id, { [T.proyectos.fields.codigo]: codigo, [T.proyectos.fields.estado]: "Activo", [T.proyectos.fields.cliente]: [c], [T.proyectos.fields.unidadNegocio]: [un] });
  const proveedor = (nombre: string, cuit: string) => fake.seed(T.proveedores.id, { [T.proveedores.fields.nombre]: nombre, [T.proveedores.fields.cuit]: cuit });
  ids = {
    admin: user("ana@kairos.test", "Admin"),
    empleado: user("eva@kairos.test", "Empleado"),
    cliente: user("cli@kairos.test", "Cliente"),
    factC: tipo(11, 1),
    ncC: tipo(13, -1),
    un,
    un2,
    clienteA,
    clienteP,
    proyectoP: proyecto("QP - Web", clienteP),
    proyectoA: proyecto("QA - Web", clienteA),
    proveedor: proveedor("QA Proveedor P", CUIT_P),
    proveedor2: proveedor("QA Proveedor Q", cuitSintetico("30", 86000003)),
    gastos: fake.seed(T.categorias.id, { [T.categorias.fields.nombre]: "Gastos varios", [T.categorias.fields.tipo]: "Gasto" }),
    sk: fake.seed(T.socios.id, { [T.socios.fields.sigla]: "SK", [T.socios.fields.nombre]: "Socio SK" }),
    lr: fake.seed(T.socios.id, { [T.socios.fields.sigla]: "LR", [T.socios.fields.nombre]: "Socio LR" }),
  };
  fake.seed(T.categorias.id, { [T.categorias.fields.nombre]: "Ingresos por servicios", [T.categorias.fields.tipo]: "Ingreso" });
  fake.seed(T.parametros.id, { [T.parametros.fields.concepto]: "Categoría por defecto en Ventas", [T.parametros.fields.valor]: "Ingresos por servicios" });
});

async function loginAs(userId: string) {
  cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
}
type Tabla = "ventas" | "compras";
function req(method: string, url: string, body?: unknown) {
  const cookie = cookieJar.get(SESSION_COOKIE);
  return new NextRequest(`http://localhost${url}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    headers: { "content-type": "application/json", ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}) },
  });
}
const json = async (res: Response) => ({ status: res.status, json: (await res.json()) as Record<string, unknown> });
const ctx = (tabla: Tabla, id: string) => ({ params: Promise.resolve({ tabla, id }) });
const patch = async (tabla: Tabla, id: string, body: unknown) => json(await itemRoute.PATCH(req("PATCH", `/api/admin/comprobantes/${tabla}/${id}`, body), ctx(tabla, id)));
const del = async (tabla: Tabla, id: string) => json(await itemRoute.DELETE(req("DELETE", `/api/admin/comprobantes/${tabla}/${id}`), ctx(tabla, id)));
const list = async (tabla: Tabla, extra = "") =>
  json(await listRoute.GET(req("GET", `/api/admin/comprobantes/${tabla}?desde=2026-10-01&hasta=2026-10-31${extra}`), { params: Promise.resolve({ tabla }) }));

let n = 0;
function venta(over: Record<string, unknown> = {}) {
  n++;
  return fake.seed(T.ventas.id, {
    [V.claveArca]: `11|2|${n}|${CUIT_A}`,
    [V.fecha]: "2026-10-15",
    [V.tipo]: "11 - Factura C",
    [V.tipoComprobante]: [ids.factC],
    [V.puntoVenta]: 2,
    [V.numeroDesde]: n,
    [V.nroDocReceptor]: CUIT_A,
    [V.denominacionReceptor]: "QA Cliente A",
    [V.moneda]: "$",
    [V.impTotal]: 1210,
    [V.totalIva]: 210,
    [V.cliente]: [ids.clienteA],
    ...over,
  });
}
function compra(over: Record<string, unknown> = {}) {
  n++;
  return fake.seed(T.compras.id, {
    [C.claveArca]: `11|2|${n}|${CUIT_P}`,
    [C.fecha]: "2026-10-15",
    [C.tipo]: "11 - Factura C",
    [C.tipoComprobante]: [ids.factC],
    [C.puntoVenta]: 2,
    [C.numeroDesde]: n,
    [C.nroDocEmisor]: CUIT_P,
    [C.denominacionEmisor]: "QA Proveedor P",
    [C.moneda]: "$",
    [C.impTotal]: 1210,
    [C.totalIva]: 210,
    [C.proveedor]: [ids.proveedor],
    [C.categoria]: [ids.gastos],
    ...over,
  });
}
async function ventaConAsiento(over: Record<string, unknown> = {}) {
  await loginAs(ids.admin);
  const id = venta(over);
  expect((await patch("ventas", id, { cuenta: cuentas["4.2.1.03"] })).status).toBe(200);
  return id;
}
async function compraConAsiento(over: Record<string, unknown> = {}, forma = "2.1.1.01") {
  await loginAs(ids.admin);
  const id = compra(over);
  expect((await patch("compras", id, { cuenta: cuentas["5.2.1.04"], formaDePago: cuentas[forma] })).status).toBe(200);
  return id;
}

const movimiento = () => fake.seed(T.tesoreria.id, {});
/** Una fila de Aplicaciones puesta a mano (como la dejaría otra cobranza). `importe` en pesos. */
const sembrar = (tipo: "venta" | "compra", id: string, importe: unknown, mov = movimiento()) =>
  fake.seed(AP.id, { [AP.fields.importeAplicado]: importe, [AP.fields.movimientoTesoreria]: [mov], [tipo === "venta" ? AP.fields.venta : AP.fields.compra]: [id] });
const aVenta = (id: string, importe: number) => ({ venta: id, compra: null, importe });
const aCompra = (id: string, importe: number) => ({ venta: null, compra: id, importe });
const filas = () => fake.rows(AP.id);
const campos = (tabla: Tabla, id: string) => fake.rows(T[tabla].id).find((r) => r.id === id)?.fields;
const escrituras = (desde: number) => fake.calls.slice(desde).filter((c) => c.method !== "list");
const marca = () => fake.calls.length;

// ── Servicio ─────────────────────────────────────────────────────────────────

describe("lectura estricta de Aplicaciones", () => {
  it.each<[string, () => Record<string, unknown>]>([
    ["importe texto", () => ({ [AP.fields.importeAplicado]: "10" })],
    ["importe 0", () => ({ [AP.fields.importeAplicado]: 0 })],
    ["3 decimales", () => ({ [AP.fields.importeAplicado]: 1.005 })],
    ["Venta y Compra", () => ({ [AP.fields.compra]: [compra()] })],
    ["sin movimiento", () => ({ [AP.fields.movimientoTesoreria]: undefined })],
    ["dos movimientos", () => ({ [AP.fields.movimientoTesoreria]: [movimiento(), movimiento()] })],
    ["link que no es lista", () => ({ [AP.fields.compra]: "x" })],
  ])("%s → LANZA con el ID del registro, en la lectura completa", async (_n, cambio) => {
    sembrar("venta", venta(), 10);
    const mala = fake.seed(AP.id, { [AP.fields.importeAplicado]: 10, [AP.fields.movimientoTesoreria]: [movimiento()], [AP.fields.venta]: [venta()], ...cambio() });
    const error = await leerAplicaciones().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AplicacionMalFormada);
    expect((error as InstanceType<typeof AplicacionMalFormada>).registro).toBe(mala);
  });

  it("por comprobante: solo las suyas, en centavos; una fila mal formada o que no vuelve LANZA", async () => {
    const a = venta();
    const b = venta();
    const x = sembrar("venta", a, 10.07);
    sembrar("venta", b, 5);
    const r = await aplicacionesDeComprobantes("ventas", [a]);
    expect(r.get(a)).toMatchObject([{ id: x, venta: a, importe: 1007 }]);
    expect([...r.keys()]).toEqual([a]);
    fake.hide(AP.id, (f) => f.id === x);
    await expect(aplicacionesDeComprobantes("ventas", [a])).rejects.toThrow();
  });
});

describe("crearAplicaciones", () => {
  it("crea las filas validadas, en centavos → pesos, vinculadas al movimiento y a cada comprobante", async () => {
    const a = await ventaConAsiento();
    const b = venta(); // vieja: sin cuenta ni asiento, se puede aplicar
    const mov = movimiento();
    const r = await crearAplicaciones(mov, [aVenta(a, 50_000), aVenta(b, 121_000)]);
    expect(r).toMatchObject({ ok: true });
    expect(filas().map((f) => [f.fields[AP.fields.importeAplicado], f.fields[AP.fields.venta], f.fields[AP.fields.compra], f.fields[AP.fields.movimientoTesoreria]])).toEqual([
      [500, [a], undefined, [mov]],
      [1210, [b], undefined, [mov]],
    ]);
  });

  it("en lotes de 10", async () => {
    const mov = movimiento();
    const ventas = Array.from({ length: 23 }, () => venta());
    const desde = marca();
    expect((await crearAplicaciones(mov, ventas.map((v) => aVenta(v, 100)))).ok).toBe(true);
    const creates = fake.calls.slice(desde).filter((c) => c.method === "create" && c.tableId === AP.id);
    expect(creates.map((c) => (c.payload as unknown[]).length)).toEqual([10, 10, 3]);
  });

  it("por encima del saldo ACTUAL (leído dentro del candado) → 409 sin escribir", async () => {
    const a = venta();
    sembrar("venta", a, 1000);
    const desde = marca();
    expect(await crearAplicaciones(movimiento(), [aVenta(a, 21_001)])).toEqual({ ok: false, status: 409, error: APLICACION_MESSAGES.superaSaldo });
    expect(escrituras(desde)).toEqual([]);
    expect((await crearAplicaciones(movimiento(), [aVenta(a, 21_000)])).ok).toBe(true);
  });

  it.each<[string, () => Promise<[string, ReturnType<typeof aVenta>[]]>, number, string]>([
    ["nota de crédito", async () => [movimiento(), [aVenta(venta({ [V.tipoComprobante]: [ids.ncC] }), 1)]], 409, APLICACION_MESSAGES.notaDeCredito],
    ["compra de contado", async () => [movimiento(), [aCompra(await compraConAsiento({}, "1.1.1.01"), 1) as never]], 409, M.contado],
    ["comprobante con cuenta y sin asiento", async () => [movimiento(), [aVenta(venta({ [V.categoriaCuenta]: [cuentas["4.2.1.03"]] }), 1)]], 409, M.faltaAsiento],
    ["monedas mezcladas", async () => [movimiento(), [aVenta(venta(), 1), aVenta(venta({ [V.moneda]: "DOL", [V.tipoCambio]: 1000 }), 1)]], 409, APLICACION_MESSAGES.monedas],
    ["ventas y compras", async () => [movimiento(), [aVenta(venta(), 1), aCompra(compra(), 1) as never]], 409, APLICACION_MESSAGES.tipos],
    ["el mismo comprobante dos veces", async () => { const v = venta(); return [movimiento(), [aVenta(v, 1), aVenta(v, 1)]]; }, 409, APLICACION_MESSAGES.repetido],
    ["el comprobante no existe", async () => [movimiento(), [aVenta("recNOEXISTE000001", 1)]], 404, M.comprobanteNoExiste],
    ["el movimiento no existe", async () => ["recNOEXISTE000002", [aVenta(venta(), 1)]], 404, M.movimientoNoExiste],
    ["fila con Venta y Compra", async () => [movimiento(), [{ venta: venta(), compra: compra(), importe: 1 } as never]], 400, APLICACION_MESSAGES.fila],
    ["importe 0", async () => [movimiento(), [aVenta(venta(), 0)]], 400, APLICACION_MESSAGES.importe],
    ["sin filas", async () => [movimiento(), []], 409, APLICACION_MESSAGES.sinImportes],
  ])("%s → rechazado sin escribir", async (_n, preparar, status, error) => {
    const [mov, pedido] = await preparar();
    const desde = marca();
    expect(await crearAplicaciones(mov, pedido)).toEqual({ ok: false, status, error });
    expect(escrituras(desde)).toEqual([]);
  });

  it("un movimiento que ya tiene aplicaciones → 409", async () => {
    const mov = movimiento();
    sembrar("venta", venta(), 1, mov);
    expect(await crearAplicaciones(mov, [aVenta(venta(), 1)])).toEqual({ ok: false, status: 409, error: M.yaTieneAplicaciones });
  });

  it("una aplicación mal formada de un comprobante → 500 con su ID, sin escribir", async () => {
    const a = venta();
    const mala = sembrar("venta", a, "10");
    const desde = marca();
    expect(await crearAplicaciones(movimiento(), [aVenta(a, 1)])).toEqual({ ok: false, status: 500, error: M.malFormada(mala) });
    expect(escrituras(desde)).toEqual([]);
  });

  it("falla en el segundo lote → se borra SOLO lo creado por este pedido; las filas ajenas quedan", async () => {
    const ventas = Array.from({ length: 15 }, () => venta());
    const ajena = sembrar("venta", ventas[0], 1);
    fake.failWhen((c, i) => c.method === "create" && c.tableId === AP.id && i === 1);
    const desde = marca();
    expect(await crearAplicaciones(movimiento(), ventas.map((v) => aVenta(v, 100)))).toEqual({ ok: false, status: 503, error: M.noGuardadas });
    expect(filas().map((f) => f.id)).toEqual([ajena]);
    const borrados = fake.calls.slice(desde).filter((c) => c.method === "delete");
    expect(borrados.every((c) => c.tableId === AP.id && !JSON.stringify(c.payload).includes(ajena))).toBe(true);
  });

  it("create que responde error pero se aplicó: no se borra a ciegas → 500 con el movimiento", async () => {
    const mov = movimiento();
    fake.failAfter((c) => c.method === "create" && c.tableId === AP.id, "todo");
    expect(await crearAplicaciones(mov, [aVenta(venta(), 100)])).toEqual({ ok: false, status: 500, error: M.incompletas(mov) });
    expect(filas()).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "delete")).toEqual([]);
  });

  it("la relectura no coincide (se guardó otro importe) → se deshace → 503", async () => {
    fake.alterarAlCrear(AP.id, (f) => ({ ...f, [AP.fields.importeAplicado]: 2 }));
    expect(await crearAplicaciones(movimiento(), [aVenta(venta(), 100)])).toMatchObject({ ok: false, status: 503 });
    expect(filas()).toEqual([]);
  });

  it("falla y además no se puede borrar → 500 con el movimiento", async () => {
    const mov = movimiento();
    fake.alterarAlCrear(AP.id, (f) => ({ ...f, [AP.fields.importeAplicado]: 2 }));
    fake.fail("delete", AP.id);
    expect(await crearAplicaciones(mov, [aVenta(venta(), 100)])).toEqual({ ok: false, status: 500, error: M.incompletas(mov) });
  });

  it("dos altas a la vez sobre el mismo comprobante van en fila: la segunda ve la primera", async () => {
    const a = venta();
    pausa = async (metodo, args) => {
      if (metodo === "create" && args[0] === AP.id) await new Promise((r) => setTimeout(r, 20));
    };
    const r = await Promise.all([crearAplicaciones(movimiento(), [aVenta(a, 70_000)]), crearAplicaciones(movimiento(), [aVenta(a, 70_000)])]);
    expect(r.map((x) => x.ok).sort()).toEqual([false, true]);
    expect(r.find((x) => !x.ok)).toEqual({ ok: false, status: 409, error: APLICACION_MESSAGES.superaSaldo });
    expect(filas()).toHaveLength(1);
  });

  it("un alta y el borrado del comprobante a la vez van en fila: el borrado ve la aplicación → 409", async () => {
    await loginAs(ids.admin);
    const a = venta();
    pausa = async (metodo, args) => {
      if (metodo === "create" && args[0] === AP.id) await new Promise((r) => setTimeout(r, 30));
    };
    const alta = crearAplicaciones(movimiento(), [aVenta(a, 100)]);
    const borrado = del("ventas", a);
    expect((await alta).ok).toBe(true);
    expect((await borrado).status).toBe(409);
    expect(campos("ventas", a)).toBeDefined();
  });
});

describe("borrarAplicacionesDeMovimiento", () => {
  it("borra solo las del movimiento, verificadas, y devuelve lo borrado", async () => {
    const a = venta();
    const mov = movimiento();
    const mias = [sembrar("venta", a, 1, mov), sembrar("venta", venta(), 2, mov)];
    const ajena = sembrar("venta", a, 3);
    const r = await borrarAplicacionesDeMovimiento(mov);
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.data.borradas.map((f) => [f.id, f.importe])).toEqual([[mias[0], 100], [mias[1], 200]]);
    expect(filas().map((f) => f.id)).toEqual([ajena]);
    expect(await borrarAplicacionesDeMovimiento(mov)).toEqual({ ok: true, data: { borradas: [] } });
  });

  it("movimiento inexistente → 404; fila mal formada → 500 sin borrar; sin poder leer → 503", async () => {
    expect(await borrarAplicacionesDeMovimiento("recNOEXISTE000001")).toMatchObject({ ok: false, status: 404 });
    const mov = movimiento();
    const mala = sembrar("venta", venta(), "x", mov);
    expect(await borrarAplicacionesDeMovimiento(mov)).toEqual({ ok: false, status: 500, error: M.malFormada(mala) });
    expect(filas()).toHaveLength(1);
    fake.fail("list", AP.id);
    expect(await borrarAplicacionesDeMovimiento(mov)).toEqual({ ok: false, status: 503, error: M.noLeidasMovimiento });
  });

  it("si no se pueden borrar → 500 con los IDs que quedan", async () => {
    const mov = movimiento();
    const x = sembrar("venta", venta(), 1, mov);
    fake.fail("delete", AP.id);
    expect(await borrarAplicacionesDeMovimiento(mov)).toEqual({ ok: false, status: 500, error: M.noBorradas([x]) });
  });
});

// ── Guardas de edición y borrado ─────────────────────────────────────────────

describe("Venta con cobranzas aplicadas", () => {
  async function aplicada(over: Record<string, unknown> = {}) {
    const id = await ventaConAsiento(over);
    sembrar("venta", id, 100);
    sembrar("venta", id, 50);
    return id;
  }

  it("un Proyecto de otro cliente cambia el Cliente → 409 con la cantidad, sin ninguna escritura", async () => {
    const id = await aplicada();
    const desde = marca();
    const r = await patch("ventas", id, { proyecto: ids.proyectoP, observaciones: "x" });
    expect(r).toEqual({ status: 409, json: { error: M.noSePuedeCambiar("venta", ["el Cliente"], 2) } });
    expect(String(r.json.error)).toContain("2 aplicaciones");
    expect(escrituras(desde)).toEqual([]);
  });

  it.each<[string, () => Record<string, string>]>([
    ["Categoría cuenta (regenera)", () => ({ cuenta: cuentas["4.2.1.01"] })],
    ["Proyecto del mismo cliente (regenera)", () => ({ proyecto: ids.proyectoA })],
    ["UN (regenera)", () => ({ unidadNegocio: ids.un2 })],
    ["Mes devengado", () => ({ mesDevengado: "2026-09" })],
    ["Observaciones", () => ({ observaciones: "cobrada en parte" })],
  ])("permitido: %s", async (nombre, cambio) => {
    const id = await aplicada();
    const antes = vigentesDeVenta(fake, id)[0].id;
    const aplicaciones = JSON.stringify(filas());
    expect((await patch("ventas", id, cambio())).status).toBe(200);
    expect(vigentesDeVenta(fake, id)).toHaveLength(1);
    expect(vigentesDeVenta(fake, id)[0].id !== antes).toBe(nombre.includes("regenera"));
    expect(JSON.stringify(filas())).toBe(aplicaciones);
  });

  it("Cuenta Otros Tributos: permitida y regenera", async () => {
    await loginAs(ids.admin);
    const conOt = venta({ [V.impTotal]: 1310, [V.otrosTributos]: 100 });
    expect((await patch("ventas", conOt, { cuenta: cuentas["4.2.1.03"], cuentaOt: cuentas["2.1.3.03"] })).status).toBe(200);
    sembrar("venta", conOt, 100);
    const antes = vigentesDeVenta(fake, conOt)[0].id;
    expect((await patch("ventas", conOt, { cuentaOt: cuentas["2.1.3.04"] })).status).toBe(200);
    expect(vigentesDeVenta(fake, conOt)[0].id).not.toBe(antes);
  });

  it("los importes, la Moneda, el TC y el Signo no son editables: se ignoran aunque se manden", async () => {
    const id = await aplicada();
    const antes = JSON.stringify(campos("ventas", id));
    expect((await patch("ventas", id, { impTotal: "1", totalIva: "0", moneda: "DOL", tipoCambio: "9", tipoComprobante: ids.ncC, cliente: ids.clienteP })).status).toBe(200);
    expect(JSON.stringify(campos("ventas", id))).toBe(antes);
  });

  it("borrar → 409 con la cantidad; no se borra nada (ni el asiento ni las aplicaciones)", async () => {
    const id = await aplicada();
    const desde = marca();
    expect(await del("ventas", id)).toEqual({ status: 409, json: { error: M.noSePuedeBorrar("venta", 2) } });
    expect(escrituras(desde)).toEqual([]);
    expect(filas()).toHaveLength(2);
  });

  it("sin poder leer las aplicaciones: ni editar ni borrar (503, sin escrituras); mal formada → 500 con el ID", async () => {
    const id = await aplicada();
    fake.fail("list", AP.id);
    const desde = marca();
    for (const r of [await patch("ventas", id, { observaciones: "x" }), await del("ventas", id)]) expect(r).toEqual({ status: 503, json: { error: M.noLeidas } });
    expect(escrituras(desde)).toEqual([]);
  });

  it("una fila mal formada de la Venta → 500 con su ID, sin escrituras", async () => {
    const id = await ventaConAsiento();
    const mala = sembrar("venta", id, 1.005);
    const desde = marca();
    for (const r of [await patch("ventas", id, { observaciones: "x" }), await del("ventas", id)]) expect(r).toEqual({ status: 500, json: { error: M.malFormada(mala) } });
    expect(escrituras(desde)).toEqual([]);
  });

  it("sin aplicaciones todo sigue como antes: cambia de cliente y se borra", async () => {
    const id = await ventaConAsiento();
    sembrar("venta", venta(), 1); // de otra venta
    expect((await patch("ventas", id, { proyecto: ids.proyectoP })).status).toBe(200);
    expect((await del("ventas", id)).status).toBe(200);
    expect(campos("ventas", id)).toBeUndefined();
  });
});

describe("Compra con pagos aplicados", () => {
  async function aplicada(over: Record<string, unknown> = {}, forma = "2.1.1.01") {
    const id = await compraConAsiento(over, forma);
    sembrar("compra", id, 100);
    return id;
  }

  it.each<[string, () => Record<string, string>, string]>([
    ["Proveedor", () => ({ proveedor: ids.proveedor2 }), "el Proveedor"],
    ["Forma de pago: a contado", () => ({ formaDePago: cuentas["1.1.1.01"] }), "la Forma de pago"],
    ["Forma de pago: a la otra cuenta corriente", () => ({ formaDePago: cuentas["2.1.1.03"] }), "la Forma de pago"],
    ["Proveedor y Forma de pago", () => ({ proveedor: ids.proveedor2, formaDePago: cuentas["2.1.1.03"] }), "el Proveedor ni la Forma de pago"],
  ])("%s → 409 con la cantidad, sin escrituras", async (_n, cambio, campo) => {
    const id = await aplicada();
    const desde = marca();
    expect(await patch("compras", id, cambio())).toEqual({ status: 409, json: { error: M.noSePuedeCambiar("compra", [campo], 1) } });
    expect(escrituras(desde)).toEqual([]);
  });

  it.each<[string, () => Record<string, string>, boolean]>([
    ["Categoría cuenta", () => ({ cuenta: cuentas["5.2.1.06"] }), true],
    ["UN", () => ({ unidadNegocio: ids.un2 }), true],
    ["Proyecto", () => ({ proyecto: ids.proyectoP }), true],
    ["Asignación", () => ({ asignacion: "SK" }), false],
    ["Mes devengado", () => ({ mesDevengado: "2026-09" }), false],
    ["Observaciones", () => ({ observaciones: "x" }), false],
    ["la misma Forma de pago y el mismo Proveedor", () => ({ formaDePago: cuentas["2.1.1.01"], proveedor: ids.proveedor }), false],
  ])("permitido: %s", async (_n, cambio, regenera) => {
    const id = await aplicada();
    const antes = vigentesDeCompra(fake, id)[0].id;
    expect((await patch("compras", id, cambio())).status).toBe(200);
    expect(vigentesDeCompra(fake, id)).toHaveLength(1);
    expect(vigentesDeCompra(fake, id)[0].id !== antes).toBe(regenera);
    expect(filas()).toHaveLength(1);
  });

  it("Cuenta Otros Tributos: permitida y regenera", async () => {
    await loginAs(ids.admin);
    const id = compra({ [C.impTotal]: 1310, [C.otrosTributos]: 100 });
    expect((await patch("compras", id, { cuenta: cuentas["5.2.1.04"], formaDePago: cuentas["2.1.1.01"], cuentaOt: cuentas["1.1.3.05"] })).status).toBe(200);
    sembrar("compra", id, 100);
    expect((await patch("compras", id, { cuentaOt: cuentas["1.1.3.81"] })).status).toBe(200);
    expect(lineasDe(fake, vigentesDeCompra(fake, id)[0].id).map((l) => (l.fields[L.cuenta] as string[])[0])).toContain(cuentas["1.1.3.81"]);
  });

  it("borrar → 409; compra vieja con aplicaciones tampoco se borra; sin poder leer → 503", async () => {
    const id = await aplicada();
    const vieja = compra();
    sembrar("compra", vieja, 1);
    const desde = marca();
    for (const x of [id, vieja]) expect(await del("compras", x)).toEqual({ status: 409, json: { error: M.noSePuedeBorrar("compra", 1) } });
    fake.fail("list", AP.id);
    expect((await del("compras", id)).status).toBe(503);
    expect((await patch("compras", id, { observaciones: "x" })).status).toBe(503);
    expect(escrituras(desde)).toEqual([]);
  });
});

// ── Listas ───────────────────────────────────────────────────────────────────

type FilaSaldo = { id: string; saldo?: { moneda: string | null; saldo: number | null; estado: string | null; nota: string | null; cantidadAplicaciones: number } };
const saldos = (r: { json: Record<string, unknown> }) => new Map((r.json.filas as FilaSaldo[]).map((f) => [f.id, f.saldo]));

describe("Saldo pendiente en las listas", () => {
  it("Ventas: parcial, múltiple, USD cancelada, nota de crédito y vieja; una sola lectura de Aplicaciones por pedido", async () => {
    const sin = await ventaConAsiento();
    const parcial = await ventaConAsiento();
    const usd = venta({ [V.moneda]: "DOL", [V.tipoCambio]: 1000, [V.impTotal]: 100 });
    const nc = venta({ [V.tipoComprobante]: [ids.ncC] });
    sembrar("venta", parcial, 200);
    sembrar("venta", parcial, 10.5);
    sembrar("venta", usd, 40);
    sembrar("venta", usd, 60);
    for (let i = 0; i < 60; i++) sembrar("venta", venta(), 1);
    const desde = marca();
    const r = await list("ventas");
    expect(r.status).toBe(200);
    expect(r.json.avisoSaldos).toBeNull();
    expect(fake.calls.slice(desde).filter((c) => c.tableId === AP.id)).toHaveLength(1);
    const p2 = saldos(await list("ventas", "&pagina=2"));
    const s = new Map([...saldos(r), ...p2]);
    expect(s.get(sin)).toMatchObject({ moneda: "ARS", saldo: 121_000, estado: "Pendiente", nota: null, cantidadAplicaciones: 0 });
    expect(s.get(parcial)).toMatchObject({ saldo: 99_950, estado: "Pendiente", cantidadAplicaciones: 2 });
    expect(s.get(usd)).toMatchObject({ moneda: "USD", saldo: 0, estado: "Cancelada", nota: SALDO_NOTAS.sinAsiento });
    expect(s.get(nc)).toMatchObject({ saldo: null, estado: null, nota: SALDO_NOTAS.notaDeCredito });
  });

  it("filtro Estado: Pendiente y Cancelada (las sin saldo solo en Todas); totales y cantidad del conjunto filtrado", async () => {
    await loginAs(ids.admin);
    const pendiente = venta();
    const cancelada = venta();
    venta({ [V.tipoComprobante]: [ids.ncC] });
    sembrar("venta", cancelada, 1210);
    const ids_ = (r: { json: Record<string, unknown> }) => (r.json.filas as FilaSaldo[]).map((f) => f.id);
    expect(ids_(await list("ventas", "&estado=pendiente"))).toEqual([pendiente]);
    const c = await list("ventas", "&estado=cancelada");
    expect(ids_(c)).toEqual([cancelada]);
    expect([c.json.cantidad, (c.json.totales as { total: number }).total]).toEqual([1, 121_000]);
    expect(ids_(await list("ventas"))).toHaveLength(3);
    expect(await list("ventas", "&estado=otra")).toEqual({ status: 400, json: { error: COMPROBANTE_MESSAGES.filtro } });
  });

  it("Compras: contado nace «Cancelada» sin filas; Proveedores y Tarjetas pendientes hasta aplicar el total; viejas sin inventar", async () => {
    const contado = await compraConAsiento({}, "1.1.1.01");
    const proveedores = await compraConAsiento();
    const tarjeta = await compraConAsiento({}, "2.1.1.03");
    const vieja = compra();
    sembrar("compra", tarjeta, 1210);
    const s = saldos(await list("compras"));
    expect(s.get(contado)).toMatchObject({ saldo: 0, estado: "Cancelada", nota: SALDO_NOTAS.contado, cantidadAplicaciones: 0 });
    expect(s.get(proveedores)).toMatchObject({ saldo: 121_000, estado: "Pendiente", nota: null });
    expect(s.get(tarjeta)).toMatchObject({ saldo: 0, estado: "Cancelada" });
    expect(s.get(vieja)).toMatchObject({ saldo: 121_000, estado: "Pendiente", nota: SALDO_NOTAS.sinAsiento });
    const cancel = (await list("compras", "&estado=cancelada")).json.filas as FilaSaldo[];
    expect(cancel.map((f) => f.id).sort()).toEqual([contado, tarjeta].sort());
  });

  it("una aplicación mal formada: la lista sale sin saldos y con el ID; filtrando por Estado → 503", async () => {
    await loginAs(ids.admin);
    const a = venta();
    const mala = sembrar("venta", a, "10");
    const r = await list("ventas");
    expect(r.status).toBe(200);
    expect(r.json.avisoSaldos).toBe(M.listaMalFormada(mala));
    expect(saldos(r).get(a)).toBeUndefined();
    expect(await list("ventas", "&estado=pendiente")).toEqual({ status: 503, json: { error: M.listaMalFormada(mala) } });
    fake.fail("list", AP.id);
    expect((await list("compras")).json.avisoSaldos).toBe(M.listaNoLeida);
  });

  it.each<[string, () => string]>([["rol Empleado", () => ids.empleado], ["rol Cliente", () => ids.cliente]])("%s: 403, sin saldos, estados ni aplicaciones", async (_rol, quien) => {
    const a = venta();
    sembrar("venta", a, 1);
    await loginAs(quien());
    for (const tabla of ["ventas", "compras"] as const) {
      const r = await list(tabla, "&estado=pendiente");
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.json)).not.toMatch(/saldo|estado|Pendiente|Cancelada|aplicac/i);
    }
  });
});
