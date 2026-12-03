import { readFileSync } from "node:fs";
import { join } from "node:path";

import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { RawValues } from "@/lib/abm/fields";
import { validateMaestro, MAESTRO_SPECS, maestroInputKeys } from "@/lib/abm/maestros";
import { TABLES } from "@/lib/airtable/schema";
import { CODIGOS_SISTEMA, CUENTAS_SISTEMA, cuentasSistemaFaltantes, esCuentaSistema } from "@/lib/contabilidad/cuentas-sistema";
import {
  claveDeOrden,
  compararCodigos,
  esCodigoValido,
  etiquetaCuenta,
  nivelDe,
  padreDe,
  PLAN_DE_CUENTAS_MESSAGES,
  profundidadDe,
  requiereRubroEr,
  RUBROS_ER,
  rubroDe,
} from "@/lib/contabilidad/plan-de-cuentas";
import { parseCsv, rowToFields } from "../scripts/lib/setup-plan-de-cuentas.mjs";
import { createFakeAirtable } from "./fake-airtable";
import { ROOT } from "./source-files";

/**
 * Plan de cuentas (CC-F6-01): helpers puros, validación del código, protección de las cuentas del
 * sistema (409), integridad del CSV, acceso (solo Admin) y la lista del ABM. Airtable falso; datos QA.
 */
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
  usePathname: () => "/maestros/plan-de-cuentas",
}));
vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => fake.client }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined) }),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  connection: async () => {},
}));
vi.mock("@/lib/env", () => ({
  getEnv: () => ({ SESSION_SECRET: SECRET, AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }),
}));

const { SESSION_COOKIE } = await import("@/lib/auth/constants");
const { signSessionToken } = await import("@/lib/auth/token");
const { passwordFingerprint } = await import("@/lib/auth/password-hash");
const { clearUserCache } = await import("@/lib/auth/user-cache");
const { createMaestro, deleteCheckMaestro, deleteMaestro, loadMaestro, updateMaestro } = await import("@/lib/abm/server/maestros-service");
const { MAESTRO_CONFIGS } = await import("@/lib/abm/server/maestros-config");
const { bloqueoBorradoCuenta, cuentaConLineasDeAsiento } = await import("@/lib/contabilidad/server/plan-de-cuentas");
const { MaestroPage } = await import("@/components/abm/server/maestro-page");
const { NAV_BY_ROLE, MAESTROS } = await import("@/components/shell/nav-config");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const ROUTES = import.meta.glob<Record<string, Handler>>("/app/api/admin/maestros/**/route.ts", { eager: true });
const HTTP = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

const PC = TABLES.planDeCuentas;
const F = PC.fields;
const U = TABLES.usuarios.fields;
const SLUG = "plan-de-cuentas";
const CSV = readFileSync(join(ROOT, "scripts/data/plan-de-cuentas.csv"), "utf8");
const ROWS = parseCsv(CSV);
const CODIGOS = ROWS.map((r) => r.codigo);

let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash("clave-de-prueba", 4);
});

/** Carga el CSV entero en el Airtable falso (como el script) y devuelve código → ID. */
function seedPlan(): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const row of ROWS) ids[row.codigo] = fake.seed(PC.id, rowToFields(row, F));
  return ids;
}
const row = (id: string) => fake.rows(PC.id).find((r) => r.id === id);
const writes = () => fake.calls.filter((c) => c.method !== "list");
/** El formulario completo de un registro guardado, con cambios encima. */
function form(id: string, over: Record<string, unknown> = {}): RawValues {
  const f = row(id)!.fields;
  return ({
    codigo: f[F.codigo],
    nombre: f[F.nombre],
    tipo: f[F.tipo],
    imputable: f[F.imputable] === true,
    rubroEr: f[F.rubroEr] ?? "",
    requiereUn: f[F.requiereUn] === true,
    requiereProyecto: f[F.requiereProyecto] === true,
    moneda: f[F.moneda],
    regularizadora: f[F.regularizadora] === true,
    estado: f[F.estado],
    observaciones: f[F.observaciones] ?? "",
    ...over,
  }) as unknown as RawValues;
}
const nueva = (over: Record<string, unknown> = {}) => ({ codigo: "5.9.9.99", nombre: "QA smoke", tipo: "Egreso", imputable: true, rubroEr: "Gastos de administración", moneda: "ARS", estado: "Activa", ...over });

beforeEach(() => {
  fake.reset();
  cookieJar.clear();
  clearUserCache();
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

// ── Helpers puros ───────────────────────────────────────────────────────────

describe("código de cuenta", () => {
  const codigo = (v: string) => validateMaestro(MAESTRO_SPECS[SLUG], { ...nueva(), codigo: v } as never, "create").errors.codigo;

  it.each(["1.1.1.01", "6.4.1.04", "1", "3.1", "5.2.1.10"])("acepta %s", (c) => {
    expect(esCodigoValido(c)).toBe(true);
    expect(codigo(c)).toBeUndefined();
  });

  it.each(["", "   "])("rechaza vacío (%j): obligatorio", (c) => {
    expect(esCodigoValido(c)).toBe(false);
    expect(codigo(c)).toBe("Este campo es obligatorio.");
  });

  it.each(["1.a.1", "A.1", "1.1.1.0x", "1.1.", "1.", "0", "0.1", "7", "7.1.1.01", "9", "9.1", "10.1", "1..1", ".1", "1 .1", "1,1"])("rechaza %j (formato)", (c) => {
    expect(esCodigoValido(c)).toBe(false);
    expect(codigo(c)).toBe(PLAN_DE_CUENTAS_MESSAGES.codigoFormato);
  });
});

describe("rubroDe, nivelDe y padreDe", () => {
  it("rubro = primer dígito (todo 6.x es rubro 6 aunque el título «6» sea Tipo Activo)", () => {
    expect(rubroDe("1")).toBe(1);
    expect(rubroDe("1.1.1.01")).toBe(1);
    expect(rubroDe("4.2.1.03")).toBe(4);
    for (const c of CODIGOS.filter((c) => c.startsWith("6"))) expect(rubroDe(c)).toBe(6);
    expect(ROWS.find((r) => r.codigo === "6")!.tipo).toBe("Activo");
  });

  it("nivel = cantidad de segmentos", () => {
    expect(nivelDe("1")).toBe(1);
    expect(nivelDe("1.1")).toBe(2);
    expect(nivelDe("1.1.1")).toBe(3);
    expect(nivelDe("1.1.1.01")).toBe(4);
  });

  it("madre = prefijo existente más largo, tolerando saltos de nivel", () => {
    expect(padreDe("3.1.1.01", CODIGOS)).toBe("3.1");
    expect(padreDe("4.1.1.01", CODIGOS)).toBe("4.1");
    expect(padreDe("6.2.1.02", CODIGOS)).toBe("6.2");
    expect(padreDe("1.1.1.01", CODIGOS)).toBe("1.1.1");
    expect(padreDe("1.1", CODIGOS)).toBe("1");
    expect(padreDe("1", CODIGOS)).toBeNull();
    expect(padreDe("5.9.9.99", CODIGOS)).toBe("5");
    // un prefijo que no está separado por puntos no cuenta: 1.1.1.1 no es madre de 1.1.1.10
    expect(padreDe("1.1.1.10", ["1", "1.1", "1.1.1", "1.1.1.1"])).toBe("1.1.1");
  });

  it("profundidad en el árbol (para la sangría)", () => {
    expect(profundidadDe("1", CODIGOS)).toBe(0);
    expect(profundidadDe("1.1.1.01", CODIGOS)).toBe(3);
    expect(profundidadDe("3.1.1.01", CODIGOS)).toBe(2);
  });

  it("orden numérico por segmento: 1.1.1.10 va después de 1.1.1.9", () => {
    const desordenados = ["1.1.1.10", "1.1.1.9", "1.1.1.02", "2", "1.10", "1.2", "1", "1.1.1"];
    const esperado = ["1", "1.1.1", "1.1.1.02", "1.1.1.9", "1.1.1.10", "1.2", "1.10", "2"];
    expect([...desordenados].sort(compararCodigos)).toEqual(esperado);
    expect([...desordenados].sort((a, b) => (claveDeOrden(a) < claveDeOrden(b) ? -1 : 1))).toEqual(esperado);
    // el CSV ya viene ordenado así
    expect([...CODIGOS].sort(compararCodigos)).toEqual(CODIGOS);
  });

  it("etiqueta «código nombre»", () => {
    expect(etiquetaCuenta("1.1.2.01", "Deudores por ventas")).toBe("1.1.2.01 Deudores por ventas");
    expect(etiquetaCuenta("1", "  ")).toBe("1");
  });
});

// ── Cuentas del sistema ─────────────────────────────────────────────────────

describe("CUENTAS_SISTEMA", () => {
  it("códigos exactos sin repetir (los protegidos) y el prefijo de Caja y Bancos aparte", () => {
    expect(new Set(CODIGOS_SISTEMA).size).toBe(CODIGOS_SISTEMA.length);
    expect(CODIGOS_SISTEMA).not.toContain(CUENTAS_SISTEMA.cajaYBancosPrefijo);
    expect(CODIGOS_SISTEMA).toEqual(expect.arrayContaining([CUENTAS_SISTEMA.deudoresPorVentas, CUENTAS_SISTEMA.cajaB, ...CUENTAS_SISTEMA.cuentasParticularesSocios.LR]));
    expect(esCuentaSistema(CUENTAS_SISTEMA.ivaDebitoFiscal)).toBe(true);
    expect(esCuentaSistema("5.9.9.99")).toBe(false);
    expect(MAESTRO_SPECS[SLUG].protegido!.reglas.map((r) => r.value)).toEqual([...CODIGOS_SISTEMA]);
  });

  it("cuentasSistemaFaltantes: nada con el CSV completo; informa códigos y el prefijo sin cuentas", () => {
    const cuentas = ROWS.map((r) => ({ codigo: r.codigo, imputable: r.imputable }));
    expect(cuentasSistemaFaltantes(cuentas)).toEqual([]);
    const sin = cuentas.filter((c) => c.codigo !== CUENTAS_SISTEMA.cajaB && c.codigo !== CUENTAS_SISTEMA.proveedores);
    expect(cuentasSistemaFaltantes(sin)).toEqual([CUENTAS_SISTEMA.proveedores, CUENTAS_SISTEMA.cajaB]);
    const sinCaja = cuentas.filter((c) => !c.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo));
    expect(cuentasSistemaFaltantes(sinCaja)).toEqual([CUENTAS_SISTEMA.cajaYBancosPrefijo]);
    // CC-F6-05a: también el prefijo del Activo No Corriente (Categoría posible de una Compra).
    expect(cuentasSistemaFaltantes([])).toEqual([...CODIGOS_SISTEMA, CUENTAS_SISTEMA.cajaYBancosPrefijo, CUENTAS_SISTEMA.activoNoCorrientePrefijo]);
    const sinNoCorriente = cuentas.filter((c) => !c.codigo.startsWith(CUENTAS_SISTEMA.activoNoCorrientePrefijo));
    expect(cuentasSistemaFaltantes(sinNoCorriente)).toEqual([CUENTAS_SISTEMA.activoNoCorrientePrefijo]);
    expect(cuentasSistemaFaltantes([{ codigo: ` ${CUENTAS_SISTEMA.cajaB} ` }])).not.toContain(CUENTAS_SISTEMA.cajaB);
  });
});

// ── CSV ─────────────────────────────────────────────────────────────────────

describe("scripts/data/plan-de-cuentas.csv", () => {
  it("UTF-8 con encabezado y salto de línea final", () => {
    expect(CSV.endsWith("\n")).toBe(true);
    expect(CSV).toContain("Créditos por Ventas");
  });

  it("131 cuentas, 98 imputables, códigos únicos y válidos", () => {
    expect(ROWS).toHaveLength(131);
    expect(ROWS.filter((r) => r.imputable)).toHaveLength(98);
    expect(new Set(CODIGOS).size).toBe(131);
    for (const c of CODIGOS) expect(esCodigoValido(c)).toBe(true);
  });

  it("toda cuenta que no es título de rubro tiene madre (padreDe)", () => {
    for (const c of CODIGOS) {
      if (nivelDe(c) === 1) expect(padreDe(c, CODIGOS)).toBeNull();
      else expect(padreDe(c, CODIGOS), c).not.toBeNull();
    }
    expect(CODIGOS.filter((c) => nivelDe(c) === 1)).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("rubro_er: una de las 8 opciones, solo en las imputables de los rubros 4, 5, 6.3 y 6.4", () => {
    for (const r of ROWS) {
      const debe = r.imputable && (rubroDe(r.codigo) === 4 || rubroDe(r.codigo) === 5 || r.codigo.startsWith("6.3.") || r.codigo.startsWith("6.4."));
      if (debe) expect(RUBROS_ER as readonly string[], r.codigo).toContain(r.rubroEr);
      else expect(r.rubroEr, r.codigo).toBe("");
    }
  });

  it("Tipo, Moneda y Estado son opciones válidas; USD solo en las dos cajas/bancos en dólares; regularizadoras solo las dos previsiones", () => {
    for (const r of ROWS) {
      expect(PC.choices.tipo as readonly string[]).toContain(r.tipo);
      expect(PC.choices.moneda as readonly string[]).toContain(r.moneda);
      expect(r.estado).toBe("Activa");
    }
    expect(ROWS.filter((r) => r.moneda === "USD").map((r) => r.codigo)).toEqual(["1.1.1.02", "1.1.1.04"]);
    expect(ROWS.filter((r) => r.regularizadora).map((r) => r.codigo)).toEqual(["1.1.2.02", "1.2.1.99"]);
  });

  it("todo código de CUENTAS_SISTEMA existe en el CSV (y es imputable); el prefijo tiene cuentas", () => {
    for (const c of CODIGOS_SISTEMA) expect(ROWS.find((r) => r.codigo === c)?.imputable, c).toBe(true);
    expect(CODIGOS.some((c) => c.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo))).toBe(true);
  });
});

// ── ABM (servicio) ──────────────────────────────────────────────────────────

describe("Plan de cuentas · ABM", () => {
  it("config: tabla, todos los campos por ID, Código único, borrado bloqueado con líneas de asiento (CC-F6-02b)", async () => {
    const c = MAESTRO_CONFIGS[SLUG];
    expect(c.table).toBe("planDeCuentas");
    // Todos los campos propios; los inversos «Líneas de asiento» (CC-F6-02a), los de Ventas (CC-F6-04a), los de Compras (CC-F6-05a) y el de Tesorería (CC-F6-06a) nunca entran al ABM.
    const { lineasDeAsiento, ventasCategoria, ventasOtrosTributos, comprasCategoria, comprasFormaDePago, comprasOtrosTributos, tesoreriaCuentaContable, ...propios } = F;
    for (const inverso of [lineasDeAsiento, ventasCategoria, ventasOtrosTributos, comprasCategoria, comprasFormaDePago, comprasOtrosTributos, tesoreriaCuentaContable]) expect(Object.values(c.fieldIds)).not.toContain(inverso);
    expect(Object.values(c.fieldIds).sort()).toEqual(Object.values(propios).sort());
    expect(c.unique).toEqual(["codigo"]);
    expect(c.bloqueoDeBorrado).toBe(bloqueoBorradoCuenta);
    // Cuenta inexistente: 0 líneas, se puede borrar (el 404 lo da el chequeo de existencia).
    expect(await cuentaConLineasDeAsiento("recXXXXXXXXXXXXXX")).toBe(0);
    expect(await bloqueoBorradoCuenta("recXXXXXXXXXXXXXX")).toBeNull();
    expect([...maestroInputKeys(SLUG)].sort()).toEqual(Object.keys(propios).sort());
  });

  it("alta, edición, desactivar, reactivar y borrado de una cuenta que no es del sistema", async () => {
    seedPlan();
    const created = await createMaestro(SLUG, nueva());
    expect(created).toMatchObject({ ok: true });
    const id = (created as { data: { id: string } }).data.id;
    expect(row(id)!.fields).toEqual({ [F.codigo]: "5.9.9.99", [F.nombre]: "QA smoke", [F.tipo]: "Egreso", [F.imputable]: true, [F.rubroEr]: "Gastos de administración", [F.moneda]: "ARS", [F.estado]: "Activa", [F.requiereUn]: false, [F.requiereProyecto]: false, [F.regularizadora]: false });
    expect(await updateMaestro(SLUG, id, form(id, { nombre: "QA smoke editada", rubroEr: "Gastos de administración" }))).toMatchObject({ ok: true });
    expect(row(id)!.fields[F.nombre]).toBe("QA smoke editada");
    expect(await updateMaestro(SLUG, id, form(id, { estado: "Inactiva" }))).toMatchObject({ ok: true });
    expect(await updateMaestro(SLUG, id, form(id, { estado: "Activa" }))).toMatchObject({ ok: true });
    expect(await deleteCheckMaestro(SLUG, id)).toEqual({ ok: true, data: { blocked: false, message: null, counts: {} } });
    expect(await deleteMaestro(SLUG, id)).toEqual({ ok: true, data: { id } });
    expect(row(id)).toBeUndefined();
    // CC-F6-04a: ni el alta ni la edición escriben los inversos de Ventas (ni el de Líneas de asiento).
    const escritos = fake.calls
      .filter((c) => (c.method === "create" || c.method === "update") && c.tableId === TABLES.planDeCuentas.id)
      .flatMap((c) => (c.payload as ({ fields?: Record<string, unknown> } & Record<string, unknown>)[]).flatMap((r) => Object.keys(r.fields ?? r)));
    expect(escritos.length).toBeGreaterThan(0);
    for (const inverso of [F.lineasDeAsiento, F.ventasCategoria, F.ventasOtrosTributos]) expect(escritos).not.toContain(inverso);
  });

  it("código duplicado → 409 sin escribir (también con espacios)", async () => {
    seedPlan();
    fake.calls.length = 0;
    for (const codigo of ["1.1.2.01", " 4.1.1.01 "]) {
      expect(await createMaestro(SLUG, nueva({ codigo }))).toMatchObject({ ok: false, status: 409, fieldErrors: { codigo: "Ya existe otro registro con este código." } });
    }
    expect(writes()).toEqual([]);
  });

  it("formato inválido y obligatorios → 400 sin escribir", async () => {
    expect(await createMaestro(SLUG, { codigo: "7.1", nombre: "", tipo: "Otro", moneda: "EUR", estado: "" })).toMatchObject({
      status: 400,
      fieldErrors: { codigo: PLAN_DE_CUENTAS_MESSAGES.codigoFormato, nombre: "Este campo es obligatorio.", tipo: "Elegí una opción válida.", moneda: "Elegí una opción válida.", estado: "Este campo es obligatorio." },
    });
    expect(writes()).toEqual([]);
  });

  describe.each([
    ["borrar", null],
    ["renombrar", { nombre: "Otro nombre" }],
    ["cambiar el código", { codigo: "1.1.2.99" }],
    ["desactivar", { estado: "Inactiva" }],
    ["cambiar Imputable", { imputable: false }],
    ["cambiar el Tipo", { tipo: "PN" }],
    ["cambiar Regularizadora", { regularizadora: true }],
  ] as const)("cuenta del sistema: %s → 409 sin tocar el registro", (_n, change) => {
    it.each([...CODIGOS_SISTEMA])("%s", async (codigo) => {
      const ids = seedPlan();
      const id = ids[codigo];
      const antes = structuredClone(row(id)!.fields);
      fake.calls.length = 0;
      if (change === null) {
        expect(await deleteCheckMaestro(SLUG, id)).toMatchObject({ ok: true, data: { blocked: true, message: PLAN_DE_CUENTAS_MESSAGES.sistemaBorrar } });
        expect(await deleteMaestro(SLUG, id)).toEqual({ ok: false, status: 409, error: PLAN_DE_CUENTAS_MESSAGES.sistemaBorrar });
      } else {
        expect(await updateMaestro(SLUG, id, form(id, change))).toEqual({ ok: false, status: 409, error: PLAN_DE_CUENTAS_MESSAGES.sistema });
      }
      expect(writes()).toEqual([]);
      expect(row(id)!.fields).toEqual(antes);
    });
  });

  it("cuenta del sistema: los otros campos sí se editan (Observaciones, Moneda, Requiere UN/Proyecto)", async () => {
    const id = seedPlan()[CUENTAS_SISTEMA.deudoresPorVentas];
    expect(await updateMaestro(SLUG, id, form(id, { observaciones: "QA nota", moneda: "ARS", requiereUn: true, requiereProyecto: true }))).toMatchObject({ ok: true });
    expect(row(id)!.fields).toMatchObject({ [F.observaciones]: "QA nota", [F.moneda]: "ARS", [F.requiereUn]: true, [F.requiereProyecto]: true });
  });

  it("las seis claves protegidas de cada cuenta del sistema (Moneda no)", () => {
    for (const r of MAESTRO_SPECS[SLUG].protegido!.reglas) {
      expect([...r.keys].sort()).toEqual(["codigo", "estado", "imputable", "nombre", "regularizadora", "tipo"]);
      expect(r.keys).not.toContain("moneda");
      expect(r.mensaje).toBe(PLAN_DE_CUENTAS_MESSAGES.sistema);
    }
    expect(PLAN_DE_CUENTAS_MESSAGES.sistema).toMatch(/renombrar.*código.*desactivar.*Tipo.*Imputable.*Regularizadora/);
  });

  it("el prefijo de Caja y Bancos no protege cada cuenta del grupo", async () => {
    const ids = seedPlan();
    const caja = CODIGOS.find((c) => c.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo) && !esCuentaSistema(c))!;
    expect(await updateMaestro(SLUG, ids[caja], form(ids[caja], { nombre: "QA renombrada", estado: "Inactiva" }))).toMatchObject({ ok: true });
  });

  describe("Rubro Estado de Resultados (CC-F6-01-FIX)", () => {
    const sinRubro = { rubroEr: "" };
    it.each(["4.9.9.98", "5.9.9.98", "6.3.9.98", "6.4.9.98"])("alta imputable %s sin rubro → 400 sin escribir; con rubro → 201", async (codigo) => {
      seedPlan();
      fake.calls.length = 0;
      expect(await createMaestro(SLUG, nueva({ codigo, ...sinRubro }))).toEqual({ ok: false, status: 400, error: "Revisá los campos marcados.", fieldErrors: { rubroEr: PLAN_DE_CUENTAS_MESSAGES.rubroErRequerido } });
      expect(writes()).toEqual([]);
      expect(await createMaestro(SLUG, nueva({ codigo, rubroEr: "Otros ingresos y egresos" }))).toMatchObject({ ok: true });
    });

    it.each([
      ["1.9.9.98", true],
      ["2.9.9.98", true],
      ["3.9.9.98", true],
      ["6.1.9.98", true],
      ["6.2.9.98", true],
      ["4.9", false],
      ["5.9.9.98", false],
      ["6.4.9.98", false],
    ] as const)("alta %s (imputable=%s) sin rubro → se acepta", async (codigo, imputable) => {
      seedPlan();
      expect(await createMaestro(SLUG, nueva({ codigo, imputable, ...sinRubro }))).toMatchObject({ ok: true });
    });

    it("edición: quitar el rubro de una imputable de resultados → 400; de una de balance → OK; pasar a imputable sin rubro → 400", async () => {
      const ids = seedPlan();
      const honorarios = ids["4.1.1.01"];
      const antes = structuredClone(row(honorarios)!.fields);
      expect(await updateMaestro(SLUG, honorarios, form(honorarios, sinRubro))).toMatchObject({ status: 400, fieldErrors: { rubroEr: PLAN_DE_CUENTAS_MESSAGES.rubroErRequerido } });
      expect(row(honorarios)!.fields).toEqual(antes);
      const titulo = ids["5.2"];
      expect(await updateMaestro(SLUG, titulo, form(titulo, { imputable: true }))).toMatchObject({ status: 400, fieldErrors: { rubroEr: PLAN_DE_CUENTAS_MESSAGES.rubroErRequerido } });
      expect(await updateMaestro(SLUG, titulo, form(titulo, { observaciones: "QA" }))).toMatchObject({ ok: true });
      const prestamos = ids["1.1.4.03"];
      expect(await updateMaestro(SLUG, prestamos, form(prestamos, { observaciones: "QA" }))).toMatchObject({ ok: true });
    });

    it("las 131 filas del CSV cumplen la regla (alta de cada una en una base vacía)", async () => {
      for (const r of ROWS) {
        const v = validateMaestro(MAESTRO_SPECS[SLUG], { ...r, observaciones: "" } as unknown as RawValues, "create");
        expect(v.errors, r.codigo).toEqual({});
        expect(requiereRubroEr(r.codigo, r.imputable) ? r.rubroEr !== "" : true, r.codigo).toBe(true);
      }
    });

    it("requiereRubroEr", () => {
      expect(requiereRubroEr("4.1.1.01", true)).toBe(true);
      expect(requiereRubroEr("6.3.1.01", true)).toBe(true);
      expect(requiereRubroEr("6.4.1.04", true)).toBe(true);
      expect(requiereRubroEr("5.1", true)).toBe(true);
      expect(requiereRubroEr("4.1.1.01", false)).toBe(false);
      expect(requiereRubroEr("6.1.1.01", true)).toBe(false);
      expect(requiereRubroEr("6.2.1.02", true)).toBe(false);
      expect(requiereRubroEr("1.1.1.01", true)).toBe(false);
      expect(requiereRubroEr("4", true)).toBe(false);
      expect(requiereRubroEr("6.30.1", true)).toBe(false);
    });
  });

  it("una cuenta del sistema que falta se puede volver a crear (el código no está «reservado»)", async () => {
    const ids = seedPlan();
    const all = fake.rows(PC.id);
    all.splice(all.findIndex((r) => r.id === ids[CUENTAS_SISTEMA.cajaB]), 1);
    expect(await createMaestro(SLUG, nueva({ codigo: CUENTAS_SISTEMA.cajaB, nombre: "Caja B", tipo: "Activo", rubroEr: "" }))).toMatchObject({ ok: true });
  });

  it("el punto de extensión de borrado bloquea con su mensaje (lo llena F6-02)", async () => {
    const ids = seedPlan();
    const spy = vi.spyOn(MAESTRO_CONFIGS[SLUG], "bloqueoDeBorrado").mockResolvedValue("QA: tiene líneas de asiento.");
    expect(await deleteMaestro(SLUG, ids["5.2.1.04"])).toEqual({ ok: false, status: 409, error: "QA: tiene líneas de asiento." });
    expect(row(ids["5.2.1.04"])).toBeDefined();
    spy.mockRestore();
  });

  it("borrar una cuenta que no existe → 404 (sin links inversos todavía, se confirma que existe)", async () => {
    seedPlan();
    expect(await deleteMaestro(SLUG, "recNOEXISTE000000")).toMatchObject({ ok: false, status: 404 });
    expect(await deleteCheckMaestro(SLUG, "recNOEXISTE000000")).toMatchObject({ ok: false, status: 404 });
    expect(writes()).toEqual([]);
  });

  it("loadMaestro devuelve las 131 cuentas con sus valores", async () => {
    seedPlan();
    const data = await loadMaestro(SLUG);
    expect(data.records).toHaveLength(131);
    expect(data.records.filter((r) => r.values.imputable === true)).toHaveLength(98);
  });
});

// ── Acceso ──────────────────────────────────────────────────────────────────

describe("Plan de cuentas · acceso (solo Admin)", () => {
  let ids: Record<string, string>;
  beforeEach(() => {
    const user = (nombre: string, rol: string) =>
      fake.seed(TABLES.usuarios.id, {
        [U.nombre]: nombre,
        [U.email]: `${nombre.toLowerCase().replace(/ /g, ".")}@kairos.test`,
        [U.rol]: rol,
        [U.estado]: "Activo",
        [U.debeCambiarPassword]: false,
        [U.passwordHash]: hash,
      });
    const plan = seedPlan();
    ids = { admin: user("Ana Admin", "Admin"), eva: user("Eva Empleada", "Empleado"), cli: user("Carla Cliente", "Cliente"), cuenta: plan["5.2.1.04"] };
  });

  async function loginAs(userId: string) {
    cookieJar.set(SESSION_COOKIE, await signSessionToken({ userId, pf: passwordFingerprint(hash) }, SECRET));
  }
  async function call(file: string, method: string, opts: { body?: unknown; id?: string } = {}) {
    const cookie = cookieJar.get(SESSION_COOKIE);
    const req = new NextRequest("http://localhost/api/x", {
      method,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      headers: { "content-type": "application/json", ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}) },
    });
    const res = await ROUTES[`/${file}`][method](req, { params: Promise.resolve<Record<string, string>>({ tabla: SLUG, ...(opts.id ? { id: opts.id } : {}) }) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
  }
  const endpoints = Object.entries(ROUTES).flatMap(([key, mod]) => HTTP.filter((m) => typeof mod[m] === "function").map((m) => ({ file: key.slice(1), method: m })));

  it("los endpoints del ABM son los de Maestros (POST, PATCH, DELETE y GET referencias)", () => {
    expect(endpoints.map((e) => `${e.method} ${e.file}`).sort()).toEqual(
      ["POST app/api/admin/maestros/[tabla]/route.ts", "PATCH app/api/admin/maestros/[tabla]/[id]/route.ts", "DELETE app/api/admin/maestros/[tabla]/[id]/route.ts", "GET app/api/admin/maestros/[tabla]/[id]/referencias/route.ts"].sort(),
    );
  });

  it.each(endpoints)("$method $file (tabla=plan-de-cuentas): Empleado y Cliente → 403 sin escribir; sin sesión → 401", async ({ file, method }) => {
    fake.calls.length = 0;
    for (const who of [ids.eva, ids.cli]) {
      await loginAs(who);
      const res = await call(file, method, { id: ids.cuenta, ...(method === "POST" || method === "PATCH" ? { body: nueva() } : {}) });
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    cookieJar.clear();
    expect((await call(file, method, { id: ids.cuenta, ...(method === "POST" || method === "PATCH" ? { body: {} } : {}) })).status).toBe(401);
    expect(writes()).toEqual([]);
    expect(fake.calls.some((c) => c.tableId === PC.id)).toBe(false);
  });

  it("Admin: alta (201), borrado de una cuenta del sistema (409) y de la nueva (200) por la API", async () => {
    await loginAs(ids.admin);
    const created = await call("app/api/admin/maestros/[tabla]/route.ts", "POST", { body: nueva() });
    expect(created.status).toBe(201);
    const sistema = fake.rows(PC.id).find((r) => r.fields[F.codigo] === CUENTAS_SISTEMA.deudoresPorVentas)!.id;
    const del = await call("app/api/admin/maestros/[tabla]/[id]/route.ts", "DELETE", { id: sistema });
    expect(del).toMatchObject({ status: 409, json: { error: PLAN_DE_CUENTAS_MESSAGES.sistemaBorrar } });
    expect((await call("app/api/admin/maestros/[tabla]/[id]/route.ts", "DELETE", { id: created.json.id })).status).toBe(200);
  });

  it("página /maestros/plan-de-cuentas: Empleado → /mis-horas, Cliente → /cliente/horas; Admin la ve", async () => {
    await loginAs(ids.eva);
    await expect(MaestroPage({ slug: SLUG })).rejects.toThrow("REDIRECT /mis-horas");
    await loginAs(ids.cli);
    await expect(MaestroPage({ slug: SLUG })).rejects.toThrow("REDIRECT /cliente/horas");
    await loginAs(ids.admin);
    const el = await MaestroPage({ slug: SLUG });
    expect(el.props.data.records).toHaveLength(131);
  });

  it("la página usa <Guarded admin> y el menú la muestra solo al Admin, junto a Categorías (que sigue)", () => {
    expect(readFileSync(join(ROOT, "app/(admin)/maestros/plan-de-cuentas/page.tsx"), "utf8")).toMatch(/<Guarded admin>\s*<MaestroPage slug="plan-de-cuentas" \/>/);
    const labels = MAESTROS.map((m) => m.label);
    expect(labels).toContain("Categorías");
    expect(labels.indexOf("Plan de cuentas")).toBe(labels.indexOf("Categorías") + 1);
    expect(MAESTROS.find((m) => m.label === "Plan de cuentas")!.href).toBe("/maestros/plan-de-cuentas");
    for (const role of ["Empleado", "Cliente"] as const) expect(JSON.stringify(NAV_BY_ROLE[role])).not.toContain("plan-de-cuentas");
  });
});
