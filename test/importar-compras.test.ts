import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { arcaXlsx, cuitSintetico, factura, type FilaArca } from "./arca-fixture";
import { comprasSinUnAsiento, lineasDe, sembrarContabilidad, vigentesDeCompra } from "./contable-fixture";
import { createFakeAirtable } from "./fake-airtable";

/**
 * CC-F6-05b · Importación de Compras con asiento, de punta a punta (rutas + servicio + Airtable falso
 * ESTRICTO). Espejo de los bloques CC-F6-04b* de test/importar.test.ts. Archivos sintéticos; nada real.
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
const itemRoute = await import("@/app/api/admin/comprobantes/[tabla]/[id]/route");
const { CONTROL_COMPRA_MESSAGES } = await import("@/lib/contabilidad/compras-importacion");
const { COMPRAS_IMPORTACION_MESSAGES } = await import("@/lib/contabilidad/server/compras-importacion");
const { GUARDA_ASIENTO_COMPRAS_05B, listComprobantes } = await import("@/lib/ventas-compras/server/comprobantes");
const { aComprobanteR } = await import("@/lib/reportes/normalizar");

const T = TABLES;
const C = T.compras.fields;
const A = T.asientos;
const L = T.lineasAsiento;
const U = T.usuarios.fields;

const CUIT_PROV = cuitSintetico("30", 33333333);
const CUIT_NUEVO = cuitSintetico("27", 44444444);
const CUIT_NUEVO_2 = cuitSintetico("27", 55555555);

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
  const user = (email: string, rol: string) =>
    fake.seed(T.usuarios.id, { [U.nombre]: email, [U.email]: email, [U.rol]: rol, [U.sigla]: email.slice(0, 2).toUpperCase(), [U.estado]: "Activo", [U.debeCambiarPassword]: false, [U.passwordHash]: hash });
  const un = fake.seed(T.unidadesNegocio.id, { [T.unidadesNegocio.fields.nombre]: "QA UN" });
  const cliente = fake.seed(T.clientes.id, { [T.clientes.fields.nombre]: "QA Cliente", [T.clientes.fields.sigla]: "QC", [T.clientes.fields.estado]: "Activo" });
  ids = {
    admin: user("ana@kairos.test", "Admin"),
    empleado: user("eva@kairos.test", "Empleado"),
    clienteUser: user("cli@kairos.test", "Cliente"),
    factC: fake.seed(T.tiposComprobante.id, { [T.tiposComprobante.fields.codigo]: 11, [T.tiposComprobante.fields.signo]: 1 }),
    un,
    proyecto: fake.seed(T.proyectos.id, { [T.proyectos.fields.codigo]: "QC - Web", [T.proyectos.fields.estado]: "Activo", [T.proyectos.fields.cliente]: [cliente], [T.proyectos.fields.unidadNegocio]: [un] }),
    sk: fake.seed(T.socios.id, { [T.socios.fields.sigla]: "SK", [T.socios.fields.nombre]: "Socio SK" }),
    lr: fake.seed(T.socios.id, { [T.socios.fields.sigla]: "LR", [T.socios.fields.nombre]: "Socio LR" }),
    gastos: fake.seed(T.categorias.id, { [T.categorias.fields.nombre]: "Gastos varios", [T.categorias.fields.tipo]: "Gasto" }),
  };
  ids.proveedor = fake.seed(T.proveedores.id, { [T.proveedores.fields.nombre]: "QA Proveedor", [T.proveedores.fields.cuit]: CUIT_PROV, [T.proveedores.fields.categoriaPorDefecto]: [ids.gastos] });
  // Plan real; «Cuenta de egresos por defecto» = 5.2.1.06 (en la base real hoy está vacía: ver el test de la vista previa).
  cuentas = sembrarContabilidad(fake);
});
afterEach(() => vi.unstubAllEnvs());

async function loginAs(userId: string) {
  cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
}

type Route = { POST: (req: NextRequest, ctx: { params: Promise<{ tabla: string }> }) => Promise<Response> };
type SendOpts = { ediciones?: unknown; claves?: unknown };
async function send(route: Route, file: Buffer, opts: SendOpts = {}) {
  const fd = new FormData();
  fd.append("archivo", new File([new Uint8Array(file)], "arca.xlsx"));
  if (opts.ediciones !== undefined) fd.append("ediciones", JSON.stringify(opts.ediciones));
  if (opts.claves !== undefined) fd.append("claves", JSON.stringify(opts.claves));
  const cookie = cookieJar.get(SESSION_COOKIE);
  const req = new NextRequest("http://localhost/api/admin/importar/compras/x", { method: "POST", body: fd, headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });
  const res = await route.POST(req, { params: Promise.resolve({ tabla: "compras" }) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
type Fila = { fila: number; clave: string | null; estado: string; compraExistente?: Record<string, unknown> };
const prev = (file: Buffer) => send(preview, file);
const conf = (file: Buffer, opts: SendOpts = {}) => send(confirmar, file, opts);

const archivo = (filas: FilaArca[]) => arcaXlsx("compras", filas);
const fila = (n: number, over: FilaArca = {}) => factura({ numeroDesde: n, numeroHasta: n, nroDocEmisor: CUIT_PROV, denominacionEmisor: "QA Proveedor", ...over });
const muchas = (n: number) => archivo(Array.from({ length: n }, (_, i) => fila(i + 1)));
const clave = (n: number, cuit = CUIT_PROV) => `11|2|${n}|${cuit}`;
const escrituras = () => fake.calls.filter((c) => c.method !== "list").length;
const porNumero = (n: number) => fake.rows(T.compras.id).find((c) => c.fields[C.numeroDesde] === n);
/** Lo que una importación con asiento (CC-F6-05b) dejó en una Compra cuyo asiento no se registró. */
const compraSinAsiento = (n: number, over: Record<string, unknown> = {}) =>
  fake.seed(T.compras.id, {
    [C.claveArca]: clave(n),
    [C.numeroDesde]: n,
    [C.fecha]: "2026-10-15",
    [C.nroDocEmisor]: CUIT_PROV,
    [C.moneda]: "$",
    [C.impTotal]: 1000,
    [C.proveedor]: [ids.proveedor],
    [C.categoriaCuenta]: [cuentas["5.2.1.04"]],
    [C.formaDePago]: [cuentas["2.1.1.01"]],
    [C.asignacion]: "Corporativo",
    ...over,
  });
/** Un asiento Vigente «de otro pedido» para una Compra (dos líneas balanceadas). */
function asientoAjeno(compraId: string) {
  const id = fake.seed(A.id, { [A.fields.estado]: "Vigente", [A.fields.origen]: "Compra", [A.fields.compra]: [compraId], [A.fields.fecha]: "2026-10-15" });
  fake.seed(L.id, { [L.fields.asiento]: [id], [L.fields.cuenta]: [cuentas["5.2.1.04"]], [L.fields.debe]: 1000, [L.fields.haber]: 0, [L.fields.orden]: 1 });
  fake.seed(L.id, { [L.fields.asiento]: [id], [L.fields.cuenta]: [cuentas["2.1.1.01"]], [L.fields.debe]: 0, [L.fields.haber]: 1000, [L.fields.orden]: 2, [L.fields.proveedor]: [ids.proveedor] });
  return id;
}
const parametro = (concepto: string) => fake.rows(T.parametros.id).find((p) => p.fields[T.parametros.fields.concepto] === concepto)!;
async function egresosPorDefecto(valor: string | null) {
  await fake.client.update(T.parametros.id, [{ id: parametro("Cuenta de egresos por defecto").id, fields: { [T.parametros.fields.valor]: valor } }]);
}

describe("CC-F6-05b · vista previa de Compras con cuentas", () => {
  beforeEach(() => loginAs(ids.admin));

  it("el contexto trae el Plan de cargarCuentasCompras (con nombre y marca Regularizadora), la egresos por defecto, la Forma de pago 2.1.1.01 y los socios SK/LR", async () => {
    const p = await prev(muchas(1));
    expect(p.status).toBe(200);
    const cc = p.json.contexto.contableCompras;
    expect(cc).toMatchObject({ cuentaPorDefecto: cuentas["5.2.1.06"], avisoPorDefecto: null, formaDePagoPorDefecto: cuentas["2.1.1.01"], sociosAsignacion: { SK: ids.sk, LR: ids.lr } });
    const amort = cc.plan.find((c: { codigo: string }) => c.codigo === "1.2.1.99");
    expect(amort).toMatchObject({ regularizadora: true, nombre: "Amortización acumulada bienes de uso" });
    expect(p.json.contexto.contable).toBeUndefined();
    expect((p.json.filas as Fila[]).map((f) => f.estado)).toEqual(["nueva"]);
  });

  it("Parámetro vacío (como hoy) → sin cuenta por defecto y sin aviso; inválido → sin cuenta por defecto y con aviso", async () => {
    await egresosPorDefecto(null);
    expect((await prev(muchas(1))).json.contexto.contableCompras).toMatchObject({ cuentaPorDefecto: null, avisoPorDefecto: null });
    // Fuera del rubro 5: lo rechaza el lector de Parámetros (su aviso).
    await egresosPorDefecto("1.2.1.99");
    const fuera = (await prev(muchas(1))).json.contexto.contableCompras;
    expect(fuera.cuentaPorDefecto).toBeNull();
    expect(fuera.avisoPorDefecto).toMatch(/1\.2\.1\.99 no es del rubro 5/);
    // Del rubro 5 pero no sirve como Categoría de una compra (marcada regularizadora): el aviso de Compras.
    await egresosPorDefecto("5.2.1.09");
    await fake.client.update(T.planDeCuentas.id, [{ id: cuentas["5.2.1.09"], fields: { [T.planDeCuentas.fields.regularizadora]: true } }]);
    const cc = (await prev(muchas(1))).json.contexto.contableCompras;
    expect(cc.cuentaPorDefecto).toBeNull();
    expect(cc.avisoPorDefecto).toBe(COMPRAS_IMPORTACION_MESSAGES.porDefectoNoSirve("5.2.1.09"));
  });

  it("Empleado y Cliente → 403 en vista previa y confirmar, sin leer Compras", async () => {
    for (const u of [ids.empleado, ids.clienteUser]) {
      await loginAs(u);
      expect((await prev(muchas(1))).status).toBe(403);
      expect((await conf(muchas(1), { claves: [clave(1)] })).status).toBe(403);
    }
    expect(fake.calls.some((c) => c.tableId === T.compras.id)).toBe(false);
  });

  it("una Compra vieja (sin «Categoría cuenta») es «ya importada», nunca «Falta asiento»; una de la importación sin asiento sí, con lo guardado", async () => {
    fake.seed(T.compras.id, { [C.claveArca]: clave(1), [C.numeroDesde]: 1 });
    const c2 = compraSinAsiento(2, { [C.asignacion]: "SK" });
    const filas = (await prev(muchas(2))).json.filas as Fila[];
    expect(filas.map((f) => f.estado)).toEqual(["ya_importada", "falta_asiento"]);
    expect(filas[1].compraExistente).toEqual({
      id: c2,
      cuenta: cuentas["5.2.1.04"],
      cuentaOt: null,
      formaDePago: cuentas["2.1.1.01"],
      proyecto: null,
      unidadNegocio: null,
      proveedor: ids.proveedor,
      asignacion: "SK",
    });
  });

  it("no se pueden leer los asientos de las compras existentes → 503 (nunca se clasifica a ciegas)", async () => {
    compraSinAsiento(1);
    fake.failWhen((call) => call.method === "list" && call.tableId === T.compras.id && (call.options as { fields: string[] }).fields.includes(C.asientos), new Error("caída"));
    const p = await prev(muchas(1));
    expect(p.status).toBe(503);
  });
});

describe("CC-F6-05b · confirmar Compras con asiento", () => {
  beforeEach(() => loginAs(ids.admin));

  it("maxDuration = 300 en la ruta de confirmación", () => {
    expect((confirmar as { maxDuration?: number }).maxDuration).toBe(300);
  });

  it.each<[string, unknown]>([
    ["sin claves", undefined],
    ["vacía", []],
    ["21 claves (más que TANDA_MAX)", Array.from({ length: 21 }, (_, i) => clave(i + 1))],
    ["clave repetida", [clave(1), clave(1)]],
    ["clave desconocida", [clave(999)]],
  ])("tanda inválida (%s) → 400 sin escribir", async (_n, claves) => {
    const r = await conf(muchas(21), { claves });
    expect(r.status).toBe(400);
    expect(escrituras()).toBe(0);
  });

  it("escribe Categoría cuenta, Forma de pago, Cuenta OT (si hay), Asignación e «Imputar a socio»; no la Categoría vieja; un asiento Vigente por Compra", async () => {
    const file = archivo([fila(1), fila(2, { impTotal: 1050, otrosTributos: 50 }), fila(3)]);
    const r = await conf(file, {
      claves: [clave(1), clave(2), clave(3)],
      ediciones: { [clave(2)]: { cuentaOt: cuentas["1.1.3.81"], asignacion: "SK" }, [clave(3)]: { asignacion: "LR", formaDePago: cuentas["2.1.1.03"] } },
    });
    expect(r).toMatchObject({ status: 200, json: { importadas: 3, pendientes: 0 } });
    const c1 = porNumero(1)!;
    expect(c1.fields).toMatchObject({ [C.categoriaCuenta]: [cuentas["5.2.1.06"]], [C.formaDePago]: [cuentas["2.1.1.01"]], [C.asignacion]: "Corporativo", [C.proveedor]: [ids.proveedor] });
    for (const k of [C.categoria, C.socio, C.cuentaOtrosTributos]) expect(c1.fields).not.toHaveProperty(k);
    expect(porNumero(2)!.fields).toMatchObject({ [C.cuentaOtrosTributos]: [cuentas["1.1.3.81"]], [C.asignacion]: "SK", [C.socio]: [ids.sk] });
    expect(porNumero(3)!.fields).toMatchObject({ [C.formaDePago]: [cuentas["2.1.1.03"]], [C.asignacion]: "LR", [C.socio]: [ids.lr] });
    expect(comprasSinUnAsiento(fake)).toEqual([]);
    const [asiento] = vigentesDeCompra(fake, porNumero(2)!.id);
    expect(asiento.fields).toMatchObject({ [A.fields.origen]: "Compra", [A.fields.creadoPor]: "ana@kairos.test" });
    const lineas = lineasDe(fake, asiento.id).map((l) => ({ cuenta: (l.fields[L.fields.cuenta] as string[])[0], debe: l.fields[L.fields.debe], haber: l.fields[L.fields.haber], proveedor: l.fields[L.fields.proveedor] }));
    expect(lineas).toEqual([
      { cuenta: cuentas["5.2.1.06"], debe: 1000, haber: 0, proveedor: undefined },
      { cuenta: cuentas["1.1.3.81"], debe: 50, haber: 0, proveedor: undefined },
      { cuenta: cuentas["2.1.1.01"], debe: 0, haber: 1050, proveedor: [ids.proveedor] },
    ]);
  });

  it("proveedor nuevo: el asiento lleva el ID real del proveedor creado (regla 8), nunca el provisorio", async () => {
    const r = await conf(archivo([fila(1, { nroDocEmisor: CUIT_NUEVO, denominacionEmisor: "QA Nuevo" })]), { claves: [clave(1, CUIT_NUEVO)] });
    expect(r).toMatchObject({ status: 200, json: { importadas: 1, proveedoresCreados: [{ nombre: "QA Nuevo", cuit: CUIT_NUEVO }] } });
    const prov = fake.rows(T.proveedores.id).find((p) => p.fields[T.proveedores.fields.cuit] === CUIT_NUEVO)!;
    const compra = porNumero(1)!;
    const lineas = lineasDe(fake, vigentesDeCompra(fake, compra.id)[0].id);
    expect(lineas.find((l) => (l.fields[L.fields.cuenta] as string[])[0] === cuentas["2.1.1.01"])!.fields[L.fields.proveedor]).toEqual([prov.id]);
    expect(JSON.stringify(fake.rows(L.id))).not.toContain("recPROVEEDORNUEVO");
  });

  it.each<[string, () => Promise<unknown>, FilaArca, Record<string, string>, string]>([
    ["Falta cuenta (Parámetro vacío)", () => egresosPorDefecto(null), {}, {}, CONTROL_COMPRA_MESSAGES.faltaCuenta],
    ["Falta cuenta de Otros Tributos", async () => {}, { impTotal: 1050, otrosTributos: 50 }, {}, CONTROL_COMPRA_MESSAGES.faltaCuentaOt],
    ["requiere Proyecto", async () => {}, {}, { cuenta: "5.1.1.01" }, CONTROL_COMPRA_MESSAGES.requiereProyecto],
    ["forma de pago en pesos en una compra en USD", async () => {}, { moneda: "DOL", tipoCambio: 1000, impTotal: 1 }, { formaDePago: "1.1.1.01" }, CONTROL_COMPRA_MESSAGES.formaDePagoMoneda],
    ["TC con más de 4 decimales", async () => {}, { moneda: "DOL", tipoCambio: "1000,12345", impTotal: 1 }, {}, CONTROL_COMPRA_MESSAGES.tcDecimales],
  ])("fila bloqueada por el Control (%s) → 400 «Revisá la fila 4: …» sin escribir", async (_n, antes, over, ed, motivo) => {
    await antes();
    const resolved = Object.fromEntries(Object.entries(ed).map(([k, v]) => [k, cuentas[v] ?? v]));
    const r = await conf(archivo([fila(1, over)]), { claves: [clave(1)], ediciones: { [clave(1)]: resolved } });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain(motivo);
    expect(fake.calls.some((c) => c.method === "create")).toBe(false);
  });

  it.each<[string, Record<string, string>, RegExp]>([
    ["1.2.1.99 (regularizadora) como Categoría", { cuenta: "1.2.1.99" }, /cuenta de gastos permitida/],
    ["cuenta de ingresos como Categoría", { cuenta: "4.1.1.01" }, /cuenta de gastos permitida/],
    ["Otros Tributos de Ventas", { cuentaOt: "2.1.3.81" }, /Otros Tributos permitida/],
    ["forma de pago no permitida", { formaDePago: "2.1.1.02" }, /forma de pago permitida/],
    ["Asignación inexistente", { asignacion: "XX" }, /Asignación válida/],
  ])("edición inválida (%s) → 400 sin escribir", async (_n, ed, motivo) => {
    const resolved = Object.fromEntries(Object.entries(ed).map(([k, v]) => [k, cuentas[v] ?? v]));
    const r = await conf(archivo([fila(1, { impTotal: 1050, otrosTributos: 50 })]), { claves: [clave(1)], ediciones: { [clave(1)]: resolved } });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(motivo);
    expect(fake.calls.some((c) => c.method === "create")).toBe(false);
  });

  it("la Categoría vieja y el socio que mande el cliente se ignoran (el socio sale de la Asignación)", async () => {
    const r = await conf(muchas(1), { claves: [clave(1)], ediciones: { [clave(1)]: { categoria: ids.gastos, socio: ids.sk } } });
    expect(r.status).toBe(200);
    expect(porNumero(1)!.fields).not.toHaveProperty(C.categoria);
    expect(porNumero(1)!.fields).not.toHaveProperty(C.socio);
  });
});

describe("CC-F6-05b · rollback con el falso estricto", () => {
  beforeEach(() => loginAs(ids.admin));
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
  });

  it("tanda de 20 (con 2 proveedores nuevos) y falla el asiento 11 → 503; se revierten los 10 asientos propios, se borran las 20 Compras y los proveedores nuevos", async () => {
    const filas = Array.from({ length: 20 }, (_, i) =>
      i < 5 ? fila(i + 1, { nroDocEmisor: CUIT_NUEVO, denominacionEmisor: "QA Nuevo" }) : i < 8 ? fila(i + 1, { nroDocEmisor: CUIT_NUEVO_2, denominacionEmisor: "QA Nuevo 2" }) : fila(i + 1),
    );
    const claves = filas.map((f, i) => clave(i + 1, String(f.nroDocEmisor)));
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:10");
    const r = await conf(archivo(filas), { claves });
    expect(r.status).toBe(503);
    expect(r.json.error).toMatch(/^No se pudo registrar el asiento de la fila 14: /);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
    expect(fake.rows(A.id)).toHaveLength(0);
    expect(fake.rows(L.id)).toHaveLength(0);
    expect(fake.rows(T.proveedores.id).map((p) => p.id)).toEqual([ids.proveedor]);
    expect(fake.calls.filter((c) => c.method === "delete" && c.tableId === A.id).length).toBeGreaterThanOrEqual(10);
    // Toda relectura de Compras lleva al menos un campo real (el falso estricto rechaza `fields: []`).
    expect(fake.calls.filter((c) => c.method === "list" && c.tableId === T.compras.id).every((c) => (c.options as { fields: string[] }).fields.length > 0)).toBe(true);
  });

  it("4 Compras, falla el asiento de la 3.ª → 503; nada queda", async () => {
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:2");
    const r = await conf(muchas(4), { claves: [1, 2, 3, 4].map((n) => clave(n)) });
    expect(r.status).toBe(503);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
    expect(fake.rows(A.id)).toHaveLength(0);
  });

  it("asiento ajeno en una Compra NUEVA durante el rollback → esa Compra se conserva y se informa «no revertida»; el ajeno no se toca", async () => {
    let ajeno: string | null = null;
    let compraConAjeno: string | null = null;
    fake.failWhen((call) => {
      // Justo cuando se revierte el asiento propio, «otro pedido» registra uno para la 1.ª Compra nueva.
      if (!ajeno && call.method === "delete" && call.tableId === A.id) {
        compraConAjeno = porNumero(1)!.id;
        ajeno = asientoAjeno(compraConAjeno);
      }
      return false;
    });
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:1");
    const r = await conf(muchas(2), { claves: [clave(1), clave(2)] });
    expect(r.status).toBe(503);
    expect(r.json.error).toContain(`Se deshizo la tanda salvo estas compras, no revertidas (apareció un asiento ajeno; quedan importadas con ese asiento): ${compraConAjeno}.`);
    expect(fake.rows(T.compras.id).map((c) => c.id)).toEqual([compraConAjeno]);
    expect(fake.rows(A.id).map((a) => a.id)).toEqual([ajeno]);
  });

  it("una «Falta asiento» que recibe un asiento ajeno: 409 «ya tenía» no se revierte; la existente nunca se borra", async () => {
    const c2 = compraSinAsiento(2);
    let ajeno: string | null = null;
    fake.failWhen((call) => {
      if (!ajeno && call.method === "create" && call.tableId === T.compras.id) ajeno = asientoAjeno(c2);
      return false;
    });
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:2"); // 1 (nueva), 2 (reparación → ya tenía), 3 (nueva, falla)
    const r = await conf(muchas(3), { claves: [1, 2, 3].map((n) => clave(n)) });
    expect(r.status).toBe(503);
    expect(fake.rows(A.id).map((a) => a.id)).toEqual([ajeno]);
    expect(fake.rows(T.compras.id).map((c) => c.id)).toEqual([c2]);
  });

  it("si un asiento no se puede revertir → 500 «quedó incompleto»; esa Compra NO se borra", async () => {
    fake.failWhen((call) => call.method === "delete" && call.tableId === A.id, new Error("caída"));
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:1");
    const r = await conf(muchas(2), { claves: [clave(1), clave(2)] });
    expect(r.status).toBe(500);
    const quedan = fake.rows(T.compras.id).map((c) => c.id);
    expect(quedan).toEqual([porNumero(1)!.id]);
    expect(r.json.error).toBe(`El cambio quedó incompleto. Avisá a un administrador. Compras cuyo asiento no se pudo sacar (no se borraron): ${quedan[0]}. CUIT de los emisores de la tanda: ${CUIT_PROV}. Claves ARCA de la tanda: ${clave(1)}, ${clave(2)}.`);
  });

  it("createMany ambiguo y la relectura falla 3 veces → 500 con las Claves de la tanda; nunca éxito ni borrado a ciegas; después «Falta asiento»", async () => {
    let caido = false;
    let relecturas = 0;
    fake.failAfter((call) => call.method === "create" && call.tableId === T.compras.id && (caido = true), "todo", new Error("ambiguo"));
    fake.failWhen((call) => {
      if (caido && call.method === "list" && call.tableId === T.compras.id) {
        relecturas++;
        return true;
      }
      return false;
    }, new Error("caída"));
    const claves = [clave(1), clave(2)];
    const r = await conf(muchas(2), { claves });
    expect(r.status).toBe(500);
    expect(r.json.error).toContain(`Claves ARCA de la tanda: ${claves.join(", ")}.`);
    expect(relecturas).toBe(3);
    expect(fake.rows(T.compras.id)).toHaveLength(2);
    caido = false;
    expect(((await prev(muchas(2))).json.filas as Fila[]).map((f) => f.estado)).toEqual(["falta_asiento", "falta_asiento"]);
  }, 20_000);
});

describe("CC-F6-05b · «Falta asiento» y reintento idempotente", () => {
  beforeEach(() => loginAs(ids.admin));

  it("reparar: se registra el asiento con lo guardado (cuenta 5.2.1.04, no la por defecto); la Compra no se toca", async () => {
    const c1 = compraSinAsiento(1);
    const r = await conf(muchas(1), { claves: [clave(1)] });
    expect(r).toMatchObject({ status: 200, json: { importadas: 0, reparadas: 1, pendientes: 0 } });
    expect(fake.calls.some((c) => (c.method === "update" || c.method === "create") && c.tableId === T.compras.id)).toBe(false);
    const [asiento] = vigentesDeCompra(fake, c1);
    expect(lineasDe(fake, asiento.id).map((l) => (l.fields[L.fields.cuenta] as string[])[0])).toEqual([cuentas["5.2.1.04"], cuentas["2.1.1.01"]]);
  });

  it("pedir otra cuenta o forma de pago para una «Falta asiento» → 400 sin escribir", async () => {
    compraSinAsiento(1);
    for (const ed of [{ cuenta: cuentas["5.2.1.06"] }, { formaDePago: cuentas["2.1.1.03"] }]) {
      const r = await conf(muchas(1), { claves: [clave(1)], ediciones: { [clave(1)]: ed } });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/es una compra ya creada/);
    }
    expect(escrituras()).toBe(0);
  });

  it("cuenta guardada inactiva → bloqueada; reactivada → se repara", async () => {
    compraSinAsiento(1);
    await fake.client.update(T.planDeCuentas.id, [{ id: cuentas["5.2.1.04"], fields: { [T.planDeCuentas.fields.estado]: "Inactiva" } }]);
    const r = await conf(muchas(1), { claves: [clave(1)] });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/La cuenta guardada en la compra ya no es válida/);
    await fake.client.update(T.planDeCuentas.id, [{ id: cuentas["5.2.1.04"], fields: { [T.planDeCuentas.fields.estado]: "Activa" } }]);
    expect((await conf(muchas(1), { claves: [clave(1)] })).json).toMatchObject({ reparadas: 1 });
  });

  // CC-F6-05b-FIX1: en el mismo proceso el candado por CUIT serializa las dos tandas (la barrera ya no puede
  // juntarlas); la 2.ª lee el contexto después y ve la Compra reparada como «ya importada».
  it("dos reparaciones de la misma Compra a la vez (mismo proceso) → el candado por CUIT las serializa: exactamente un Vigente; la 2.ª la cuenta «ya importada»", async () => {
    const c1 = compraSinAsiento(1);
    const [a, b] = await Promise.all([conf(muchas(3), { claves: [clave(1), clave(2)] }), conf(muchas(3), { claves: [clave(1), clave(3)] })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    // Cualquiera de las dos puede tomar el candado primero.
    const [primera, segunda] = a.json.reparadas === 1 ? [a, b] : [b, a];
    expect(primera.json).toMatchObject({ reparadas: 1, importadas: 1, yaTeniaAsiento: 0 });
    expect(segunda.json).toMatchObject({ reparadas: 0, importadas: 1, yaImportadas: 1, yaTeniaAsiento: 0 });
    expect(vigentesDeCompra(fake, c1)).toHaveLength(1);
    expect(fake.calls.some((c) => c.method === "delete" && c.tableId === A.id)).toBe(false);
    expect(comprasSinUnAsiento(fake)).toEqual([]);
  });

  it("otra instancia repara la misma Compra mientras tanto (409 yaTieneAsiento) → cuenta «ya tenía asiento» y no falla la tanda", async () => {
    const c1 = compraSinAsiento(1);
    let otro = "";
    fake.alterarAlCrear(T.compras.id, (fields) => {
      otro ||= asientoAjeno(c1);
      return fields;
    });
    const a = await conf(muchas(2), { claves: [clave(1), clave(2)] });
    expect(a).toMatchObject({ status: 200, json: { reparadas: 0, yaTeniaAsiento: 1, importadas: 1 } });
    expect(vigentesDeCompra(fake, c1).map((x) => x.id)).toEqual([otro]);
    expect(comprasSinUnAsiento(fake)).toEqual([]);
  });

  it("reintento: la misma tanda → 200 con yaImportadas, sin escribir; con un Total distinto → 400 sin escribir", async () => {
    const claves = [clave(1), clave(2)];
    expect((await conf(muchas(3), { claves })).json).toMatchObject({ importadas: 2, pendientes: 1 });
    const antes = escrituras();
    expect(await conf(muchas(3), { claves })).toMatchObject({ status: 200, json: { importadas: 0, reparadas: 0, yaImportadas: 2, pendientes: 1 } });
    const otroTotal = archivo([fila(1, { impTotal: 999 }), fila(2), fila(3)]);
    const r = await conf(otroTotal, { claves });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe(`La clave ${clave(1)} ya está importada con datos distintos a los del archivo. No se modificó nada.`);
    const mezcla = await conf(muchas(3), { claves: [clave(1), clave(999)] });
    expect(mezcla.status).toBe(400);
    expect(escrituras()).toBe(antes);
  });

  it("reintento contra una Compra vieja con solo la Clave → 200 (lo vacío es desconocido, no se compara)", async () => {
    fake.seed(T.compras.id, { [C.claveArca]: clave(1), [C.numeroDesde]: 1 });
    const antes = escrituras();
    expect(await conf(muchas(1), { claves: [clave(1)] })).toMatchObject({ status: 200, json: { importadas: 0, yaImportadas: 1 } });
    expect(escrituras()).toBe(antes);
  });

  it("alias de dólar: guardada «USD», el archivo dice «DOL» (y viceversa) → coincide; CUIT del emisor distinto → 400", async () => {
    const usd = { [C.fecha]: "2026-10-15", [C.nroDocEmisor]: CUIT_PROV, [C.tipoCambio]: 1000, [C.impTotal]: 10 };
    fake.seed(T.compras.id, { [C.claveArca]: clave(1), [C.numeroDesde]: 1, [C.moneda]: "USD", ...usd });
    fake.seed(T.compras.id, { [C.claveArca]: clave(2), [C.numeroDesde]: 2, [C.moneda]: "DOL", ...usd });
    fake.seed(T.compras.id, { [C.claveArca]: clave(3), [C.numeroDesde]: 3, [C.moneda]: "USD", ...usd, [C.nroDocEmisor]: CUIT_NUEVO });
    const f = archivo([fila(1, { moneda: "DOL", tipoCambio: 1000, impTotal: 10 }), fila(2, { moneda: "USD", tipoCambio: 1000, impTotal: 10 }), fila(3, { moneda: "DOL", tipoCambio: 1000, impTotal: 10 })]);
    expect(await conf(f, { claves: [clave(1), clave(2)] })).toMatchObject({ status: 200, json: { yaImportadas: 2 } });
    expect((await conf(f, { claves: [clave(3)] })).status).toBe(400);
  });
});

describe("CC-F6-05b · «Imputar a socio» para los reportes viejos", () => {
  beforeEach(() => loginAs(ids.admin));

  it("Asignación LR → el listado y el reporte de socios leen el socio LR (impacto 0, cuenta socio = neto); Corporativo → sin socio, impacto −neto; la Categoría vieja sale del proveedor", async () => {
    const r = await conf(muchas(2), { claves: [clave(1), clave(2)], ediciones: { [clave(2)]: { asignacion: "LR" } } });
    expect(r.status).toBe(200);
    const l = await listComprobantes("compras", { desde: "2026-01-01", hasta: "2026-12-31" }, new Date("2026-12-02T12:00:00Z"));
    if (!l.ok) throw new Error(l.error);
    const deNumero = (n: number) => l.data.filas.find((f) => f.id === porNumero(n)!.id)!;
    const corp = aComprobanteR("compras", deNumero(1));
    const lr = aComprobanteR("compras", deNumero(2));
    expect(lr).toMatchObject({ socio: ids.lr, impacto: 0, cuentaSocio: 100000, categoria: ids.gastos });
    expect(corp).toMatchObject({ socio: null, impacto: -100000, categoria: ids.gastos });
  });
});

describe("CC-F6-05b · guardas temporales (GUARDA_ASIENTO_COMPRAS_05B, se sacan en CC-F6-05c)", () => {
  beforeEach(() => loginAs(ids.admin));
  const req = (method: string, id: string, body?: unknown) => {
    const cookie = cookieJar.get(SESSION_COOKIE)!;
    return new NextRequest(`http://localhost/x/${id}`, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${cookie}` },
    });
  };
  const ctx = (id: string) => ({ params: Promise.resolve({ tabla: "compras", id }) });
  const out = async (res: Response) => ({ status: res.status, json: await res.json() });
  const patch = (id: string, body: unknown) => itemRoute.PATCH(req("PATCH", id, body), ctx(id)).then(out);
  const del = (id: string) => itemRoute.DELETE(req("DELETE", id), ctx(id)).then(out);
  async function importada() {
    await conf(muchas(1), { claves: [clave(1)] });
    return porNumero(1)!.id;
  }

  it("la guarda nombra exactamente las claves del asiento", () => {
    expect(GUARDA_ASIENTO_COMPRAS_05B).toEqual({ clavesDelAsiento: ["cuenta", "cuentaOt", "formaDePago", "proveedor"], vinculosDelAsiento: ["proyecto", "unidadNegocio"] });
  });

  it.each<[string, (id: string) => Record<string, unknown>]>([
    ["Categoría cuenta", () => ({ cuenta: cuentas["5.2.1.07"] })],
    ["Cuenta OT", () => ({ cuentaOt: cuentas["1.1.3.81"] })],
    ["Forma de pago", () => ({ formaDePago: cuentas["2.1.1.03"] })],
    ["Proveedor", () => ({ proveedor: ids.proveedor })],
    ["Proyecto", () => ({ proyecto: ids.proyecto })],
    ["UN", () => ({ unidadNegocio: ids.un })],
  ])("PATCH de %s con asiento Vigente → 409 sin escribir", async (_n, body) => {
    const id = await importada();
    const antes = escrituras();
    const r = await patch(id, body(id));
    expect(r).toEqual({ status: 409, json: { error: COMPRAS_IMPORTACION_MESSAGES.edicionConAsiento } });
    expect(escrituras()).toBe(antes);
  });

  it("Asignación, Mes devengado y Observaciones siguen editables con asiento; la Asignación mantiene «Imputar a socio» coherente", async () => {
    const id = await importada();
    const asientosAntes = fake.rows(A.id).map((a) => a.id);
    expect((await patch(id, { asignacion: "SK", mesDevengado: "2026-09", observaciones: "QA" })).status).toBe(200);
    expect(fake.rows(T.compras.id).find((c) => c.id === id)!.fields).toMatchObject({ [C.asignacion]: "SK", [C.socio]: [ids.sk], [C.mesDevengado]: "2026-09-01", [C.observaciones]: "QA" });
    expect((await patch(id, { asignacion: "Corporativo" })).status).toBe(200);
    const f = fake.rows(T.compras.id).find((c) => c.id === id)!.fields;
    expect(f[C.asignacion]).toBe("Corporativo");
    expect(f[C.socio] ?? []).toEqual([]);
    expect(fake.rows(A.id).map((a) => a.id)).toEqual(asientosAntes); // el asiento no cambia
    expect((await patch(id, { asignacion: "LR", socio: ids.sk })).status).toBe(400);
  });

  it("el mismo Proyecto que ya tiene no es un cambio → 200", async () => {
    const id = await importada();
    expect((await patch(id, { proyecto: "" })).status).toBe(200);
  });

  it("DELETE con asiento Vigente → 409; sin asiento → 200; sin poder leer → 503", async () => {
    const id = await importada();
    expect(await del(id)).toEqual({ status: 409, json: { error: COMPRAS_IMPORTACION_MESSAGES.borradoConAsiento } });
    expect(fake.rows(T.compras.id).map((c) => c.id)).toContain(id);
    const vieja = fake.seed(T.compras.id, { [C.claveArca]: clave(50), [C.numeroDesde]: 50 });
    expect((await del(vieja)).status).toBe(200);
    const otra = fake.seed(T.compras.id, { [C.claveArca]: clave(51), [C.numeroDesde]: 51 });
    fake.failWhen((call) => call.method === "list" && call.tableId === T.compras.id && ((call.options as { fields?: string[] } | undefined)?.fields ?? []).includes(C.asientos), new Error("caída"));
    expect((await del(otra)).status).toBe(503);
    expect(fake.rows(T.compras.id).map((c) => c.id)).toContain(otra);
  });

  it("sin asiento (Compra vieja) la edición de Proyecto sigue permitida", async () => {
    const vieja = fake.seed(T.compras.id, { [C.claveArca]: clave(60), [C.numeroDesde]: 60, [C.fecha]: "2026-10-15" });
    expect((await patch(vieja, { proyecto: ids.proyecto })).status).toBe(200);
  });
});

// ── CC-F6-05b-FIX1 · compensación de proveedores (B-01, B-02, L-01) ───────────────────────────────

describe("CC-F6-05b-FIX1 · proveedores nuevos en el rollback", () => {
  const PR = T.proveedores.fields;
  const nueva = (n: number) => fila(n, { nroDocEmisor: CUIT_NUEVO, denominacionEmisor: "QA Nuevo" });
  const claveN = (n: number) => clave(n, CUIT_NUEVO);
  const provNuevos = () => fake.rows(T.proveedores.id).filter((p) => p.fields[PR.cuit] === CUIT_NUEVO);
  const callsDe = (method: string, tableId: string) => fake.calls.filter((c) => c.method === method && c.tableId === tableId);
  /** Hook: corre `fn` UNA vez cuando se borra la 1.ª Compra del rollback (la ventana entre instancias). */
  const alBorrarCompras = (fn: () => void) => {
    let hecho = false;
    fake.failWhen((call) => {
      if (!hecho && call.method === "delete" && call.tableId === T.compras.id) {
        hecho = true;
        fn();
      }
      return false;
    });
  };
  beforeEach(async () => {
    await loginAs(ids.admin);
    // Como Airtable: Compras.Proveedor ↔ Proveedores.Compras (el inverso que relee la regla de B-01).
    fake.linkInverse(T.compras.id, C.proveedor, T.proveedores.id, PR.compras);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
  });

  it("(1) otra instancia vincula una Compra al proveedor nuevo mientras A revierte → el proveedor se conserva y el link de B queda intacto", async () => {
    let compraB = "";
    alBorrarCompras(() => {
      const prov = provNuevos()[0].id;
      compraB = fake.seed(T.compras.id, { [C.claveArca]: claveN(50), [C.numeroDesde]: 50, [C.nroDocEmisor]: CUIT_NUEVO, [C.proveedor]: [prov] });
    });
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:1");
    const r = await conf(archivo([nueva(1), nueva(2)]), { claves: [claveN(1), claveN(2)] });
    expect(r.status).toBe(503);
    expect(r.json.error).toMatch(/^No se pudo registrar el asiento de la fila .*podés reintentar\.$/);
    const [prov] = provNuevos();
    expect(prov).toBeDefined();
    expect(fake.rows(T.compras.id).map((c) => [c.id, c.fields[C.proveedor]])).toEqual([[compraB, [prov.id]]]);
    expect(prov.fields[PR.compras]).toEqual([compraB]);
    expect(callsDe("delete", T.proveedores.id)).toHaveLength(0);
    expect(fake.rows(A.id)).toHaveLength(0);
  });

  it("(2) sin otra instancia: el proveedor nuevo se borra, verificado releyéndolo por ID; nada queda", async () => {
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:1");
    const r = await conf(archivo([nueva(1), nueva(2)]), { claves: [claveN(1), claveN(2)] });
    expect(r.status).toBe(503);
    expect(provNuevos()).toHaveLength(0);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
    expect(fake.rows(A.id)).toHaveLength(0);
    expect(fake.rows(L.id)).toHaveLength(0);
    // Antes del DELETE se relee con TODOS los links; después, se verifica por ID con un campo real.
    const iDelete = fake.calls.findIndex((c) => c.method === "delete" && c.tableId === T.proveedores.id);
    const lecturas = fake.calls.map((c, i) => ({ c, i })).filter(({ c }) => c.method === "list" && c.tableId === T.proveedores.id && String((c.options as { filterByFormula?: string }).filterByFormula ?? "").startsWith("RECORD_ID()"));
    const { CAMPOS_VINCULOS_PROVEEDOR } = await import("@/lib/contabilidad/server/compras-importacion");
    expect(lecturas.some(({ c, i }) => i < iDelete && CAMPOS_VINCULOS_PROVEEDOR.every((f) => (c.options as { fields: string[] }).fields.includes(f)))).toBe(true);
    expect(lecturas.some(({ i }) => i > iDelete)).toBe(true);
  });

  it("los links que se releen son TODOS los de Proveedores en el esquema (Compras, Tesorería, Líneas de asiento, Categoría por defecto)", async () => {
    const { CAMPOS_VINCULOS_PROVEEDOR } = await import("@/lib/contabilidad/server/compras-importacion");
    expect([...CAMPOS_VINCULOS_PROVEEDOR].sort()).toEqual([PR.compras, PR.tesoreria, PR.lineasDeAsiento, PR.categoriaPorDefecto].sort());
  });

  it("(3) alta de proveedores ambigua (aplicada y falla la respuesta) → ningún proveedor se borra; 500 con los CUITs; el reintento lo reutiliza sin duplicar", async () => {
    const { IMPORT_MESSAGES } = await import("@/lib/ventas-compras/server/service");
    fake.failAfter((call) => call.method === "create" && call.tableId === T.proveedores.id, "todo", new Error("respuesta perdida"));
    const file = archivo([nueva(1)]);
    const r = await conf(file, { claves: [claveN(1)] });
    expect(r).toEqual({ status: 500, json: { error: IMPORT_MESSAGES.proveedoresAmbiguos([CUIT_NUEVO], [claveN(1)]) } });
    expect(r.json.error).toContain(CUIT_NUEVO);
    expect(callsDe("delete", T.proveedores.id)).toHaveLength(0);
    expect(provNuevos()).toHaveLength(1);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
    const quedo = provNuevos()[0].id;
    const r2 = await conf(file, { claves: [claveN(1)] });
    expect(r2).toMatchObject({ status: 200, json: { importadas: 1, proveedoresCreados: [] } });
    expect(provNuevos().map((p) => p.id)).toEqual([quedo]);
    expect(fake.rows(T.compras.id).map((c) => c.fields[C.proveedor])).toEqual([[quedo]]);
    expect(comprasSinUnAsiento(fake)).toEqual([]);
  });

  it("(3b) alta de proveedores que falla ANTES de aplicarse → se relee por CUIT, no quedó ninguno → 503 normal", async () => {
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:proveedores:0");
    const r = await conf(archivo([nueva(1)]), { claves: [claveN(1)] });
    expect(r).toEqual({ status: 503, json: { error: "No pudimos completar el cambio. No se modificó nada; probá de nuevo." } });
    expect(provNuevos()).toHaveLength(0);
    expect(callsDe("delete", T.proveedores.id)).toHaveLength(0);
  });

  it("(4) alta de Compras ambigua con proveedor nuevo → las Compras se resuelven por Clave y se borran; el proveedor, sin links, se borra al final", async () => {
    fake.failAfter((call) => call.method === "create" && call.tableId === T.compras.id, "todo", new Error("respuesta perdida"));
    const r = await conf(archivo([nueva(1), nueva(2)]), { claves: [claveN(1), claveN(2)] });
    expect(r).toEqual({ status: 503, json: { error: "No pudimos completar el cambio. No se modificó nada; probá de nuevo." } });
    expect(fake.rows(T.compras.id)).toHaveLength(0);
    expect(provNuevos()).toHaveLength(0);
    // Las Compras se borraron ANTES de decidir el proveedor.
    const ultimaCompra = fake.calls.map((c) => c.method === "delete" && c.tableId === T.compras.id).lastIndexOf(true);
    const delProv = fake.calls.findIndex((c) => c.method === "delete" && c.tableId === T.proveedores.id);
    expect(ultimaCompra).toBeGreaterThanOrEqual(0);
    expect(delProv).toBeGreaterThan(ultimaCompra);
  });

  it("(4b) alta de Compras ambigua y una Compra ajena vinculada al proveedor nuevo → el proveedor se conserva y el link sigue válido", async () => {
    fake.failAfter((call) => call.method === "create" && call.tableId === T.compras.id, "todo", new Error("respuesta perdida"));
    let ajena = "";
    alBorrarCompras(() => {
      ajena = fake.seed(T.compras.id, { [C.claveArca]: claveN(70), [C.numeroDesde]: 70, [C.nroDocEmisor]: CUIT_NUEVO, [C.proveedor]: [provNuevos()[0].id] });
    });
    const r = await conf(archivo([nueva(1)]), { claves: [claveN(1)] });
    expect(r.status).toBe(503);
    const [prov] = provNuevos();
    expect(fake.rows(T.compras.id).map((c) => [c.id, c.fields[C.proveedor]])).toEqual([[ajena, [prov.id]]]);
    expect(callsDe("delete", T.proveedores.id)).toHaveLength(0);
  });

  it("(5) alta de Compras ambigua que no se puede resolver (relecturas caídas) → se conservan TODOS los proveedores; 500 con Claves y CUITs", async () => {
    const { IMPORT_MESSAGES } = await import("@/lib/ventas-compras/server/service");
    let armado = false;
    fake.alterarAlCrear(T.compras.id, (fields) => {
      armado = true;
      return fields;
    });
    fake.failAfter((call) => call.method === "create" && call.tableId === T.compras.id, "todo", new Error("respuesta perdida"));
    fake.failWhen((call) => armado && call.method === "list" && call.tableId === T.compras.id, new Error("caída"));
    const claves = [claveN(1), clave(2)];
    const r = await conf(archivo([nueva(1), fila(2)]), { claves });
    expect(r).toEqual({ status: 500, json: { error: IMPORT_MESSAGES.loteSinVerificarCompras(claves, [CUIT_NUEVO]) } });
    expect(r.json.error).toContain(claveN(1));
    expect(r.json.error).toContain(CUIT_NUEVO);
    expect(provNuevos()).toHaveLength(1);
    expect(callsDe("delete", T.proveedores.id)).toHaveLength(0);
  }, 10_000);

  it("(6) una Línea de asiento ajena apunta al proveedor nuevo durante el rollback → el proveedor se conserva", async () => {
    let linea = "";
    alBorrarCompras(() => {
      linea = fake.seed(L.id, { [L.fields.cuenta]: [cuentas["2.1.1.01"]], [L.fields.debe]: 0, [L.fields.haber]: 100, [L.fields.orden]: 1, [L.fields.proveedor]: [provNuevos()[0].id] });
    });
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:0");
    const r = await conf(archivo([nueva(1)]), { claves: [claveN(1)] });
    expect(r.status).toBe(503);
    const [prov] = provNuevos();
    expect(prov.fields[PR.lineasDeAsiento]).toEqual([linea]);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
    expect(callsDe("delete", T.proveedores.id)).toHaveLength(0);
  });

  it("(7) candado por CUIT: dos tandas con CUITs distintos corren en paralelo (barrera en el alta de Compras); las del mismo CUIT, una después de la otra", async () => {
    fake.barrier("create", T.compras.id, 2); // si se serializaran, ninguna pasaría la barrera
    const [a, b] = await Promise.all([conf(archivo([fila(1)]), { claves: [clave(1)] }), conf(archivo([nueva(2)]), { claves: [claveN(2)] })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const { cuitsOcupados } = await import("@/lib/ventas-compras/server/candado-cuit");
    expect(cuitsOcupados()).toBe(0);
    // Mismo CUIT: la 2.ª escribe recién cuando la 1.ª terminó (sus escrituras no se intercalan).
    const antes = fake.calls.length;
    const [c, d] = await Promise.all([conf(archivo([fila(3)]), { claves: [clave(3)] }), conf(archivo([fila(4)]), { claves: [clave(4)] })]);
    expect([c.status, d.status]).toEqual([200, 200]);
    const compras = fake.calls.slice(antes).map((x, i) => ({ x, i })).filter(({ x }) => x.method === "create" && x.tableId === T.compras.id).map(({ i }) => i);
    const asientos = fake.calls.slice(antes).map((x, i) => ({ x, i })).filter(({ x }) => x.method === "create" && x.tableId === A.id).map(({ i }) => i);
    expect(compras).toHaveLength(2);
    expect(asientos[0]).toBeLessThan(compras[1]); // el asiento de la 1.ª antes de la Compra de la 2.ª
    expect(cuitsOcupados()).toBe(0);
  });

  it("(8a) L-01: las líneas del asiento de un proveedor nuevo llevan su ID real", async () => {
    const r = await conf(archivo([nueva(1)]), { claves: [claveN(1)] });
    expect(r.status).toBe(200);
    const [prov] = provNuevos();
    const conProveedor = fake.rows(L.id).filter((l) => l.fields[L.fields.cuenta]?.toString() === cuentas["2.1.1.01"]);
    expect(conProveedor.map((l) => l.fields[L.fields.proveedor])).toEqual([[prov.id]]);
    expect(prov.fields[PR.lineasDeAsiento]).toEqual([conProveedor[0].id]);
  });

  it("(8b) L-01: si el ID real ya no es válido al registrar el asiento → el asiento falla y la tanda se revierte", async () => {
    // Al registrar el asiento el proveedor ya no existe (ID inválido): Airtable descarta el link y el motor lo detecta.
    fake.alterarAlCrear(A.id, (fields) => {
      const lista = fake.rows(T.proveedores.id);
      const i = lista.findIndex((p) => p.fields[PR.cuit] === CUIT_NUEVO);
      if (i >= 0) lista.splice(i, 1);
      return fields;
    });
    const r = await conf(archivo([nueva(1)]), { claves: [claveN(1)] });
    expect(r.status).toBe(503);
    expect(r.json.error).toMatch(/^No se pudo registrar el asiento de la fila /);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
    expect(fake.rows(A.id)).toHaveLength(0);
    expect(fake.rows(L.id)).toHaveLength(0);
  });

  it("(8c) L-01: sin ID real (el marcador reemplazado por null) → guardarAsiento lo rechaza por la regla 8", async () => {
    const { conProveedorReal } = await import("@/lib/ventas-compras/server/service");
    const { PROVEEDOR_A_CREAR } = await import("@/lib/contabilidad/compras-importacion");
    const { guardarAsiento } = await import("@/lib/contabilidad/server/asientos");
    const compra = fake.seed(T.compras.id, { [C.claveArca]: claveN(80), [C.numeroDesde]: 80 });
    const linea = (orden: number, cuenta: string, debe: number, haber: number, proveedor: string | null) => ({
      cuenta, debe, haber, monedaOriginal: "ARS" as const, importeOriginal: debe || haber, tc: 1, unidadNegocio: null, proyecto: null, cliente: null, proveedor, orden,
    });
    const armado = { fecha: "2026-10-15", concepto: "QA", origen: { origen: "Compra" as const }, lineas: [linea(1, cuentas["5.2.1.04"], 1000, 0, null), linea(2, cuentas["2.1.1.01"], 0, 1000, PROVEEDOR_A_CREAR)] };
    const real = conProveedorReal(armado, "recPROVREAL0000001");
    expect(real.lineas.map((l) => l.proveedor)).toEqual([null, "recPROVREAL0000001"]);
    const sinId = conProveedorReal(armado, null);
    expect(sinId.lineas[1].proveedor).toBeNull();
    const g = await guardarAsiento({ ...sinId, vinculos: { venta: [], compra: [compra], tesoreria: [] } }, { email: "ana@kairos.test" });
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.error).toMatch(/las líneas de Proveedores exigen Proveedor/);
    expect(fake.rows(A.id)).toHaveLength(0);
  });
});

// ── CC-F6-05b-FIX2 · espera acotada y CUITs en los 500 de compensación ─────────────────────────────

describe("CC-F6-05b-FIX2 · la espera por el candado de CUIT vence con 503", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    return loginAs(ids.admin);
  });
  afterEach(() => void vi.useRealTimers());
  const tick = () => new Promise<void>((r) => setImmediate(r));
  /** Espera (con ticks reales) a que haya `n` pedidos en la cola del candado (cada uno arma su plazo). */
  const enCola = async (n: number) => {
    for (let i = 0; i < 1000 && vi.getTimerCount() < n; i++) await tick();
    expect(vi.getTimerCount()).toBe(n);
  };
  const escribe = () => fake.calls.filter((c) => ["create", "update", "delete"].includes(c.method));

  it("503 con el mensaje, sin leer el contexto ni escribir; el siguiente corre cuando se libera; no queda nada en el mapa", async () => {
    const { CANDADO_CUIT_MESSAGES, cuitsOcupados, enExclusivaDeCuits } = await import("@/lib/ventas-compras/server/candado-cuit");
    let soltar!: () => void;
    const tenedor = enExclusivaDeCuits([CUIT_PROV], () => new Promise<string>((r) => (soltar = () => r("ok"))));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const primero = conf(archivo([fila(1)]), { claves: [clave(1)] });
    await enCola(1);
    await vi.advanceTimersByTimeAsync(60_000);
    const segundo = conf(archivo([fila(2)]), { claves: [clave(2)] });
    await enCola(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await primero).toEqual({ status: 503, json: { error: CANDADO_CUIT_MESSAGES.ocupado } });
    expect(CANDADO_CUIT_MESSAGES.ocupado).toBe("Hay otra importación de los mismos proveedores en curso. No se escribió nada; reintentá en unos minutos.");
    expect(escribe()).toEqual([]);
    const contexto: string[] = [T.compras.id, T.proveedores.id, A.id, L.id, T.cuentas.id];
    expect(fake.calls.filter((c) => contexto.includes(c.tableId))).toEqual([]);
    soltar();
    await expect(tenedor).resolves.toBe("ok");
    vi.useRealTimers();
    expect(await segundo).toMatchObject({ status: 200, json: { importadas: 1 } });
    expect(porNumero(1)).toBeUndefined();
    expect(comprasSinUnAsiento(fake)).toEqual([]);
    expect(cuitsOcupados()).toBe(0);
  });
});

describe("CC-F6-05b-FIX2 · todo 500 de compensación de Compras lleva CUITs (y Claves)", () => {
  const PR = T.proveedores.fields;
  const claveN = clave(1, CUIT_NUEVO);
  const unaNueva = () => archivo([fila(1, { nroDocEmisor: CUIT_NUEVO, denominacionEmisor: "QA Nuevo" })]);
  const provNuevo = () => fake.rows(T.proveedores.id).find((p) => p.fields[PR.cuit] === CUIT_NUEVO)!;
  const importarNueva = () => conf(unaNueva(), { claves: [claveN] });
  const caida = new Error("caída");
  const noBorra = (tableId: string) => fake.failWhen((c) => c.method === "delete" && c.tableId === tableId, caida);
  const conDatos = (error: string, cuit = CUIT_NUEVO, k = claveN) => {
    expect(error).toContain(cuit);
    expect(error).toContain(`Claves ARCA de la tanda: ${k}.`);
  };
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
    return loginAs(ids.admin);
  });

  it("alta de proveedores que no se puede verificar", async () => {
    let caido = false;
    fake.failAfter((c) => c.method === "create" && c.tableId === T.proveedores.id && (caido = true), "todo", new Error("respuesta perdida"));
    fake.failWhen((c) => caido && c.method === "list" && c.tableId === T.proveedores.id, caida);
    const r = await importarNueva();
    expect(r.status).toBe(500);
    expect(r.json.error).toContain("no pudimos verificar si se crearon los proveedores");
    conDatos(r.json.error);
  }, 10_000);

  it("Compras ambiguas borradas pero el proveedor no se puede borrar: nombra «ID (CUIT n)» y las Claves", async () => {
    fake.failAfter((c) => c.method === "create" && c.tableId === T.compras.id, "todo", new Error("respuesta perdida"));
    noBorra(T.proveedores.id);
    const r = await importarNueva();
    expect(r.status).toBe(500);
    expect(fake.rows(T.compras.id)).toHaveLength(0);
    expect(r.json.error).toContain(`Proveedores nuevos que no se pudieron borrar: ${provNuevo().id} (CUIT ${CUIT_NUEVO}).`);
    conDatos(r.json.error);
  });

  it("Compras ambiguas que no se pueden borrar", async () => {
    fake.failAfter((c) => c.method === "create" && c.tableId === T.compras.id, "todo", new Error("respuesta perdida"));
    noBorra(T.compras.id);
    const r = await importarNueva();
    expect(r.status).toBe(500);
    expect(r.json.error).toContain("Compras que se guardaron y no se pudieron borrar");
    conDatos(r.json.error);
  });

  it("Compras ambiguas que no se pueden borrar sin proveedores nuevos: igual lleva el CUIT del emisor", async () => {
    fake.failAfter((c) => c.method === "create" && c.tableId === T.compras.id, "todo", new Error("respuesta perdida"));
    noBorra(T.compras.id);
    const r = await conf(muchas(1), { claves: [clave(1)] });
    expect(r.status).toBe(500);
    expect(r.json.error).toContain(`CUIT de los emisores de la tanda: ${CUIT_PROV}.`);
    conDatos(r.json.error, CUIT_PROV, clave(1));
  });

  it("carrera de proveedor sin poder deshacer", async () => {
    let hecho = false;
    fake.alterarAlCrear(T.proveedores.id, (fields) => {
      if (!hecho) {
        hecho = true;
        fake.setCreatedTime(T.proveedores.id, fake.seed(T.proveedores.id, { [PR.nombre]: "Ajeno", [PR.cuit]: CUIT_NUEVO }), "2020-01-01T00:00:00.000Z");
      }
      return fields;
    });
    noBorra(T.compras.id);
    const r = await importarNueva();
    expect(r.status).toBe(500);
    expect(r.json.error).toMatch(/^El cambio quedó incompleto\. Avisá a un administrador\./);
    conDatos(r.json.error);
  });

  it("verificación posterior fallida sin poder deshacer", async () => {
    let creado = false;
    fake.failWhen((c) => {
      if (c.method === "create" && c.tableId === T.compras.id) creado = true;
      return creado && c.method === "list" && c.tableId === T.proveedores.id;
    }, caida);
    noBorra(T.compras.id);
    const r = await importarNueva();
    expect(r.status).toBe(500);
    expect(r.json.error).toMatch(/^El cambio quedó incompleto\. Avisá a un administrador\./);
    conDatos(r.json.error);
  });

  it("falla un asiento y el proveedor nuevo no se puede borrar", async () => {
    noBorra(T.proveedores.id);
    vi.stubEnv("KAIROS_FAULT_INJECTION", "import:compras:asiento:0");
    const r = await importarNueva();
    expect(r.status).toBe(500);
    expect(r.json.error).toContain(`${provNuevo().id} (CUIT ${CUIT_NUEVO})`);
    conDatos(r.json.error);
  });
});
