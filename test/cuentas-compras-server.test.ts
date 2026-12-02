/**
 * Lectura del Plan de cuentas para Compras (CC-F6-05a-FIX): la marca Regularizadora se pide siempre;
 * un checkbox desmarcado (Airtable lo omite) → false; una lectura que no pidió el campo se rechaza.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { COMPRAS_CONTABLE_MESSAGES as M, cuentasCategoriaCompras, motivoCategoriaCompra } from "@/lib/contabilidad/compras";
import { createFakeAirtable } from "./fake-airtable";

const fake = createFakeAirtable();
vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => fake.client }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SESSION_SECRET: "a".repeat(44), AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }) }));

const { CAMPOS_CUENTA_COMPRA, CUENTAS_COMPRAS_MESSAGES, cargarCuentasCompras, toCuentaCompra } = await import("@/lib/contabilidad/server/cuentas-compras");
const { CAMPOS_CUENTA } = await import("@/lib/contabilidad/server/asientos");

const P = TABLES.planDeCuentas;
const F = P.fields;

const seed = (codigo: string, extra: Record<string, unknown> = {}) =>
  fake.seed(P.id, { [F.codigo]: codigo, [F.imputable]: true, [F.estado]: "Activa", [F.moneda]: "ARS", ...extra });

describe("cargarCuentasCompras / toCuentaCompra", () => {
  beforeEach(() => fake.reset());

  it("pide la marca Regularizadora además de los campos del motor", () => {
    expect(CAMPOS_CUENTA_COMPRA).toEqual([...CAMPOS_CUENTA, F.regularizadora]);
  });

  it("checkbox desmarcado (omitido por Airtable) → false explícito; marcado → true", async () => {
    const normal = seed("5.2.1.06");
    const amort = seed("1.2.1.99", { [F.regularizadora]: true });
    const cuentas = await cargarCuentasCompras();
    const de = (id: string) => cuentas.find((c) => c.id === id)!;
    expect(de(normal)).toEqual({ id: normal, codigo: "5.2.1.06", imputable: true, estado: "Activa", moneda: "ARS", requiereUN: false, requiereProyecto: false, regularizadora: false });
    expect(de(amort).regularizadora).toBe(true);
    expect(cuentasCategoriaCompras(cuentas).map((c) => c.codigo)).toEqual(["5.2.1.06"]);
    expect(motivoCategoriaCompra(de(amort))).toBe(M.categoriaRegularizadora("1.2.1.99"));
  });

  it("una lectura que no pidió Regularizadora se rechaza (fail closed), aunque la cuenta no lo sea", async () => {
    seed("5.2.1.06");
    const [r] = await fake.client.list(P.id, { fields: CAMPOS_CUENTA });
    expect(r.fields[F.regularizadora]).toBeUndefined();
    expect(() => toCuentaCompra(r, CAMPOS_CUENTA)).toThrow(CUENTAS_COMPRAS_MESSAGES.faltanCampos([F.regularizadora]));
    // Tampoco sirve faltando otro campo del motor.
    expect(() => toCuentaCompra(r, [F.regularizadora])).toThrow(/no pidió/);
    expect(toCuentaCompra(r, CAMPOS_CUENTA_COMPRA).regularizadora).toBe(false);
  });
});
