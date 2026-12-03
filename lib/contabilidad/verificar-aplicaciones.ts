/**
 * Cruces entre Aplicaciones y sus comprobantes (CC-F6-06b), para `setup:tesoreria-contabilidad --verify`.
 * Puro y sin I/O (lo importa el script con `--experimental-strip-types` y scripts/lib/ts-paths.mjs).
 */
import { agruparPorComprobante, type AplicacionGuardada, type TipoComprobante } from "./aplicaciones";
import { saldoDeComprobante, type ComprobanteParaSaldo } from "./saldo-comprobante";

export interface ComprobanteVerificado extends ComprobanteParaSaldo {
  /** ¿Es de los nuevos y tiene que tener asiento? (con «Categoría cuenta», o Venta de una Factura A). */
  requiereAsiento: boolean;
  vigente: boolean;
}

const pesos = (c: number) => (c / 100).toFixed(2);

/** Los problemas encontrados, cada uno con los IDs de los registros (vacío = todo bien). */
export function problemasDeAplicaciones(filas: readonly AplicacionGuardada[], comprobantes: readonly ComprobanteVerificado[]): string[] {
  const out: string[] = [];
  const porId = new Map(comprobantes.map((c) => [`${c.tipo}:${c.id}`, c]));
  const nombre = (t: TipoComprobante) => (t === "venta" ? "Venta" : "Compra");
  for (const tipo of ["venta", "compra"] as const) {
    for (const [id, suyas] of agruparPorComprobante(tipo, filas)) {
      const ids = suyas.map((f) => f.id).join(", ");
      const c = porId.get(`${tipo}:${id}`);
      const quien = `${nombre(tipo)} ${id} (aplicaciones ${ids})`;
      if (!c) {
        out.push(`${quien}: el comprobante no existe`);
        continue;
      }
      const s = saldoDeComprobante(c, suyas);
      const aplicado = suyas.reduce((n, f) => n + f.importe, 0);
      if (c.signo === -1) out.push(`${quien}: es una nota de crédito (no admite aplicaciones)`);
      else if (s.contado) out.push(`${quien}: es una compra de contado (no admite aplicaciones)`);
      else if (c.signo !== 1 || s.moneda === null || s.total === null) out.push(`${quien}: no se puede determinar su Total en su moneda`);
      else if (aplicado > s.total) out.push(`${quien}: lo aplicado (${pesos(aplicado)}) supera su Total (${pesos(s.total)} ${s.moneda})`);
      if (c.requiereAsiento && !c.vigente) out.push(`${quien}: no tiene asiento Vigente`);
    }
  }
  const movimientos = new Map<string, AplicacionGuardada[]>();
  for (const f of filas) movimientos.set(f.movimiento, [...(movimientos.get(f.movimiento) ?? []), f]);
  for (const [movimiento, suyas] of movimientos) {
    const quien = `Movimiento ${movimiento} (aplicaciones ${suyas.map((f) => f.id).join(", ")})`;
    const tipos = new Set(suyas.map((f) => (f.venta ? "venta" : "compra")));
    if (tipos.size > 1) out.push(`${quien}: mezcla ventas y compras (es cobranza o pago, no las dos)`);
    const monedas = new Set(
      suyas.map((f) => {
        const c = porId.get(f.venta ? `venta:${f.venta}` : `compra:${f.compra}`);
        return c ? saldoDeComprobante(c, []).moneda : null;
      }),
    );
    monedas.delete(null);
    if (monedas.size > 1) out.push(`${quien}: aplica a comprobantes de monedas distintas (${[...monedas].join(" y ")})`);
  }
  return out;
}
