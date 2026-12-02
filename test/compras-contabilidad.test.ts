/**
 * Compras · base contable (CC-F6-05a): cuentas permitidas (Categoría, Otros Tributos, Forma de pago),
 * armarAsientoCompra (diseño A de moneda, espejo de Ventas) y monedaYTcDeCompra (la misma lógica que
 * Ventas, con test de paridad). Las cuentas salen del CSV real del Plan de cuentas
 * (scripts/data/plan-de-cuentas.csv), con la marca Regularizadora.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ASIENTO_MESSAGES, convertirAPesos, validarAsiento, type Linea } from "@/lib/contabilidad/asientos";
import {
  armarAsientoCompra,
  COMPRAS_CONTABLE_MESSAGES as M,
  cuentasCategoriaCompras,
  cuentasFormaDePago,
  cuentasOtrosTributosCompras,
  esDeContado,
  formaDePagoPorDefecto,
  monedaYTcDeCompra,
  motivoCategoriaCompra,
  motivoFormaDePago,
  motivoOtrosTributosCompra,
  type CompraParaAsiento,
  type CuentaCompra,
} from "@/lib/contabilidad/compras";
import { CUENTAS_SISTEMA } from "@/lib/contabilidad/cuentas-sistema";
import { rubroDe } from "@/lib/contabilidad/plan-de-cuentas";
import { monedaYTcDeVenta } from "@/lib/contabilidad/ventas";
import { calcularImportes, tcAplicado } from "@/lib/ventas-compras/rules";

// ── Plan de cuentas real (CSV) ───────────────────────────────────────────────

const idDe = (codigo: string) => `rec${codigo.replaceAll(".", "x")}`.padEnd(17, "0").slice(0, 17);
const PLAN: CuentaCompra[] = readFileSync("scripts/data/plan-de-cuentas.csv", "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => {
    const [codigo, , , imputable, , requiereUn, requiereProyecto, moneda, regularizadora, estado] = line.split("|");
    return {
      id: idDe(codigo),
      codigo,
      imputable: imputable === "S",
      estado: estado === "Activa" ? "Activa" : "Inactiva",
      moneda: moneda as CuentaCompra["moneda"],
      requiereUN: requiereUn === "S",
      requiereProyecto: requiereProyecto === "S",
      regularizadora: regularizadora === "S",
    };
  });
const porCodigo = (codigo: string) => PLAN.find((c) => c.codigo === codigo)!;
const SOFTWARE = porCodigo("5.2.1.06");
const HONORARIOS_EXT = porCodigo("5.1.1.01");
const EQUIPOS = porCodigo("1.2.1.01");
const IVA_CREDITO = porCodigo(CUENTAS_SISTEMA.ivaCreditoFiscal);
const PROVEEDORES = porCodigo(CUENTAS_SISTEMA.proveedores);
const TARJETAS = porCodigo(CUENTAS_SISTEMA.tarjetasDeCreditoAPagar);
const PERCEPCION_IVA = porCodigo(CUENTAS_SISTEMA.otrosTributosCompras[1]);
const CAJA_PESOS = PLAN.find((c) => c.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo) && c.imputable && c.moneda === "ARS")!;
const CAJA_USD = PLAN.find((c) => c.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo) && c.imputable && c.moneda === "USD")!;

/** Extras para los rechazos (no están en el plan real). */
const INACTIVA = { ...SOFTWARE, id: "recINACTIVA000001", codigo: "5.2.1.98", estado: "Inactiva" as const };
const SOLO_USD = { ...SOFTWARE, id: "recSOLOUSD0000001", codigo: "5.2.1.97", moneda: "USD" as const };
const CUENTAS: CuentaCompra[] = [...PLAN, INACTIVA, SOLO_USD];

const UN = "recUN000000000001";
const PROYECTO = { id: "recPROYECTO000001", codigo: "P-1", activo: true, cliente: null, unidadNegocio: UN };
const PROVEEDOR = "recPROVEEDOR00001";

/** Una compra como la deja la importación: columnas ARCA, signo e importes de calcularImportes. */
function compra(o: {
  total: number;
  iva?: number;
  otros?: number;
  signo?: 1 | -1;
  moneda?: string;
  tc?: number | null;
  categoria?: string | null;
  otrosTributos?: string | null;
  formaDePago?: string | null;
  conProyecto?: boolean;
  proveedor?: string | null;
}): CompraParaAsiento {
  const signo = o.signo ?? 1;
  const tc = o.tc ?? null;
  return {
    fila: {
      datos: { fecha: "2026-11-15", tipo: signo === 1 ? "1 - Factura A" : "3 - Nota de Crédito A", puntoVenta: 7, numeroDesde: 4567, denominacionEmisor: "Proveedor SRL", moneda: o.moneda ?? "$", tipoCambio: tc, impTotal: o.total, totalIva: o.iva ?? 0, otrosTributos: o.otros ?? 0 },
      signo,
      importes: calcularImportes(o.total, o.iva ?? 0, o.otros ?? 0, tcAplicado(tc), signo),
    },
    ev: { unidadNegocio: o.conProyecto === false ? null : UN, proyecto: o.conProyecto === false ? null : PROYECTO },
    proveedor: o.proveedor === undefined ? PROVEEDOR : o.proveedor,
    categoria: o.categoria === undefined ? SOFTWARE.id : o.categoria,
    otrosTributos: o.otrosTributos ?? null,
    formaDePago: o.formaDePago === undefined ? PROVEEDORES.id : o.formaDePago,
  };
}

function ok(c: CompraParaAsiento): Linea[] {
  const r = armarAsientoCompra(c, CUENTAS);
  if (!r.ok) throw new Error(r.error);
  // Siempre pasa el motor con origen Compra y balancea en centavos.
  expect(validarAsiento(r.asiento.lineas, { origen: "Compra" }, CUENTAS)).toEqual({ ok: true });
  expect(r.asiento.lineas.reduce((s, l) => s + l.debe, 0)).toBe(r.asiento.lineas.reduce((s, l) => s + l.haber, 0));
  return r.asiento.lineas;
}
const resumen = (lineas: Linea[]) => lineas.map((l) => [CUENTAS.find((c) => c.id === l.cuenta)!.codigo, l.debe, l.haber, l.monedaOriginal, l.importeOriginal, l.tc]);

// ── Verificación del plan (paso 0 del prompt) ────────────────────────────────

describe("Plan de cuentas real: lo que una compra puede usar", () => {
  it("ninguna cuenta de Categoría, IVA Crédito ni Otros Tributos acepta USD (todas ARS)", () => {
    const usadas = [...cuentasCategoriaCompras(PLAN), IVA_CREDITO, ...cuentasOtrosTributosCompras(PLAN)];
    expect(usadas.length).toBeGreaterThan(0);
    for (const c of usadas) expect(c.moneda, c.codigo).toBe("ARS");
  });

  it("Categoría: rubro 5, 1.2.x y 1.1.4.02 imputables, activas, en ARS y no regularizadoras (filtro independiente sobre el CSV)", () => {
    const esperadas = PLAN.filter(
      (c) =>
        (rubroDe(c.codigo) === 5 || c.codigo.startsWith(CUENTAS_SISTEMA.activoNoCorrientePrefijo) || c.codigo === CUENTAS_SISTEMA.gastosPagadosPorAdelantado) &&
        c.imputable &&
        c.estado === "Activa" &&
        c.moneda !== "USD" &&
        !c.regularizadora,
    ).map((c) => c.codigo);
    expect(cuentasCategoriaCompras(CUENTAS).map((c) => c.codigo)).toEqual(esperadas);
    // Lo que se revisó a mano en el CSV: 23 del rubro 5, 4 del Activo No Corriente (sin 1.2.1.99) y 1.1.4.02.
    expect(esperadas.filter((c) => rubroDe(c) === 5)).toHaveLength(23);
    expect(esperadas.filter((c) => c.startsWith(CUENTAS_SISTEMA.activoNoCorrientePrefijo))).toEqual(["1.2.1.01", "1.2.1.02", "1.2.1.03", "1.2.2.01"]);
    expect(esperadas).toContain(CUENTAS_SISTEMA.gastosPagadosPorAdelantado);
    expect(esperadas).toHaveLength(28);
  });

  it("Categoría: motivos de rechazo", () => {
    expect(motivoCategoriaCompra(porCodigo("4.1.1.01"))).toBe(M.categoriaRubro("4.1.1.01"));
    expect(motivoCategoriaCompra(porCodigo("1.1.4.01"))).toBe(M.categoriaRubro("1.1.4.01"));
    expect(motivoCategoriaCompra(porCodigo("6.1.1.01"))).toBe(M.categoriaRubro("6.1.1.01"));
    expect(motivoCategoriaCompra(porCodigo("5.2"))).toBe(M.categoriaNoImputable("5.2"));
    expect(motivoCategoriaCompra(INACTIVA)).toBe(M.categoriaInactiva("5.2.1.98"));
    expect(motivoCategoriaCompra(SOLO_USD)).toBe(M.categoriaSoloUsd("5.2.1.97"));
    expect(motivoCategoriaCompra(porCodigo("1.2.1.99"))).toBe(M.categoriaRegularizadora("1.2.1.99"));
    // CC-F6-05a-FIX: sin la marca leída (undefined o null) se RECHAZA (fail closed), también en una cuenta normal.
    const sinMarca = (c: CuentaCompra, v: undefined | null) => ({ ...c, regularizadora: v }) as unknown as CuentaCompra;
    for (const v of [undefined, null]) {
      expect(motivoCategoriaCompra(sinMarca(porCodigo("1.2.1.99"), v))).toBe(M.categoriaSinMarcaRegularizadora("1.2.1.99"));
      expect(motivoCategoriaCompra(sinMarca(SOFTWARE, v))).toBe(M.categoriaSinMarcaRegularizadora(SOFTWARE.codigo));
    }
    const { regularizadora: _omitida, ...sinCampo } = SOFTWARE;
    void _omitida;
    expect(motivoCategoriaCompra(sinCampo as CuentaCompra)).toBe(M.categoriaSinMarcaRegularizadora(SOFTWARE.codigo));
    expect(cuentasCategoriaCompras([sinMarca(SOFTWARE, undefined), sinMarca(EQUIPOS, null), SOFTWARE])).toEqual([SOFTWARE]);
    // Un valor que no es booleano tampoco pasa.
    expect(motivoCategoriaCompra({ ...SOFTWARE, regularizadora: "N" } as unknown as CuentaCompra)).toBe(M.categoriaSinMarcaRegularizadora(SOFTWARE.codigo));
    expect(motivoCategoriaCompra(SOFTWARE)).toBeNull();
  });

  it("armarAsientoCompra con la marca Regularizadora: 1.2.1.99 sin marca o marcada → rechazado; una cuenta normal con false → aceptado", () => {
    const conMarca = (codigo: string, v: unknown) => CUENTAS.map((c) => (c.codigo === codigo ? ({ ...c, regularizadora: v } as unknown as CuentaCompra) : c));
    const amort = porCodigo("1.2.1.99");
    const c = compra({ total: 1210, iva: 210, categoria: amort.id });
    expect(armarAsientoCompra(c, conMarca("1.2.1.99", undefined))).toEqual({ ok: false, error: M.categoriaSinMarcaRegularizadora("1.2.1.99") });
    expect(armarAsientoCompra(c, conMarca("1.2.1.99", null))).toEqual({ ok: false, error: M.categoriaSinMarcaRegularizadora("1.2.1.99") });
    expect(armarAsientoCompra(c, conMarca("1.2.1.99", true))).toEqual({ ok: false, error: M.categoriaRegularizadora("1.2.1.99") });
    // Una cuenta normal sin marca también se rechaza; con false, se arma.
    expect(armarAsientoCompra(compra({ total: 1210, iva: 210 }), conMarca(SOFTWARE.codigo, undefined))).toEqual({ ok: false, error: M.categoriaSinMarcaRegularizadora(SOFTWARE.codigo) });
    expect(SOFTWARE.regularizadora).toBe(false);
    expect(resumen(ok(compra({ total: 1210, iva: 210 })))[0]).toEqual([SOFTWARE.codigo, 100000, 0, "ARS", 100000, 1]);
  });

  it("Otros Tributos: exactamente los 8 de CUENTAS_SISTEMA.otrosTributosCompras (1.1.3.xx, nunca 1.1.3.01)", () => {
    expect(cuentasOtrosTributosCompras(CUENTAS).map((c) => c.codigo)).toEqual([...CUENTAS_SISTEMA.otrosTributosCompras]);
    expect(motivoOtrosTributosCompra(IVA_CREDITO)).toBe(M.otrosTributosNoPermitida(IVA_CREDITO.codigo));
    expect(motivoOtrosTributosCompra({ ...PERCEPCION_IVA, estado: "Inactiva" })).toBe(M.otrosTributosInactiva(PERCEPCION_IVA.codigo));
  });

  it("Forma de pago: Caja y Bancos imputables, Proveedores y Tarjetas (con su Moneda real)", () => {
    const esperadas = PLAN.filter((c) => (c.codigo.startsWith(CUENTAS_SISTEMA.cajaYBancosPrefijo) || c.codigo === CUENTAS_SISTEMA.proveedores || c.codigo === CUENTAS_SISTEMA.tarjetasDeCreditoAPagar) && c.imputable && c.estado === "Activa");
    expect(cuentasFormaDePago(CUENTAS).map((c) => c.codigo)).toEqual(esperadas.map((c) => c.codigo));
    expect(Object.fromEntries(esperadas.map((c) => [c.codigo, c.moneda]))).toEqual({
      "1.1.1.01": "ARS",
      "1.1.1.02": "USD",
      "1.1.1.03": "ARS",
      "1.1.1.04": "USD",
      "1.1.1.05": "ARS",
      "1.1.1.06": "ARS",
      "1.1.1.07": "ARS",
      "1.1.1.08": "ARS",
      [CUENTAS_SISTEMA.proveedores]: "Ambas",
      [CUENTAS_SISTEMA.tarjetasDeCreditoAPagar]: "Ambas",
    });
    // Con la moneda del comprobante: USD → USD o Ambas; ARS → ARS o Ambas.
    expect(cuentasFormaDePago(CUENTAS, "USD").map((c) => c.moneda).every((m) => m !== "ARS")).toBe(true);
    expect(cuentasFormaDePago(CUENTAS, "ARS").map((c) => c.moneda).every((m) => m !== "USD")).toBe(true);
    expect(motivoFormaDePago(CAJA_PESOS, "USD")).toBe(M.formaDePagoMoneda);
    expect(motivoFormaDePago(CAJA_USD, "ARS")).toBe(M.formaDePagoMoneda);
    expect(motivoFormaDePago(SOFTWARE)).toBe(M.formaDePagoNoPermitida(SOFTWARE.codigo));
    expect(motivoFormaDePago(porCodigo("1.1.1"))).toBe(M.formaDePagoNoPermitida("1.1.1")); // el título del grupo no es del grupo
    expect(motivoFormaDePago({ ...CAJA_PESOS, imputable: false })).toBe(M.formaDePagoInactiva(CAJA_PESOS.codigo));
    expect(motivoFormaDePago({ ...PROVEEDORES, estado: "Inactiva" })).toBe(M.formaDePagoInactiva(PROVEEDORES.codigo));
    expect(M.formaDePagoMoneda).toBe("La forma de pago no acepta la moneda del comprobante.");
  });

  it("esDeContado: solo Caja y Bancos; la Forma de pago por defecto es Proveedores (por CUENTAS_SISTEMA)", () => {
    expect(esDeContado(CAJA_PESOS)).toBe(true);
    expect(esDeContado(CAJA_USD)).toBe(true);
    expect(esDeContado(PROVEEDORES)).toBe(false);
    expect(esDeContado(TARJETAS)).toBe(false);
    expect(formaDePagoPorDefecto(CUENTAS)).toBe(PROVEEDORES);
    expect(formaDePagoPorDefecto(CUENTAS, "USD")).toBe(PROVEEDORES);
    expect(formaDePagoPorDefecto(CUENTAS.filter((c) => c.codigo !== CUENTAS_SISTEMA.proveedores))).toBeNull();
  });
});

// ── armarAsientoCompra ───────────────────────────────────────────────────────

describe("armarAsientoCompra · pesos", () => {
  it("Factura con IVA a Proveedores: Categoría (UN y Proyecto) = Neto; IVA Crédito = IVA; Proveedores (con Proveedor) = Total; datos de origen", () => {
    const r = armarAsientoCompra(compra({ total: 1210, iva: 210 }), CUENTAS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.asiento).toMatchObject({ origen: { origen: "Compra" }, fecha: "2026-11-15", clase: "Normal", concepto: "Compra · Factura A 00007-00004567 · Proveedor SRL" });
    expect(resumen(r.asiento.lineas)).toEqual([
      [SOFTWARE.codigo, 100000, 0, "ARS", 100000, 1],
      [IVA_CREDITO.codigo, 21000, 0, "ARS", 21000, 1],
      [PROVEEDORES.codigo, 0, 121000, "ARS", 121000, 1],
    ]);
    const [c, i, p] = r.asiento.lineas;
    expect([c.proveedor, c.unidadNegocio, c.proyecto, c.cliente]).toEqual([null, UN, PROYECTO.id, null]);
    expect([i.proveedor, i.unidadNegocio, i.proyecto]).toEqual([null, null, null]);
    expect([p.proveedor, p.unidadNegocio, p.proyecto, p.cliente]).toEqual([PROVEEDOR, null, null, null]);
    expect(r.asiento.lineas.map((l) => l.orden)).toEqual([1, 2, 3]);
  });

  it("sin IVA: la línea de IVA Crédito no va → 2 líneas", () => {
    expect(resumen(ok(compra({ total: 500 })))).toEqual([
      [SOFTWARE.codigo, 50000, 0, "ARS", 50000, 1],
      [PROVEEDORES.codigo, 0, 50000, "ARS", 50000, 1],
    ]);
  });

  it("con Otros Tributos: Debe en la cuenta elegida; Neto = Total − IVA − OT", () => {
    expect(resumen(ok(compra({ total: 1240, iva: 210, otros: 30, otrosTributos: PERCEPCION_IVA.id })))).toEqual([
      [SOFTWARE.codigo, 100000, 0, "ARS", 100000, 1],
      [IVA_CREDITO.codigo, 21000, 0, "ARS", 21000, 1],
      [PERCEPCION_IVA.codigo, 3000, 0, "ARS", 3000, 1],
      [PROVEEDORES.codigo, 0, 124000, "ARS", 124000, 1],
    ]);
  });

  it("Otros Tributos = Total: sin línea de Categoría (2 líneas), pero la Categoría se exige igual (como en Ventas)", () => {
    expect(resumen(ok(compra({ total: 30, otros: 30, otrosTributos: PERCEPCION_IVA.id })))).toEqual([
      [PERCEPCION_IVA.codigo, 3000, 0, "ARS", 3000, 1],
      [PROVEEDORES.codigo, 0, 3000, "ARS", 3000, 1],
    ]);
    expect(armarAsientoCompra(compra({ total: 30, otros: 30, otrosTributos: PERCEPCION_IVA.id, categoria: null }), CUENTAS)).toEqual({ ok: false, error: M.sinCategoria });
  });

  it("nota de crédito (Signo −1): las mismas líneas con Debe y Haber invertidos; el Proveedor sigue en Proveedores", () => {
    const fac = ok(compra({ total: 1240, iva: 210, otros: 30, otrosTributos: PERCEPCION_IVA.id }));
    const nc = ok(compra({ total: 1240, iva: 210, otros: 30, otrosTributos: PERCEPCION_IVA.id, signo: -1 }));
    expect(nc.map((l) => [l.cuenta, l.debe, l.haber])).toEqual(fac.map((l) => [l.cuenta, l.haber, l.debe]));
    expect(nc[3].proveedor).toBe(PROVEEDOR);
  });

  it("de contado (Caja $) y con tarjeta: Haber en esa cuenta, sin Proveedor en la línea (solo Proveedores lo exige)", () => {
    const contado = ok(compra({ total: 1210, iva: 210, formaDePago: CAJA_PESOS.id }));
    expect(resumen(contado)[2]).toEqual([CAJA_PESOS.codigo, 0, 121000, "ARS", 121000, 1]);
    expect(contado[2].proveedor).toBeNull();
    const tarjeta = ok(compra({ total: 1210, iva: 210, formaDePago: TARJETAS.id, proveedor: null }));
    expect(resumen(tarjeta)[2]).toEqual([TARJETAS.codigo, 0, 121000, "ARS", 121000, 1]);
  });

  it("Proveedores sin Proveedor: lo rechaza validarAsiento (regla 8)", () => {
    expect(armarAsientoCompra(compra({ total: 1210, iva: 210, proveedor: null }), CUENTAS)).toEqual({ ok: false, regla: 8, linea: 3, error: ASIENTO_MESSAGES.requiereProveedor(3) });
  });

  it("Categoría de bienes de uso (1.2.x) y de gastos pagados por adelantado (1.1.4.02)", () => {
    expect(resumen(ok(compra({ total: 1210, iva: 210, categoria: EQUIPOS.id })))[0]).toEqual([EQUIPOS.codigo, 100000, 0, "ARS", 100000, 1]);
    expect(resumen(ok(compra({ total: 100, categoria: porCodigo(CUENTAS_SISTEMA.gastosPagadosPorAdelantado).id })))[0][0]).toBe(CUENTAS_SISTEMA.gastosPagadosPorAdelantado);
  });

  it("la Asignación (Corporativo / SK / LR) nunca cambia el asiento", () => {
    const base = compra({ total: 1240, iva: 210, otros: 30, otrosTributos: PERCEPCION_IVA.id });
    const lineas = ok(base);
    for (const asignacion of ["Corporativo", "SK", "LR"]) expect(ok({ ...base, asignacion } as CompraParaAsiento)).toEqual(lineas);
  });

  it("redondeo: Neto = Total − IVA − OT en centavos (nunca recalculado); cada asiento balancea", () => {
    const c = compra({ total: 100.01, iva: 17.36, otros: 0.01, otrosTributos: PERCEPCION_IVA.id });
    const l = ok(c);
    expect(l[0].debe).toBe(10001 - 1736 - 1);
    expect(l[0].debe).toBe(c.fila.importes.neto);
  });
});

describe("armarAsientoCompra · USD (diseño A: solo la Forma de pago en USD)", () => {
  it("Proveedores (Ambas) en USD con el Imp. Total y el TC del comprobante; Categoría, IVA Crédito y OT en ARS con TC 1", () => {
    const lineas = ok(compra({ total: 121.06, iva: 21.01, moneda: "DOL", tc: 1050.25 }));
    expect(resumen(lineas)).toEqual([
      [SOFTWARE.codigo, 10507752, 0, "ARS", 10507752, 1],
      [IVA_CREDITO.codigo, 2206575, 0, "ARS", 2206575, 1],
      [PROVEEDORES.codigo, 0, 12714327, "USD", 12106, 1050.25],
    ]);
    expect(convertirAPesos(12106, 1050.25)).toBe(12714327);
  });

  it("con OT en USD: OT en ARS; Caja U$S y Tarjetas (Ambas) aceptan USD", () => {
    const l = ok(compra({ total: 124, iva: 21, otros: 3, moneda: "USD", tc: 1000, otrosTributos: PERCEPCION_IVA.id, formaDePago: CAJA_USD.id }));
    expect(resumen(l)).toEqual([
      [SOFTWARE.codigo, 10000000, 0, "ARS", 10000000, 1],
      [IVA_CREDITO.codigo, 2100000, 0, "ARS", 2100000, 1],
      [PERCEPCION_IVA.codigo, 300000, 0, "ARS", 300000, 1],
      [CAJA_USD.codigo, 0, 12400000, "USD", 12400, 1000],
    ]);
    expect(resumen(ok(compra({ total: 100, moneda: "USD", tc: 1000, formaDePago: TARJETAS.id })))[1]).toEqual([TARJETAS.codigo, 0, 10000000, "USD", 10000, 1000]);
  });

  it("nota de crédito en USD: invertida, la Forma de pago sigue en USD", () => {
    const l = ok(compra({ total: 121.06, iva: 21.01, moneda: "DOL", tc: 1050.25, signo: -1 }));
    expect(l[2]).toMatchObject({ debe: 12714327, haber: 0, monedaOriginal: "USD", importeOriginal: 12106, tc: 1050.25, proveedor: PROVEEDOR });
  });

  it("la Forma de pago tiene que aceptar la moneda del comprobante (USD con Caja $, pesos con Caja U$S → error, ninguna línea)", () => {
    expect(armarAsientoCompra(compra({ total: 100, moneda: "DOL", tc: 1000, formaDePago: CAJA_PESOS.id }), CUENTAS)).toEqual({ ok: false, error: M.formaDePagoMoneda });
    expect(armarAsientoCompra(compra({ total: 100, formaDePago: CAJA_USD.id }), CUENTAS)).toEqual({ ok: false, error: M.formaDePagoMoneda });
  });

  it("grilla de redondeo (Neto USD 100,00 a 103,99, IVA 21 %, 4 TC): todos pasan validarAsiento y balancean", () => {
    let casos = 0;
    for (const tc of [1050.25, 1234.5678, 987.1234, 1000.5]) {
      for (let neto = 10000; neto < 10400; neto++) {
        const iva = Math.round(neto * 0.21);
        const r = armarAsientoCompra(compra({ total: (neto + iva) / 100, iva: iva / 100, moneda: "DOL", tc }), CUENTAS);
        expect(r.ok, `neto ${neto} TC ${tc}`).toBe(true);
        if (!r.ok) continue;
        expect(r.asiento.lineas.reduce((s, x) => s + x.debe - x.haber, 0)).toBe(0);
        casos++;
      }
    }
    expect(casos).toBe(1600);
  });

  it("TC con más de 4 decimales: lo rechaza la regla 7 (no se redondea)", () => {
    expect(armarAsientoCompra(compra({ total: 121, iva: 21, moneda: "DOL", tc: 1050.123456 }), CUENTAS)).toMatchObject({ ok: false, regla: 7, error: ASIENTO_MESSAGES.tcInvalido(3) });
  });
});

describe("armarAsientoCompra · rechazos", () => {
  it.each([
    ["Categoría de ingresos", { categoria: porCodigo("4.1.1.01").id }, M.categoriaRubro("4.1.1.01")],
    ["Categoría del rubro 6", { categoria: porCodigo(CUENTAS_SISTEMA.cajaB).id }, M.categoriaRubro(CUENTAS_SISTEMA.cajaB)],
    ["Categoría inactiva", { categoria: INACTIVA.id }, M.categoriaInactiva("5.2.1.98")],
    ["Categoría no imputable", { categoria: porCodigo("5.2").id }, M.categoriaNoImputable("5.2")],
    ["Categoría solo USD", { categoria: SOLO_USD.id }, M.categoriaSoloUsd("5.2.1.97")],
    ["Categoría regularizadora", { categoria: porCodigo("1.2.1.99").id }, M.categoriaRegularizadora("1.2.1.99")],
    ["sin Categoría", { categoria: null }, M.sinCategoria],
    ["Categoría inexistente", { categoria: "recNOEXISTE000001" }, M.cuentaNoExiste],
    ["sin Forma de pago", { formaDePago: null }, M.sinFormaDePago],
    ["Forma de pago que no es de pago", { formaDePago: SOFTWARE.id }, M.formaDePagoNoPermitida(SOFTWARE.codigo)],
    ["Forma de pago inexistente", { formaDePago: "recNOEXISTE000001" }, M.cuentaNoExiste],
  ])("%s", (_, extra, error) => {
    expect(armarAsientoCompra(compra({ total: 1210, iva: 210, ...extra }), CUENTAS)).toEqual({ ok: false, error });
  });

  it("Otros Tributos ≠ 0 sin cuenta, o en una cuenta que no es de la lista de Compras", () => {
    expect(armarAsientoCompra(compra({ total: 1240, iva: 210, otros: 30 }), CUENTAS)).toEqual({ ok: false, error: M.faltaCuentaOtrosTributos });
    expect(armarAsientoCompra(compra({ total: 1240, iva: 210, otros: 30, otrosTributos: IVA_CREDITO.id }), CUENTAS)).toEqual({ ok: false, error: M.otrosTributosNoPermitida(IVA_CREDITO.codigo) });
  });

  it("5.1.1.01 sin UN ni Proyecto: lo rechaza validarAsiento (regla 6) en la línea de la Categoría", () => {
    expect(armarAsientoCompra(compra({ total: 1210, iva: 210, conProyecto: false, categoria: HONORARIOS_EXT.id }), CUENTAS)).toEqual({ ok: false, regla: 6, linea: 1, error: ASIENTO_MESSAGES.requiereUN(1, "5.1.1.01") });
    const soloUn = compra({ total: 1210, iva: 210, categoria: HONORARIOS_EXT.id });
    expect(armarAsientoCompra({ ...soloUn, ev: { unidadNegocio: UN, proyecto: null } }, CUENTAS)).toEqual({ ok: false, regla: 6, linea: 1, error: ASIENTO_MESSAGES.requiereProyecto(1, "5.1.1.01") });
    expect(ok(compra({ total: 1210, iva: 210, categoria: HONORARIOS_EXT.id }))).toHaveLength(3);
  });

  it("tipo no reconocido, sin fecha, moneda no soportada, Total 0 e importes incoherentes", () => {
    const base = compra({ total: 1210, iva: 210 });
    expect(armarAsientoCompra({ ...base, fila: { ...base.fila, signo: 0 } }, CUENTAS)).toEqual({ ok: false, error: M.tipoNoReconocido });
    expect(armarAsientoCompra({ ...base, fila: { ...base.fila, datos: { ...base.fila.datos, fecha: null } } }, CUENTAS)).toEqual({ ok: false, error: M.sinFecha });
    expect(armarAsientoCompra(compra({ total: 100, moneda: "EUR", tc: 1100 }), CUENTAS)).toEqual({ ok: false, error: M.monedaNoSoportada("EUR") });
    expect(armarAsientoCompra(compra({ total: 0 }), CUENTAS)).toEqual({ ok: false, error: M.importeCero });
    expect(armarAsientoCompra(compra({ total: 100, iva: 150 }), CUENTAS)).toEqual({ ok: false, error: M.importesInconsistentes });
    const usdSinImporte = compra({ total: 100, moneda: "DOL", tc: 1000 });
    expect(armarAsientoCompra({ ...usdSinImporte, fila: { ...usdSinImporte.fila, datos: { ...usdSinImporte.fila.datos, impTotal: null } } }, CUENTAS)).toEqual({ ok: false, error: M.usdSinImporte });
  });

  it("falta la cuenta IVA Crédito o está repetida: error, no se arma", () => {
    const sinIva = CUENTAS.filter((c) => c.codigo !== CUENTAS_SISTEMA.ivaCreditoFiscal);
    expect(armarAsientoCompra(compra({ total: 1210, iva: 210 }), sinIva)).toEqual({ ok: false, error: M.cuentaSistemaFalta(CUENTAS_SISTEMA.ivaCreditoFiscal) });
    const dup = [...CUENTAS, { ...IVA_CREDITO, id: "recIVADUPLICADO01" }];
    expect(armarAsientoCompra(compra({ total: 1210, iva: 210 }), dup)).toEqual({ ok: false, error: M.cuentaSistemaRepetida(CUENTAS_SISTEMA.ivaCreditoFiscal) });
  });
});

describe("validarAsiento sobre asientos de Compra inválidos (armados a mano)", () => {
  const valido = () => ok(compra({ total: 1210, iva: 210 }));
  const con = (i: number, cambio: Partial<Linea>) => valido().map((l, n) => (n === i ? { ...l, ...cambio } : l));

  it("rubro 6 en la Categoría → regla 4/5 (nunca en una Compra)", () => {
    const rubro6 = PLAN.filter((c) => rubroDe(c.codigo) === 6 && c.imputable);
    const todas6 = valido().map((l, i) => ({ ...l, cuenta: rubro6[i % rubro6.length].id, proveedor: null }));
    expect(validarAsiento(todas6, { origen: "Compra" }, CUENTAS)).toMatchObject({ ok: false, regla: 5 });
    expect(validarAsiento(con(0, { cuenta: rubro6[0].id }), { origen: "Compra" }, CUENTAS)).toMatchObject({ ok: false, regla: 4 });
  });

  it("cuenta inactiva, que exige UN o Proyecto, o en otra moneda → rechazado", () => {
    expect(validarAsiento(con(0, { cuenta: INACTIVA.id }), { origen: "Compra" }, CUENTAS)).toMatchObject({ ok: false, regla: 3, error: ASIENTO_MESSAGES.cuentaInactiva(1, "5.2.1.98") });
    expect(validarAsiento(con(0, { cuenta: HONORARIOS_EXT.id, unidadNegocio: null }), { origen: "Compra" }, CUENTAS)).toMatchObject({ ok: false, regla: 6, error: ASIENTO_MESSAGES.requiereUN(1, "5.1.1.01") });
    expect(validarAsiento(con(0, { cuenta: HONORARIOS_EXT.id, proyecto: null }), { origen: "Compra" }, CUENTAS)).toMatchObject({ ok: false, regla: 6, error: ASIENTO_MESSAGES.requiereProyecto(1, "5.1.1.01") });
    expect(validarAsiento(con(0, { monedaOriginal: "USD", tc: 1000, importeOriginal: 100 }), { origen: "Compra" }, CUENTAS)).toMatchObject({ ok: false, regla: 3, error: ASIENTO_MESSAGES.monedaCuenta(1, SOFTWARE.codigo, "ARS") });
    expect(validarAsiento(con(2, { cuenta: CAJA_USD.id }), { origen: "Compra" }, CUENTAS)).toMatchObject({ ok: false, regla: 3 });
  });
});

// ── Moneda y TC: la misma lógica que Ventas ─────────────────────────────────

describe("monedaYTcDeCompra (misma lógica que monedaYTcDeVenta)", () => {
  it("la tabla de casos de Ventas", () => {
    for (const m of ["DOL", "dol", " USD ", "usd", "U$S", "u$s", "US$", " us$ "]) expect(monedaYTcDeCompra(m, 1000)).toEqual({ moneda: "USD", tc: 1000 });
    for (const m of ["$", "PES", "pes", " Pes ", "", null, undefined]) expect(monedaYTcDeCompra(m, 1)).toEqual({ moneda: "ARS", tc: 1 });
    for (const m of ["EUR", "U$D", "DOLAR", "060"]) expect(monedaYTcDeCompra(m, 1000)).toEqual({ error: M.monedaNoSoportada(m) });
    expect(monedaYTcDeCompra("", 1000)).toEqual({ error: M.sinMonedaConTc(1000) });
    expect(monedaYTcDeCompra("", null)).toEqual({ moneda: "ARS", tc: 1 });
    for (const moneda of ["$", "PES"]) {
      expect(monedaYTcDeCompra(moneda, 1000)).toEqual({ error: M.pesosConTc(moneda, 1000) });
      expect(monedaYTcDeCompra(moneda, 0.5)).toEqual({ error: M.pesosConTc(moneda, 0.5) });
    }
    for (const tc of [null, undefined, 0, -1050, Number.NaN, Infinity, "1000"]) expect(monedaYTcDeCompra("DOL", tc)).toEqual({ error: M.usdSinTc });
    // Más de 4 decimales: acá pasa tal cual (sin redondear); lo rechaza la regla 7 en la línea USD.
    expect(monedaYTcDeCompra("DOL", 1050.123456)).toEqual({ moneda: "USD", tc: 1050.123456 });
    expect(M.sinMonedaConTc(1000.5)).toContain("(1000,5)");
  });

  it("paridad: para cada moneda × TC, Compras y Ventas dan el mismo resultado (los mensajes cambian solo «venta» por «compra»)", () => {
    const monedas = ["", "  ", null, undefined, "$", "PES", " pes ", "DOL", "usd", "U$S", "US$", "EUR", "DOLAR", 7];
    const tcs = [null, undefined, 0, 1, -1, 0.5, 1000, 1050.25, 1050.123456, Number.NaN, Infinity, "1000"];
    let casos = 0;
    for (const m of monedas)
      for (const tc of tcs) {
        const v = monedaYTcDeVenta(m, tc);
        const c = monedaYTcDeCompra(m, tc);
        if ("error" in v) {
          expect("error" in c, `${String(m)} / ${String(tc)}`).toBe(true);
          if ("error" in c) expect(c.error.replaceAll("compra", "venta")).toBe(v.error);
        } else expect(c).toEqual(v);
        casos++;
      }
    expect(casos).toBe(monedas.length * tcs.length);
  });
});
