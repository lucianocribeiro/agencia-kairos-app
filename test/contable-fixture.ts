/**
 * Contabilidad en el Airtable falso (CC-F6-04b): el Plan de cuentas real (CSV del setup), los inversos
 * de asientos y líneas, la Fecha de cierre del ejercicio y, opcional, la «Cuenta de ingresos por defecto».
 * Lo usan los tests de la importación y la sincronización de Ventas (cada Venta importada lleva asiento).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { TABLES } from "@/lib/airtable/schema";
import { parseCsv, rowToFields } from "../scripts/lib/setup-plan-de-cuentas.mjs";
import type { createFakeAirtable } from "./fake-airtable";
import { ROOT } from "./source-files";

type Fake = ReturnType<typeof createFakeAirtable>;

const ROWS = parseCsv(readFileSync(join(ROOT, "scripts/data/plan-de-cuentas.csv"), "utf8"));
const A = TABLES.asientos;
const L = TABLES.lineasAsiento;
const PC = TABLES.planDeCuentas;
const V = TABLES.ventas;

/** Registra los links inversos que usa el motor contable (fake.reset los borra). */
export function registrarInversosContables(fake: Fake) {
  const par = (src: { id: string }, link: string, dst: { id: string }, inv: string) => fake.linkInverse(src.id, link, dst.id, inv);
  par(A, A.fields.venta, TABLES.ventas, V.fields.asientos);
  par(A, A.fields.compra, TABLES.compras, TABLES.compras.fields.asientos);
  par(A, A.fields.tesoreria, TABLES.tesoreria, TABLES.tesoreria.fields.asientos);
  par(L, L.fields.asiento, A, A.fields.lineas);
  par(L, L.fields.cuenta, PC, PC.fields.lineasDeAsiento);
  par(L, L.fields.unidadNegocio, TABLES.unidadesNegocio, TABLES.unidadesNegocio.fields.lineasDeAsiento);
  par(L, L.fields.proyecto, TABLES.proyectos, TABLES.proyectos.fields.lineasDeAsiento);
  par(L, L.fields.cliente, TABLES.clientes, TABLES.clientes.fields.lineasDeAsiento);
  par(L, L.fields.proveedor, TABLES.proveedores, TABLES.proveedores.fields.lineasDeAsiento);
  par(V, V.fields.categoriaCuenta, PC, PC.fields.ventasCategoria);
  par(V, V.fields.cuentaOtrosTributos, PC, PC.fields.ventasOtrosTributos);
  // CC-F6-06b: los inversos «Aplicaciones» de Ventas, Compras y Tesorería.
  const AP = TABLES.aplicaciones;
  par(AP, AP.fields.venta, TABLES.ventas, V.fields.aplicaciones);
  par(AP, AP.fields.compra, TABLES.compras, TABLES.compras.fields.aplicaciones);
  par(AP, AP.fields.movimientoTesoreria, TABLES.tesoreria, TABLES.tesoreria.fields.aplicaciones);
}

/**
 * Siembra el Plan (código → ID), la Fecha de cierre y la «Cuenta de ingresos por defecto» (por defecto
 * 4.2.1.03 «Otros ingresos», que no pide UN ni Proyecto; null = Parámetro vacío).
 */
export function sembrarContabilidad(fake: Fake, opciones: { cuentaIngresos?: string | null; cuentaEgresos?: string | null } = {}): Record<string, string> {
  registrarInversosContables(fake);
  const cuentas: Record<string, string> = {};
  for (const row of ROWS) cuentas[row.codigo] = fake.seed(PC.id, rowToFields(row, PC.fields));
  const P = TABLES.parametros.fields;
  fake.seed(TABLES.parametros.id, { [P.concepto]: "Fecha de cierre del ejercicio", [P.valor]: "06-30" });
  const valor = opciones.cuentaIngresos === undefined ? "4.2.1.03" : opciones.cuentaIngresos;
  fake.seed(TABLES.parametros.id, { [P.concepto]: "Cuenta de ingresos por defecto", ...(valor ? { [P.valor]: valor } : {}) });
  // CC-F6-05b: la «Cuenta de egresos por defecto» de los tests de Compras (en la base real hoy está vacía).
  const egresos = opciones.cuentaEgresos === undefined ? "5.2.1.06" : opciones.cuentaEgresos;
  fake.seed(TABLES.parametros.id, { [P.concepto]: "Cuenta de egresos por defecto", ...(egresos ? { [P.valor]: egresos } : {}) });
  return cuentas;
}

/** Asientos Vigentes vinculados con una Venta. */
export const vigentesDeVenta = (fake: Fake, ventaId: string) =>
  fake.rows(A.id).filter((a) => a.fields[A.fields.estado] === "Vigente" && ((a.fields[A.fields.venta] as string[] | undefined) ?? []).includes(ventaId));

/** Asientos Vigentes vinculados con una Compra (CC-F6-05b). */
export const vigentesDeCompra = (fake: Fake, compraId: string) =>
  fake.rows(A.id).filter((a) => a.fields[A.fields.estado] === "Vigente" && ((a.fields[A.fields.compra] as string[] | undefined) ?? []).includes(compraId));

/** Integridad (CC-F6-05b): cada Compra con «Categoría cuenta» tiene exactamente un asiento Vigente. */
export const comprasSinUnAsiento = (fake: Fake): string[] =>
  fake
    .rows(TABLES.compras.id)
    .filter((c) => ((c.fields[TABLES.compras.fields.categoriaCuenta] as string[] | undefined) ?? []).length > 0 && vigentesDeCompra(fake, c.id).length !== 1)
    .map((c) => c.id);

/** Las líneas de un asiento, ordenadas. */
export const lineasDe = (fake: Fake, asientoId: string) =>
  fake
    .rows(L.id)
    .filter((l) => ((l.fields[L.fields.asiento] as string[] | undefined) ?? []).includes(asientoId))
    .sort((a, b) => (a.fields[L.fields.orden] as number) - (b.fields[L.fields.orden] as number));

/** Integridad: cada Venta tiene exactamente un asiento Vigente. */
export function ventasSinUnAsiento(fake: Fake): string[] {
  return fake.rows(V.id).filter((v) => vigentesDeVenta(fake, v.id).length !== 1).map((v) => v.id);
}
