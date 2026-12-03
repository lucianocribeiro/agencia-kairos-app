/**
 * Integridad Compra ↔ asiento (CC-F6-05c), para `npm run setup:asientos -- --verify`. Puro y sin I/O; espejo
 * de `verificar-ventas.ts` (mismo comparador, `compararLineas`). Lo importa el script con
 * `node --experimental-strip-types` y el hook de `scripts/lib/ts-paths.mjs`.
 *
 * Para cada Compra con «Categoría cuenta» y un asiento Vigente se vuelven a armar las líneas esperadas con
 * `armarAsientoCompra` desde lo GUARDADO en la Compra (columnas ARCA, signo del Tipo de comprobante, cuentas,
 * Forma de pago, Proyecto, UN efectiva y Proveedor) y se comparan con las guardadas. La Asignación no va en el
 * asiento. No vuelve a correr las reglas de las cuentas sobre el pasado (Inactiva, no imputable, requiere UN o
 * Proyecto, Regularizadora no son diferencias).
 */
import { calcularImportes, tcAplicado } from "@/lib/ventas-compras/rules";
import type { Dato, ProyectoCtx } from "@/lib/ventas-compras/types";

import type { CuentaContable, Linea } from "./asientos";
import { armarAsientoCompra } from "./compras";
import { compararLineas, type LineaGuardada } from "./verificar-ventas";

/** Una Compra tal como está guardada (IDs de los links). */
export interface CompraGuardadaContable {
  id: string;
  /** Columnas ARCA por clave (columns.ts). */
  datos: Record<string, Dato>;
  /** Signo del Tipo de comprobante (1, −1; 0 si no se reconoce). */
  signo: number;
  cuenta: string;
  cuentaOt: string | null;
  formaDePago: string | null;
  proyecto: string | null;
  /** UN efectiva: la guardada o, si está vacía, la del Proyecto (como `evaluar`). */
  unidadNegocio: string | null;
  proveedor: string | null;
}

const num = (v: Dato | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Las líneas que la Compra debería tener, o el motivo por el que no se pueden armar. */
export function lineasEsperadasCompra(c: CompraGuardadaContable, cuentas: readonly CuentaContable[]): { ok: true; lineas: Linea[] } | { ok: false; error: string } {
  // Solo para comparar el pasado: las reglas de las cuentas (y la marca Regularizadora) no se vuelven a exigir.
  const neutras = cuentas.map((x) => ({ ...x, imputable: true, estado: "Activa" as const, requiereUN: false, requiereProyecto: false, regularizadora: false }));
  const tc = tcAplicado(num(c.datos.tipoCambio));
  const importes = calcularImportes(num(c.datos.impTotal), num(c.datos.totalIva), num(c.datos.otrosTributos), tc, c.signo);
  const proyecto = c.proyecto ? ({ id: c.proyecto } as ProyectoCtx) : null;
  const r = armarAsientoCompra(
    {
      fila: { datos: c.datos, signo: c.signo, importes },
      ev: { proyecto, unidadNegocio: c.unidadNegocio },
      proveedor: c.proveedor,
      categoria: c.cuenta,
      otrosTributos: c.cuentaOt,
      formaDePago: c.formaDePago,
    },
    neutras,
  );
  return r.ok ? { ok: true, lineas: r.asiento.lineas } : { ok: false, error: r.error };
}

/** Las diferencias entre el asiento Vigente de una Compra y lo que su Compra guardada dice (vacío = coinciden). */
export function diferenciasAsientoCompra(c: CompraGuardadaContable, guardadas: readonly LineaGuardada[], cuentas: readonly CuentaContable[]): string[] {
  const esperado = lineasEsperadasCompra(c, cuentas);
  if (!esperado.ok) return [`no se puede armar el asiento que corresponde a la compra: ${esperado.error}`];
  return compararLineas(esperado.lineas, guardadas, "compra");
}
