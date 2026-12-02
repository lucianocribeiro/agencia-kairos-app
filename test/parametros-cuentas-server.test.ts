/** leerCuentasPorDefecto (CC-F6-04a): lee Parámetros y el Plan de cuentas; nunca lanza por el Valor. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TABLES } from "@/lib/airtable/schema";
import { PARAMETROS_CUENTAS, PARAMETROS_CUENTAS_MESSAGES } from "@/lib/contabilidad/parametros-cuentas";
import { createFakeAirtable } from "./fake-airtable";

const fake = createFakeAirtable();
vi.mock("@/lib/airtable/client", () => ({ getAirtableClient: () => fake.client }));
vi.mock("@/lib/env", () => ({ getEnv: () => ({ SESSION_SECRET: "a".repeat(44), AIRTABLE_TOKEN: "x", AIRTABLE_BASE_ID: "appxGhn6qLbmWvMke" }) }));

const { leerCuentasPorDefecto } = await import("@/lib/contabilidad/server/parametros-cuentas");

const P = TABLES.parametros;
const PC = TABLES.planDeCuentas.fields;
const ING = PARAMETROS_CUENTAS.ingresos.concepto;
const EGR = PARAMETROS_CUENTAS.egresos.concepto;

function seedCuenta(codigo: string, extra: Record<string, unknown> = {}) {
  return fake.seed(TABLES.planDeCuentas.id, { [PC.codigo]: codigo, [PC.imputable]: true, [PC.estado]: "Activa", [PC.moneda]: "ARS", ...extra });
}

describe("leerCuentasPorDefecto", () => {
  beforeEach(() => fake.reset());

  it("Parámetros vacíos (como los crea setup:ventas-contabilidad) → sin cuentas por defecto ni avisos", async () => {
    seedCuenta("4.1.1.01");
    fake.seed(P.id, { [P.fields.concepto]: ING });
    fake.seed(P.id, { [P.fields.concepto]: EGR });
    expect(await leerCuentasPorDefecto()).toEqual({ ingresos: { cuenta: null, aviso: null }, egresos: { cuenta: null, aviso: null } });
  });

  it("válido e inválido: la cuenta, o null con aviso (sin lanzar)", async () => {
    const id = seedCuenta("4.1.1.01");
    seedCuenta("5.1.1.01", { [PC.estado]: "Inactiva" });
    fake.seed(P.id, { [P.fields.concepto]: ING, [P.fields.valor]: "4.1.1.01" });
    fake.seed(P.id, { [P.fields.concepto]: EGR, [P.fields.valor]: "5.1.1.01" });
    const r = await leerCuentasPorDefecto();
    expect(r.ingresos).toMatchObject({ cuenta: { id, codigo: "4.1.1.01" }, aviso: null });
    expect(r.egresos).toEqual({ cuenta: null, aviso: PARAMETROS_CUENTAS_MESSAGES.inactiva(EGR, "5.1.1.01") });
  });

  it("sin los Parámetros: sin cuentas por defecto", async () => {
    expect(await leerCuentasPorDefecto([])).toEqual({ ingresos: { cuenta: null, aviso: null }, egresos: { cuenta: null, aviso: null } });
  });
});
