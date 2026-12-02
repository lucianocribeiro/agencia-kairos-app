/**
 * Lectura del Plan de cuentas para Compras (CC-F6-05a-FIX / FIX2): el único constructor de CuentaCompra
 * es `cargarCuentasCompras()`, que pide la marca Regularizadora y mapea en la misma función. Un checkbox
 * desmarcado (Airtable lo omite) → false; no hay API exportada que arme una CuentaCompra de un registro
 * cualquiera (p. ej. uno leído solo con CAMPOS_CUENTA).
 */
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { COMPRAS_CONTABLE_MESSAGES as M, cuentasCategoriaCompras, motivoCategoriaCompra } from "@/lib/contabilidad/compras";
import { createFakeAirtable } from "./fake-airtable";

const fake = createFakeAirtable();
vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => fake.client }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SESSION_SECRET: "a".repeat(44), AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }) }));

const modulo = await import("@/lib/contabilidad/server/cuentas-compras");
const { CAMPOS_CUENTA_COMPRA, cargarCuentasCompras } = modulo;
const { CAMPOS_CUENTA } = await import("@/lib/contabilidad/server/asientos");

const P = TABLES.planDeCuentas;
const F = P.fields;

const seed = (codigo: string, extra: Record<string, unknown> = {}) =>
  fake.seed(P.id, { [F.codigo]: codigo, [F.imputable]: true, [F.estado]: "Activa", [F.moneda]: "ARS", ...extra });

describe("cargarCuentasCompras (único constructor de CuentaCompra)", () => {
  beforeEach(() => fake.reset());

  it("pide la marca Regularizadora (y el Nombre, CC-F6-05b) además de los campos del motor", async () => {
    expect(CAMPOS_CUENTA_COMPRA).toEqual([...CAMPOS_CUENTA, F.regularizadora, F.nombre]);
    expect(Object.isFrozen(CAMPOS_CUENTA_COMPRA)).toBe(true);
    seed("5.2.1.06");
    const list = vi.spyOn(fake.client, "list");
    await cargarCuentasCompras();
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0][0]).toBe(P.id);
    expect(list.mock.calls[0][1].fields).toContain(F.regularizadora);
    expect([...list.mock.calls[0][1].fields]).toEqual([...CAMPOS_CUENTA_COMPRA]);
    list.mockRestore();
  });

  it("checkbox desmarcado (omitido por Airtable) → false explícito; marcado → true", async () => {
    const normal = seed("5.2.1.06", { [F.nombre]: "Software" });
    const amort = seed("1.2.1.99", { [F.regularizadora]: true });
    const cuentas = await cargarCuentasCompras();
    const de = (id: string) => cuentas.find((c) => c.id === id)!;
    expect(de(normal)).toEqual({ id: normal, codigo: "5.2.1.06", imputable: true, estado: "Activa", moneda: "ARS", requiereUN: false, requiereProyecto: false, regularizadora: false, nombre: "Software" });
    expect(de(amort).regularizadora).toBe(true);
    expect(cuentasCategoriaCompras(cuentas).map((c) => c.codigo)).toEqual(["5.2.1.06"]);
    expect(motivoCategoriaCompra(de(amort))).toBe(M.categoriaRegularizadora("1.2.1.99"));
  });

  it("regresión (CX-F6-05a v2): el módulo exporta solo cargarCuentasCompras y CAMPOS_CUENTA_COMPRA; ningún mapper público", async () => {
    expect(Object.keys(modulo).sort()).toEqual(["CAMPOS_CUENTA_COMPRA", "cargarCuentasCompras"]);
    // A nivel de tipos (lo verifica typecheck): las únicas exportaciones son esas dos; un import del mapper no compila.
    expectTypeOf<keyof typeof modulo>().toEqualTypeOf<"CAMPOS_CUENTA_COMPRA" | "cargarCuentasCompras">();
    // @ts-expect-error — el mapper es privado (toCuentaCompra ya no existe).
    expect(modulo.toCuentaCompra).toBeUndefined();
    // Un registro leído solo con CAMPOS_CUENTA (sin Regularizadora) no tiene ninguna API para volverse CuentaCompra:
    // cargarCuentasCompras no recibe registros ni campos, y siempre lee la marca. Una 1.2.1.99 sigue saliendo marcada.
    expect(cargarCuentasCompras.length).toBe(0);
    seed("1.2.1.99", { [F.regularizadora]: true });
    const [r] = await fake.client.list(P.id, { fields: CAMPOS_CUENTA });
    expect(r.fields[F.regularizadora]).toBeUndefined();
    const [cuenta] = await cargarCuentasCompras();
    expect(cuenta.regularizadora).toBe(true);
    expect(cuentasCategoriaCompras([cuenta])).toEqual([]);
  });
});
