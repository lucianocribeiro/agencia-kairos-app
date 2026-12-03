/**
 * Integridad Venta ↔ asiento (CC-F6-04c), para `npm run setup:asientos -- --verify`. Puro y sin I/O.
 * Lo importa el script con `node --experimental-strip-types` y el hook de `scripts/lib/ts-paths.mjs`
 * (por eso solo importa módulos puros, sin `server-only`).
 *
 * Para cada Venta con «Categoría cuenta» y un asiento Vigente, se vuelven a armar las líneas esperadas
 * con `armarAsientoVenta` desde lo GUARDADO en la Venta (columnas ARCA, signo del Tipo de comprobante,
 * cuentas, Proyecto, UN efectiva y Cliente) y se comparan con las líneas guardadas: cuenta, Debe, Haber,
 * moneda original, importe original, TC, UN, Proyecto, Cliente (y Proveedor vacío). Una diferencia es una
 * edición a medias (la Venta cambió y el asiento no, o al revés) o una edición a mano.
 *
 * No vuelve a correr las reglas de las cuentas sobre el pasado: una cuenta que después se pasó a
 * Inactiva, dejó de ser imputable, empezó a pedir UN o Proyecto o pasó a Regularizadora NO es una
 * diferencia (está permitido a propósito, ver «Motor contable»). Solo se comparan importes y links.
 */
import { toCents } from "@/lib/ventas-compras/money";
import { calcularImportes, tcAplicado } from "@/lib/ventas-compras/rules";
import type { Dato, ProyectoCtx } from "@/lib/ventas-compras/types";

import type { CuentaContable, Linea } from "./asientos";
import { armarAsientoVenta } from "./ventas";

/** Una Venta tal como está guardada (IDs de los links). */
export interface VentaGuardadaContable {
  id: string;
  /** Columnas ARCA por clave (columns.ts): fecha, moneda, tipoCambio, impTotal, totalIva, otrosTributos, … */
  datos: Record<string, Dato>;
  /** Signo del Tipo de comprobante (1, −1; 0 si no se reconoce). */
  signo: number;
  cuenta: string;
  cuentaOt: string | null;
  proyecto: string | null;
  /** UN efectiva: la guardada o, si está vacía, la del Proyecto (como `evaluar`). */
  unidadNegocio: string | null;
  cliente: string | null;
}

/** Una línea guardada (importes en pesos, como en Airtable). */
export interface LineaGuardada {
  orden: number | null;
  cuenta: string | null;
  debe: number | null;
  haber: number | null;
  monedaOriginal: string | null;
  importeOriginal: number | null;
  tc: number | null;
  unidadNegocio: string | null;
  proyecto: string | null;
  cliente: string | null;
  proveedor: string | null;
}

const num = (v: Dato | undefined) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const centavos = (v: number | null) => (v === null ? null : toCents(v));
const texto = (v: unknown) => (v === null || v === undefined || v === "" ? "(vacío)" : String(v));

/** Las líneas que la Venta debería tener, o el motivo por el que no se pueden armar. */
export function lineasEsperadasVenta(v: VentaGuardadaContable, cuentas: readonly CuentaContable[]): { ok: true; lineas: Linea[] } | { ok: false; error: string } {
  // Las reglas de las cuentas (Activa, imputable, Requiere UN/Proyecto) no se vuelven a exigir sobre el pasado.
  const neutras = cuentas.map((c) => ({ ...c, imputable: true, estado: "Activa" as const, requiereUN: false, requiereProyecto: false, regularizadora: false }));
  const tc = tcAplicado(num(v.datos.tipoCambio));
  const importes = calcularImportes(num(v.datos.impTotal), num(v.datos.totalIva), num(v.datos.otrosTributos), tc, v.signo);
  const proyecto = v.proyecto ? ({ id: v.proyecto } as ProyectoCtx) : null;
  const r = armarAsientoVenta(
    {
      fila: { datos: v.datos, signo: v.signo, importes },
      ev: { proyecto, unidadNegocio: v.unidadNegocio, cliente: v.cliente ? { id: v.cliente, nombre: "" } : null },
      categoria: v.cuenta,
      otrosTributos: v.cuentaOt,
    },
    neutras,
  );
  return r.ok ? { ok: true, lineas: r.asiento.lineas } : { ok: false, error: r.error };
}

/**
 * Las diferencias entre el asiento Vigente de una Venta y lo que su Venta guardada dice (vacío = coinciden).
 * Las líneas se comparan por Orden.
 */
export function diferenciasAsientoVenta(v: VentaGuardadaContable, guardadas: readonly LineaGuardada[], cuentas: readonly CuentaContable[]): string[] {
  const esperado = lineasEsperadasVenta(v, cuentas);
  if (!esperado.ok) return [`no se puede armar el asiento que corresponde a la venta: ${esperado.error}`];
  return compararLineas(esperado.lineas, guardadas);
}

/**
 * Las diferencias entre las líneas esperadas (centavos, de `armarAsientoVenta`) y las guardadas (pesos),
 * por Orden. Vacío = coinciden. La usan `--verify` y la edición (para saber si el asiento está al día).
 */
export function compararLineas(esperadas: readonly Linea[], guardadas: readonly LineaGuardada[], comprobante: "venta" | "compra" | "cobranza" = "venta"): string[] {
  const ordenadas = [...guardadas].sort((a, b) => (a.orden ?? Number.MAX_SAFE_INTEGER) - (b.orden ?? Number.MAX_SAFE_INTEGER));
  if (ordenadas.length !== esperadas.length) return [`tiene ${ordenadas.length} líneas y la ${comprobante} pide ${esperadas.length}`];
  const out: string[] = [];
  esperadas.forEach((e, i) => {
    const g = ordenadas[i];
    const pares: [string, unknown, unknown][] = [
      ["Orden", g.orden, e.orden],
      ["Cuenta", g.cuenta, e.cuenta],
      ["Debe", centavos(g.debe), e.debe],
      ["Haber", centavos(g.haber), e.haber],
      ["Moneda original", g.monedaOriginal, e.monedaOriginal],
      ["Importe original", centavos(g.importeOriginal), e.importeOriginal],
      ["TC", g.tc, e.tc],
      ["UN", g.unidadNegocio, e.unidadNegocio],
      ["Proyecto", g.proyecto, e.proyecto],
      ["Cliente", g.cliente, e.cliente],
      ["Proveedor", g.proveedor, e.proveedor],
    ];
    for (const [campo, tiene, pide] of pares) if (texto(tiene) !== texto(pide)) out.push(`línea ${i + 1}: ${campo} ${texto(tiene)} (la ${comprobante} pide ${texto(pide)})`);
  });
  return out;
}
