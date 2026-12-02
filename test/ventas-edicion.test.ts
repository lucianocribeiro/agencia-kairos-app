import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { revisarDatos } from "../scripts/lib/setup-asientos.mjs";
import { cuitSintetico } from "./arca-fixture";
import { lineasDe, sembrarContabilidad, vigentesDeVenta } from "./contable-fixture";
import { createFakeAirtable } from "./fake-airtable";

/**
 * CC-F6-04c: editar una Venta regenera su asiento; borrarla borra su asiento; columnas de la lista; sin
 * las guardas temporales de CC-F6-04b. Rutas reales + servicio + motor contable contra el Airtable falso
 * estricto. Datos sintéticos.
 */
const SECRET = "a".repeat(44);
const fake = createFakeAirtable();
const cookieJar = new Map<string, string>();

/** Pausa a medida: corre antes de cada llamada al cliente (la usan los tests de concurrencia). */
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
const { COMPROBANTE_INPUT_KEYS, COMPROBANTE_MESSAGES } = await import("@/lib/ventas-compras/server/comprobantes");
const { VENTAS_EDICION_MESSAGES } = await import("@/lib/contabilidad/server/ventas-edicion");
const { EDICION_MOTIVOS } = await import("@/lib/ventas-compras/server/service");
const { enExclusivaDeOrigen, guardarAsiento, leerAsientosNumerados } = await import("@/lib/contabilidad/server/asientos");

const T = TABLES;
const V = T.ventas.fields;
const A = T.asientos;
const L = T.lineasAsiento;
const U = T.usuarios.fields;
const CUIT_A = cuitSintetico("30", 84000001);

let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash("clave-de-prueba", 4);
});
afterAll(() => vi.useRealTimers());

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
  const user = (email: string, rol: string, extra: Record<string, unknown> = {}) =>
    fake.seed(T.usuarios.id, { [U.nombre]: email, [U.email]: email, [U.rol]: rol, [U.sigla]: email.slice(0, 2).toUpperCase(), [U.estado]: "Activo", [U.debeCambiarPassword]: false, [U.passwordHash]: hash, ...extra });
  const un = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "Consultoría" });
  const un2 = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "Capacitación" });
  const clienteA = fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente A", [T.clientes.fields.sigla]: "QA", [T.clientes.fields.estado]: "Activo", [T.clientes.fields.cuit]: CUIT_A });
  const clienteP = fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente P", [T.clientes.fields.sigla]: "QP", [T.clientes.fields.estado]: "Activo" });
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
    proyecto: fake.seed(T.proyectos.id, { [T.proyectos.fields.codigo]: "QP - Web", [T.proyectos.fields.estado]: "Activo", [T.proyectos.fields.cliente]: [clienteP], [T.proyectos.fields.unidadNegocio]: [un] }),
  };
  fake.seed(T.categorias.id, { [T.categorias.fields.nombre]: "Ingresos por servicios", [T.categorias.fields.tipo]: "Ingreso" });
  fake.seed(T.parametros.id, { [T.parametros.fields.concepto]: "Categoría por defecto en Ventas", [T.parametros.fields.valor]: "Ingresos por servicios" });
});

async function loginAs(userId: string) {
  cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
}

let n = 0;
/** Una Venta vieja (sin «Categoría cuenta» y sin asiento), con el Cliente por CUIT ya guardado. */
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

const ctxItem = (tabla: string, id: string) => ({ params: Promise.resolve({ tabla, id }) });
function req(method: string, url: string, body?: unknown) {
  const cookie = cookieJar.get(SESSION_COOKIE);
  return new NextRequest(`http://localhost${url}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    headers: { "content-type": "application/json", ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}) },
  });
}
async function json(res: Response) {
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}
const patch = async (id: string, body: unknown) => json(await itemRoute.PATCH(req("PATCH", `/api/admin/comprobantes/ventas/${id}`, body), ctxItem("ventas", id)));
const del = async (id: string) => json(await itemRoute.DELETE(req("DELETE", `/api/admin/comprobantes/ventas/${id}`), ctxItem("ventas", id)));
const list = async () => json(await listRoute.GET(req("GET", "/api/admin/comprobantes/ventas?desde=2026-10-01&hasta=2026-10-31"), { params: Promise.resolve({ tabla: "ventas" }) }));

const campos = (id: string) => fake.rows(T.ventas.id).find((r) => r.id === id)?.fields;
/** Como lo devolvería Airtable: un link vacío o un null no vienen. */
const limpio = (f: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(f ?? {}).filter(([, v]) => v !== null && !(Array.isArray(v) && v.length === 0)));
const existe = (tableId: string, id: string) => fake.rows(tableId).some((r) => r.id === id);
const escrituras = (desde = 0) => fake.calls.slice(desde).filter((c) => c.method !== "list");
const escriturasEn = (tableId: string, desde = 0) => escrituras(desde).filter((c) => c.tableId === tableId);
/** Las líneas del Vigente de la Venta, como [código de cuenta, Debe, Haber]. */
function lineasVigente(ventaId: string) {
  const [a] = vigentesDeVenta(fake, ventaId);
  const codigo = (id: string) => Object.entries(cuentas).find(([, v]) => v === id)?.[0];
  return lineasDe(fake, a.id).map((l) => [codigo((l.fields[L.fields.cuenta] as string[])[0]), l.fields[L.fields.debe] ?? 0, l.fields[L.fields.haber] ?? 0]);
}
const lineaDe = (ventaId: string, orden: number) => lineasDe(fake, vigentesDeVenta(fake, ventaId)[0].id)[orden - 1].fields;

/** `setup:asientos --verify` (la lógica del script) contra el Airtable falso: solo lee. */
async function verificar() {
  const request = async (_method: string, url: string) => {
    const u = new URL(url);
    const tableId = u.pathname.split("/").pop()!;
    const pedidos = u.searchParams.getAll("fields[]");
    return { records: fake.rows(tableId).map((r) => ({ id: r.id, createdTime: r.createdTime, fields: Object.fromEntries(pedidos.filter((f) => f in r.fields).map((f) => [f, r.fields[f]])) })) };
  };
  const antes = fake.calls.length;
  const d = await revisarDatos(request, "appxGhn6qLbmWvMke", undefined, Date.now());
  expect(fake.calls.length).toBe(antes); // no pasa por el cliente: solo lee las filas
  return d as { duplicados: unknown[]; ventasSinAsiento: { id: string }[]; ventasDescuadradas: { id: string; asiento: string; diferencias: string[] }[]; vigentesSinOrigen: string[] };
}
async function integra() {
  const d = await verificar();
  expect(d.duplicados).toEqual([]);
  expect(d.ventasSinAsiento).toEqual([]);
  expect(d.ventasDescuadradas).toEqual([]);
  expect(d.vigentesSinOrigen).toEqual([]);
}

/** Una Venta con su asiento: una vieja a la que se le elige la cuenta (así recibe su primer asiento). */
async function conAsiento(over: Record<string, unknown> = {}, cuenta = "4.2.1.03") {
  const id = venta(over);
  const r = await patch(id, { cuenta: cuentas[cuenta] });
  expect(r.status).toBe(200);
  expect(vigentesDeVenta(fake, id)).toHaveLength(1);
  return id;
}

describe("CC-F6-04c · las guardas temporales ya no están", () => {
  it("ni la constante ni sus mensajes; Ventas acepta las cuentas en la edición y Compras no", async () => {
    const mod = await import("@/lib/ventas-compras/server/comprobantes");
    expect("GUARDA_ASIENTO_VENTAS_04B" in mod).toBe(false);
    expect(Object.keys(COMPROBANTE_MESSAGES)).not.toContain("asientoEdicion");
    expect(Object.keys(COMPROBANTE_MESSAGES)).not.toContain("asientoBorrado");
    expect(COMPROBANTE_INPUT_KEYS.ventas).toEqual(expect.arrayContaining(["cuenta", "cuentaOt"]));
    expect(COMPROBANTE_INPUT_KEYS.compras).not.toContain("cuenta");
  });
});

describe("CC-F6-04c · editar una Venta regenera su asiento", () => {
  beforeEach(() => loginAs(ids.admin));

  it("Venta vieja: editar otros campos sigue como siempre, sin asiento ni campos contables", async () => {
    const id = venta();
    expect((await patch(id, { observaciones: "nota", mesDevengado: "2026-09" })).status).toBe(200);
    expect(fake.rows(A.id)).toHaveLength(0);
    expect(campos(id)).toMatchObject({ [V.observaciones]: "nota", [V.mesDevengado]: "2026-09-01" });
    expect(campos(id)![V.categoriaCuenta]).toBeUndefined();
  });

  it("Venta vieja: elegirle la «Categoría cuenta» le crea su primer asiento (Creado por = quien edita)", async () => {
    const id = venta();
    expect((await patch(id, { cuenta: cuentas["4.2.1.03"] })).status).toBe(200);
    expect(campos(id)![V.categoriaCuenta]).toEqual([cuentas["4.2.1.03"]]);
    const [a] = vigentesDeVenta(fake, id);
    expect(a.fields[A.fields.creadoPor]).toBe("ana@kairos.test");
    expect(lineasVigente(id)).toEqual([
      ["1.1.2.01", 1210, 0],
      ["4.2.1.03", 0, 1000],
      ["2.1.3.01", 0, 210],
    ]);
    expect(lineaDe(id, 1)[L.fields.cliente]).toEqual([ids.clienteA]);
    await integra();
  });

  it("cambiar la cuenta: un solo Vigente al final, el anterior y sus líneas borrados, numeración sin huecos", async () => {
    const otra = await conAsiento();
    const id = await conAsiento();
    const anterior = vigentesDeVenta(fake, id)[0].id;
    const lineasAnteriores = lineasDe(fake, anterior).map((l) => l.id);
    expect((await patch(id, { cuenta: cuentas["4.2.1.01"] })).status).toBe(200);
    const vigentes = vigentesDeVenta(fake, id);
    expect(vigentes).toHaveLength(1);
    expect(vigentes[0].id).not.toBe(anterior);
    expect(existe(A.id, anterior)).toBe(false);
    expect(fake.rows(L.id).some((l) => lineasAnteriores.includes(l.id))).toBe(false);
    expect(lineasVigente(id)[1]).toEqual(["4.2.1.01", 0, 1000]);
    expect(campos(id)![V.categoriaCuenta]).toEqual([cuentas["4.2.1.01"]]);
    const numerados = await leerAsientosNumerados();
    expect(numerados.ok).toBe(true);
    if (numerados.ok) expect(numerados.data.filter((x) => x.estado === "Vigente").map((x) => x.numero).sort()).toEqual([1, 2]);
    expect(vigentesDeVenta(fake, otra)).toHaveLength(1);
    await integra();
  });

  it("cambiar el Proyecto: el Cliente efectivo (el del proyecto), la UN y el Proyecto van al asiento y a la Venta", async () => {
    const id = await conAsiento();
    expect((await patch(id, { proyecto: ids.proyecto })).status).toBe(200);
    expect(campos(id)).toMatchObject({ [V.proyecto]: [ids.proyecto], [V.cliente]: [ids.clienteP] });
    expect(lineaDe(id, 1)[L.fields.cliente]).toEqual([ids.clienteP]);
    expect(lineaDe(id, 2)).toMatchObject({ [L.fields.proyecto]: [ids.proyecto], [L.fields.unidadNegocio]: [ids.un] });
    // Sacar el Proyecto: vuelve el Cliente por CUIT.
    expect((await patch(id, { proyecto: "" })).status).toBe(200);
    expect(campos(id)![V.cliente]).toEqual([ids.clienteA]);
    expect(lineaDe(id, 1)[L.fields.cliente]).toEqual([ids.clienteA]);
    expect(lineaDe(id, 2)[L.fields.proyecto]).toBeUndefined();
    await integra();
  });

  it("cambiar la UN: va a la línea de la Categoría", async () => {
    const id = await conAsiento();
    expect((await patch(id, { unidadNegocio: ids.un2 })).status).toBe(200);
    expect(lineaDe(id, 2)[L.fields.unidadNegocio]).toEqual([ids.un2]);
    await integra();
  });

  it("Mes devengado y Observaciones no tocan el asiento (mismo ID, ninguna escritura contable)", async () => {
    const id = await conAsiento();
    const asiento = vigentesDeVenta(fake, id)[0].id;
    const desde = fake.calls.length;
    expect((await patch(id, { mesDevengado: "2026-09", observaciones: "nota", cuenta: cuentas["4.2.1.03"] })).status).toBe(200);
    expect(vigentesDeVenta(fake, id)[0].id).toBe(asiento);
    expect(escriturasEn(A.id, desde)).toEqual([]);
    expect(escriturasEn(L.id, desde)).toEqual([]);
    expect(campos(id)).toMatchObject({ [V.mesDevengado]: "2026-09-01", [V.observaciones]: "nota" });
  });

  it.each<[string, (c: Record<string, string>) => Record<string, string>, string]>([
    ["una cuenta que pide Proyecto y UN, sin Proyecto", (c) => ({ cuenta: c["4.1.1.01"] }), VENTAS_EDICION_MESSAGES.asientoInvalido("La cuenta requiere Proyecto")],
    ["una cuenta del rubro 6", (c) => ({ cuenta: c["6.1.1.01"] }), COMPROBANTE_MESSAGES.validacion(EDICION_MOTIVOS.cuenta)],
    ["una cuenta que no existe", () => ({ cuenta: "recNOEXISTE000001" }), COMPROBANTE_MESSAGES.validacion(EDICION_MOTIVOS.cuenta)],
    ["vaciar la cuenta", () => ({ cuenta: "" }), VENTAS_EDICION_MESSAGES.sinCuenta],
    ["una cuenta de Otros Tributos sin Otros Tributos", (c) => ({ cuentaOt: c["2.1.3.03"] }), VENTAS_EDICION_MESSAGES.sinOtrosTributos],
  ])("edición inválida (%s) → 400 y nada escrito", async (_n, body, error) => {
    const id = await conAsiento();
    const antes = JSON.stringify(fake.rows(T.ventas.id).find((r) => r.id === id));
    const asiento = vigentesDeVenta(fake, id)[0].id;
    const desde = fake.calls.length;
    const r = await patch(id, body(cuentas));
    expect(r.status).toBe(400);
    expect(String(r.json.error).toLowerCase()).toBe(error.toLowerCase());
    expect(escrituras(desde)).toEqual([]);
    expect(JSON.stringify(fake.rows(T.ventas.id).find((r) => r.id === id))).toBe(antes);
    expect(vigentesDeVenta(fake, id)[0].id).toBe(asiento);
  });

  it("Otros Tributos: sin su cuenta → 400; con la cuenta de OT → 4 líneas", async () => {
    const id = venta({ [V.impTotal]: 1310, [V.otrosTributos]: 100 });
    const r = await patch(id, { cuenta: cuentas["4.2.1.03"] });
    expect(r).toEqual({ status: 400, json: { error: VENTAS_EDICION_MESSAGES.asientoInvalido("Falta cuenta de Otros Tributos") } });
    expect(fake.rows(A.id)).toHaveLength(0);
    expect((await patch(id, { cuenta: cuentas["4.2.1.03"], cuentaOt: cuentas["2.1.3.03"] })).status).toBe(200);
    expect(lineasVigente(id)).toEqual([
      ["1.1.2.01", 1310, 0],
      ["4.2.1.03", 0, 1000],
      ["2.1.3.01", 0, 210],
      ["2.1.3.03", 0, 100],
    ]);
    expect(campos(id)![V.cuentaOtrosTributos]).toEqual([cuentas["2.1.3.03"]]);
    await integra();
  });

  it("Nota de crédito: las mismas líneas con Debe y Haber invertidos", async () => {
    const id = await conAsiento({ [V.tipoComprobante]: [ids.ncC], [V.tipo]: "13 - Nota de Crédito C" });
    expect(lineasVigente(id)).toEqual([
      ["1.1.2.01", 0, 1210],
      ["4.2.1.03", 1000, 0],
      ["2.1.3.01", 210, 0],
    ]);
    await integra();
  });

  it("USD (decisión A): solo Deudores en USD, con el TC del comprobante", async () => {
    const id = await conAsiento({ [V.moneda]: "DOL", [V.tipoCambio]: 1000, [V.impTotal]: 1.21, [V.totalIva]: 0.21 });
    expect(lineaDe(id, 1)).toMatchObject({ [L.fields.monedaOriginal]: "USD", [L.fields.importeMonedaOriginal]: 1.21, [L.fields.tc]: 1000, [L.fields.debe]: 1210 });
    expect(lineaDe(id, 2)).toMatchObject({ [L.fields.monedaOriginal]: "ARS", [L.fields.tc]: 1, [L.fields.haber]: 1000 });
    expect((await patch(id, { cuenta: cuentas["4.2.1.01"] })).status).toBe(200);
    expect(lineaDe(id, 1)).toMatchObject({ [L.fields.monedaOriginal]: "USD", [L.fields.tc]: 1000 });
    await integra();
  });
});

describe("CC-F6-04c · fallas en el medio de una edición", () => {
  beforeEach(() => loginAs(ids.admin));

  it("falla la regeneración (después del PATCH de la Venta): la Venta vuelve atrás verificada y el asiento anterior sigue Vigente", async () => {
    const id = await conAsiento();
    const asiento = vigentesDeVenta(fake, id)[0].id;
    const antes = limpio(campos(id));
    fake.failWhen((c) => c.method === "create" && c.tableId === L.id, new Error("caída"));
    const r = await patch(id, { cuenta: cuentas["4.2.1.01"], proyecto: ids.proyecto });
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(String(r.json.error)).toContain("La venta volvió a sus datos anteriores.");
    expect(limpio(campos(id))).toEqual(antes);
    expect(vigentesDeVenta(fake, id).map((a) => a.id)).toEqual([asiento]);
    await integra();
  });

  it("falla el PATCH de la Venta (no se aplicó): 503, nada cambió y el asiento no se tocó", async () => {
    const id = await conAsiento();
    const asiento = vigentesDeVenta(fake, id)[0].id;
    const antes = limpio(campos(id));
    let n = 0;
    fake.failWhen((c) => c.method === "update" && c.tableId === T.ventas.id && ++n <= 2, new Error("caída"));
    const desde = fake.calls.length;
    const r = await patch(id, { cuenta: cuentas["4.2.1.01"] });
    expect(r).toEqual({ status: 503, json: { error: VENTAS_EDICION_MESSAGES.ventaNoGuardada } });
    expect(limpio(campos(id))).toEqual(antes);
    expect(escriturasEn(A.id, desde)).toEqual([]);
    expect(vigentesDeVenta(fake, id).map((a) => a.id)).toEqual([asiento]);
    await integra();
  });

  it("el PATCH de la Venta responde error pero se aplicó: se confirma releyendo y se regenera (200, coherente)", async () => {
    const id = await conAsiento();
    let una = false;
    fake.failAfter((c) => c.method === "update" && c.tableId === T.ventas.id && !una && (una = true), "todo");
    expect((await patch(id, { cuenta: cuentas["4.2.1.01"] })).status).toBe(200);
    expect(lineasVigente(id)[1]).toEqual(["4.2.1.01", 0, 1000]);
    await integra();
  });

  it("falla la regeneración Y la vuelta atrás de la Venta: 500 con el ID (nunca OK) y --verify lo marca", async () => {
    const id = await conAsiento();
    const asiento = vigentesDeVenta(fake, id)[0].id;
    fake.failWhen((c) => c.method === "create" && c.tableId === L.id, new Error("caída"));
    let ventas = 0;
    fake.failWhen((c) => c.method === "update" && c.tableId === T.ventas.id && ++ventas > 1, new Error("caída"));
    const r = await patch(id, { cuenta: cuentas["4.2.1.01"] });
    expect(r).toEqual({ status: 500, json: { error: VENTAS_EDICION_MESSAGES.inconsistente(id) } });
    expect(campos(id)![V.categoriaCuenta]).toEqual([cuentas["4.2.1.01"]]); // la Venta quedó con el cambio
    expect(vigentesDeVenta(fake, id).map((a) => a.id)).toEqual([asiento]); // y el asiento viejo
    const d = await verificar();
    expect(d.ventasDescuadradas).toEqual([{ id, clave: expect.any(String), asiento, diferencias: [`línea 2: Cuenta ${cuentas["4.2.1.03"]} (la venta pide ${cuentas["4.2.1.01"]})`] }]);
  });

  it("una Venta que quedó descuadrada se repara guardándola de nuevo (aunque no cambie nada del asiento); una al día no se toca", async () => {
    const id = await conAsiento();
    let caida = true;
    fake.failWhen((c) => caida && c.method === "create" && c.tableId === L.id, new Error("caída"));
    let ventas = 0;
    fake.failWhen((c) => caida && c.method === "update" && c.tableId === T.ventas.id && ++ventas > 1, new Error("caída"));
    expect((await patch(id, { cuenta: cuentas["4.2.1.01"] })).status).toBe(500);
    expect((await verificar()).ventasDescuadradas).toHaveLength(1);
    caida = false;
    // Solo Observaciones: el asiento no estaba al día → se regenera.
    expect((await patch(id, { observaciones: "reparar" })).status).toBe(200);
    expect(lineasVigente(id)[1]).toEqual(["4.2.1.01", 0, 1000]);
    await integra();
    // Ya al día: otra edición de Observaciones no escribe nada contable.
    const asiento = vigentesDeVenta(fake, id)[0].id;
    const desde = fake.calls.length;
    expect((await patch(id, { observaciones: "otra" })).status).toBe(200);
    expect(escriturasEn(A.id, desde)).toEqual([]);
    expect(vigentesDeVenta(fake, id)[0].id).toBe(asiento);
  });
});

describe("CC-F6-04c · concurrencia (candado del origen, reentrante)", () => {
  beforeEach(() => loginAs(ids.admin));

  /** Pausa la PRIMERA llamada que cumpla `cuando` hasta `soltar()`; `entro` se resuelve al llegar. */
  function pausarUna(cuando: (metodo: string, args: unknown[]) => boolean) {
    let soltar!: () => void;
    let entro!: () => void;
    const llego = new Promise<void>((ok) => (entro = ok));
    const suelto = new Promise<void>((ok) => (soltar = ok));
    let usada = false;
    pausa = async (metodo, args) => {
      if (usada || !cuando(metodo, args)) return;
      usada = true;
      entro();
      await suelto;
    };
    return { llego, soltar };
  }
  const updateDeVentas = (m: string, a: unknown[]) => m === "update" && a[0] === T.ventas.id;
  const espera = () => new Promise((ok) => setTimeout(ok, 30));

  it("dos ediciones de la misma Venta: la segunda espera el candado; al final un solo Vigente y coherente con la última", async () => {
    const id = await conAsiento();
    const p = pausarUna(updateDeVentas);
    const primera = patch(id, { cuenta: cuentas["4.2.1.01"] });
    await p.llego;
    const llamadas = fake.calls.length;
    const segunda = patch(id, { cuenta: cuentas["4.2.1.02"] });
    await espera();
    // La segunda no llegó a leer la Venta: está esperando el candado.
    expect(fake.calls.slice(llamadas).some((c) => c.tableId === T.ventas.id)).toBe(false);
    p.soltar();
    expect((await primera).status).toBe(200);
    expect((await segunda).status).toBe(200);
    expect(vigentesDeVenta(fake, id)).toHaveLength(1);
    expect(campos(id)![V.categoriaCuenta]).toEqual([cuentas["4.2.1.02"]]);
    expect(lineasVigente(id)[1]).toEqual(["4.2.1.02", 0, 1000]);
    await integra();
  });

  it("una edición y un borrado a la vez (la edición primero): el borrado espera; al final ni Venta ni asiento ni líneas", async () => {
    const id = await conAsiento();
    const p = pausarUna(updateDeVentas);
    const edicion = patch(id, { cuenta: cuentas["4.2.1.01"] });
    await p.llego;
    const borrado = del(id);
    await espera();
    expect(existe(T.ventas.id, id)).toBe(true);
    p.soltar();
    expect((await edicion).status).toBe(200);
    expect((await borrado).status).toBe(200);
    expect(existe(T.ventas.id, id)).toBe(false);
    expect(fake.rows(A.id)).toEqual([]);
    expect(fake.rows(L.id)).toEqual([]);
    await integra();
  });

  it("un borrado y una edición a la vez (el borrado primero): la edición espera y encuentra la Venta borrada (404); nada colgando", async () => {
    const id = await conAsiento();
    const p = pausarUna((m, a) => m === "delete" && a[0] === T.ventas.id);
    const borrado = del(id);
    await p.llego;
    const edicion = patch(id, { cuenta: cuentas["4.2.1.01"] });
    await espera();
    p.soltar();
    expect((await borrado).status).toBe(200);
    expect(await edicion).toEqual({ status: 404, json: { error: COMPROBANTE_MESSAGES.noEncontrado } });
    expect(fake.rows(A.id)).toEqual([]);
    expect(fake.rows(L.id)).toEqual([]);
    await integra();
  });

  it("el candado es reentrante para su propia cadena (sin deadlock) y otro pedido sigue esperando", async () => {
    const id = venta({ [V.categoriaCuenta]: [] });
    const ref = { tabla: "ventas" as const, id };
    const orden: string[] = [];
    let entro!: () => void;
    const dentro = new Promise<void>((ok) => (entro = ok));
    const lineas = [
      { cuenta: cuentas["1.1.2.01"], debe: 121000, haber: 0, monedaOriginal: "ARS" as const, importeOriginal: 121000, tc: 1, orden: 1, unidadNegocio: null, proyecto: null, cliente: ids.clienteA, proveedor: null },
      { cuenta: cuentas["4.2.1.03"], debe: 0, haber: 121000, monedaOriginal: "ARS" as const, importeOriginal: 121000, tc: 1, orden: 2, unidadNegocio: null, proyecto: null, cliente: null, proveedor: null },
    ];
    const input = { fecha: "2026-10-15", concepto: "Venta QA", origen: { origen: "Venta" as const }, vinculos: { venta: [id], compra: [], tesoreria: [] }, lineas };
    const adentro = enExclusivaDeOrigen(ref, async () => {
      entro();
      await espera();
      const r = await guardarAsiento(input, { email: "ana@kairos.test" });
      orden.push(`adentro:${r.ok}`);
      return r;
    });
    await dentro;
    const afuera = guardarAsiento(input, { email: "ana@kairos.test" }).then((r) => (orden.push(`afuera:${r.ok ? "ok" : r.codigo}`), r));
    await adentro;
    await afuera;
    expect(orden).toEqual(["adentro:true", "afuera:yaTieneAsiento"]);
    expect(vigentesDeVenta(fake, id)).toHaveLength(1);
  });
});

describe("CC-F6-04c · borrar una Venta borra su asiento", () => {
  beforeEach(() => loginAs(ids.admin));

  it("con asiento: primero el asiento y sus líneas por el motor (Anulado + desvincular, asiento, líneas), después la Venta", async () => {
    const id = await conAsiento();
    const asiento = vigentesDeVenta(fake, id)[0].id;
    const desde = fake.calls.length;
    expect(await del(id)).toMatchObject({ status: 200, json: { id } });
    expect(existe(T.ventas.id, id)).toBe(false);
    expect(existe(A.id, asiento)).toBe(false);
    expect(fake.rows(L.id)).toEqual([]);
    const orden = escrituras(desde).map((c) => `${c.method}:${c.tableId === A.id ? "asientos" : c.tableId === L.id ? "lineas" : "ventas"}`);
    // El motor: Anulado + desvincular; el asiento confirmado se borra y recién después sus líneas. La Venta, al final.
    expect(orden).toEqual(["update:asientos", "delete:asientos", "delete:lineas", "delete:ventas"]);
    await integra();
  });

  it("Venta vieja sin asiento: se borra como siempre", async () => {
    const id = venta();
    expect((await del(id)).status).toBe(200);
    expect(existe(T.ventas.id, id)).toBe(false);
  });

  it("factura emitida desde la app: 409 ANTES de tocar el asiento (ninguna escritura)", async () => {
    const id = await conAsiento();
    const emitido = fake.seed(T.comprobantesEmitidos.id, {});
    fake.rows(T.ventas.id).find((r) => r.id === id)!.fields[V.comprobantesEmitidos] = [emitido];
    const desde = fake.calls.length;
    expect(await del(id)).toEqual({ status: 409, json: { error: COMPROBANTE_MESSAGES.facturaEmitida } });
    expect(escrituras(desde)).toEqual([]);
    expect(vigentesDeVenta(fake, id)).toHaveLength(1);
  });

  it("no se puede verificar si es de una factura emitida: 503 antes de tocar el asiento", async () => {
    const id = await conAsiento();
    fake.failWhen((c) => c.method === "list" && c.tableId === T.comprobantesEmitidos.id, new Error("caída"));
    const desde = fake.calls.length;
    expect((await del(id)).status).toBe(503);
    expect(escrituras(desde)).toEqual([]);
    expect(vigentesDeVenta(fake, id)).toHaveLength(1);
  });

  it("falla el borrado del asiento: la Venta NO se borra y todo queda (el asiento sigue Vigente)", async () => {
    const id = await conAsiento();
    const asiento = vigentesDeVenta(fake, id)[0].id;
    fake.failWhen((c) => c.method === "update" && c.tableId === A.id, new Error("caída"));
    const r = await del(id);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(String(r.json.error)).toContain("La venta no se borró.");
    expect(existe(T.ventas.id, id)).toBe(true);
    expect(vigentesDeVenta(fake, id).map((a) => a.id)).toEqual([asiento]);
    await integra();
  });

  it("falla el borrado de la Venta DESPUÉS de borrar el asiento: 500 claro y la Venta queda como «Falta asiento» (la marca --verify)", async () => {
    const id = await conAsiento();
    fake.failWhen((c) => c.method === "delete" && c.tableId === T.ventas.id, new Error("caída"));
    expect(await del(id)).toEqual({ status: 500, json: { error: VENTAS_EDICION_MESSAGES.ventaNoBorrada } });
    expect(existe(T.ventas.id, id)).toBe(true);
    expect(campos(id)![V.categoriaCuenta]).toEqual([cuentas["4.2.1.03"]]);
    expect(fake.rows(A.id)).toEqual([]);
    const d = await verificar();
    expect(d.ventasSinAsiento.map((v) => v.id)).toEqual([id]);
    // Guardar de nuevo la Venta (p. ej. su Proyecto) le registra el asiento otra vez.
    expect((await patch(id, { proyecto: ids.proyecto })).status).toBe(200);
    await integra();
  });
});

describe("CC-F6-04c · lista: Categoría (cuenta o legado) y «Ver asiento», solo Admin", () => {
  it("Admin: cada fila trae su cuenta y el ID del asiento Vigente; la vieja, sin cuenta (legado)", async () => {
    await loginAs(ids.admin);
    const nueva = await conAsiento();
    const vieja = venta();
    const r = await list();
    expect(r.status).toBe(200);
    const filas = (r.json.filas as { id: string; contable?: { cuenta: string | null; asiento: string | null } }[]) ?? [];
    expect(filas.find((f) => f.id === nueva)?.contable).toMatchObject({ cuenta: cuentas["4.2.1.03"], asiento: vigentesDeVenta(fake, nueva)[0].id });
    expect(filas.find((f) => f.id === vieja)?.contable).toMatchObject({ cuenta: null, asiento: null });
    expect((r.json.opciones as { contexto: { contable?: { plan: unknown[] } } }).contexto.contable?.plan.length).toBeGreaterThan(0);
  });

  it.each([
    ["Empleado", () => ids.empleado],
    ["Cliente", () => ids.cliente],
  ])("%s: 403 en la lista, la edición y el borrado; nunca recibe datos del asiento", async (_n, quien) => {
    const id = await (async () => {
      await loginAs(ids.admin);
      return conAsiento();
    })();
    await loginAs(quien());
    for (const r of [await list(), await patch(id, { cuenta: cuentas["4.2.1.01"] }), await del(id)]) {
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.json)).not.toMatch(/asiento|cuenta|contable/i);
    }
    expect(vigentesDeVenta(fake, id)).toHaveLength(1);
  });
});
