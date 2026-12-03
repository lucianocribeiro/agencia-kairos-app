import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { revisarDatos } from "../scripts/lib/setup-asientos.mjs";
import { cuitSintetico } from "./arca-fixture";
import { lineasDe, sembrarContabilidad, vigentesDeCompra } from "./contable-fixture";
import { createFakeAirtable } from "./fake-airtable";

/**
 * CC-F6-05c: editar una Compra regenera su asiento; borrarla borra su asiento; columnas y filtro de la lista;
 * sin las guardas temporales de CC-F6-05b. Rutas reales + servicio + motor contable contra el Airtable falso
 * estricto. Espejo de ventas-edicion.test.ts. Datos sintéticos.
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
const { COMPRAS_EDICION_MESSAGES } = await import("@/lib/contabilidad/server/compras-edicion");
const { CONTROL_COMPRA_MESSAGES } = await import("@/lib/contabilidad/compras-importacion");
const { EDICION_MOTIVOS } = await import("@/lib/ventas-compras/server/service");
const { leerAsientosNumerados } = await import("@/lib/contabilidad/server/asientos");

const T = TABLES;
const C = T.compras.fields;
const A = T.asientos;
const L = T.lineasAsiento;
const U = T.usuarios.fields;
const CUIT_P = cuitSintetico("30", 85000001);
const CUIT_Q = cuitSintetico("30", 85000002);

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
  const user = (email: string, rol: string) =>
    fake.seed(T.usuarios.id, { [U.nombre]: email, [U.email]: email, [U.rol]: rol, [U.sigla]: email.slice(0, 2).toUpperCase(), [U.estado]: "Activo", [U.debeCambiarPassword]: false, [U.passwordHash]: hash });
  const un = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "Consultoría" });
  const un2 = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "Capacitación" });
  const clienteP = fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente", [T.clientes.fields.sigla]: "QC", [T.clientes.fields.estado]: "Activo" });
  const gastos = fake.seed(T.categorias.id, { [T.categorias.fields.nombre]: "Gastos varios", [T.categorias.fields.tipo]: "Gasto" });
  const proveedor = (nombre: string, cuit: string) => fake.seed(T.proveedores.id, { [T.proveedores.fields.nombre]: nombre, [T.proveedores.fields.cuit]: cuit });
  ids = {
    admin: user("ana@kairos.test", "Admin"),
    empleado: user("eva@kairos.test", "Empleado"),
    cliente: user("cli@kairos.test", "Cliente"),
    factC: tipo(11, 1),
    ncC: tipo(13, -1),
    un,
    un2,
    gastos,
    proveedor: proveedor("QA Proveedor P", CUIT_P),
    proveedor2: proveedor("QA Proveedor Q", CUIT_Q),
    sk: fake.seed(T.socios.id, { [T.socios.fields.sigla]: "SK", [T.socios.fields.nombre]: "Socio SK" }),
    lr: fake.seed(T.socios.id, { [T.socios.fields.sigla]: "LR", [T.socios.fields.nombre]: "Socio LR" }),
    proyecto: fake.seed(T.proyectos.id, { [T.proyectos.fields.codigo]: "QC - Web", [T.proyectos.fields.estado]: "Activo", [T.proyectos.fields.cliente]: [clienteP], [T.proyectos.fields.unidadNegocio]: [un] }),
  };
});

async function loginAs(userId: string) {
  cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
}

let n = 0;
/** Una Compra vieja: solo campos de antes (Categoría vieja), sin cuentas ni asiento. */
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
const patch = async (id: string, body: unknown) => json(await itemRoute.PATCH(req("PATCH", `/api/admin/comprobantes/compras/${id}`, body), ctxItem("compras", id)));
const del = async (id: string) => json(await itemRoute.DELETE(req("DELETE", `/api/admin/comprobantes/compras/${id}`), ctxItem("compras", id)));
const list = async (extra = "", tabla = "compras") =>
  json(await listRoute.GET(req("GET", `/api/admin/comprobantes/${tabla}?desde=2026-10-01&hasta=2026-10-31${extra}`), { params: Promise.resolve({ tabla }) }));

const campos = (id: string) => fake.rows(T.compras.id).find((r) => r.id === id)?.fields;
/** Como lo devolvería Airtable: un link vacío o un null no vienen. */
const limpio = (f: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(f ?? {}).filter(([, v]) => v !== null && !(Array.isArray(v) && v.length === 0)));
const existe = (tableId: string, id: string) => fake.rows(tableId).some((r) => r.id === id);
const escrituras = (desde = 0) => fake.calls.slice(desde).filter((c) => c.method !== "list");
const escriturasEn = (tableId: string, desde = 0) => escrituras(desde).filter((c) => c.tableId === tableId);
const vigente = (compraId: string) => vigentesDeCompra(fake, compraId)[0].id;
/** Las líneas del Vigente de la Compra, como [código de cuenta, Debe, Haber]. */
function lineasVigente(compraId: string) {
  const codigo = (id: string) => Object.entries(cuentas).find(([, v]) => v === id)?.[0];
  return lineasDe(fake, vigente(compraId)).map((l) => [codigo((l.fields[L.fields.cuenta] as string[])[0]), l.fields[L.fields.debe] ?? 0, l.fields[L.fields.haber] ?? 0]);
}
const lineaDe = (compraId: string, orden: number) => lineasDe(fake, vigente(compraId))[orden - 1].fields;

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
  expect(fake.calls.length).toBe(antes);
  return d as { duplicados: unknown[]; comprasSinAsiento: { id: string }[]; comprasDescuadradas: { id: string; asiento: string; diferencias: string[] }[]; vigentesSinOrigen: string[] };
}
async function integra() {
  const d = await verificar();
  expect(d.duplicados).toEqual([]);
  expect(d.comprasSinAsiento).toEqual([]);
  expect(d.comprasDescuadradas).toEqual([]);
  expect(d.vigentesSinOrigen).toEqual([]);
}

/** Una Compra con su asiento: una vieja a la que se le eligen cuenta y Forma de pago (primer asiento). */
async function conAsiento(over: Record<string, unknown> = {}, extra: Record<string, string> = {}) {
  const id = compra(over);
  const r = await patch(id, { cuenta: cuentas["5.2.1.04"], formaDePago: cuentas["2.1.1.01"], ...extra });
  expect(r.status).toBe(200);
  expect(vigentesDeCompra(fake, id)).toHaveLength(1);
  return id;
}
const conOt = () => ({ [C.impTotal]: 1310, [C.otrosTributos]: 100 });

describe("CC-F6-05c · las guardas temporales de CC-F6-05b ya no están", () => {
  it("ni la constante ni sus mensajes; Compras acepta cuentas, Forma de pago y Proveedor", async () => {
    const mod = await import("@/lib/ventas-compras/server/comprobantes");
    const { COMPRAS_IMPORTACION_MESSAGES } = await import("@/lib/contabilidad/server/compras-importacion");
    expect("GUARDA_ASIENTO_COMPRAS_05B" in mod).toBe(false);
    expect("clavesDePatch" in mod).toBe(false);
    for (const k of ["edicionConAsiento", "borradoConAsiento", "asientoNoVerificado"]) expect(Object.keys(COMPRAS_IMPORTACION_MESSAGES)).not.toContain(k);
    expect(COMPROBANTE_INPUT_KEYS.compras).toEqual(["mesDevengado", "proyecto", "unidadNegocio", "categoria", "socio", "observaciones", "cuenta", "cuentaOt", "formaDePago", "asignacion", "proveedor"]);
  });
});

describe("CC-F6-05c · Compra vieja (sin «Categoría cuenta»)", () => {
  beforeEach(() => loginAs(ids.admin));

  it("editar Asignación, Mes devengado, Observaciones, Proyecto, UN, Proveedor o la Categoría vieja nunca crea un asiento", async () => {
    const id = compra();
    expect((await patch(id, { asignacion: "SK", mesDevengado: "2026-09", observaciones: "nota" })).status).toBe(200);
    expect((await patch(id, { proyecto: ids.proyecto, unidadNegocio: ids.un2, proveedor: ids.proveedor2, categoria: ids.gastos })).status).toBe(200);
    expect(fake.rows(A.id)).toHaveLength(0);
    expect(campos(id)).toMatchObject({ [C.asignacion]: "SK", [C.socio]: [ids.sk], [C.proveedor]: [ids.proveedor2], [C.proyecto]: [ids.proyecto] });
    expect(limpio(campos(id))[C.categoriaCuenta]).toBeUndefined();
    await integra();
  });

  it("elegirle cuenta y Forma de pago le crea su primer asiento (Creado por = quien edita); la Categoría vieja no se toca", async () => {
    const id = compra();
    expect((await patch(id, { cuenta: cuentas["5.2.1.04"], formaDePago: cuentas["2.1.1.01"] })).status).toBe(200);
    expect(campos(id)).toMatchObject({ [C.categoriaCuenta]: [cuentas["5.2.1.04"]], [C.formaDePago]: [cuentas["2.1.1.01"]], [C.categoria]: [ids.gastos] });
    expect(fake.rows(A.id)[0].fields[A.fields.creadoPor]).toBe("ana@kairos.test");
    expect(lineasVigente(id)).toEqual([
      ["5.2.1.04", 1000, 0],
      ["1.1.3.01", 210, 0],
      ["2.1.1.01", 0, 1210],
    ]);
    expect(lineaDe(id, 3)[L.fields.proveedor]).toEqual([ids.proveedor]);
    await integra();
  });

  it.each<[string, () => Record<string, string>, () => string]>([
    ["cuenta sin Forma de pago (sin valores por defecto)", () => ({ cuenta: cuentas["5.2.1.04"] }), () => COMPRAS_EDICION_MESSAGES.asientoInvalido(CONTROL_COMPRA_MESSAGES.faltaFormaDePago)],
    ["Forma de pago sin cuenta", () => ({ formaDePago: cuentas["2.1.1.01"] }), () => COMPRAS_EDICION_MESSAGES.sinCategoria],
  ])("%s → 400 y nada escrito", async (_n, body, error) => {
    const id = compra();
    const desde = fake.calls.length;
    expect(await patch(id, body())).toEqual({ status: 400, json: { error: error() } });
    expect(escrituras(desde)).toEqual([]);
  });
});

describe("CC-F6-05c · editar una Compra regenera su asiento", () => {
  beforeEach(() => loginAs(ids.admin));

  it.each<[string, Record<string, unknown>, () => Record<string, string>, (id: string) => void]>([
    ["Categoría cuenta", {}, () => ({ cuenta: cuentas["5.2.1.07"] }), (id) => expect(lineasVigente(id)[0]).toEqual(["5.2.1.07", 1000, 0])],
    [
      "Forma de pago (a Caja: sin Proveedor en la línea)",
      {},
      () => ({ formaDePago: cuentas["1.1.1.01"] }),
      (id) => {
        expect(lineasVigente(id)[2]).toEqual(["1.1.1.01", 0, 1210]);
        expect(lineaDe(id, 3)[L.fields.proveedor]).toBeUndefined();
      },
    ],
    ["Cuenta Otros Tributos", conOt(), () => ({ cuentaOt: cuentas["1.1.3.05"] }), (id) => expect(lineasVigente(id)[2]).toEqual(["1.1.3.05", 100, 0])],
    [
      "Proyecto (y su UN)",
      {},
      () => ({ proyecto: ids.proyecto }),
      (id) => expect(lineaDe(id, 1)).toMatchObject({ [L.fields.proyecto]: [ids.proyecto], [L.fields.unidadNegocio]: [ids.un] }),
    ],
    ["UN", {}, () => ({ unidadNegocio: ids.un2 }), (id) => expect(lineaDe(id, 1)[L.fields.unidadNegocio]).toEqual([ids.un2])],
    ["Proveedor", {}, () => ({ proveedor: ids.proveedor2 }), (id) => expect(lineaDe(id, 3)[L.fields.proveedor]).toEqual([ids.proveedor2])],
  ])("cambiar %s: un asiento nuevo, un solo Vigente, el anterior borrado", async (nombre, over, body, esperado) => {
    const extra: Record<string, string> = nombre === "Cuenta Otros Tributos" ? { cuentaOt: cuentas["1.1.3.81"] } : {};
    const id = await conAsiento(over, extra);
    const anterior = vigente(id);
    const lineasAnteriores = lineasDe(fake, anterior).map((l) => l.id);
    expect((await patch(id, body())).status).toBe(200);
    expect(vigentesDeCompra(fake, id)).toHaveLength(1);
    expect(vigente(id)).not.toBe(anterior);
    expect(existe(A.id, anterior)).toBe(false);
    expect(fake.rows(L.id).some((l) => lineasAnteriores.includes(l.id))).toBe(false);
    esperado(id);
    await integra();
  });

  it("numeración sin huecos después de regenerar", async () => {
    await conAsiento();
    const id = await conAsiento();
    expect((await patch(id, { cuenta: cuentas["5.2.1.07"] })).status).toBe(200);
    const numerados = await leerAsientosNumerados();
    expect(numerados.ok && numerados.data.filter((x) => x.estado === "Vigente").map((x) => x.numero).sort()).toEqual([1, 2]);
  });

  it("Asignación, Mes devengado y Observaciones no tocan el asiento; «Imputar a socio» queda coherente", async () => {
    const id = await conAsiento();
    const asiento = vigente(id);
    const desde = fake.calls.length;
    expect((await patch(id, { asignacion: "LR", mesDevengado: "2026-09", observaciones: "nota", cuenta: cuentas["5.2.1.04"], proveedor: ids.proveedor })).status).toBe(200);
    expect(campos(id)).toMatchObject({ [C.asignacion]: "LR", [C.socio]: [ids.lr], [C.mesDevengado]: "2026-09-01", [C.observaciones]: "nota" });
    expect((await patch(id, { asignacion: "Corporativo" })).status).toBe(200);
    expect(limpio(campos(id))[C.socio]).toBeUndefined();
    expect(vigente(id)).toBe(asiento);
    expect(escriturasEn(A.id, desde)).toEqual([]);
    expect(escriturasEn(L.id, desde)).toEqual([]);
    await integra();
  });

  it.each<[string, () => Record<string, string>, () => string]>([
    ["una cuenta que pide Proyecto y UN, sin Proyecto", () => ({ cuenta: cuentas["5.1.1.01"] }), () => COMPRAS_EDICION_MESSAGES.asientoInvalido(CONTROL_COMPRA_MESSAGES.requiereProyecto)],
    ["una cuenta de ingresos", () => ({ cuenta: cuentas["4.2.1.03"] }), () => COMPROBANTE_MESSAGES.validacion(EDICION_MOTIVOS.cuentaCompra)],
    ["una cuenta regularizadora", () => ({ cuenta: cuentas["1.2.1.99"] }), () => COMPROBANTE_MESSAGES.validacion(EDICION_MOTIVOS.cuentaCompra)],
    ["vaciar la cuenta", () => ({ cuenta: "" }), () => COMPRAS_EDICION_MESSAGES.sinCuenta],
    ["vaciar la Forma de pago", () => ({ formaDePago: "" }), () => COMPRAS_EDICION_MESSAGES.asientoInvalido(CONTROL_COMPRA_MESSAGES.faltaFormaDePago)],
    ["una Forma de pago en USD para una compra en pesos", () => ({ formaDePago: cuentas["1.1.1.02"] }), () => COMPRAS_EDICION_MESSAGES.asientoInvalido(CONTROL_COMPRA_MESSAGES.formaDePagoMoneda)],
    ["una cuenta de Otros Tributos sin Otros Tributos", () => ({ cuentaOt: cuentas["1.1.3.81"] }), () => COMPRAS_EDICION_MESSAGES.sinOtrosTributos],
    ["sacar el Proveedor pagando con Proveedores", () => ({ proveedor: "" }), () => COMPRAS_EDICION_MESSAGES.asientoInvalido(CONTROL_COMPRA_MESSAGES.sinProveedor)],
    ["un Proveedor que no existe", () => ({ proveedor: "recNOEXISTE000001" }), () => COMPROBANTE_MESSAGES.validacion(COMPROBANTE_MESSAGES.proveedor)],
  ])("edición inválida (%s) → 400 y nada escrito", async (_n, body, error) => {
    const id = await conAsiento();
    const antes = JSON.stringify(campos(id));
    const asiento = vigente(id);
    const desde = fake.calls.length;
    const r = await patch(id, { ...body(), observaciones: "no se guarda" });
    expect(r.status).toBe(400);
    expect(String(r.json.error).toLowerCase()).toBe(error().toLowerCase());
    expect(escrituras(desde)).toEqual([]);
    expect(JSON.stringify(campos(id))).toBe(antes);
    expect(vigente(id)).toBe(asiento);
  });

  it("Otros Tributos: sin su cuenta → 400; con ella → 4 líneas", async () => {
    const id = compra(conOt());
    const base = () => ({ cuenta: cuentas["5.2.1.04"], formaDePago: cuentas["2.1.1.01"] });
    expect(await patch(id, base())).toEqual({ status: 400, json: { error: COMPRAS_EDICION_MESSAGES.asientoInvalido(CONTROL_COMPRA_MESSAGES.faltaCuentaOt) } });
    expect(fake.rows(A.id)).toHaveLength(0);
    expect((await patch(id, { ...base(), cuentaOt: cuentas["1.1.3.81"] })).status).toBe(200);
    expect(lineasVigente(id)).toEqual([
      ["5.2.1.04", 1000, 0],
      ["1.1.3.01", 210, 0],
      ["1.1.3.81", 100, 0],
      ["2.1.1.01", 0, 1310],
    ]);
    await integra();
  });

  it("Nota de crédito: la edición regenera con Debe y Haber invertidos", async () => {
    const id = await conAsiento({ [C.tipoComprobante]: [ids.ncC], [C.tipo]: "13 - Nota de Crédito C" });
    expect((await patch(id, { cuenta: cuentas["5.2.1.07"] })).status).toBe(200);
    expect(lineasVigente(id)).toEqual([
      ["5.2.1.07", 0, 1000],
      ["1.1.3.01", 0, 210],
      ["2.1.1.01", 1210, 0],
    ]);
    await integra();
  });

  it("USD (diseño A): al editar, solo la línea de la Forma de pago va en USD con el TC del comprobante", async () => {
    const id = await conAsiento({ [C.moneda]: "DOL", [C.tipoCambio]: 1000, [C.impTotal]: 1.21, [C.totalIva]: 0.21 });
    expect((await patch(id, { cuenta: cuentas["5.2.1.07"], formaDePago: cuentas["1.1.1.02"] })).status).toBe(200);
    expect(lineaDe(id, 3)).toMatchObject({ [L.fields.monedaOriginal]: "USD", [L.fields.importeMonedaOriginal]: 1.21, [L.fields.tc]: 1000, [L.fields.haber]: 1210 });
    for (const orden of [1, 2]) expect(lineaDe(id, orden)).toMatchObject({ [L.fields.monedaOriginal]: "ARS", [L.fields.tc]: 1 });
    // Una Forma de pago en pesos no sirve para una compra en USD.
    expect(await patch(id, { formaDePago: cuentas["1.1.1.01"] })).toEqual({ status: 400, json: { error: COMPRAS_EDICION_MESSAGES.asientoInvalido(CONTROL_COMPRA_MESSAGES.formaDePagoMoneda) } });
    await integra();
  });
});

describe("CC-F6-05c · fallas en el medio de una edición", () => {
  beforeEach(() => loginAs(ids.admin));
  const todo = () => ({ cuenta: cuentas["5.2.1.07"], proveedor: ids.proveedor2, proyecto: ids.proyecto, asignacion: "SK", observaciones: "nota" });

  it("falla la regeneración: la Compra vuelve atrás entera (verificada) y el asiento anterior sigue Vigente", async () => {
    const id = await conAsiento();
    const asiento = vigente(id);
    const antes = limpio(campos(id));
    fake.failWhen((c) => c.method === "create" && c.tableId === L.id, new Error("caída"));
    const r = await patch(id, todo());
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(String(r.json.error)).toContain("La compra volvió a sus datos anteriores.");
    expect(limpio(campos(id))).toEqual(antes);
    expect(vigentesDeCompra(fake, id).map((a) => a.id)).toEqual([asiento]);
    await integra();
  });

  it("falla el PATCH de la Compra (no se aplicó, se ve al releer): 503, nada cambió y el asiento no se tocó", async () => {
    const id = await conAsiento();
    const asiento = vigente(id);
    const antes = limpio(campos(id));
    let veces = 0;
    fake.failWhen((c) => c.method === "update" && c.tableId === T.compras.id && ++veces <= 2, new Error("caída"));
    const desde = fake.calls.length;
    expect(await patch(id, todo())).toEqual({ status: 503, json: { error: COMPRAS_EDICION_MESSAGES.compraNoGuardada } });
    expect(limpio(campos(id))).toEqual(antes);
    expect(escriturasEn(A.id, desde)).toEqual([]);
    expect(vigente(id)).toBe(asiento);
    await integra();
  });

  it("el PATCH responde error pero se aplicó: se confirma releyendo por ID y se regenera", async () => {
    const id = await conAsiento();
    let una = false;
    fake.failAfter((c) => c.method === "update" && c.tableId === T.compras.id && !una && (una = true), "todo");
    expect((await patch(id, { cuenta: cuentas["5.2.1.07"] })).status).toBe(200);
    expect(lineasVigente(id)[0]).toEqual(["5.2.1.07", 1000, 0]);
    await integra();
  });

  it("falla la regeneración y la vuelta atrás: 500 con el ID y setup:asientos --verify; --verify la marca y guardar de nuevo la repara", async () => {
    const id = await conAsiento();
    const asiento = vigente(id);
    let caida = true;
    fake.failWhen((c) => caida && c.method === "create" && c.tableId === L.id, new Error("caída"));
    let veces = 0;
    fake.failWhen((c) => caida && c.method === "update" && c.tableId === T.compras.id && ++veces > 1, new Error("caída"));
    const r = await patch(id, { cuenta: cuentas["5.2.1.07"] });
    expect(r).toEqual({ status: 500, json: { error: COMPRAS_EDICION_MESSAGES.inconsistente(id) } });
    expect(String(r.json.error)).toContain(id);
    expect(String(r.json.error)).toContain("setup:asientos -- --verify");
    expect(campos(id)![C.categoriaCuenta]).toEqual([cuentas["5.2.1.07"]]);
    expect(vigentesDeCompra(fake, id).map((a) => a.id)).toEqual([asiento]);
    expect((await verificar()).comprasDescuadradas).toEqual([{ id, clave: expect.any(String), asiento, diferencias: [`línea 1: Cuenta ${cuentas["5.2.1.04"]} (la compra pide ${cuentas["5.2.1.07"]})`] }]);
    caida = false;
    expect((await patch(id, { observaciones: "reparar" })).status).toBe(200);
    expect(lineasVigente(id)[0]).toEqual(["5.2.1.07", 1000, 0]);
    await integra();
  });
});

/** Pausa la PRIMERA llamada que cumpla `cuando` hasta `soltar()`; `llego` se resuelve al llegar. */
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
const espera = () => new Promise((ok) => setTimeout(ok, 30));

describe("CC-F6-05c · concurrencia (candado del origen)", () => {
  beforeEach(() => loginAs(ids.admin));
  const updateDeCompras = (m: string, a: unknown[]) => m === "update" && a[0] === T.compras.id;

  it("dos ediciones de la misma Compra (barrera en el PATCH de la 1.ª): la 2.ª espera; un solo Vigente y coherente", async () => {
    const id = await conAsiento();
    const p = pausarUna(updateDeCompras);
    const primera = patch(id, { cuenta: cuentas["5.2.1.07"] });
    await p.llego;
    const llamadas = fake.calls.length;
    const segunda = patch(id, { formaDePago: cuentas["1.1.1.01"] });
    await espera();
    expect(fake.calls.slice(llamadas).some((c) => c.tableId === T.compras.id)).toBe(false);
    p.soltar();
    expect((await primera).status).toBe(200);
    expect((await segunda).status).toBe(200);
    expect(vigentesDeCompra(fake, id)).toHaveLength(1);
    expect(lineasVigente(id).map((l) => l[0])).toEqual(["5.2.1.07", "1.1.3.01", "1.1.1.01"]);
    await integra();
  });

  it("edición primero, borrado después: el borrado espera; no queda nada", async () => {
    const id = await conAsiento();
    const p = pausarUna(updateDeCompras);
    const edicion = patch(id, { cuenta: cuentas["5.2.1.07"] });
    await p.llego;
    const borrado = del(id);
    await espera();
    expect(existe(T.compras.id, id)).toBe(true);
    p.soltar();
    expect((await edicion).status).toBe(200);
    expect((await borrado).status).toBe(200);
    expect(existe(T.compras.id, id)).toBe(false);
    expect(fake.rows(A.id)).toEqual([]);
    expect(fake.rows(L.id)).toEqual([]);
  });

  it("borrado primero, edición después: la edición encuentra la Compra borrada (404); nada colgando", async () => {
    const id = await conAsiento();
    const p = pausarUna((m, a) => m === "delete" && a[0] === T.compras.id);
    const borrado = del(id);
    await p.llego;
    const edicion = patch(id, { cuenta: cuentas["5.2.1.07"] });
    await espera();
    p.soltar();
    expect((await borrado).status).toBe(200);
    expect(await edicion).toEqual({ status: 404, json: { error: COMPROBANTE_MESSAGES.noEncontrado } });
    expect(fake.rows(A.id)).toEqual([]);
    expect(fake.rows(L.id)).toEqual([]);
  });
});

describe("CC-F6-05c · borrar una Compra borra su asiento", () => {
  beforeEach(() => loginAs(ids.admin));

  it("primero el asiento y sus líneas por el motor, después la Compra (verificada por ID); el Proveedor queda", async () => {
    const id = await conAsiento();
    const desde = fake.calls.length;
    expect(await del(id)).toMatchObject({ status: 200, json: { id } });
    expect(existe(T.compras.id, id)).toBe(false);
    expect(fake.rows(A.id)).toEqual([]);
    expect(fake.rows(L.id)).toEqual([]);
    expect(existe(T.proveedores.id, ids.proveedor)).toBe(true);
    const orden = escrituras(desde)
      .map((c) => `${c.method}:${c.tableId === A.id ? "asientos" : c.tableId === L.id ? "lineas" : "compras"}`);
    expect(orden).toEqual(["update:asientos", "delete:asientos", "delete:lineas", "delete:compras"]);
  });

  it("Compra vieja sin asiento: se borra como antes", async () => {
    const id = compra();
    expect((await del(id)).status).toBe(200);
    expect(existe(T.compras.id, id)).toBe(false);
  });

  it("falla el borrado del asiento: la Compra NO se borra y el asiento sigue Vigente", async () => {
    const id = await conAsiento();
    const asiento = vigente(id);
    fake.failWhen((c) => c.method === "update" && c.tableId === A.id, new Error("caída"));
    const r = await del(id);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(String(r.json.error)).toContain("La compra no se borró.");
    expect(existe(T.compras.id, id)).toBe(true);
    expect(vigentesDeCompra(fake, id).map((a) => a.id)).toEqual([asiento]);
    await integra();
  });

  it("falla el borrado de la Compra después del asiento: 500, queda «Falta asiento» (--verify), guardar la repara y se puede borrar", async () => {
    const id = await conAsiento();
    let caida = true;
    fake.failWhen((c) => caida && c.method === "delete" && c.tableId === T.compras.id, new Error("caída"));
    expect(await del(id)).toEqual({ status: 500, json: { error: COMPRAS_EDICION_MESSAGES.compraNoBorrada } });
    expect(existe(T.compras.id, id)).toBe(true);
    expect(fake.rows(A.id)).toEqual([]);
    expect((await verificar()).comprasSinAsiento.map((c) => c.id)).toEqual([id]);
    caida = false;
    expect((await patch(id, { observaciones: "reparar" })).status).toBe(200);
    expect(vigentesDeCompra(fake, id)).toHaveLength(1);
    await integra();
    expect((await del(id)).status).toBe(200);
    expect(fake.rows(A.id)).toEqual([]);
  });

  it("una Compra vieja que no se puede borrar → 500 genérico y sigue ahí", async () => {
    const id = compra();
    fake.failWhen((c) => c.method === "delete" && c.tableId === T.compras.id, new Error("caída"));
    expect(await del(id)).toEqual({ status: 500, json: { error: COMPROBANTE_MESSAGES.error } });
    expect(existe(T.compras.id, id)).toBe(true);
  });
});

describe("CC-F6-05c · duración de la ruta de edición y borrado", () => {
  it("maxDuration = 120 explícito en PATCH/DELETE /api/admin/comprobantes/[tabla]/[id]", () => {
    expect((itemRoute as { maxDuration?: number }).maxDuration).toBe(120);
  });
});

describe("CC-F6-05c · lista de Compras", () => {
  type Fila = { id: string; asignacion: string | null; categoria: { nombre: string } | null; contableCompra?: { cuenta: string | null; formaDePago: string | null; asignacion: string | null; asiento: string | null } };
  const filas = async (extra = "") => (await list(extra)).json.filas as Fila[];

  it("Admin: cuenta, Forma de pago, Asignación y asiento Vigente; la vieja sin cuenta conserva su Categoría", async () => {
    await loginAs(ids.admin);
    const nueva = await conAsiento({}, { asignacion: "SK" });
    const vieja = compra();
    const todas = await filas();
    expect(todas.find((f) => f.id === nueva)!.contableCompra).toMatchObject({ cuenta: cuentas["5.2.1.04"], formaDePago: cuentas["2.1.1.01"], asignacion: "SK", asiento: vigente(nueva) });
    const v = todas.find((f) => f.id === vieja)!;
    expect(v.contableCompra).toMatchObject({ cuenta: null, formaDePago: null, asignacion: null, asiento: null });
    expect(v.categoria?.nombre).toBe("Gastos varios");
  });

  it("filtro por Asignación (la guardada), incluida «sin»; valor inválido o en Ventas → 400", async () => {
    await loginAs(ids.admin);
    const sk = compra({ [C.asignacion]: "SK" });
    const corp = compra({ [C.asignacion]: "Corporativo" });
    const sin = compra();
    expect((await filas("&asignacion=SK")).map((f) => f.id)).toEqual([sk]);
    expect((await filas("&asignacion=Corporativo")).map((f) => f.id)).toEqual([corp]);
    expect((await filas("&asignacion=sin")).map((f) => f.id)).toEqual([sin]);
    expect(await filas()).toHaveLength(3);
    for (const r of [await list("&asignacion=XX"), await list("&asignacion=SK", "ventas")]) expect(r).toEqual({ status: 400, json: { error: COMPROBANTE_MESSAGES.filtro } });
  });

  it.each([
    ["Empleado", () => ids.empleado],
    ["Cliente", () => ids.cliente],
  ])("%s: 403 en la lista, en la edición de cada campo contable y en el borrado; nunca recibe datos del asiento", async (_n, quien) => {
    await loginAs(ids.admin);
    const id = await conAsiento();
    await loginAs(quien());
    const desde = fake.calls.length;
    const pedidos = [await list(), await del(id)];
    for (const k of ["cuenta", "cuentaOt", "formaDePago", "proveedor", "proyecto", "unidadNegocio", "asignacion"]) pedidos.push(await patch(id, { [k]: "" }));
    for (const r of pedidos) {
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.json)).not.toMatch(/asiento|cuenta|contable/i);
    }
    expect(escrituras(desde)).toEqual([]);
    expect(vigentesDeCompra(fake, id)).toHaveLength(1);
  });
});
