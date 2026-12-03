import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { arcaXlsx, cuitSintetico, factura, type FilaArca } from "./arca-fixture";
import { lineasDe, sembrarContabilidad, ventasSinUnAsiento, vigentesDeVenta } from "./contable-fixture";
import { createFakeAirtable } from "./fake-airtable";

/**
 * Importación ARCA de punta a punta (rutas + servicio + Airtable falso). Archivos
 * sintéticos generados en el test; nada real.
 */
const SECRET = "a".repeat(44);
const fake = createFakeAirtable();
const cookieJar = new Map<string, string>();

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
const preview = await import("@/app/api/admin/importar/[tabla]/preview/route");
const confirmar = await import("@/app/api/admin/importar/[tabla]/confirmar/route");
const { MAX_FILE_BYTES } = await import("@/lib/ventas-compras/server/upload");
const { MENSAJES } = await import("@/lib/ventas-compras/rules");
expect(MENSAJES.sinCliente).toBe("Cliente sin identificar");

const T = TABLES;
const V = T.ventas.fields;
const C = T.compras.fields;
const U = T.usuarios.fields;

const CUIT_CLIENTE = cuitSintetico("30", 11111111);
/** Lo que una importación anterior guardó de `factura({ nroDocReceptor: CUIT_CLIENTE })` (columnas ARCA; CC-F6-04b-FIX3). */
const GUARDADO_POR_IMPORTACION = { [T.ventas.fields.fecha]: "2026-10-15", [T.ventas.fields.nroDocReceptor]: CUIT_CLIENTE, [T.ventas.fields.moneda]: "$", [T.ventas.fields.impTotal]: 1000, [T.ventas.fields.totalIva]: 0 };
const CUIT_OTRO = cuitSintetico("30", 22222222);
const CUIT_PROV_EXISTE = cuitSintetico("30", 33333333);
const CUIT_PROV_NUEVO = cuitSintetico("27", 44444444);

let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash("clave-de-prueba", 4);
});

let ids: Record<string, string>;
let cuentas: Record<string, string>;
beforeEach(() => {
  fake.reset();
  cookieJar.clear();
  clearUserCache();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const tipo = (codigo: number, signo: number) => fake.seed(T.tiposComprobante.id, { [T.tiposComprobante.fields.codigo]: codigo, [T.tiposComprobante.fields.signo]: signo });
  const cat = (nombre: string, tipo: string, rp = false) =>
    fake.seed(T.categorias.id, { [T.categorias.fields.nombre]: nombre, [T.categorias.fields.tipo]: tipo, [T.categorias.fields.requiereProyecto]: rp });
  const user = (email: string, rol: string) =>
    fake.seed(T.usuarios.id, { [U.nombre]: email, [U.email]: email, [U.rol]: rol, [U.sigla]: email.slice(0, 2).toUpperCase(), [U.estado]: "Activo", [U.debeCambiarPassword]: false, [U.passwordHash]: hash });
  const un = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "Consultoría" });
  const un2 = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "Software" });
  const cliente = fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente", [T.clientes.fields.sigla]: "QA", [T.clientes.fields.estado]: "Activo", [T.clientes.fields.cuit]: CUIT_CLIENTE });
  const otroCliente = fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "Otro", [T.clientes.fields.sigla]: "OT", [T.clientes.fields.estado]: "Activo" });
  const gastoDefault = cat("Gastos varios", "Gasto");
  ids = {
    admin: user("ana@kairos.test", "Admin"),
    empleado: user("eva@kairos.test", "Empleado"),
    factC: tipo(11, 1),
    ncC: tipo(13, -1),
    factA: tipo(1, 1),
    un,
    un2,
    cliente,
    otroCliente,
    ingresoRP: cat("Ingresos por servicios", "Ingreso", true),
    ingreso: cat("Otros ingresos", "Ingreso"),
    gastoRP: cat("Honorarios (proyectos)", "Gasto", true),
    gastoDefault,
    proyecto: fake.seed(T.proyectos.id, { [T.proyectos.fields.codigo]: "OT - Web", [T.proyectos.fields.estado]: "Activo", [T.proyectos.fields.cliente]: [otroCliente], [T.proyectos.fields.unidadNegocio]: [un] }),
    cerrado: fake.seed(T.proyectos.id, { [T.proyectos.fields.codigo]: "OT - Viejo", [T.proyectos.fields.estado]: "Cerrado", [T.proyectos.fields.cliente]: [otroCliente] }),
    socio: fake.seed(T.socios.id, { [T.socios.fields.sigla]: "LR", [T.socios.fields.nombre]: "Luciano" }),
    proveedor: fake.seed(T.proveedores.id, { [T.proveedores.fields.nombre]: "QA Proveedor existente", [T.proveedores.fields.cuit]: CUIT_PROV_EXISTE, [T.proveedores.fields.categoriaPorDefecto]: [gastoDefault] }),
  };
  fake.seed(T.parametros.id, { [T.parametros.fields.concepto]: "Categoría por defecto en Ventas", [T.parametros.fields.valor]: "Ingresos por servicios" });
  // CC-F6-04b: cada Venta importada lleva asiento (Plan real, cuenta de ingresos por defecto 4.2.1.03).
  cuentas = sembrarContabilidad(fake);
});
afterEach(() => vi.unstubAllEnvs());

async function loginAs(userId: string) {
  cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
}

type Route = { POST: (req: NextRequest, ctx: { params: Promise<{ tabla: string }> }) => Promise<Response> };
type SendOpts = { ediciones?: unknown; name?: string; headers?: Record<string, string>; rawEdiciones?: string; claves?: unknown };
async function send(route: Route, tabla: string, file: Buffer | null, opts: SendOpts = {}) {
  const fd = new FormData();
  if (file) fd.append("archivo", new File([new Uint8Array(file)], opts.name ?? "arca.xlsx"));
  if (opts.ediciones !== undefined) fd.append("ediciones", JSON.stringify(opts.ediciones));
  if (opts.rawEdiciones !== undefined) fd.append("ediciones", opts.rawEdiciones);
  if (opts.claves !== undefined) fd.append("claves", JSON.stringify(opts.claves));
  const cookie = cookieJar.get(SESSION_COOKIE);
  const req = new NextRequest(`http://localhost/api/admin/importar/${tabla}/x`, {
    method: "POST",
    body: fd,
    headers: { ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...opts.headers },
  });
  const res = await route.POST(req, { params: Promise.resolve({ tabla }) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const prev = (tabla: string, file: Buffer | null, opts?: SendOpts) => send(preview, tabla, file, opts);
/** Claves ARCA de las filas «nueva» del archivo (por la vista previa). */
async function clavesNuevas(file: Buffer, tabla = "ventas"): Promise<string[]> {
  const p = await prev(tabla, file);
  return p.status === 200 ? (p.json.filas as Fila[]).filter((f) => f.estado === "nueva" && f.clave).map((f) => f.clave!) : [];
}
/** Ventas (CC-F6-04b) y Compras (CC-F6-05b): si no se pasan claves, se confirman todas las filas nuevas en una tanda. */
const conf = async (tabla: string, file: Buffer | null, opts: SendOpts = {}) =>
  send(confirmar, tabla, file, (tabla === "ventas" || tabla === "compras") && file && !("claves" in opts) ? { ...opts, claves: await clavesNuevas(file, tabla) } : opts);

type Fila = { fila: number; clave: string | null; estado: string; error: string | null; importes: { total: number; iva: number; neto: number } };

/** Archivo de Ventas del smoke: Factura C, NC, USD con TC, USD sin TC, tipo desconocido, cliente por CUIT, sin match. */
function ventasFile(extra: FilaArca[] = []) {
  return arcaXlsx("ventas", [
    factura({ numeroDesde: 1, numeroHasta: 1, nroDocReceptor: CUIT_CLIENTE, impTotal: 1000 }),
    factura({ tipo: "13 - Nota de Crédito C", numeroDesde: 2, numeroHasta: 2, nroDocReceptor: CUIT_CLIENTE, impTotal: "605,50", totalIva: "105,50" }),
    factura({ tipo: "1 - Factura A", numeroDesde: 3, numeroHasta: 3, nroDocReceptor: CUIT_OTRO, moneda: "DOL", tipoCambio: "1.000,5", impTotal: 100.01, totalIva: 17.36, otrosTributos: 0.5 }),
    factura({ tipo: "1 - Factura A", numeroDesde: 4, nroDocReceptor: CUIT_OTRO, moneda: "DOL", tipoCambio: null, impTotal: 50 }),
    factura({ tipo: "99 - Inventado", numeroDesde: 5, nroDocReceptor: CUIT_OTRO }),
    factura({ numeroDesde: 6, fecha: 46310, nroDocReceptor: "30-" + CUIT_OTRO.slice(2, 10) + "-" + CUIT_OTRO[10] }),
    ...extra,
  ]);
}

describe("parser (por la ruta de vista previa)", () => {
  beforeEach(() => loginAs(ids.admin));

  it("encuentra los encabezados debajo de un título, con mayúsculas, sin tildes, espacios y saltos de línea", async () => {
    for (const opts of [{}, { encabezadosRaros: true }, { encabezadosRaros: true, sharedStrings: true }, { titulo: null }]) {
      const res = await prev("ventas", arcaXlsx("ventas", [factura()], opts));
      expect(res.status, JSON.stringify(opts)).toBe(200);
      expect(res.json.filas).toHaveLength(1);
      expect(res.json.filas[0].fila).toBe(opts.titulo === null ? 2 : 4);
    }
  });

  it("columna faltante → error que la nombra y nada importado", async () => {
    const res = await prev("ventas", arcaXlsx("ventas", [factura()], { sinColumnas: ["otrosTributos", "codAutorizacion"] }));
    expect(res).toEqual({ status: 400, json: { error: "Faltan las columnas «Cód. Autorización», «Otros Tributos». No se importó nada." } });
    const one = await conf("compras", arcaXlsx("compras", [factura()], { sinColumnas: ["nroDocReceptor"] }));
    expect(one).toEqual({ status: 400, json: { error: "Falta la columna «Nro. Doc. Receptor». No se importó nada." } });
    expect(fake.calls.some((c) => c.method === "create")).toBe(false);
  });

  it("archivo equivocado: Emitidos en Compras y Recibidos en Ventas", async () => {
    expect((await prev("compras", arcaXlsx("ventas", [factura()]))).json.error).toMatch(/Mis Comprobantes Emitidos.*Ventas › Importar/);
    expect((await prev("ventas", arcaXlsx("compras", [factura()]))).json.error).toMatch(/Mis Comprobantes Recibidos.*Compras › Importar/);
  });

  it("sin encabezados, sin filas, demasiadas filas", async () => {
    const { buildXlsx } = await import("./xlsx-fixture");
    expect((await prev("ventas", buildXlsx([["hola"], ["chau"]]))).json.error).toMatch(/No encontramos los encabezados/);
    expect((await prev("ventas", arcaXlsx("ventas", []))).json.error).toBe("El archivo no tiene comprobantes.");
    const many = Array.from({ length: 1001 }, (_, i) => factura({ numeroDesde: i + 1 }));
    expect((await prev("ventas", arcaXlsx("ventas", many))).json.error).toMatch(/1001 comprobantes; el máximo/);
  });

  it("números en texto es-AR, fechas en texto y como número de Excel", async () => {
    const res = await prev("ventas", ventasFile());
    const [f1, f2, f3, , , f6] = res.json.filas as (Fila & { datos: Record<string, unknown> })[];
    expect(f1.datos.fecha).toBe("2026-10-15");
    expect(f6.datos.fecha).toBe("2026-10-15");
    expect(f2.datos.impTotal).toBe(605.5);
    expect(f3.datos.tipoCambio).toBe(1000.5);
    const bad = await prev(
      "ventas",
      arcaXlsx("ventas", [
        factura({ impTotal: "12abc" }),
        factura({ numeroDesde: 9, fecha: "31/02/2026" }),
        factura({ numeroDesde: 10, fecha: 60 }), // 29/02/1900 falso de Excel
        factura({ numeroDesde: 11, impTotal: 1e300, tipoCambio: 1e10 }),
        factura({ numeroDesde: 12, fecha: 61 }),
      ]),
    );
    expect(bad.status).toBe(200);
    expect(bad.json.filas.map((f: Fila) => f.error)).toEqual(["Número inválido en «Imp. Total»", "Fecha inválida", "Fecha inválida", "Número fuera de rango en «Imp. Total»", null]);
    expect(bad.json.filas[4].datos.fecha).toBe("1900-03-01");
  });
});

describe("archivo malformado → 400 sin escribir nada (fixes 1, 2, 4)", () => {
  beforeEach(() => loginAs(ids.admin));

  it.each([
    ["fila r=999999999", '<row r="999999999"><c r="A999999999"><v>1</v></c></row>', /referencia de celda inválida/],
    ["fila r=0", '<row r="0"><c><v>1</v></c></row>', /referencia de celda inválida/],
    ["columna ZZZZ1", '<row r="1"><c r="ZZZZ1"><v>1</v></c></row>', /referencia de celda inválida/],
    ["entidad &#x110000;", '<row r="1"><c r="A1" t="inlineStr"><is><t>&#x110000;</t></is></c></row>', /caracteres inválidos/],
  ])("%s", async (_n, sheetXml, message) => {
    const { xlsxParts, zip } = await import("./xlsx-fixture");
    for (const route of [prev, (t: string, f: Buffer) => conf(t, f, { claves: ["x"] })]) {
      const res = await route("ventas", zip(xlsxParts([], { sheetXml }), false));
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(message);
    }
    expect(fake.calls.some((c) => c.method !== "list")).toBe(false);
    expect(fake.calls.some((c) => c.tableId === T.ventas.id)).toBe(false); // ni siquiera llega a leer la base
  });
});

describe("vista previa · estados, importes y cliente", () => {
  beforeEach(() => loginAs(ids.admin));

  it("Factura C, NC, USD con TC, USD sin TC (error), tipo desconocido (error), cliente por CUIT y sin match", async () => {
    const res = await prev("ventas", ventasFile());
    expect(res.status).toBe(200);
    const f = res.json.filas as (Fila & { clientePorCuit: { id: string } | null })[];
    expect(f.map((x) => x.estado)).toEqual(["nueva", "nueva", "nueva", "error", "error", "nueva"]);
    expect(f[3].error).toBe(MENSAJES.monedaSinTc);
    expect(f[4].error).toBe(MENSAJES.tipoNoReconocido);
    expect(f[0].importes).toMatchObject({ total: 100000, iva: 0, neto: 100000 });
    expect(f[1].importes).toMatchObject({ total: -60550, iva: -10550, neto: -50000 });
    expect(f[2].importes).toMatchObject({ total: 10006001, iva: 1736868, neto: 8219108 });
    expect(f[0].clave).toBe(`11|2|1|${CUIT_CLIENTE}`);
    expect(f[0].clientePorCuit).toEqual({ id: ids.cliente, nombre: "QA Cliente" });
    expect(f[5].clientePorCuit).toBeNull();
    expect(f[5].clave).toBe(`11|2|6|${CUIT_OTRO}`); // documento con guiones → solo dígitos
    expect(res.json.resumen).toEqual({ total: 6, nuevas: 4, yaImportadas: 0, faltaAsiento: 0, duplicadas: 0, conError: 2 });
    expect(res.json.contexto.categoriaVentasPorDefecto).toEqual({ nombre: "Ingresos por servicios", id: ids.ingresoRP });
    expect(fake.calls.some((c) => c.method !== "list")).toBe(false); // la vista previa no escribe
  });

  it("duplicada en el archivo y ya importada (Clave ARCA en la tabla)", async () => {
    fake.seed(T.ventas.id, { [V.claveArca]: `11|2|1|${CUIT_CLIENTE}` });
    const file = arcaXlsx("ventas", [
      factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE }),
      factura({ numeroDesde: 7, nroDocReceptor: CUIT_CLIENTE }),
      factura({ numeroDesde: 7, nroDocReceptor: CUIT_CLIENTE }),
    ]);
    const res = await prev("ventas", file);
    expect(res.json.filas.map((x: Fila) => x.estado)).toEqual(["ya_importada", "nueva", "duplicada"]);
  });

  it("Compras: proveedor existente por CUIT, nuevo (uno solo para dos filas) y CUIT inválido (error)", async () => {
    const file = arcaXlsx("compras", [
      factura({ numeroDesde: 1, nroDocEmisor: CUIT_PROV_EXISTE }),
      factura({ numeroDesde: 2, nroDocEmisor: CUIT_PROV_NUEVO, denominacionEmisor: "QA Proveedor nuevo" }),
      factura({ numeroDesde: 3, nroDocEmisor: CUIT_PROV_NUEVO, denominacionEmisor: "QA Proveedor nuevo" }),
      factura({ numeroDesde: 4, nroDocEmisor: "20123456789" }),
    ]);
    const res = await prev("compras", file);
    const f = res.json.filas;
    expect(f[0].proveedor).toEqual({ id: ids.proveedor, nombre: "QA Proveedor existente", cuit: CUIT_PROV_EXISTE, categoriaPorDefecto: ids.gastoDefault });
    expect(f[1].proveedor).toMatchObject({ id: null, nombre: "QA Proveedor nuevo", cuit: CUIT_PROV_NUEVO });
    expect(f[3]).toMatchObject({ estado: "error", error: MENSAJES.cuitEmisorInvalido });
    expect(res.json.proveedoresNuevos).toEqual([{ nombre: "QA Proveedor nuevo", cuit: CUIT_PROV_NUEVO }]);
  });
});

describe("confirmar · escritura", () => {
  beforeEach(() => loginAs(ids.admin));

  it("Ventas: escribe las filas pedidas con columnas ARCA, tipo, clave, cliente y la cuenta (no la Categoría vieja), cada una con su asiento; re-importar → ya importadas", async () => {
    const ok = [`11|2|1|${CUIT_CLIENTE}`, `13|2|2|${CUIT_CLIENTE}`];
    const res = await conf("ventas", ventasFile(), { claves: ok });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ importadas: 2, omitidas: { yaImportadas: 0, duplicadasEnArchivo: 0, enParalelo: 0 }, conError: [], proveedoresCreados: [] });
    const rows = fake.rows(T.ventas.id);
    expect(rows).toHaveLength(2);
    const first = rows.find((r) => r.fields[V.numeroDesde] === 1)!.fields;
    expect(first).toEqual({
      [V.claveArca]: `11|2|1|${CUIT_CLIENTE}`,
      [V.fecha]: "2026-10-15",
      [V.tipo]: "11 - Factura C",
      [V.tipoComprobante]: [ids.factC],
      [V.puntoVenta]: 2,
      [V.numeroDesde]: 1,
      [V.numeroHasta]: 1,
      [V.codAutorizacion]: "76123456789012",
      [V.tipoDocReceptor]: "CUIT",
      [V.nroDocReceptor]: CUIT_CLIENTE,
      [V.denominacionReceptor]: "QA Cliente",
      [V.moneda]: "$",
      [V.impTotal]: 1000,
      [V.totalIva]: 0,
      [V.cliente]: [ids.cliente],
      [V.categoriaCuenta]: [cuentas["4.2.1.03"]],
      [V.asientos]: [vigentesDeVenta(fake, rows.find((r) => r.fields[V.numeroDesde] === 1)!.id)[0].id],
    });
    expect(ventasSinUnAsiento(fake)).toEqual([]);
    // toda escritura usa solo campos de Ventas declarados en schema.ts
    const { FIELD_TABLE } = await import("@/lib/airtable/schema");
    for (const r of rows) for (const k of Object.keys(r.fields)) expect(FIELD_TABLE.get(k), k).toBe(T.ventas.id);
    // lotes de ≤ 10
    expect(fake.calls.filter((c) => c.method === "create" && c.tableId === T.ventas.id).every((c) => (c.payload as unknown[]).length <= 10)).toBe(true);

    // Una fila bloqueada por el Control (USD sin cliente y con Otros Tributos sin cuenta) → 400 sin escribir.
    const antes = fake.calls.length;
    const bloqueada = await conf("ventas", ventasFile(), { claves: [`1|2|3|${CUIT_OTRO}`] });
    expect(bloqueada.status).toBe(400);
    expect(bloqueada.json.error).toBe("Revisá la fila 6: Falta cuenta de Otros Tributos");
    expect(fake.calls.slice(antes).some((c) => c.method !== "list")).toBe(false);

    // Re-importar las mismas claves (reintento idempotente, CC-F6-04b-FIX2) → 200 con yaImportadas, sin escribir.
    const antes2 = fake.calls.length;
    const again = await conf("ventas", ventasFile(), { claves: ok });
    expect(again).toMatchObject({ status: 200, json: { importadas: 0, yaImportadas: 2 } });
    expect(fake.calls.slice(antes2).some((c) => c.method !== "list")).toBe(false);
    expect((await prev("ventas", ventasFile())).json.filas.slice(0, 2).map((f: Fila) => f.estado)).toEqual(["ya_importada", "ya_importada"]);
    expect(fake.rows(T.ventas.id)).toHaveLength(2);
  });

  it("Ventas: las ediciones del usuario se escriben; el proyecto cambia el cliente", async () => {
    const clave = `11|2|1|${CUIT_CLIENTE}`;
    const res = await conf("ventas", arcaXlsx("ventas", [factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE })]), {
      ediciones: { [clave]: { proyecto: ids.proyecto, unidadNegocio: ids.un2, categoria: ids.ingreso, cuenta: cuentas["4.1.1.01"], mesDevengado: "2026-09", observaciones: "  QA nota  " } },
    });
    expect(res.status).toBe(200);
    const venta = fake.rows(T.ventas.id)[0];
    expect(venta.fields).toMatchObject({
      [V.proyecto]: [ids.proyecto],
      [V.cliente]: [ids.otroCliente],
      [V.unidadNegocio]: [ids.un2],
      [V.categoriaCuenta]: [cuentas["4.1.1.01"]],
      [V.mesDevengado]: "2026-09-01",
      [V.observaciones]: "QA nota",
    });
    // CC-F6-04b: la Categoría vieja ya no se escribe en una Venta nueva.
    expect(venta.fields).not.toHaveProperty(V.categoria);
    // El asiento usa la UN y el Proyecto efectivos y el Cliente del proyecto.
    const [asiento] = vigentesDeVenta(fake, venta.id);
    const L = T.lineasAsiento.fields;
    const [deudores, ingreso] = lineasDe(fake, asiento.id);
    expect(deudores.fields).toMatchObject({ [L.cliente]: [ids.otroCliente], [L.debe]: 1000 });
    expect(ingreso.fields).toMatchObject({ [L.cuenta]: [cuentas["4.1.1.01"]], [L.unidadNegocio]: [ids.un2], [L.proyecto]: [ids.proyecto], [L.haber]: 1000 });
  });

  it("Compras: crea el proveedor nuevo una vez, linkea ambos; sin Categoría vieja (CC-F6-05b); Asignación LR → Imputar a socio", async () => {
    const file = arcaXlsx("compras", [
      factura({ numeroDesde: 1, nroDocEmisor: CUIT_PROV_EXISTE }),
      factura({ numeroDesde: 2, nroDocEmisor: CUIT_PROV_NUEVO, denominacionEmisor: "QA Proveedor nuevo" }),
      factura({ numeroDesde: 3, nroDocEmisor: CUIT_PROV_NUEVO, denominacionEmisor: "QA Proveedor nuevo" }),
    ]);
    const res = await conf("compras", file, { ediciones: { [`11|2|3|${CUIT_PROV_NUEVO}`]: { asignacion: "LR" } } });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ importadas: 3, proveedoresCreados: [{ nombre: "QA Proveedor nuevo", cuit: CUIT_PROV_NUEVO }] });
    const provs = fake.rows(T.proveedores.id);
    expect(provs).toHaveLength(2);
    const nuevo = provs.find((p) => p.fields[T.proveedores.fields.cuit] === CUIT_PROV_NUEVO)!;
    // Se crea solo con Nombre y CUIT; lo demás es el inverso de las líneas de asiento (2.1.1.01 con este proveedor, regla 8).
    const { [T.proveedores.fields.lineasDeAsiento]: lineasDelProveedor, ...propios } = nuevo.fields;
    expect(propios).toEqual({ [T.proveedores.fields.nombre]: "QA Proveedor nuevo", [T.proveedores.fields.cuit]: CUIT_PROV_NUEVO });
    expect(lineasDelProveedor).toHaveLength(2);
    const by = (n: number) => fake.rows(T.compras.id).find((r) => r.fields[C.numeroDesde] === n)!.fields;
    // CC-F6-05b: la Categoría vieja ya no se escribe (los reportes la resuelven por el proveedor); van las cuentas.
    expect(by(1)).toMatchObject({ [C.proveedor]: [ids.proveedor], [C.categoriaCuenta]: [cuentas["5.2.1.06"]], [C.formaDePago]: [cuentas["2.1.1.01"]], [C.asignacion]: "Corporativo" });
    expect(by(1)).not.toHaveProperty(C.categoria);
    expect(by(1)).not.toHaveProperty(C.socio);
    expect(by(2)).toMatchObject({ [C.proveedor]: [nuevo.id] });
    expect(by(2)).not.toHaveProperty(C.categoria);
    expect(by(3)).toMatchObject({ [C.proveedor]: [nuevo.id], [C.socio]: [ids.socio], [C.asignacion]: "LR" });
  });

  it.each([
    ["proyecto Cerrado", "ventas", { proyecto: "cerrado" }, /elegí un proyecto activo/],
    ["proyecto inexistente", "ventas", { proyecto: "recNOEXISTE00000X" }, /elegí un proyecto activo/],
    ["categoría de gasto en Ventas", "ventas", { categoria: "gastoDefault" }, /categoría de ingreso/],
    ["cuenta de ingresos en Compras (CC-F6-05b)", "compras", { cuenta: "4.1.1.01" }, /cuenta de gastos permitida/],
    ["socio en Ventas", "ventas", { socio: "socio" }, /socio válido/],
    ["mes inválido", "ventas", { mesDevengado: "2026-13" }, /mes devengado/],
    ["observaciones muy largas", "ventas", { observaciones: "x".repeat(2001) }, /2000 caracteres/],
    ["clave desconocida dentro de la edición", "ventas", { cliente: "x" }, /formato esperado/],
  ])("edición inválida (%s) → 400 y no se escribe nada", async (_n, tabla, ed, message) => {
    const doc = tabla === "ventas" ? CUIT_CLIENTE : CUIT_PROV_EXISTE;
    const resolved = Object.fromEntries(Object.entries(ed).map(([k, v]) => [k, ids[v as string] ?? cuentas[v as string] ?? v]));
    const res = await conf(tabla, arcaXlsx(tabla as "ventas", [factura({ numeroDesde: 1, nroDocReceptor: doc, nroDocEmisor: doc })]), {
      ediciones: { [`11|2|1|${doc}`]: resolved },
      claves: [`11|2|1|${doc}`],
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(tabla === "ventas" && "cliente" in ed ? message : new RegExp(`Revisá la fila 4: .*${message.source}`));
    expect(fake.calls.some((c) => c.method === "create")).toBe(false);
  });

  it("ediciones de filas que no son nuevas se ignoran; JSON roto → 400", async () => {
    fake.seed(T.ventas.id, { [V.claveArca]: `11|2|1|${CUIT_CLIENTE}` });
    const file = arcaXlsx("ventas", [factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE }), factura({ numeroDesde: 2, nroDocReceptor: CUIT_CLIENTE })]);
    const claves = [`11|2|2|${CUIT_CLIENTE}`];
    const r = await conf("ventas", file, { claves, ediciones: { [`11|2|1|${CUIT_CLIENTE}`]: { proyecto: "recNOEXISTE00000X" } } });
    expect(r.json).toMatchObject({ importadas: 1, omitidas: { yaImportadas: 0 } });
    expect((await conf("ventas", file, { claves, rawEdiciones: "{roto" })).status).toBe(400);
  });
});

describe("borrar y volver a importar (CC-F2-03 fix 4)", () => {
  beforeEach(() => loginAs(ids.admin));

  it("un comprobante borrado vuelve como Nueva y se importa otra vez", async () => {
    const itemRoute = await import("@/app/api/admin/comprobantes/[tabla]/[id]/route");
    const file = arcaXlsx("ventas", [factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE }), factura({ numeroDesde: 2, nroDocReceptor: CUIT_CLIENTE })]);
    expect((await conf("ventas", file)).json.importadas).toBe(2);
    const target = fake.rows(T.ventas.id).find((r) => r.fields[V.numeroDesde] === 1)!.id;
    const cookie = cookieJar.get(SESSION_COOKIE);
    const borrar = () =>
      itemRoute.DELETE(new NextRequest(`http://localhost/x/${target}`, { method: "DELETE", headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }), {
        params: Promise.resolve({ tabla: "ventas", id: target }),
      });
    // CC-F6-04c: borrar la Venta borra también su asiento (por el motor); la otra conserva el suyo.
    const del = await borrar();
    expect(del.status).toBe(200);
    expect(fake.rows(T.ventas.id)).toHaveLength(1);
    expect(vigentesDeVenta(fake, target)).toHaveLength(0);
    expect(fake.rows(T.asientos.id)).toHaveLength(1);
    const p = await prev("ventas", file);
    expect(p.json.filas.map((f: Fila) => f.estado)).toEqual(["nueva", "ya_importada"]);
    const again = await conf("ventas", file);
    // La tanda lleva solo la fila nueva: la ya importada la informa la vista previa, no la tanda.
    expect(again.json).toMatchObject({ importadas: 1, omitidas: { yaImportadas: 0 } });
    expect(fake.rows(T.ventas.id).map((r) => r.fields[V.numeroDesde]).sort()).toEqual([1, 2]);
  });
});

describe("confirmar · rollback y carreras", () => {
  beforeEach(() => loginAs(ids.admin));
  const muchas = (n: number) => arcaXlsx("ventas", Array.from({ length: n }, (_, i) => factura({ numeroDesde: i + 1, nroDocReceptor: CUIT_CLIENTE })));

  it("falla inyectada en el 2.º lote (injectFault) → se borra lo escrito → 503", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:1");
    const res = await conf("ventas", muchas(15));
    expect(res).toEqual({ status: 503, json: { error: "No pudimos completar el cambio. No se modificó nada; probá de nuevo." } });
    expect(fake.calls.filter((c) => c.method === "create" && c.tableId === T.ventas.id)).toHaveLength(1); // el 1.º lote sí se escribió
    expect(fake.rows(T.ventas.id)).toHaveLength(0);
  });

  it("Compras: falla después de crear proveedores → también se borran los proveedores creados", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:0");
    const res = await conf("compras", arcaXlsx("compras", [factura({ nroDocEmisor: CUIT_PROV_NUEVO })]));
    expect(res.status).toBe(503);
    expect(fake.rows(T.proveedores.id).map((r) => r.id)).toEqual([ids.proveedor]);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
  });

  it("si el rollback también falla → 500 «quedó incompleto» con las Ventas que quedaron sin asiento", async () => {
    fake.failWhen((call, i) => call.method === "create" && call.tableId === T.ventas.id && i === 1, new Error("caída"));
    fake.failWhen((call) => call.method === "delete" && call.tableId === T.ventas.id, new Error("caída"));
    const res = await conf("ventas", muchas(12));
    expect(res.status).toBe(500);
    const quedan = fake.rows(T.ventas.id).map((v) => v.id);
    expect(quedan).toHaveLength(10);
    expect(res.json.error).toBe(`El cambio quedó incompleto. Avisá a un administrador. Ventas sin asiento (aparecen «Falta asiento» al volver a cargar el archivo): ${quedan.join(", ")}.`);
  });

  it("la verificación posterior no se puede leer → se deshace todo → 503", async () => {
    const claves = await clavesNuevas(muchas(3));
    let lists = 0;
    fake.failWhen((call) => call.method === "list" && call.tableId === T.ventas.id && ++lists === 2, new Error("caída"));
    const res = await conf("ventas", muchas(3), { claves });
    expect(res).toEqual({ status: 503, json: { error: "No pudimos verificar el cambio. No se modificó nada; probá de nuevo." } });
    expect(fake.rows(T.ventas.id)).toHaveLength(0);
  });

  it("carrera de Clave ARCA: dos importaciones del mismo archivo a la vez → cada clave queda una sola vez", async () => {
    const claves = await clavesNuevas(muchas(3));
    fake.barrier("create", T.ventas.id, 2); // las dos pasan el chequeo previo antes de escribir
    const [a, b] = await Promise.all([conf("ventas", muchas(3), { claves }), conf("ventas", muchas(3), { claves })]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.json.importadas + b.json.importadas).toBe(3);
    expect(a.json.omitidas.enParalelo + b.json.omitidas.enParalelo).toBe(3);
    const escritas = fake.rows(T.ventas.id).map((r) => r.fields[V.claveArca]);
    expect(new Set(escritas).size).toBe(3);
    expect(escritas).toHaveLength(3);
    // CC-F6-04b: las perdedoras se descartaron sin asiento; cada Venta que quedó tiene exactamente uno.
    expect(ventasSinUnAsiento(fake)).toEqual([]);
    expect(fake.rows(T.asientos.id).filter((a) => a.fields[T.asientos.fields.estado] === "Vigente")).toHaveLength(3);
  });

  // CC-F6-05b-FIX1: en el mismo proceso, el candado por CUIT serializa las dos tandas (la 2.ª lee el contexto
  // cuando la 1.ª terminó y reutiliza su proveedor). La carrera de proveedor solo queda entre instancias.
  it("mismo proceso: dos importaciones con el mismo proveedor nuevo → el candado por CUIT las serializa; la 2.ª lo reutiliza", async () => {
    const fileA = arcaXlsx("compras", [factura({ numeroDesde: 1, nroDocEmisor: CUIT_PROV_NUEVO })]);
    const fileB = arcaXlsx("compras", [factura({ numeroDesde: 2, nroDocEmisor: CUIT_PROV_NUEVO })]);
    const results = await Promise.all([conf("compras", fileA), conf("compras", fileB)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const provs = fake.rows(T.proveedores.id).filter((p) => p.fields[T.proveedores.fields.cuit] === CUIT_PROV_NUEVO);
    expect(provs).toHaveLength(1);
    expect(fake.rows(T.compras.id).map((c) => c.fields[C.proveedor])).toEqual([[provs[0].id], [provs[0].id]]);
  });

  it("carrera de proveedor entre instancias (otra instancia crea el mismo CUIT a la vez) → la que pierde se deshace entera (409)", async () => {
    let gemelo = "";
    fake.alterarAlCrear(T.proveedores.id, (fields) => {
      gemelo = fake.seed(T.proveedores.id, { [T.proveedores.fields.nombre]: "Otra instancia", [T.proveedores.fields.cuit]: CUIT_PROV_NUEVO });
      fake.setCreatedTime(T.proveedores.id, gemelo, "2020-01-01T00:00:00.000Z");
      return fields;
    });
    const res = await conf("compras", arcaXlsx("compras", [factura({ numeroDesde: 1, nroDocEmisor: CUIT_PROV_NUEVO })]));
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/Otra importación creó al mismo tiempo el proveedor/);
    expect(fake.rows(T.proveedores.id).filter((p) => p.fields[T.proveedores.fields.cuit] === CUIT_PROV_NUEVO).map((p) => p.id)).toEqual([gemelo]);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
  });
});

describe("rutas · guard y límites", () => {
  it("sin sesión → 401; Empleado → 403 en vista previa y confirmar, sin leer nada de Ventas/Compras", async () => {
    for (const route of [prev, conf]) expect((await route("ventas", ventasFile())).status).toBe(401);
    await loginAs(ids.empleado);
    for (const route of [prev, conf]) for (const tabla of ["ventas", "compras"]) expect((await route(tabla, ventasFile())).status).toBe(403);
    expect(fake.calls.some((c) => c.tableId === T.ventas.id || c.tableId === T.compras.id || c.method !== "list")).toBe(false);
  });

  it("tabla desconocida 404; no multipart 415; Origin de otro sitio 403; archivo que no es .xlsx 400; más de 4 MB 413", async () => {
    await loginAs(ids.admin);
    expect((await prev("horas", ventasFile())).status).toBe(404);
    const cookie = `${SESSION_COOKIE}=${cookieJar.get(SESSION_COOKIE)}`;
    const json = new NextRequest("http://localhost/api/admin/importar/ventas/preview", { method: "POST", body: "{}", headers: { cookie, "content-type": "application/json" } });
    expect((await preview.POST(json, { params: Promise.resolve({ tabla: "ventas" }) })).status).toBe(415);
    expect((await prev("ventas", ventasFile(), { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await prev("ventas", ventasFile(), { headers: { origin: "http://localhost" } })).status).toBe(200);
    expect((await prev("ventas", ventasFile(), { name: "arca.csv" })).json.error).toMatch(/tiene que ser un \.xlsx/);
    expect((await prev("ventas", Buffer.from("no es zip"))).json.error).toMatch(/tiene que ser un \.xlsx/);
    expect((await prev("ventas", null)).json.error).toBe("Elegí el archivo .xlsx de ARCA.");
    const big = Buffer.concat([ventasFile(), Buffer.alloc(MAX_FILE_BYTES)]);
    expect(await prev("ventas", big)).toEqual({ status: 413, json: { error: "El archivo supera los 4 MB. Exportá un período más corto desde ARCA." } });
  });
});

describe("CC-F6-04b · Ventas en tandas con asiento", () => {
  beforeEach(() => loginAs(ids.admin));
  const muchas = (n: number) => arcaXlsx("ventas", Array.from({ length: n }, (_, i) => factura({ numeroDesde: i + 1, nroDocReceptor: CUIT_CLIENTE })));
  const clave = (n: number) => `11|2|${n}|${CUIT_CLIENTE}`;
  const A = T.asientos;
  const escrituras = () => fake.calls.filter((c) => c.method !== "list");

  it("maxDuration = 300 explícito en las dos rutas de confirmación", async () => {
    const arca = await import("@/app/api/admin/arca/[tabla]/confirmar/route");
    expect(confirmar.maxDuration).toBe(300);
    expect(arca.maxDuration).toBe(300);
  });

  it.each<[string, unknown, string]>([
    ["sin claves", undefined, "Indicá qué comprobantes importar."],
    ["claves vacías", [], "La lista de comprobantes a importar no tiene el formato esperado."],
    ["claves que no son texto", [1], "La lista de comprobantes a importar no tiene el formato esperado."],
    ["claves repetidas", [clave(1), clave(1)], "La lista de comprobantes a importar no tiene el formato esperado."],
    ["21 claves", Array.from({ length: 21 }, (_, i) => clave(i + 1)), "Se pueden importar hasta 20 comprobantes por vez (llegaron 21)."],
  ])("%s → 400 sin escribir nada", async (_n, claves, error) => {
    const res = await send(confirmar, "ventas", muchas(21), claves === undefined ? {} : { claves });
    expect(res).toEqual({ status: 400, json: { error } });
    expect(escrituras()).toEqual([]);
  });

  it("20 claves (el máximo) → 200: 20 Ventas, 20 asientos Vigentes, Creado por = el usuario", async () => {
    const res = await conf("ventas", muchas(20), { claves: Array.from({ length: 20 }, (_, i) => clave(i + 1)) });
    expect(res.status).toBe(200);
    expect(res.json.importadas).toBe(20);
    expect(ventasSinUnAsiento(fake)).toEqual([]);
    const asientos = fake.rows(A.id);
    expect(asientos).toHaveLength(20);
    expect(new Set(asientos.map((a) => a.fields[A.fields.creadoPor]))).toEqual(new Set(["ana@kairos.test"]));
  });

  it("solo se importan las claves pedidas; una pedida que ya está importada se saltea y se cuenta en yaImportadas (CC-F6-04b-FIX2)", async () => {
    expect((await conf("ventas", muchas(5), { claves: [clave(2)] })).json).toMatchObject({ importadas: 1, pendientes: 4 });
    const r = await conf("ventas", muchas(5), { claves: [clave(2), clave(4)] });
    expect(r).toMatchObject({ status: 200, json: { importadas: 1, yaImportadas: 1, pendientes: 3 } });
    expect(fake.rows(T.ventas.id).map((v) => v.fields[V.numeroDesde]).sort()).toEqual([2, 4]);
    expect(ventasSinUnAsiento(fake)).toEqual([]);
  });

  it("cuentas elegidas: se escriben «Categoría cuenta» y «Cuenta Otros Tributos»; el asiento lleva la línea de Otros Tributos", async () => {
    const file = arcaXlsx("ventas", [factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE, impTotal: "1050,00", otrosTributos: "50,00" })]);
    const res = await conf("ventas", file, { claves: [clave(1)], ediciones: { [clave(1)]: { cuenta: cuentas["4.1.1.02"], cuentaOt: cuentas["2.1.3.03"], proyecto: ids.proyecto } } });
    expect(res.status).toBe(200);
    const [venta] = fake.rows(T.ventas.id);
    expect(venta.fields).toMatchObject({ [V.categoriaCuenta]: [cuentas["4.1.1.02"]], [V.cuentaOtrosTributos]: [cuentas["2.1.3.03"]] });
    expect(venta.fields).not.toHaveProperty(V.categoria);
    const lineas = lineasDe(fake, vigentesDeVenta(fake, venta.id)[0].id);
    expect(lineas.map((l) => l.fields[T.lineasAsiento.fields.cuenta])).toEqual(expect.arrayContaining([[cuentas["4.1.1.02"]], [cuentas["2.1.3.03"]]]));
  });

  it.each<[string, Record<string, string>, RegExp]>([
    ["cuenta de gastos como Categoría", { cuenta: "5.1.1.01" }, /elegí una cuenta de ingresos permitida/],
    ["cuenta no imputable", { cuenta: "4.1" }, /elegí una cuenta de ingresos permitida/],
    ["cuenta de Otros Tributos no permitida", { cuentaOt: "4.2.1.01" }, /elegí una cuenta de Otros Tributos permitida/],
  ])("edición inválida (%s) → 400 sin escribir", async (_n, ed, message) => {
    const resolved = Object.fromEntries(Object.entries(ed).map(([k, v]) => [k, cuentas[v]]));
    const res = await conf("ventas", muchas(1), { claves: [clave(1)], ediciones: { [clave(1)]: resolved } });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(message);
    expect(escrituras()).toEqual([]);
  });

  it("fila bloqueada por el Control (Cliente sin identificar) → 400 «Revisá la fila N: …» sin escribir", async () => {
    const file = arcaXlsx("ventas", [factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE }), factura({ numeroDesde: 2, nroDocReceptor: CUIT_OTRO })]);
    const res = await conf("ventas", file, { claves: [clave(1), `11|2|2|${CUIT_OTRO}`] });
    expect(res).toEqual({ status: 400, json: { error: `Revisá la fila 5: ${MENSAJES.sinCliente}` } });
    expect(escrituras()).toEqual([]);
  });

  it("falla el asiento de la 2.ª Venta (import:ventas:asiento:1) → 503; se revierte el asiento de la 1.ª y se borran las 3 Ventas", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:1");
    const res = await conf("ventas", muchas(3), { claves: [clave(1), clave(2), clave(3)] });
    expect(res).toEqual({ status: 503, json: { error: "No se pudo registrar el asiento de la fila 5: Ocurrió un error. Probá de nuevo. No se importó ningún comprobante de esta tanda; podés reintentar." } });
    expect(fake.rows(T.ventas.id)).toHaveLength(0);
    expect(fake.rows(A.id)).toHaveLength(0);
    expect(fake.rows(T.lineasAsiento.id)).toHaveLength(0);
    // Reintentar sin la falla → las 3 con su asiento.
    vi.stubEnv("KAIROS_FAULT_INJECTION", "");
    expect((await conf("ventas", muchas(3), { claves: [clave(1), clave(2), clave(3)] })).json.importadas).toBe(3);
    expect(ventasSinUnAsiento(fake)).toEqual([]);
  });

  it("el motor no puede escribir el 2.º asiento (Airtable caído) → 503 con el motivo y nada queda", async () => {
    let creates = 0;
    fake.failWhen((call) => call.method === "create" && call.tableId === A.id && ++creates === 2, new Error("caída"));
    const res = await conf("ventas", muchas(2), { claves: [clave(1), clave(2)] });
    expect(res.status).toBe(503);
    expect(res.json.error).toMatch(/^No se pudo registrar el asiento de la fila 5: .+ No se importó ningún comprobante de esta tanda; podés reintentar\.$/);
    expect(fake.rows(T.ventas.id)).toHaveLength(0);
    expect(fake.rows(A.id)).toHaveLength(0);
  });

  it("si un asiento no se puede revertir → 500 «quedó incompleto»; esa Venta NO se borra (no queda asiento colgando) y se loguean los IDs", async () => {
    // La caída de Airtable empieza recién con la falla inyectada (los dos primeros asientos sí se activaron).
    let caido = false;
    vi.spyOn(console, "warn").mockImplementation(() => void (caido = true));
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:2");
    fake.failWhen((call) => caido && call.method === "update" && call.tableId === A.id, new Error("caída"));
    const res = await conf("ventas", muchas(3), { claves: [clave(1), clave(2), clave(3)] });
    const quedan = fake.rows(T.ventas.id);
    expect(quedan.map((v) => v.fields[V.numeroDesde]).sort()).toEqual([1, 2]); // la 3.ª (sin asiento) sí se borró
    expect(res).toEqual({ status: 500, json: { error: `El cambio quedó incompleto. Avisá a un administrador. Ventas cuyo asiento no se pudo sacar (no se borraron): ${quedan.map((v) => v.id).join(", ")}.` } });
    for (const v of quedan) expect(vigentesDeVenta(fake, v.id)).toHaveLength(1);
    const log = vi.mocked(console.error).mock.calls.find((c) => String(c[0]).includes("TANDA INCOMPLETA"));
    expect(log?.[1]).toMatchObject({ ventasSinAsiento: [], ventasConAsientoSinSacar: expect.arrayContaining(quedan.map((v) => v.id)) });
  });
});

describe("CC-F6-04b-FIX · claves elegibles, «Falta asiento» y rollback verificado", () => {
  beforeEach(() => loginAs(ids.admin));
  const muchas = (n: number) => arcaXlsx("ventas", Array.from({ length: n }, (_, i) => factura({ numeroDesde: i + 1, nroDocReceptor: CUIT_CLIENTE })));
  const clave = (n: number) => `11|2|${n}|${CUIT_CLIENTE}`;
  const A = T.asientos;
  const escrituras = () => fake.calls.filter((c) => c.method !== "list");
  const noElegible = (c: string) => `El comprobante ${c} no está entre los que se pueden importar de este archivo (no existe, ya está importado, está repetido o tiene un error). Volvé a cargar la vista previa.`;
  /** Una Venta como la deja una importación cortada entre createMany y su asiento: con «Categoría cuenta», sin asiento. */
  const ventaSinAsiento = (n: number, extra: Record<string, unknown> = {}) =>
    fake.seed(T.ventas.id, { [V.claveArca]: clave(n), [V.numeroDesde]: n, [V.cliente]: [ids.cliente], [V.categoriaCuenta]: [cuentas["4.2.1.03"]], ...extra });
  const numeros = () => fake.rows(T.ventas.id).map((v) => v.fields[V.numeroDesde]).sort();

  describe("B1: cada clave tiene que ser exactamente una fila importable", () => {
    it("clave desconocida, de una fila con error o ya importada → 400 sin escribir nada; nunca 200 con 0 importadas", async () => {
      const file = ventasFile();
      const filas = (await prev("ventas", file)).json.filas as Fila[];
      const conError = filas.filter((f) => f.estado === "error" && f.clave).map((f) => f.clave!);
      for (const c of [clave(999), "basura", ...conError]) {
        const r = await conf("ventas", file, { claves: [c] });
        expect(r, c).toEqual({ status: 400, json: { error: noElegible(c) } });
      }
      // Una pedida válida junto a una desconocida → 400 y no se escribe la válida.
      expect((await conf("ventas", file, { claves: [`11|2|1|${CUIT_CLIENTE}`, clave(999)] })).status).toBe(400);
      expect(escrituras()).toEqual([]);
    });

    it("una clave repetida en el archivo (nueva + duplicada) es UNA fila importable → se importa una vez", async () => {
      const file = arcaXlsx("ventas", [factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE }), factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE })]);
      expect(((await prev("ventas", file)).json.filas as Fila[]).map((f) => f.estado)).toEqual(["nueva", "duplicada"]);
      expect((await conf("ventas", file, { claves: [clave(1)] })).json).toMatchObject({ importadas: 1, pendientes: 0 });
    });

    it("`pendientes` desde la base: filas bloqueadas por el Control quedan pendientes", async () => {
      const file = arcaXlsx("ventas", [factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE }), factura({ numeroDesde: 2, nroDocReceptor: CUIT_OTRO }), factura({ numeroDesde: 3, nroDocReceptor: CUIT_CLIENTE })]);
      expect((await conf("ventas", file, { claves: [clave(1)] })).json).toMatchObject({ importadas: 1, pendientes: 2 });
      expect((await conf("ventas", file, { claves: [clave(3)] })).json).toMatchObject({ importadas: 1, pendientes: 1 }); // la bloqueada
    });
  });

  describe("B2: Ventas con «Categoría cuenta» y sin asiento Vigente («Falta asiento»)", () => {
    it("la vista previa la muestra «Falta asiento» con lo guardado; confirmar crea SOLO su asiento (Venta intacta, sin duplicar)", async () => {
      const venta = ventaSinAsiento(1, { [V.proyecto]: [ids.proyecto], [V.unidadNegocio]: [ids.un2], [V.observaciones]: "QA" });
      const antes = structuredClone(fake.rows(T.ventas.id).find((v) => v.id === venta)!.fields);
      const p = await prev("ventas", muchas(2));
      expect(p.json.filas.map((f: Fila) => f.estado)).toEqual(["falta_asiento", "nueva"]);
      expect(p.json.filas[0].ventaExistente).toEqual({ id: venta, cuenta: cuentas["4.2.1.03"], cuentaOt: null, proyecto: ids.proyecto, unidadNegocio: ids.un2, cliente: ids.cliente });
      expect(p.json.resumen).toMatchObject({ nuevas: 1, faltaAsiento: 1, yaImportadas: 0 });
      // Las ediciones de Proyecto/UN de una «Falta asiento» se ignoran (la Venta no se toca).
      const r = await conf("ventas", muchas(2), { claves: [clave(1), clave(2)], ediciones: { [clave(1)]: { proyecto: "recNOEXISTE00000X", observaciones: "otra" } } });
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ importadas: 1, reparadas: 1, pendientes: 0 });
      expect(numeros()).toEqual([1, 2]);
      expect(ventasSinUnAsiento(fake)).toEqual([]);
      const despues = fake.rows(T.ventas.id).find((v) => v.id === venta)!.fields;
      expect({ ...despues, [V.asientos]: undefined }).toEqual({ ...antes, [V.asientos]: undefined });
      // El asiento usa lo guardado: Proyecto y UN de la Venta.
      const lineas = lineasDe(fake, vigentesDeVenta(fake, venta)[0].id);
      expect(lineas.some((l) => (l.fields[T.lineasAsiento.fields.unidadNegocio] as string[] | undefined)?.[0] === ids.un2)).toBe(true);
      expect(((await prev("ventas", muchas(2))).json.filas as Fila[]).map((f) => f.estado)).toEqual(["ya_importada", "ya_importada"]);
    });

    it("usa SOLO las cuentas guardadas: pedir otra → 400 sin escribir; la misma o ninguna → OK; la Venta queda idéntica (también tras una reparación revertida)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubEnv("NODE_ENV", "development");
      const venta = ventaSinAsiento(1, { [V.proyecto]: [ids.proyecto], [V.observaciones]: "QA" });
      // Todo menos el link inverso «Asientos» (lo mantiene Airtable al crear el asiento).
      const campos = () => JSON.stringify(Object.entries(fake.rows(T.ventas.id).find((v) => v.id === venta)!.fields).filter(([k]) => k !== V.asientos));
      const original = campos();
      const antes = fake.calls.length;
      const otra = await conf("ventas", muchas(2), { claves: [clave(1), clave(2)], ediciones: { [clave(1)]: { cuenta: cuentas["4.1.1.02"] } } });
      expect(otra).toEqual({ status: 400, json: { error: "La fila 4 es una venta ya creada («Falta asiento»): su asiento usa las cuentas que tiene guardadas y no se pueden cambiar desde la importación." } });
      expect(fake.calls.slice(antes).some((c) => c.method !== "list")).toBe(false);
      // Reparación revertida (falla el asiento de la fila nueva): la Venta, idéntica.
      vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:1");
      expect((await conf("ventas", muchas(2), { claves: [clave(1), clave(2)], ediciones: { [clave(1)]: { cuenta: cuentas["4.2.1.03"] } } })).status).toBe(503);
      expect(campos()).toBe(original);
      expect(vigentesDeVenta(fake, venta)).toHaveLength(0);
      vi.stubEnv("KAIROS_FAULT_INJECTION", "");
      // Reparación buena: solo se crea el asiento, con la cuenta guardada; la Venta nunca se escribe.
      expect((await conf("ventas", muchas(2), { claves: [clave(1), clave(2)] })).json).toMatchObject({ importadas: 1, reparadas: 1 });
      expect(campos()).toBe(original);
      expect(fake.calls.some((c) => c.method === "update" && c.tableId === T.ventas.id)).toBe(false);
      const lineas = lineasDe(fake, vigentesDeVenta(fake, venta)[0].id);
      expect(lineas.map((l) => (l.fields[T.lineasAsiento.fields.cuenta] as string[])[0])).toContain(cuentas["4.2.1.03"]);
      expect(ventasSinUnAsiento(fake)).toEqual([]);
    });

    it.each<[string, string, boolean, string]>([
      ["la cuenta guardada pide Proyecto y la Venta no tiene", "4.1.1.01", false, "La cuenta requiere Proyecto"],
      ["la cuenta guardada no es de ventas", "5.1.1.01", false, "La cuenta elegida no se puede usar en una venta"],
      ["la cuenta guardada quedó inactiva", "4.2.1.03", true, "La cuenta elegida no se puede usar en una venta"],
    ])("cuenta guardada inválida (%s) → la fila queda bloqueada con el Control de cuenta guardada; 400 sin escribir", async (_n, codigo, inactivar, motivo) => {
      const venta = ventaSinAsiento(1, { [V.categoriaCuenta]: [cuentas[codigo]] });
      if (inactivar) {
        const PC = T.planDeCuentas;
        fake.rows(PC.id).find((r) => r.id === cuentas[codigo])!.fields[PC.fields.estado] = "Inactiva";
      }
      const antes = fake.calls.length;
      const r = await conf("ventas", muchas(1), { claves: [clave(1)] });
      const { CONTROL_VENTA_MESSAGES } = await import("@/lib/contabilidad/ventas-importacion");
      expect(r).toEqual({ status: 400, json: { error: `Revisá la fila 4: ${CONTROL_VENTA_MESSAGES.cuentaGuardadaInvalida(motivo)}` } });
      expect(fake.calls.slice(antes).some((c) => c.method !== "list")).toBe(false);
      expect(vigentesDeVenta(fake, venta)).toHaveLength(0);
    });

    it("una tanda de reparación que falla saca SOLO los asientos nuevos y nunca borra una Venta que ya existía", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubEnv("NODE_ENV", "development");
      const v1 = ventaSinAsiento(1);
      const v3 = ventaSinAsiento(3);
      // Otra Venta con su asiento de antes: no se toca.
      expect((await conf("ventas", muchas(4), { claves: [clave(4)] })).status).toBe(200);
      const previo = fake.rows(A.id).filter((a) => a.fields[A.fields.estado] === "Vigente").map((a) => a.id);
      vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:2"); // orden por fila: 1 (repara), 2 (nueva), 3 (repara)
      const r = await conf("ventas", muchas(4), { claves: [clave(1), clave(2), clave(3)] });
      expect(r.status).toBe(503);
      expect(numeros()).toEqual([1, 3, 4]);
      expect(fake.rows(T.ventas.id).map((v) => v.id)).toEqual(expect.arrayContaining([v1, v3]));
      expect(vigentesDeVenta(fake, v1)).toHaveLength(0);
      expect(vigentesDeVenta(fake, v3)).toHaveLength(0);
      expect(fake.rows(A.id).filter((a) => a.fields[A.fields.estado] === "Vigente").map((a) => a.id)).toEqual(previo);
      expect(((await prev("ventas", muchas(4))).json.filas as Fila[]).map((f) => f.estado)).toEqual(["falta_asiento", "nueva", "falta_asiento", "ya_importada"]);
    });

    it("las «Falta asiento» cuentan para el tope de 20 por tanda", async () => {
      for (let n = 1; n <= 5; n++) ventaSinAsiento(n);
      const claves = Array.from({ length: 21 }, (_, i) => clave(i + 1));
      expect(await conf("ventas", muchas(21), { claves })).toEqual({ status: 400, json: { error: "Se pueden importar hasta 20 comprobantes por vez (llegaron 21)." } });
      const r = await conf("ventas", muchas(21), { claves: claves.slice(0, 20) });
      expect(r.json).toMatchObject({ importadas: 15, reparadas: 5, pendientes: 1 });
    });

    it("una Venta vieja (sin «Categoría cuenta» ni asiento) sigue «ya importada»: pedirla se saltea (yaImportadas) y no recibe asiento", async () => {
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1 }); // forma vieja: solo la Clave (lo demás, desconocido)
      expect(((await prev("ventas", muchas(1))).json.filas as Fila[])[0].estado).toBe("ya_importada");
      expect((await conf("ventas", muchas(1), { claves: [clave(1)] })).json).toMatchObject({ importadas: 0, reparadas: 0, yaImportadas: 1 });
      expect(fake.rows(A.id)).toHaveLength(0);
    });

    it("no se pueden leer los asientos de las Ventas existentes → la vista previa y la confirmación responden 503 (nunca clasifican)", async () => {
      const v = ventaSinAsiento(1);
      fake.seed(A.id, { [A.fields.estado]: "Anulado", [A.fields.origen]: "Venta", [A.fields.venta]: [v] });
      fake.failWhen((call) => call.method === "list" && call.tableId === A.id, new Error("caída"));
      expect(await prev("ventas", muchas(1))).toEqual({ status: 503, json: { error: "No pudimos verificar los asientos de las ventas ya importadas. Probá de nuevo." } });
      expect((await send(confirmar, "ventas", muchas(1), { claves: [clave(1)] })).status).toBe(503);
      expect(escrituras().filter((c) => c.tableId !== A.id || c.method !== "create")).toEqual([]);
    });

    it("createMany aplicado y después fallido (ambiguo) → se clasifica: 500 con las Ventas sin asiento; la próxima vista previa las muestra «Falta asiento» y se reparan", async () => {
      fake.failAfter((call) => call.method === "create" && call.tableId === T.ventas.id, "todo");
      const r = await conf("ventas", muchas(3), { claves: [clave(1), clave(2), clave(3)] });
      expect(r.status).toBe(500);
      const aplicadas = fake.rows(T.ventas.id).map((v) => v.id);
      expect(aplicadas).toHaveLength(3); // el rollback no las conocía; no se borran a ciegas
      expect(r.json.error).toBe(`El cambio quedó incompleto. Avisá a un administrador. Ventas sin asiento (aparecen «Falta asiento» al volver a cargar el archivo): ${aplicadas.join(", ")}.`);
      expect(vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes("lote aplicado sin registrar") && JSON.stringify(c[1]).includes(aplicadas[0]))).toBe(true);
      const p = await prev("ventas", muchas(3));
      expect(p.json.filas.map((f: Fila) => f.estado)).toEqual(["falta_asiento", "falta_asiento", "falta_asiento"]);
    });

    it("corte entre createMany y el primer asiento (las Ventas quedan, ningún asiento) → «Falta asiento» → se reparan sin duplicar", async () => {
      expect((await conf("ventas", muchas(2), { claves: [clave(1), clave(2)] })).status).toBe(200);
      // El proceso se cortó antes de los asientos: se sacan como si nunca se hubieran creado.
      const ventas = fake.rows(T.ventas.id).map((v) => v.id);
      fake.rows(T.lineasAsiento.id).length = 0;
      fake.rows(A.id).length = 0;
      for (const v of fake.rows(T.ventas.id)) delete v.fields[V.asientos];
      expect(((await prev("ventas", muchas(2))).json.filas as Fila[]).map((f) => f.estado)).toEqual(["falta_asiento", "falta_asiento"]);
      const r = await conf("ventas", muchas(2), { claves: [clave(1), clave(2)] });
      expect(r.json).toMatchObject({ importadas: 0, reparadas: 2, pendientes: 0 });
      expect(fake.rows(T.ventas.id).map((v) => v.id)).toEqual(ventas);
      expect(ventasSinUnAsiento(fake)).toEqual([]);
    });
  });

  describe("B3: un rollback que falla no esconde huérfanas", () => {
    /** Falla la reversión de los asientos de las Ventas con estos números (por el link del asiento). */
    const trabarReversion = (nums: number[], desde: () => boolean) =>
      fake.failWhen((call) => {
        if (!desde() || call.method !== "update" || call.tableId !== A.id) return false;
        return (call.payload as { id: string }[]).some((p) => {
          const a = fake.rows(A.id).find((x) => x.id === p.id);
          const vid = (a?.fields[A.fields.venta] as string[] | undefined)?.[0];
          return nums.includes(fake.rows(T.ventas.id).find((v) => v.id === vid)?.fields[V.numeroDesde] as number);
        });
      }, new Error("caída"));

    it("fallan las reversiones de 2 asientos y el borrado de la 3.ª Venta una vez → se reintenta y verifica; 500 lista las trabadas; no se borra ninguna con asiento", async () => {
      let caido = false;
      vi.spyOn(console, "warn").mockImplementation(() => void (caido = true));
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:3");
      trabarReversion([1, 2], () => caido);
      let deletes = 0;
      fake.failWhen((call) => caido && call.method === "delete" && call.tableId === T.ventas.id && ++deletes === 1, new Error("caída"));
      const r = await conf("ventas", muchas(4), { claves: [1, 2, 3, 4].map(clave) });
      expect(r.status).toBe(500);
      const quedan = fake.rows(T.ventas.id);
      expect(quedan.map((v) => v.fields[V.numeroDesde]).sort()).toEqual([1, 2]); // la 3.ª (en el reintento) y la 4.ª se borraron
      for (const v of quedan) expect(vigentesDeVenta(fake, v.id)).toHaveLength(1);
      expect(deletes).toBe(3); // CC-F6-04b-FIX3: de a una bajo el candado: 3.ª (falla + reintento) y 4.ª
      expect(r.json.error).toBe(`El cambio quedó incompleto. Avisá a un administrador. Ventas cuyo asiento no se pudo sacar (no se borraron): ${quedan.map((v) => v.id).join(", ")}.`);
      const log = vi.mocked(console.error).mock.calls.find((c) => String(c[0]).includes("TANDA INCOMPLETA"))?.[1] as Record<string, unknown>;
      expect(log).toMatchObject({ ventasSinAsiento: [], ventasConAsientoSinSacar: expect.arrayContaining(quedan.map((v) => v.id)) });
      expect(Object.keys(log.asientos as object).sort()).toEqual(quedan.map((v) => v.id).sort());
    });

    it("el borrado de la 3.ª Venta falla también en el reintento → solo ella queda listada «sin asiento» (la 4.ª se borra aparte, CC-F6-04b-FIX3)", async () => {
      let caido = false;
      vi.spyOn(console, "warn").mockImplementation(() => void (caido = true));
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:3");
      trabarReversion([1, 2], () => caido);
      fake.failWhen((call) => caido && call.method === "delete" && call.tableId === T.ventas.id && (call.payload as string[]).some((id) => fake.rows(T.ventas.id).find((v) => v.id === id)?.fields[V.numeroDesde] === 3), new Error("caída"));
      const r = await conf("ventas", muchas(4), { claves: [1, 2, 3, 4].map(clave) });
      expect(r.status).toBe(500);
      const porNumero = (n: number) => fake.rows(T.ventas.id).find((v) => v.fields[V.numeroDesde] === n)!.id;
      expect(numeros()).toEqual([1, 2, 3]);
      expect(r.json.error).toContain(`Ventas sin asiento (aparecen «Falta asiento» al volver a cargar el archivo): ${porNumero(3)}.`);
      expect(r.json.error).toContain(`Ventas cuyo asiento no se pudo sacar (no se borraron): ${porNumero(1)}, ${porNumero(2)}.`);
      expect(vigentesDeVenta(fake, porNumero(3))).toHaveLength(0);
      const log = vi.mocked(console.error).mock.calls.find((c) => String(c[0]).includes("TANDA INCOMPLETA"))?.[1];
      expect(log).toMatchObject({ ventasSinAsiento: [porNumero(3)] });
      // La que quedó sin asiento se repara reimportando; la 4.ª vuelve a ser nueva.
      expect(((await prev("ventas", muchas(4))).json.filas as Fila[]).map((f) => f.estado)).toEqual(["ya_importada", "ya_importada", "falta_asiento", "nueva"]);
    });
  });
});

describe("CC-F6-04b-FIX2 · rollback con el falso estricto, asientos ajenos, reintento idempotente", () => {
  beforeEach(() => loginAs(ids.admin));
  const muchas = (n: number) => arcaXlsx("ventas", Array.from({ length: n }, (_, i) => factura({ numeroDesde: i + 1, nroDocReceptor: CUIT_CLIENTE })));
  const clave = (n: number) => `11|2|${n}|${CUIT_CLIENTE}`;
  const A = T.asientos;
  const escrituras = () => fake.calls.filter((c) => c.method !== "list");
  const ventaSinAsiento = (n: number) => fake.seed(T.ventas.id, { [V.claveArca]: clave(n), [V.numeroDesde]: n, [V.cliente]: [ids.cliente], [V.categoriaCuenta]: [cuentas["4.2.1.03"]], ...GUARDADO_POR_IMPORTACION });
  const porNumero = (n: number) => fake.rows(T.ventas.id).find((v) => v.fields[V.numeroDesde] === n)?.id;
  /** Un asiento Vigente «de otro pedido» para una Venta (con dos líneas balanceadas). */
  function asientoAjeno(ventaId: string) {
    const id = fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.origen]: "Venta", [A.fields.venta]: [ventaId], [A.fields.fecha]: "2026-10-15" });
    const L = T.lineasAsiento.fields;
    fake.seed(T.lineasAsiento.id, { [L.asiento]: [id], [L.cuenta]: [cuentas["1.1.3.01"] ?? Object.values(cuentas)[0]], [L.debe]: 1000, [L.haber]: 0, [L.orden]: 1 });
    fake.seed(T.lineasAsiento.id, { [L.asiento]: [id], [L.cuenta]: [cuentas["4.2.1.03"]], [L.debe]: 0, [L.haber]: 1000, [L.orden]: 2 });
    return id;
  }

  it("4 Ventas, falla el asiento de la 4.ª → 503; reversiones y borrados verificados por ID con un campo real; nada queda", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:3");
    const r = await conf("ventas", muchas(4), { claves: [1, 2, 3, 4].map(clave) });
    expect(r.status).toBe(503);
    expect(fake.rows(T.ventas.id)).toHaveLength(0);
    expect(fake.rows(A.id)).toHaveLength(0);
    expect(fake.rows(T.lineasAsiento.id)).toHaveLength(0);
    // Toda relectura de Ventas lleva al menos un campo (el falso estricto rechaza `fields: []`).
    expect(fake.calls.filter((c) => c.method === "list" && c.tableId === T.ventas.id).every((c) => (c.options as { fields: string[] }).fields.length > 0)).toBe(true);
  });

  it("dos reparaciones de la misma Venta a la vez → exactamente un asiento; la 2.ª cuenta «ya tenía asiento»; ningún 500 ni borrado", async () => {
    const venta = ventaSinAsiento(1);
    // Cada pedido repara la 1 y crea una nueva (2 o 3). La barrera en el create de Ventas hace que los dos
    // pasen la vista previa (los dos ven la 1 «Falta asiento») antes de que alguno llegue al motor.
    fake.barrier("create", T.ventas.id, 2);
    const [a, b] = await Promise.all([conf("ventas", muchas(3), { claves: [clave(1), clave(2)] }), conf("ventas", muchas(3), { claves: [clave(1), clave(3)] })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.json.reparadas, b.json.reparadas].sort()).toEqual([0, 1]);
    expect([a.json.yaTeniaAsiento, b.json.yaTeniaAsiento].sort()).toEqual([0, 1]);
    expect([a.json.importadas, b.json.importadas]).toEqual([1, 1]);
    expect(vigentesDeVenta(fake, venta)).toHaveLength(1);
    expect(fake.rows(A.id)).toHaveLength(3); // 1 de la reparación + 2 de las nuevas
    expect(fake.calls.some((c) => c.method === "delete" && c.tableId === A.id)).toBe(false); // el del primero nunca se borró
    expect(ventasSinUnAsiento(fake)).toEqual([]);
  });

  it("una tanda que falla con asientos propios y uno ajeno revierte SOLO los propios (por ID); el ajeno queda", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
    const v2 = ventaSinAsiento(2);
    // El asiento «ajeno» de la 2 aparece después de la vista previa/parse, justo cuando se crean las Ventas nuevas.
    let ajeno: string | null = null;
    fake.failWhen((call) => {
      if (!ajeno && call.method === "create" && call.tableId === T.ventas.id) ajeno = asientoAjeno(v2);
      return false;
    });
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:2"); // orden por fila: 1 (nueva, propio), 2 (reparación → 409 ajeno), 3 (nueva, falla)
    const r = await conf("ventas", muchas(3), { claves: [1, 2, 3].map(clave) });
    expect(r.status).toBe(503);
    expect(ajeno).not.toBeNull();
    expect(fake.rows(A.id).map((a) => a.id)).toEqual([ajeno]); // el propio (de la 1) se sacó; el ajeno sigue
    expect(vigentesDeVenta(fake, v2).map((a) => a.id)).toEqual([ajeno]);
    expect(fake.rows(T.ventas.id).map((v) => v.id)).toEqual([v2]); // las nuevas se borraron; la 2 (ya existía) intacta
  });

  it("revertirAsientosPropios borra POR ID: un asiento ajeno vinculado nunca se toca; un propio que ya no existe cuenta como revertido (CC-F6-04b-FIX3)", async () => {
    const { revertirAsientosPropios } = await import("@/lib/contabilidad/server/ventas-importacion");
    const v = ventaSinAsiento(1);
    const otro = asientoAjeno(v);
    const r = await revertirAsientosPropios([{ ventaId: v, asientoId: "recPROPIOINEXIST1" }], { sleep: async () => {} });
    expect(r).toEqual({ fallidas: [], revertidos: ["recPROPIOINEXIST1"] });
    expect(vigentesDeVenta(fake, v).map((a) => a.id)).toEqual([otro]);
    expect(fake.calls.some((c) => (c.method === "delete" || c.method === "update") && c.tableId === A.id)).toBe(false);
  });

  it("clasificación vieja: la vista previa decía «Falta asiento» pero ya tiene un Vigente → la confirmación lo saltea como ya importada", async () => {
    const v = ventaSinAsiento(1);
    expect(((await prev("ventas", muchas(1))).json.filas as Fila[])[0].estado).toBe("falta_asiento");
    asientoAjeno(v);
    const antes = escrituras().length;
    const r = await conf("ventas", muchas(1), { claves: [clave(1)] });
    expect(r).toMatchObject({ status: 200, json: { importadas: 0, reparadas: 0, yaImportadas: 1, pendientes: 0 } });
    expect(escrituras().length).toBe(antes);
    expect(vigentesDeVenta(fake, v)).toHaveLength(1);
  });

  it("reintento idempotente: repetir una tanda completa → 200 con yaImportadas; mezclada con una clave inventada → 400 sin escribir nada", async () => {
    const claves = [1, 2, 3].map(clave);
    expect((await conf("ventas", muchas(4), { claves })).json).toMatchObject({ importadas: 3, pendientes: 1 });
    const antes = escrituras().length;
    expect(await conf("ventas", muchas(4), { claves })).toMatchObject({ status: 200, json: { importadas: 0, reparadas: 0, yaImportadas: 3, pendientes: 1 } });
    expect(escrituras().length).toBe(antes);
    const mezcla = await conf("ventas", muchas(4), { claves: [clave(1), clave(4), clave(999)] });
    expect(mezcla.status).toBe(400);
    expect(mezcla.json.error).toMatch(/no está entre los que se pueden importar/);
    expect(escrituras().length).toBe(antes);
    expect(porNumero(4)).toBeUndefined();
  });

  it("createMany ambiguo y la relectura falla 3 veces → 500 con las Claves ARCA de la tanda; la próxima vista previa muestra «Falta asiento»", async () => {
    let caido = false;
    let relecturas = 0;
    // El lote se aplica y DESPUÉS falla (ambiguo); desde ahí toda lectura de Ventas falla.
    fake.failAfter((call) => call.method === "create" && call.tableId === T.ventas.id && (caido = true), "todo", new Error("ambiguo"));
    fake.failWhen((call) => {
      if (caido && call.method === "list" && call.tableId === T.ventas.id) {
        relecturas++;
        return true;
      }
      return false;
    }, new Error("caída"));
    const claves = [1, 2].map(clave);
    const r = await conf("ventas", muchas(2), { claves });
    expect(r.status).toBe(500);
    expect(r.json.error).toBe(
      `El cambio quedó incompleto y no pudimos verificar qué se guardó. Avisá a un administrador. Volvé a cargar la vista previa del archivo: los comprobantes afectados aparecen «Falta asiento» o «Nueva». Claves ARCA de la tanda: ${claves.join(", ")}.`,
    );
    expect(relecturas).toBe(3);
    expect(vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes("3 intentos") && JSON.stringify(c[1]).includes(claves[0]))).toBe(true);
    expect(fake.rows(T.ventas.id)).toHaveLength(2); // nunca se borra a ciegas
    caido = false;
    expect(((await prev("ventas", muchas(2))).json.filas as Fila[]).map((f) => f.estado)).toEqual(["falta_asiento", "falta_asiento"]);
  }, 20_000);
});

describe("CC-F6-04b-FIX3 · borrado bajo candado, reversión por ID, reintento que compara contenido", () => {
  beforeEach(() => loginAs(ids.admin));
  const archivo = (filas: FilaArca[]) => arcaXlsx("ventas", filas);
  const muchas = (n: number) => archivo(Array.from({ length: n }, (_, i) => factura({ numeroDesde: i + 1, nroDocReceptor: CUIT_CLIENTE })));
  const clave = (n: number) => `11|2|${n}|${CUIT_CLIENTE}`;
  const A = T.asientos;
  const L = T.lineasAsiento;
  const escrituras = () => fake.calls.filter((c) => c.method !== "list").length;
  const porNumero = (n: number) => fake.rows(T.ventas.id).find((v) => v.fields[V.numeroDesde] === n)?.id;
  /** Un asiento de OTRO pedido vinculado a la Venta (con dos líneas balanceadas). */
  function asientoAjeno(ventaId: string | null, estado = "Vigente") {
    const id = fake.seed(A.id, { [A.fields.estado]: estado, [A.fields.origen]: "Venta", ...(ventaId ? { [A.fields.venta]: [ventaId] } : {}), [A.fields.fecha]: "2026-10-15" });
    fake.seed(L.id, { [L.fields.asiento]: [id], [L.fields.cuenta]: [cuentas["4.2.1.03"]], [L.fields.debe]: 1000, [L.fields.haber]: 0, [L.fields.orden]: 1 });
    fake.seed(L.id, { [L.fields.asiento]: [id], [L.fields.cuenta]: [cuentas["4.2.1.03"]], [L.fields.debe]: 0, [L.fields.haber]: 1000, [L.fields.orden]: 2 });
    return id;
  }
  const existe = (id: string) => fake.rows(A.id).some((a) => a.id === id);

  describe("1 · una Venta nueva no se borra si apareció un asiento ajeno", () => {
    it("carrera: P falla después de crear V1; Q le registra el asiento justo antes del borrado → V1 NO se borra, el asiento de Q queda, 503 «no revertida» (no 500)", async () => {
      let caido = false;
      vi.spyOn(console, "warn").mockImplementation(() => void (caido = true));
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:0");
      let deQ: string | null = null;
      // Q (otra instancia) registra el asiento de V1 entre la clasificación y el borrado: justo antes de la relectura por ID de V1.
      fake.failWhen((call) => {
        const v1 = porNumero(1);
        if (caido && !deQ && v1 && call.method === "list" && call.tableId === T.ventas.id && String((call.options as { filterByFormula?: unknown }).filterByFormula ?? "").includes(v1)) deQ = asientoAjeno(v1);
        return false;
      });
      const r = await conf("ventas", muchas(2), { claves: [clave(1), clave(2)] });
      const v1 = porNumero(1)!;
      expect(deQ).not.toBeNull();
      expect(r.status).toBe(503);
      expect(r.json.error).toBe(
        `No se pudo registrar el asiento de la fila 4: Ocurrió un error. Probá de nuevo. Se deshizo la tanda salvo estas ventas, no revertidas (apareció un asiento ajeno; quedan importadas con ese asiento): ${v1}. Podés reintentar.`,
      );
      expect(v1).toBeDefined();
      expect(porNumero(2)).toBeUndefined(); // la otra Venta nueva sí se borró
      expect(vigentesDeVenta(fake, v1).map((a) => a.id)).toEqual([deQ]);
      expect(fake.calls.some((c) => c.method === "delete" && c.tableId === A.id)).toBe(false);
      const log = vi.mocked(console.error).mock.calls.find((c) => String(c[0]).includes("tanda revertida"))?.[1];
      expect(log).toMatchObject({ ventasNoRevertidasAsientoAjeno: [v1] });
    });

    it("un asiento ajeno NO Vigente (Anulado) vinculado también la conserva", async () => {
      let caido = false;
      vi.spyOn(console, "warn").mockImplementation(() => void (caido = true));
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("KAIROS_FAULT_INJECTION", "import:ventas:asiento:0");
      let anulado: string | null = null;
      fake.failWhen((call) => {
        const v1 = porNumero(1);
        if (caido && !anulado && v1 && call.method === "list" && call.tableId === T.ventas.id && String((call.options as { filterByFormula?: unknown }).filterByFormula ?? "").includes(v1)) anulado = asientoAjeno(v1, "Anulado");
        return false;
      });
      const r = await conf("ventas", muchas(1), { claves: [clave(1)] });
      expect(r.status).toBe(503);
      expect(r.json.error).toContain(`no revertidas (apareció un asiento ajeno; quedan importadas con ese asiento): ${porNumero(1)}.`);
      expect(existe(anulado!)).toBe(true);
    });

    it("candado del motor (misma instancia): una escritura del motor sobre esa Venta que llega durante el borrado espera y encuentra la Venta borrada (nunca deja un asiento colgando)", async () => {
      const { borrarVentasNuevas } = await import("@/lib/contabilidad/server/ventas-importacion");
      const { borrarAsientoDeOrigen } = await import("@/lib/contabilidad/server/asientos");
      const v = fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION });
      const orden: string[] = [];
      // La otra escritura es OTRO pedido: se lanza desde el contexto del test (no desde adentro del candado,
      // que desde CC-F6-04c es reentrante para su propia cadena asíncrona), mientras el borrado está adentro.
      let entro!: () => void;
      const dentro = new Promise<void>((ok) => (entro = ok));
      const borrado = borrarVentasNuevas([v], new Set(), async (id) => {
        entro();
        await new Promise((ok) => setTimeout(ok, 30));
        const filas = fake.rows(T.ventas.id);
        filas.splice(filas.findIndex((x) => x.id === id), 1);
        orden.push("borrado");
        return true;
      });
      await dentro;
      const motor = borrarAsientoDeOrigen({ tabla: "ventas", id: v }).then((x) => (orden.push("motor"), x));
      const r = await borrado;
      expect(r).toEqual({ borradas: [v], conAsientoAjeno: [], conAsientoPropio: [], inciertas: [] });
      expect(await motor).toMatchObject({ ok: false, status: 404, codigo: "sinOrigen" });
      expect(orden).toEqual(["borrado", "motor"]);
    });
  });

  describe("2 · se revierte solo el asiento propio, por ID", () => {
    /** Una Venta importada de verdad (con su asiento propio) y el ID de ese asiento. */
    async function importada() {
      expect((await conf("ventas", muchas(1), { claves: [clave(1)] })).status).toBe(200);
      const venta = porNumero(1)!;
      return { venta, propio: vigentesDeVenta(fake, venta)[0].id };
    }

    it("propio Vigente + ajenos (Anulado vinculado y borrador sin vincular) → borra SOLO el propio y sus líneas", async () => {
      const { revertirAsientosPropios } = await import("@/lib/contabilidad/server/ventas-importacion");
      const { venta, propio } = await importada();
      const lineasPropias = lineasDe(fake, propio).map((l) => l.id);
      const anulado = asientoAjeno(venta, "Anulado");
      const borrador = asientoAjeno(null, "Anulado");
      expect(await revertirAsientosPropios([{ ventaId: venta, asientoId: propio }], { sleep: async () => {} })).toEqual({ fallidas: [], revertidos: [propio] });
      expect(existe(propio)).toBe(false);
      expect(fake.rows(L.id).some((l) => lineasPropias.includes(l.id))).toBe(false);
      expect(existe(anulado)).toBe(true);
      expect(existe(borrador)).toBe(true);
      expect(lineasDe(fake, anulado)).toHaveLength(2);
    });

    it("un propio que otra operación dejó Anulado (todavía vinculado) se borra por ID; un Vigente ajeno de la misma Venta queda", async () => {
      const { revertirAsientosPropios } = await import("@/lib/contabilidad/server/ventas-importacion");
      const { venta, propio } = await importada();
      fake.rows(A.id).find((a) => a.id === propio)!.fields[A.fields.estado] = "Anulado";
      const ajeno = asientoAjeno(venta);
      expect(await revertirAsientosPropios([{ ventaId: venta, asientoId: propio }], { sleep: async () => {} })).toEqual({ fallidas: [], revertidos: [propio] });
      expect(existe(propio)).toBe(false);
      expect(vigentesDeVenta(fake, venta).map((a) => a.id)).toEqual([ajeno]);
    });

    it("si el propio no se puede borrar → la Venta va a `fallidas` y se loguea (nunca en silencio)", async () => {
      const { revertirAsientosPropios } = await import("@/lib/contabilidad/server/ventas-importacion");
      const { venta, propio } = await importada();
      fake.failWhen((call) => call.method === "delete" && call.tableId === A.id, new Error("caída"));
      const r = await revertirAsientosPropios([{ ventaId: venta, asientoId: propio }], { sleep: async () => {} });
      expect(r).toEqual({ fallidas: [venta], revertidos: [] });
      expect(existe(propio)).toBe(true);
      expect(vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes("no se pudo revertir el asiento propio") && JSON.stringify(c[1]).includes(propio))).toBe(true);
    });
  });

  describe("3 · el reintento idempotente compara el contenido", () => {
    const USD = { moneda: "DOL", tipoCambio: 1050.25, impTotal: 12.34 };
    const distinta = (c: string) => `La clave ${c} ya está importada con datos distintos a los del archivo. No se modificó nada.`;

    it("reintento legítimo: Excel recién importado, Venta vieja (sin cuenta ni asiento) y Venta en USD → 200 con yaImportadas, sin escribir", async () => {
      const filas = [factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE }), factura({ numeroDesde: 2, nroDocReceptor: CUIT_CLIENTE, ...USD }), factura({ numeroDesde: 3, nroDocReceptor: CUIT_CLIENTE })];
      const usd = (await conf("ventas", archivo(filas), { claves: [clave(1), clave(2)] })).json;
      expect(usd).toMatchObject({ importadas: 2 });
      // La 3: una Venta vieja, como la guardó una importación anterior (las columnas ARCA, sin cuenta ni asiento).
      fake.seed(T.ventas.id, { [V.claveArca]: clave(3), [V.numeroDesde]: 3, ...GUARDADO_POR_IMPORTACION });
      const antes = escrituras();
      expect(await conf("ventas", archivo(filas), { claves: [clave(1), clave(2), clave(3)] })).toMatchObject({ status: 200, json: { importadas: 0, yaImportadas: 3 } });
      expect(escrituras()).toBe(antes);
    });

    it("Venta vieja en USD guardada por una importación anterior → coincide (200)", async () => {
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION, [V.moneda]: "DOL", [V.tipoCambio]: 1050.25, [V.impTotal]: 12.34 });
      expect(await conf("ventas", archivo([factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE, ...USD })]), { claves: [clave(1)] })).toMatchObject({ status: 200, json: { yaImportadas: 1 } });
    });

    it.each<[string, Record<string, unknown>]>([
      ["Total distinto", { [V.impTotal]: 1000.01 }],
      ["Moneda distinta", { [V.moneda]: "DOL", [V.tipoCambio]: 1 }],
      ["TC distinto (USD)", { [V.moneda]: "DOL", [V.tipoCambio]: 1000, [V.impTotal]: 12.34 }],
      ["CUIT del receptor distinto", { [V.nroDocReceptor]: cuitSintetico("30", 22222222) }],
      ["fecha distinta", { [V.fecha]: "2026-10-16" }],
    ])("%s → 400 «ya está importada con datos distintos», sin escribir nada", async (_n, guardado) => {
      const usd = "TC distinto (USD)" === _n;
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION, ...guardado });
      const antes = escrituras();
      const r = await conf("ventas", archivo([factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE, ...(usd ? USD : {}) })]), { claves: [clave(1)] });
      expect(r).toEqual({ status: 400, json: { error: distinta(clave(1)) } });
      expect(escrituras()).toBe(antes);
    });

    it("pedido mezclado (una coincide, una nueva y una distinta) → 400 sin escribir nada (tampoco la nueva)", async () => {
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION });
      fake.seed(T.ventas.id, { [V.claveArca]: clave(3), [V.numeroDesde]: 3, ...GUARDADO_POR_IMPORTACION, [V.impTotal]: 999 });
      const antes = escrituras();
      const r = await conf("ventas", muchas(3), { claves: [clave(1), clave(2), clave(3)] });
      expect(r).toEqual({ status: 400, json: { error: distinta(clave(3)) } });
      expect(escrituras()).toBe(antes);
      expect(porNumero(2)).toBeUndefined();
    });

    it("la vista previa no cambia: una ya importada con datos distintos sigue «Ya importada»", async () => {
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION, [V.impTotal]: 999 });
      expect(((await prev("ventas", muchas(1))).json.filas as Fila[])[0].estado).toBe("ya_importada");
    });
  });
});

describe("CC-F6-04b-FIX4 · borrado por ID fail-closed, campos desconocidos, alias de dólar", () => {
  beforeEach(() => loginAs(ids.admin));
  const archivo = (filas: FilaArca[]) => arcaXlsx("ventas", filas);
  const muchas = (n: number) => archivo(Array.from({ length: n }, (_, i) => factura({ numeroDesde: i + 1, nroDocReceptor: CUIT_CLIENTE })));
  const clave = (n: number) => `11|2|${n}|${CUIT_CLIENTE}`;
  const A = T.asientos;
  const L = T.lineasAsiento;
  const escrituras = () => fake.calls.filter((c) => c.method !== "list").length;
  const porNumero = (n: number) => fake.rows(T.ventas.id).find((v) => v.fields[V.numeroDesde] === n)?.id;
  const existe = (id: string) => fake.rows(A.id).some((a) => a.id === id);
  const distinta = (c: string) => `La clave ${c} ya está importada con datos distintos a los del archivo. No se modificó nada.`;

  describe("1 · borrarAsientoPorId nunca borra un asiento que no está vinculado al origen", () => {
    it("(a) un asiento Anulado y sin vínculos de OTRO origen (Compra) NO se borra: 500 noVinculado, sus líneas quedan, se loguea el ID", async () => {
      const { borrarAsientoPorId } = await import("@/lib/contabilidad/server/asientos");
      const venta = fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION });
      const huerfano = fake.seed(A.id, { [A.fields.estado]: "Anulado", [A.fields.origen]: "Compra", [A.fields.fecha]: "2026-10-15" });
      const l1 = fake.seed(L.id, { [L.fields.asiento]: [huerfano], [L.fields.cuenta]: [cuentas["4.2.1.03"]], [L.fields.debe]: 10, [L.fields.haber]: 0, [L.fields.orden]: 1 });
      const r = await borrarAsientoPorId({ tabla: "ventas", id: venta }, huerfano, { sleep: async () => {} });
      expect(r).toMatchObject({ ok: false, status: 500, codigo: "noVinculado" });
      expect(existe(huerfano)).toBe(true);
      expect(fake.rows(L.id).some((l) => l.id === l1)).toBe(true);
      expect(fake.calls.some((c) => (c.method === "delete" || c.method === "update") && (c.tableId === A.id || c.tableId === L.id))).toBe(false);
      expect(vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes("no está vinculado al origen") && JSON.stringify(c[1]).includes(huerfano))).toBe(true);
    });

    it("(b) un ID que no existe → OK sin borrar nada", async () => {
      const { borrarAsientoPorId } = await import("@/lib/contabilidad/server/asientos");
      const venta = fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1 });
      expect(await borrarAsientoPorId({ tabla: "ventas", id: venta }, "recNOEXISTE000001", { sleep: async () => {} })).toEqual({ ok: true, data: { ids: [] } });
      expect(fake.calls.some((c) => c.method === "delete")).toBe(false);
    });

    it("(c) un asiento propio vinculado se borra por ID con el protocolo completo (Anulado + desvincular, después borrar asiento y líneas)", async () => {
      const { borrarAsientoPorId } = await import("@/lib/contabilidad/server/asientos");
      expect((await conf("ventas", muchas(1), { claves: [clave(1)] })).status).toBe(200);
      const venta = porNumero(1)!;
      const propio = vigentesDeVenta(fake, venta)[0].id;
      const lineas = lineasDe(fake, propio).map((l) => l.id);
      const desde = fake.calls.length;
      expect(await borrarAsientoPorId({ tabla: "ventas", id: venta }, propio, { sleep: async () => {} })).toEqual({ ok: true, data: { ids: [propio] } });
      expect(existe(propio)).toBe(false);
      expect(fake.rows(L.id).some((l) => lineas.includes(l.id))).toBe(false);
      const orden = fake.calls.slice(desde).filter((c) => c.method !== "list").map((c) => `${c.method}:${c.tableId === A.id ? "asientos" : "lineas"}`);
      expect(orden).toEqual(["update:asientos", "delete:asientos", "delete:lineas"]);
    });

    it("(d) el reintento dentro de la misma llamada sigue andando: el DELETE del asiento falla una vez y el reintento lo borra", async () => {
      const { borrarAsientoPorId } = await import("@/lib/contabilidad/server/asientos");
      expect((await conf("ventas", muchas(1), { claves: [clave(1)] })).status).toBe(200);
      const venta = porNumero(1)!;
      const propio = vigentesDeVenta(fake, venta)[0].id;
      let deletes = 0;
      fake.failWhen((call) => call.method === "delete" && call.tableId === A.id && ++deletes === 1, new Error("caída"));
      expect(await borrarAsientoPorId({ tabla: "ventas", id: venta }, propio, { sleep: async () => {} })).toEqual({ ok: true, data: { ids: [propio] } });
      expect(deletes).toBe(2);
      expect(existe(propio)).toBe(false);
    });

    it("revertirAsientosPropios: un propio que existe pero ya no está vinculado → la Venta va a `fallidas` y se loguea (no se borra)", async () => {
      const { revertirAsientosPropios } = await import("@/lib/contabilidad/server/ventas-importacion");
      const venta = fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1 });
      const suelto = fake.seed(A.id, { [A.fields.estado]: "Anulado", [A.fields.origen]: "Venta", [A.fields.fecha]: "2026-10-15" });
      expect(await revertirAsientosPropios([{ ventaId: venta, asientoId: suelto }], { sleep: async () => {} })).toEqual({ fallidas: [venta], revertidos: [] });
      expect(existe(suelto)).toBe(true);
      expect(vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes("no se pudo revertir el asiento propio") && JSON.stringify(c[1]).includes("noVinculado"))).toBe(true);
    });
  });

  describe("2 · los campos vacíos de la Venta guardada son desconocidos (no se comparan)", () => {
    it("Venta vieja con SOLO la Clave ARCA + reintento con la fila completa → 200 yaImportadas, sin escribir", async () => {
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1 });
      const antes = escrituras();
      expect(await conf("ventas", muchas(1), { claves: [clave(1)] })).toMatchObject({ status: 200, json: { importadas: 0, yaImportadas: 1 } });
      expect(escrituras()).toBe(antes);
    });

    it("Venta con los cinco campos completos (fecha, CUIT, moneda, TC 1 y total) que coinciden → 200", async () => {
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION, [V.tipoCambio]: 1 });
      expect(await conf("ventas", muchas(1), { claves: [clave(1)] })).toMatchObject({ status: 200, json: { yaImportadas: 1 } });
    });

    it("Venta con solo fecha y CUIT: se comparan solo esos (coinciden → 200; fecha distinta → 400 sin escribir)", async () => {
      const F = T.ventas.fields;
      const v = fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, [F.fecha]: "2026-10-15", [F.nroDocReceptor]: CUIT_CLIENTE });
      expect(await conf("ventas", muchas(1), { claves: [clave(1)] })).toMatchObject({ status: 200, json: { yaImportadas: 1 } });
      fake.rows(T.ventas.id).find((x) => x.id === v)!.fields[F.fecha] = "2026-10-16";
      const antes = escrituras();
      expect(await conf("ventas", muchas(1), { claves: [clave(1)] })).toEqual({ status: 400, json: { error: distinta(clave(1)) } });
      expect(escrituras()).toBe(antes);
    });
  });

  describe("3 · alias de dólar normalizados (monedaDeVenta)", () => {
    it.each([
      ["DOL", "USD"],
      ["USD", "DOL"],
      ["U$S", "US$"],
      ["US$", "DOL"],
      ["dol", "U$S"],
    ])("guardada «%s», archivo «%s» (TC 1050,25, total 12,34) → 200", async (guardada, enArchivo) => {
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION, [V.moneda]: guardada, [V.tipoCambio]: 1050.25, [V.impTotal]: 12.34 });
      const fila = factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE, moneda: enArchivo, tipoCambio: 1050.25, impTotal: 12.34 });
      expect(await conf("ventas", archivo([fila]), { claves: [clave(1)] })).toMatchObject({ status: 200, json: { yaImportadas: 1 } });
    });

    it("dólar contra pesos de verdad → 400 sin escribir", async () => {
      fake.seed(T.ventas.id, { [V.claveArca]: clave(1), [V.numeroDesde]: 1, ...GUARDADO_POR_IMPORTACION, [V.moneda]: "$" });
      const antes = escrituras();
      const fila = factura({ numeroDesde: 1, nroDocReceptor: CUIT_CLIENTE, moneda: "USD", tipoCambio: 1, impTotal: 1000 });
      expect(await conf("ventas", archivo([fila]), { claves: [clave(1)] })).toEqual({ status: 400, json: { error: distinta(clave(1)) } });
      expect(escrituras()).toBe(antes);
    });
  });
});
