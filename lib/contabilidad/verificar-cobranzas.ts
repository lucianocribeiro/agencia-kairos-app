/**
 * Integridad de las cobranzas (CC-F6-06c1), para `npm run setup:tesoreria-contabilidad -- --verify`.
 * Puro y sin I/O (lo importa el script con `--experimental-strip-types` y scripts/lib/ts-paths.mjs).
 *
 * Por cada movimiento con «Tipo contable» = Cobranza: un solo asiento Vigente; «Cuenta contable» (una, de
 * Caja y Bancos) y Cliente; Aplicaciones a Ventas de ese Cliente y de una sola moneda; y el asiento igual al
 * que arma `armarAsientoCobranza` desde el movimiento, sus Aplicaciones y las retenciones leídas del propio
 * asiento (líneas completas). Ahí se controlan también las tolerancias D2 y D3.
 *
 * `motivosDeCobranzaIncompleta` la usan también el alta y los pendientes (no se le cobra de nuevo a un Cliente
 * con una cobranza incompleta).
 *
 * Como en Ventas y Compras, no se vuelven a exigir sobre el pasado las reglas de las cuentas (Activa,
 * imputable, Requiere UN o Proyecto).
 */
import { toCents } from "@/lib/ventas-compras/money";

import { esImporteGuardado, type AplicacionGuardada } from "./aplicaciones";
import type { CuentaContable } from "./asientos";
import { porVenta, retencionesDeLineas } from "./cobranzas";
import { CUENTAS_SISTEMA } from "./cuentas-sistema";
import { saldoDeComprobante, type ComprobanteParaSaldo } from "./saldo-comprobante";
import { armarAsientoCobranza } from "./tesoreria";
import { monedaYTcDeVenta } from "./ventas";
import { compararLineas, type LineaGuardada } from "./verificar-ventas";

export interface MovimientoCobranza {
  id: string;
  fecha: unknown;
  movimiento: unknown;
  importe: unknown;
  tcAsignado: unknown;
  /** IDs de los links, tal como están guardados. */
  cuentaContable: readonly string[];
  cliente: readonly string[];
}

export interface AsientoDeMovimiento {
  id: string;
  movimiento: string;
  fecha: unknown;
  origen: unknown;
  estado: unknown;
  lineas: LineaGuardada[];
}

export interface VentaDeCobranza extends ComprobanteParaSaldo {
  cliente: string | null;
}

const pesos = (c: number) => (c / 100).toFixed(2);

/**
 * Las tres formas de una cobranza INCOMPLETA (null = esa está bien): sin un único asiento Vigente, sin
 * Aplicaciones, o con lo aplicado distinto de lo que su asiento acredita en Deudores por ventas.
 */
export function motivosDeCobranzaIncompleta(
  vigentes: readonly { lineas: readonly Pick<LineaGuardada, "cuenta" | "importeOriginal">[] }[],
  filas: readonly { importe: number }[],
  deudores: string | undefined,
): { asiento: string | null; aplicaciones: string | null; deudores: string | null } {
  const asiento = vigentes.length === 1 ? null : vigentes.length === 0 ? "no tiene asiento Vigente" : "tiene más de un asiento Vigente";
  const aplicaciones = filas.length > 0 ? null : "no tiene Aplicaciones";
  let descuadre: string | null = null;
  if (!asiento && !aplicaciones) {
    const acreditado = vigentes[0].lineas.filter((l) => l.cuenta === deudores).reduce((n, l) => n + toCents(l.importeOriginal ?? 0), 0);
    const aplicado = filas.reduce((n, f) => n + f.importe, 0);
    if (acreditado !== aplicado) descuadre = `lo aplicado (${pesos(aplicado)}) no coincide con lo acreditado en Deudores (${pesos(acreditado)})`;
  }
  return { asiento, aplicaciones, deudores: descuadre };
}

export function problemasDeCobranzas(
  movimientos: readonly MovimientoCobranza[],
  datos: { aplicaciones: readonly AplicacionGuardada[]; ventas: readonly VentaDeCobranza[]; asientos: readonly AsientoDeMovimiento[]; cuentas: readonly CuentaContable[] },
): string[] {
  const out: string[] = [];
  const ventas = new Map(datos.ventas.map((v) => [v.id, v]));
  const neutras = datos.cuentas.map((c) => ({ ...c, imputable: true, estado: "Activa" as const, requiereUN: false, requiereProyecto: false, regularizadora: false }));
  for (const m of movimientos) {
    const filas = datos.aplicaciones.filter((f) => f.movimiento === m.id);
    const vigentes = datos.asientos.filter((a) => a.movimiento === m.id && a.estado === "Vigente");
    const ids = [vigentes.length > 0 ? `asientos ${vigentes.map((a) => a.id).join(", ")}` : "", filas.length > 0 ? `aplicaciones ${filas.map((f) => f.id).join(", ")}` : ""].filter(Boolean).join("; ");
    const quien = `Cobranza ${m.id}${ids ? ` (${ids})` : ""}`;
    const propios: string[] = [];
    const mal = (t: string) => propios.push(`${quien}: ${t}`);

    const deudores = datos.cuentas.find((c) => c.codigo === CUENTAS_SISTEMA.deudoresPorVentas)?.id;
    const incompleta = motivosDeCobranzaIncompleta(vigentes, filas, deudores);
    if (incompleta.asiento) mal(incompleta.asiento);
    if (m.movimiento !== "Cobranza") mal("«Movimiento» no es Cobranza");
    const cuenta = m.cuentaContable.length === 1 ? datos.cuentas.find((c) => c.id === m.cuentaContable[0]) : undefined;
    if (m.cuentaContable.length !== 1) mal(m.cuentaContable.length === 0 ? "no tiene «Cuenta contable»" : "tiene más de una «Cuenta contable»");
    else if (!cuenta || !cuenta.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo)) mal("la «Cuenta contable» no es de Caja y Bancos");
    else if (cuenta.moneda !== "ARS" && cuenta.moneda !== "USD") mal("la «Cuenta contable» no es en pesos ni en dólares");
    const cliente = m.cliente.length === 1 ? m.cliente[0] : null;
    if (!cliente) mal("no tiene un Cliente");
    if (!esImporteGuardado(m.importe)) mal("el Importe no es un número mayor a 0 en centavos");

    if (incompleta.aplicaciones) mal(incompleta.aplicaciones);
    const monedas = new Set<string>();
    const comprobantes: { id: string; moneda: "ARS" | "USD"; total: number; tc: number; importe: number }[] = [];
    for (const f of porVenta(filas, (x) => x.venta ?? x.compra ?? "")) {
      if (!f.venta) {
        mal(`aplica a una compra (${f.compra})`);
        continue;
      }
      const v = ventas.get(f.venta);
      if (!v) {
        mal(`aplica a una venta que no existe (${f.venta})`);
        continue;
      }
      if (cliente && v.cliente !== cliente) mal(`la venta ${v.id} es de otro cliente`);
      const s = saldoDeComprobante(v, []);
      const tc = monedaYTcDeVenta(v.moneda, v.tipoCambio);
      if (s.moneda === null || s.total === null || "error" in tc) {
        mal(`de la venta ${v.id} no se puede determinar el Total, la moneda o el tipo de cambio`);
        continue;
      }
      monedas.add(s.moneda);
      comprobantes.push({ id: v.id, moneda: s.moneda, total: s.total, tc: tc.tc, importe: f.importe });
    }
    if (monedas.size > 1) mal("aplica a ventas de monedas distintas");

    if (propios.length === 0) {
      const asiento = vigentes[0];
      const caja = cuenta!;
      if (asiento.origen !== "Tesorería") mal(`el asiento ${asiento.id} no es de origen Tesorería`);
      if (asiento.fecha !== m.fecha) mal(`la fecha del asiento (${String(asiento.fecha)}) no es la del movimiento (${String(m.fecha)})`);
      if (incompleta.deudores) mal(incompleta.deudores);
      const r = armarAsientoCobranza(
        {
          fecha: String(m.fecha),
          cliente: { id: cliente!, nombre: "" },
          caja: { cuenta: caja.id, moneda: caja.moneda as "ARS" | "USD", importe: toCents(m.importe as number) },
          tcAsignado: typeof m.tcAsignado === "number" ? m.tcAsignado : null,
          retenciones: retencionesDeLineas(asiento.lineas, datos.cuentas),
          comprobantes: comprobantes.map((c) => ({ tipo: "venta" as const, id: c.id, moneda: c.moneda, total: c.total, aplicaciones: [], tercero: cliente, tcLibros: c.tc })),
          importes: comprobantes.map((c) => ({ id: c.id, importe: c.importe })),
        },
        neutras,
      );
      if (!r.ok) mal(`no se puede armar el asiento que corresponde: ${r.error}`);
      else for (const d of compararLineas(r.asiento.lineas, asiento.lineas, "cobranza")) mal(`asiento ${asiento.id}: ${d}`);
    }
    out.push(...propios);
  }
  return out;
}
