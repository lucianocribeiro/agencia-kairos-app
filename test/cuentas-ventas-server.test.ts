/**
 * Lectura del Plan de cuentas para Ventas (CC-F6-06a, espejo de cuentas-compras-server): el único
 * constructor de CuentaVenta es `cargarCuentasVentas()`, que pide la marca Regularizadora y mapea en la
 * misma función. El contexto de Ventas (vista previa, confirmación, edición, Factura A) usa ese plan.
 */
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { cuentasCategoriaVentas, motivoCategoriaVenta, VENTAS_CONTABLE_MESSAGES as M } from "@/lib/contabilidad/ventas";
import { createFakeAirtable } from "./fake-airtable";

const fake = createFakeAirtable();
vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => fake.client }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SESSION_SECRET: "a".repeat(44), AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }) }));

const modulo = await import("@/lib/contabilidad/server/cuentas-ventas");
const { CAMPOS_CUENTA_VENTA, cargarCuentasVentas } = modulo;
const { CAMPOS_CUENTA } = await import("@/lib/contabilidad/server/asientos");
const { cargarContextoContableVentas, VENTAS_IMPORTACION_MESSAGES } = await import("@/lib/contabilidad/server/ventas-importacion");

const P = TABLES.planDeCuentas;
const F = P.fields;

const seed = (codigo: string, extra: Record<string, unknown> = {}) =>
  fake.seed(P.id, { [F.codigo]: codigo, [F.imputable]: true, [F.estado]: "Activa", [F.moneda]: "ARS", ...extra });

describe("cargarCuentasVentas (único constructor de CuentaVenta)", () => {
  beforeEach(() => fake.reset());

  it("pide la marca Regularizadora y el Nombre además de los campos del motor", async () => {
    expect(CAMPOS_CUENTA_VENTA).toEqual([...CAMPOS_CUENTA, F.regularizadora, F.nombre]);
    expect(Object.isFrozen(CAMPOS_CUENTA_VENTA)).toBe(true);
    seed("4.2.1.03");
    const list = vi.spyOn(fake.client, "list");
    await cargarCuentasVentas();
    expect(list).toHaveBeenCalledTimes(1);
    expect([...list.mock.calls[0][1].fields]).toEqual([...CAMPOS_CUENTA_VENTA]);
    list.mockRestore();
  });

  it("checkbox desmarcado (omitido por Airtable) → false explícito; marcado → true y no sirve como Categoría", async () => {
    const normal = seed("4.2.1.03", { [F.nombre]: "Otros ingresos" });
    const regular = seed("4.2.1.97", { [F.regularizadora]: true });
    const cuentas = await cargarCuentasVentas();
    const de = (id: string) => cuentas.find((c) => c.id === id)!;
    expect(de(normal)).toEqual({ id: normal, codigo: "4.2.1.03", imputable: true, estado: "Activa", moneda: "ARS", requiereUN: false, requiereProyecto: false, regularizadora: false, nombre: "Otros ingresos" });
    expect(de(regular).regularizadora).toBe(true);
    expect(cuentasCategoriaVentas(cuentas).map((c) => c.codigo)).toEqual(["4.2.1.03"]);
    expect(motivoCategoriaVenta(de(regular))).toBe(M.categoriaRegularizadora("4.2.1.97"));
  });

  it("el módulo exporta solo cargarCuentasVentas y CAMPOS_CUENTA_VENTA; ningún mapper público", () => {
    expect(Object.keys(modulo).sort()).toEqual(["CAMPOS_CUENTA_VENTA", "cargarCuentasVentas"]);
    expectTypeOf<keyof typeof modulo>().toEqualTypeOf<"CAMPOS_CUENTA_VENTA" | "cargarCuentasVentas">();
    expect(cargarCuentasVentas.length).toBe(0);
  });

  it("el contexto de Ventas trae la marca, y una «Cuenta de ingresos por defecto» regularizadora no se usa", async () => {
    const regular = seed("4.2.1.97", { [F.regularizadora]: true });
    const Pa = TABLES.parametros.fields;
    fake.seed(TABLES.parametros.id, { [Pa.concepto]: "Cuenta de ingresos por defecto", [Pa.valor]: "4.2.1.97" });
    const ctx = await cargarContextoContableVentas();
    expect(ctx.plan.find((c) => c.id === regular)!.regularizadora).toBe(true);
    expect(ctx.cuentaPorDefecto).toBeNull();
    expect(ctx.avisoPorDefecto).toBe(VENTAS_IMPORTACION_MESSAGES.porDefectoNoSirve("4.2.1.97"));
  });
});
