/**
 * Tesorería · base contable (CC-F6-06a): saldo pendiente, aplicaciones, cancelación entre monedas
 * (tolerancia D2/D3) y los asientos de Tesorería. Todo puro. Las cuentas salen del CSV real del Plan
 * de cuentas (scripts/data/plan-de-cuentas.csv).
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { APLICACION_MESSAGES as A, saldoPendiente, validarAplicaciones, validarFilaAplicacion, type FilaAplicacion } from "@/lib/contabilidad/aplicaciones";
import { ASIENTO_MESSAGES, convertirAPesos, validarAsiento, type CuentaContable, type Linea, type MonedaLinea } from "@/lib/contabilidad/asientos";
import { CODIGOS_SISTEMA, CUENTAS_SISTEMA, PREFIJOS_SISTEMA } from "@/lib/contabilidad/cuentas-sistema";
import { cancelarComprobantes, CANCELACION_MESSAGES, convertirDineroAComprobante, MONEDA_MESSAGES, toleranciaRedondeo } from "@/lib/contabilidad/moneda";
import { parseCierreEjercicio } from "@/lib/contabilidad/numeracion";
import { acumularSaldos, situacionPatrimonial, sumasYSaldos, type CuentaSaldos } from "@/lib/contabilidad/saldos";
import {
  armarAsientoCobranza,
  armarAsientoOtros,
  armarAsientoPago,
  armarAsientoTransferencia,
  TESORERIA_CONTABLE_MESSAGES as M,
  type AsientoTesoreria,
  type CobranzaParaAsiento,
  type ComprobanteACancelar,
  type PagoParaAsiento,
  type TransferenciaParaAsiento,
} from "@/lib/contabilidad/tesoreria";
import { read, stripComments } from "./source-files";

// ── Plan de cuentas real (CSV) ───────────────────────────────────────────────

const idDe = (codigo: string) => `rec${codigo.replaceAll(".", "x")}`.padEnd(17, "0").slice(0, 17);
const PLAN: (CuentaContable & CuentaSaldos)[] = readFileSync("scripts/data/plan-de-cuentas.csv", "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => {
    const [codigo, nombre, , imputable, rubroEr, requiereUn, requiereProyecto, moneda, regularizadora, estado] = line.split("|");
    return {
      id: idDe(codigo),
      codigo,
      nombre,
      imputable: imputable === "S",
      estado: estado.trim() === "Activa" ? ("Activa" as const) : ("Inactiva" as const),
      moneda: moneda as CuentaContable["moneda"],
      requiereUN: requiereUn === "S",
      requiereProyecto: requiereProyecto === "S",
      regularizadora: regularizadora === "S",
      rubroEr: rubroEr || null,
    };
  });
const id = (codigo: string) => PLAN.find((c) => c.codigo === codigo)!.id;
const codigoDe = (cuenta: string) => PLAN.find((c) => c.id === cuenta)!.codigo;

const CAJA = "1.1.1.01";
const CAJA_USD = "1.1.1.02";
const BANCO = "1.1.1.03";
const BANCO_USD = "1.1.1.04";
const DEUDORES = CUENTAS_SISTEMA.deudoresPorVentas;
const PROVEEDORES = CUENTAS_SISTEMA.proveedores;
const TARJETAS = CUENTAS_SISTEMA.tarjetasDeCreditoAPagar;
const GANANCIA = CUENTAS_SISTEMA.diferenciaDeCambioGanancia;
const PERDIDA = CUENTAS_SISTEMA.diferenciaDeCambioPerdida;
const CAJA_B = CUENTAS_SISTEMA.cajaB;
const [RET_IVA, RET_GAN] = CUENTAS_SISTEMA.retencionesSufridasCobranzas;
const [RETP_IVA, RETP_GAN] = CUENTAS_SISTEMA.retencionesPracticadasPagos;
const PARTICULAR_SK = "6.2.1.02";
const PARTICULAR_LR = "6.2.1.03";

const CLIENTE = "recCLIENTE0000001";
const PROVEEDOR = "recPROVEEDOR00001";

let n = 0;
function comprobante(o: Partial<ComprobanteACancelar> & { total: number }): ComprobanteACancelar {
  const tipo = o.tipo ?? "venta";
  return {
    id: o.id ?? `rec${tipo}${String(++n).padStart(8, "0")}`,
    tipo,
    moneda: "ARS",
    aplicaciones: [],
    tercero: tipo === "venta" ? CLIENTE : PROVEEDOR,
    tcLibros: 1,
    ...(tipo === "compra" ? { formaDePago: id(PROVEEDORES) } : {}),
    ...o,
  };
}

interface Mov {
  caja?: string;
  moneda?: MonedaLinea;
  importe: number;
  tc?: number | null;
  retenciones?: [string, number][];
  comprobantes: ComprobanteACancelar[];
  importes?: number[];
}
const movimiento = (o: Mov) => ({
  fecha: "2026-12-01",
  caja: { cuenta: id(o.caja ?? (o.moneda === "USD" ? BANCO_USD : BANCO)), moneda: o.moneda ?? ("ARS" as const), importe: o.importe },
  tcAsignado: o.tc ?? null,
  retenciones: (o.retenciones ?? []).map(([c, importe]) => ({ cuenta: id(c), importe })),
  comprobantes: o.comprobantes,
  importes: o.comprobantes.map((c, i) => ({ id: c.id, importe: o.importes?.[i] ?? c.total })),
});
const cobranza = (o: Mov, over: Partial<CobranzaParaAsiento> = {}) => armarAsientoCobranza({ ...movimiento(o), cliente: { id: CLIENTE, nombre: "Cliente SA" }, ...over }, PLAN);
const pago = (o: Mov, over: Partial<PagoParaAsiento> = {}) => armarAsientoPago({ ...movimiento(o), contraparte: { tipo: "proveedor", id: PROVEEDOR, nombre: "Proveedor SRL" }, ...over }, PLAN);

const resumen = (lineas: Linea[]) => lineas.map((l) => [codigoDe(l.cuenta), l.debe, l.haber, l.monedaOriginal, l.importeOriginal, l.tc]);
const suma = (lineas: Linea[], lado: "debe" | "haber") => lineas.reduce((s, l) => s + l[lado], 0);

/** El resultado es OK, pasa validarAsiento con su origen y balancea. */
function ok<R extends { ok: boolean }>(r: R): Extract<R, { ok: true }> {
  if (!r.ok) throw new Error((r as unknown as { error: string }).error);
  const { asiento } = r as unknown as { asiento: AsientoTesoreria };
  expect(validarAsiento(asiento.lineas, asiento.origen, PLAN)).toEqual({ ok: true });
  expect(suma(asiento.lineas, "debe")).toBe(suma(asiento.lineas, "haber"));
  expect(asiento.lineas.map((l) => l.orden)).toEqual(asiento.lineas.map((_, i) => i + 1));
  return r as Extract<R, { ok: true }>;
}
const error = (r: { ok: boolean }) => (r as unknown as { error: string }).error;

// ── Saldo pendiente y aplicaciones ───────────────────────────────────────────

describe("saldoPendiente", () => {
  const venta = { tipo: "venta" as const, id: "recV", moneda: "ARS" as const, total: 100_000 };
  const a = (importe: number, over: Partial<FilaAplicacion> = {}): FilaAplicacion => ({ venta: "recV", compra: null, importe, ...over });

  it("sin aplicaciones, parcial, múltiple y cancelado; solo cuentan las filas del comprobante", () => {
    expect(saldoPendiente(venta, [])).toEqual({ ok: true, aplicado: 0, saldo: 100_000 });
    expect(saldoPendiente(venta, [a(30_000)])).toEqual({ ok: true, aplicado: 30_000, saldo: 70_000 });
    expect(saldoPendiente(venta, [a(30_000), a(20_000), a(5, { venta: "recOTRA" }), a(7, { venta: null, compra: "recV" })])).toEqual({ ok: true, aplicado: 50_000, saldo: 50_000 });
    expect(saldoPendiente(venta, [a(60_000), a(40_000)])).toEqual({ ok: true, aplicado: 100_000, saldo: 0 });
  });

  it("nunca negativo: lo aplicado por encima del total es un error, no un saldo", () => {
    expect(saldoPendiente(venta, [a(60_000), a(40_001)])).toEqual({ ok: false, error: A.excedidas });
  });

  it("nota de crédito: saldo con su signo (negativo), que nunca cruza el cero", () => {
    const nc = { ...venta, total: -40_000 };
    expect(saldoPendiente(nc, [])).toEqual({ ok: true, aplicado: 0, saldo: -40_000 });
    expect(saldoPendiente(nc, [a(10_000)])).toEqual({ ok: true, aplicado: 10_000, saldo: -30_000 });
    expect(saldoPendiente(nc, [a(40_000)])).toEqual({ ok: true, aplicado: 40_000, saldo: 0 });
    expect(saldoPendiente(nc, [a(40_001)])).toEqual({ ok: false, error: A.excedidas });
  });

  it("filas mal formadas (las dos, ninguna, importe 0, negativo o con decimales) → error", () => {
    expect(validarFilaAplicacion(a(1, { compra: "recC" }))).toBe(A.fila);
    expect(validarFilaAplicacion(a(1, { venta: null }))).toBe(A.fila);
    for (const x of [0, -1, 1.5, Number.NaN]) expect(validarFilaAplicacion(a(x))).toBe(A.importe);
    expect(saldoPendiente(venta, [a(1, { compra: "recC" })])).toEqual({ ok: false, error: A.fila });
    expect(saldoPendiente({ ...venta, total: 0.5 }, [])).toEqual({ ok: false, error: A.total });
  });

  it("una factura en USD queda cancelada cuando los USD aplicados llegan a su total, se haya cobrado en dólares o en pesos", () => {
    const usd = comprobante({ id: "recUSD", moneda: "USD", total: 10_000, tcLibros: 1000 });
    // USD 40 en dólares y USD 60 en pesos a TC 1.200.
    const enDolares = ok(cobranza({ moneda: "USD", importe: 4_000, tc: 1100, comprobantes: [usd], importes: [4_000] }));
    const despues = { ...usd, aplicaciones: enDolares.aplicaciones };
    const enPesos = ok(cobranza({ importe: 7_200_000, tc: 1200, comprobantes: [despues], importes: [6_000] }));
    expect(saldoPendiente(usd, [...enDolares.aplicaciones, ...enPesos.aplicaciones])).toEqual({ ok: true, aplicado: 10_000, saldo: 0 });
  });
});

describe("validarAplicaciones", () => {
  const v1 = comprobante({ id: "recV1", total: 1_000 });
  const v2 = comprobante({ id: "recV2", total: 2_000, aplicaciones: [{ venta: "recV2", compra: null, importe: 1_500 }] });

  it("varios comprobantes, parcial: filas con una sola referencia y el saldo que queda", () => {
    expect(validarAplicaciones([v1, v2], [{ id: "recV1", importe: 400 }, { id: "recV2", importe: 500 }])).toEqual({
      ok: true,
      moneda: "ARS",
      tipo: "venta",
      total: 900,
      filas: [
        { id: "recV1", venta: "recV1", compra: null, importe: 400, saldoRestante: 600 },
        { id: "recV2", venta: "recV2", compra: null, importe: 500, saldoRestante: 0 },
      ],
    });
  });

  it.each<[string, ComprobanteACancelar[], { id: string; importe: number }[], string]>([
    ["sin importes", [v1], [], A.sinImportes],
    ["por encima del saldo", [v2], [{ id: "recV2", importe: 501 }], A.superaSaldo],
    ["comprobante cancelado", [{ ...v1, aplicaciones: [{ venta: "recV1", compra: null, importe: 1_000 }] }], [{ id: "recV1", importe: 1 }], A.sinSaldo],
    ["nota de crédito", [{ ...v1, total: -1_000 }], [{ id: "recV1", importe: 1 }], A.notaDeCredito],
    ["importe 0", [v1], [{ id: "recV1", importe: 0 }], A.importe],
    ["repetido en los importes", [v1], [{ id: "recV1", importe: 1 }, { id: "recV1", importe: 1 }], A.repetido],
    ["repetido en la lista", [v1, v1], [{ id: "recV1", importe: 1 }], A.repetido],
    ["no está", [v1], [{ id: "recX", importe: 1 }], A.noEncontrado],
    ["monedas mezcladas", [v1, comprobante({ id: "recU", moneda: "USD", total: 100, tcLibros: 1000 })], [{ id: "recV1", importe: 1 }, { id: "recU", importe: 1 }], A.monedas],
    ["ventas y compras", [v1, comprobante({ id: "recC", tipo: "compra", total: 100 })], [{ id: "recV1", importe: 1 }, { id: "recC", importe: 1 }], A.tipos],
  ])("%s → error", (_n, comprobantes, importes, mensaje) => {
    expect(error(validarAplicaciones(comprobantes, importes))).toBe(mensaje);
  });
});

describe("convertirDineroAComprobante (la tabla «Cancelación en la otra moneda»)", () => {
  it.each<[MonedaLinea, MonedaLinea, number, number | null, number, number]>([
    // comprobante, dinero, importe, TC asignado, retenciones (ARS), aplicado
    ["USD", "ARS", 9_000_000, 900, 0, 10_000],
    ["USD", "ARS", 8_500_000, 900, 500_000, 10_000],
    ["USD", "USD", 10_000, 1200, 0, 10_000],
    ["USD", "USD", 9_500, 1000, 500_000, 10_000],
    ["ARS", "USD", 10_000, 1200, 0, 12_000_000],
    ["ARS", "USD", 10_000, 1200, 500, 12_000_500],
    ["ARS", "ARS", 1_000, null, 200, 1_200],
  ])("comprobante %s con dinero %s %d (TC %s, retenciones %d) → %d", (comprobanteMoneda, moneda, importe, tc, retenciones, aplicado) => {
    expect(convertirDineroAComprobante(comprobanteMoneda, { moneda, importe, tc }, retenciones)).toEqual({ ok: true, importe: aplicado });
  });

  it("sin TC cuando hay dólares, importe 0 o demasiado chico → error", () => {
    expect(convertirDineroAComprobante("USD", { moneda: "ARS", importe: 100, tc: null })).toEqual({ ok: false, error: MONEDA_MESSAGES.tc });
    expect(convertirDineroAComprobante("ARS", { moneda: "ARS", importe: 0, tc: null })).toEqual({ ok: false, error: MONEDA_MESSAGES.importe });
    expect(convertirDineroAComprobante("USD", { moneda: "ARS", importe: 1, tc: 1000 })).toEqual({ ok: false, error: MONEDA_MESSAGES.muyChico });
  });
});

// ── Cobranzas y pagos ────────────────────────────────────────────────────────

describe("cobranza", () => {
  it("con retenciones (en pesos): Debe banco y retenciones, Haber Deudores con Cliente, una línea por venta", () => {
    const a = comprobante({ total: 1_000_000 });
    const b = comprobante({ total: 210_000 });
    const r = ok(cobranza({ importe: 1_150_000, retenciones: [[RET_IVA, 40_000], [RET_GAN, 20_000]], comprobantes: [a, b] }));
    expect(resumen(r.asiento.lineas)).toEqual([
      [BANCO, 1_150_000, 0, "ARS", 1_150_000, 1],
      [RET_IVA, 40_000, 0, "ARS", 40_000, 1],
      [RET_GAN, 20_000, 0, "ARS", 20_000, 1],
      [DEUDORES, 0, 1_000_000, "ARS", 1_000_000, 1],
      [DEUDORES, 0, 210_000, "ARS", 210_000, 1],
    ]);
    expect(r.asiento.lineas.filter((l) => codigoDe(l.cuenta) === DEUDORES).map((l) => l.cliente)).toEqual([CLIENTE, CLIENTE]);
    expect(r.asiento).toMatchObject({ origen: { origen: "Tesorería", tipoTesoreria: "Cobranza" }, fecha: "2026-12-01", concepto: "Cobranza · Cliente SA", clase: "Normal" });
    expect(r.aplicaciones).toEqual([{ venta: a.id, compra: null, importe: 1_000_000 }, { venta: b.id, compra: null, importe: 210_000 }]);
    expect(r.diferencia).toBeNull();
  });

  it("factura en USD cobrada en dólares a otro TC: diferencia de cambio ganancia", () => {
    const r = ok(cobranza({ moneda: "USD", importe: 10_000, tc: 1200, comprobantes: [comprobante({ moneda: "USD", total: 10_000, tcLibros: 1000 })] }));
    expect(resumen(r.asiento.lineas)).toEqual([
      [BANCO_USD, 12_000_000, 0, "USD", 10_000, 1200],
      [DEUDORES, 0, 10_000_000, "USD", 10_000, 1000],
      [GANANCIA, 0, 2_000_000, "ARS", 2_000_000, 1],
    ]);
  });

  it("factura en USD cobrada en pesos con TC asignado menor: pérdida; las retenciones valen al mismo TC", () => {
    const r = ok(cobranza({ importe: 8_500_000, tc: 900, retenciones: [[RET_IVA, 500_000]], comprobantes: [comprobante({ moneda: "USD", total: 10_000, tcLibros: 1000 })] }));
    expect(resumen(r.asiento.lineas)).toEqual([
      [BANCO, 8_500_000, 0, "ARS", 8_500_000, 1],
      [RET_IVA, 500_000, 0, "ARS", 500_000, 1],
      [DEUDORES, 0, 10_000_000, "USD", 10_000, 1000],
      [PERDIDA, 1_000_000, 0, "ARS", 1_000_000, 1],
    ]);
  });

  it("dos facturas en USD con distinto TC de libros: cada línea de Deudores con el suyo y una sola diferencia", () => {
    const r = ok(cobranza({ importe: 33_000_000, tc: 1100, comprobantes: [comprobante({ moneda: "USD", total: 10_000, tcLibros: 1000 }), comprobante({ moneda: "USD", total: 20_000, tcLibros: 1050.5 })] }));
    expect(resumen(r.asiento.lineas).slice(1)).toEqual([
      [DEUDORES, 0, 10_000_000, "USD", 10_000, 1000],
      [DEUDORES, 0, 21_010_000, "USD", 20_000, 1050.5],
      [GANANCIA, 0, 1_990_000, "ARS", 1_990_000, 1],
    ]);
  });

  it("factura en USD cobrada en dólares con retención en pesos: los USD aplicados incluyen la retención al TC del día", () => {
    const r = ok(cobranza({ moneda: "USD", importe: 9_500, tc: 1000, retenciones: [[RET_IVA, 500_000]], comprobantes: [comprobante({ moneda: "USD", total: 10_000, tcLibros: 1000 })] }));
    expect(suma(r.asiento.lineas, "debe")).toBe(10_000_000);
    expect(r.diferencia).toBeNull();
  });

  it("factura en ARS cobrada en dólares: banco en USD al TC asignado, sin diferencia", () => {
    const r = ok(cobranza({ moneda: "USD", importe: 10_000, tc: 1200, comprobantes: [comprobante({ total: 12_000_000 })] }));
    expect(resumen(r.asiento.lineas)).toEqual([
      [BANCO_USD, 12_000_000, 0, "USD", 10_000, 1200],
      [DEUDORES, 0, 12_000_000, "ARS", 12_000_000, 1],
    ]);
    expect([r.resto, r.diferencia]).toEqual([0, null]);
  });

  it("factura en ARS cobrada en pesos: sin TC y exacto al centavo", () => {
    expect(error(cobranza({ importe: 999, comprobantes: [comprobante({ total: 1_000 })] }))).toBe(CANCELACION_MESSAGES.noCoincide(1, 0));
    expect(error(cobranza({ importe: 1_001, comprobantes: [comprobante({ total: 1_000 })] }))).toBe(CANCELACION_MESSAGES.noCoincide(-1, 0));
    expect(ok(cobranza({ importe: 1_000, comprobantes: [comprobante({ total: 1_000 })] })).asiento.lineas).toHaveLength(2);
  });

  const caso = comprobante({ total: 1_000 });
  it.each<[string, () => { ok: boolean }, string]>([
    ["caja que no es de Caja y Bancos", () => cobranza({ caja: CAJA_B, importe: 1_000, comprobantes: [caso] }), M.cajaYBancos(CAJA_B)],
    ["retención practicada en una cobranza", () => cobranza({ importe: 900, retenciones: [[RETP_IVA, 100]], comprobantes: [caso] }), M.retencionSufrida(RETP_IVA)],
    ["venta de otro cliente", () => cobranza({ importe: 1_000, comprobantes: [{ ...caso, tercero: "recOTRO" }] }), M.otroCliente],
    ["una compra", () => cobranza({ importe: 1_000, comprobantes: [comprobante({ tipo: "compra", total: 1_000 })] }), M.soloVentas],
    ["sin cliente", () => cobranza({ importe: 1_000, comprobantes: [caso] }, { cliente: { id: "", nombre: "" } }), M.cliente],
    ["fecha inválida", () => cobranza({ importe: 1_000, comprobantes: [caso] }, { fecha: "2026-02-30" }), M.fecha],
    ["importe aplicado por encima del saldo", () => cobranza({ importe: 1_001, comprobantes: [caso], importes: [1_001] }), A.superaSaldo],
  ])("%s → error", (_n, r, mensaje) => expect(error(r())).toBe(mensaje));

  it("la moneda de la cuenta manda (regla 3): dólares en un banco en pesos no se registran", () => {
    const r = cobranza({ caja: BANCO, moneda: "USD", importe: 1, tc: 1000, comprobantes: [comprobante({ total: 1_000 })] });
    expect(r).toMatchObject({ ok: false, regla: 3 });
  });
});

describe("pago a proveedores y pago de tarjeta", () => {
  it("con retenciones practicadas: Debe Proveedores con Proveedor, Haber banco y retenciones", () => {
    const c = comprobante({ tipo: "compra", total: 1_000_000 });
    const r = ok(pago({ importe: 950_000, retenciones: [[RETP_GAN, 30_000], [RETP_IVA, 20_000]], comprobantes: [c] }));
    expect(resumen(r.asiento.lineas)).toEqual([
      [PROVEEDORES, 1_000_000, 0, "ARS", 1_000_000, 1],
      [BANCO, 0, 950_000, "ARS", 950_000, 1],
      [RETP_GAN, 0, 30_000, "ARS", 30_000, 1],
      [RETP_IVA, 0, 20_000, "ARS", 20_000, 1],
    ]);
    expect(r.asiento.lineas[0].proveedor).toBe(PROVEEDOR);
    expect(r.asiento).toMatchObject({ origen: { origen: "Tesorería", tipoTesoreria: "PagoAProveedores" }, concepto: "Pago a proveedores · Proveedor SRL" });
    expect(r.aplicaciones).toEqual([{ venta: null, compra: c.id, importe: 1_000_000 }]);
  });

  it("los cuatro casos, espejados: USD pagado en dólares y en pesos (ganancia si se paga menos), ARS en dólares y en pesos", () => {
    const usd = () => comprobante({ tipo: "compra", moneda: "USD", total: 10_000, tcLibros: 1000 });
    expect(resumen(ok(pago({ moneda: "USD", importe: 10_000, tc: 1200, comprobantes: [usd()] })).asiento.lineas)).toEqual([
      [PROVEEDORES, 10_000_000, 0, "USD", 10_000, 1000],
      [BANCO_USD, 0, 12_000_000, "USD", 10_000, 1200],
      [PERDIDA, 2_000_000, 0, "ARS", 2_000_000, 1],
    ]);
    expect(ok(pago({ importe: 9_000_000, tc: 900, comprobantes: [usd()] })).diferencia).toEqual({ importe: 1_000_000, lado: "ganancia" });
    expect(ok(pago({ moneda: "USD", importe: 10_000, tc: 1200, comprobantes: [comprobante({ tipo: "compra", total: 12_000_000 })] })).diferencia).toBeNull();
    expect(ok(pago({ importe: 500, comprobantes: [comprobante({ tipo: "compra", total: 500 })] })).asiento.lineas).toHaveLength(2);
  });

  it("pago de tarjeta: Debe Tarjetas sin Proveedor, compras de varios proveedores", () => {
    const deTarjeta = (total: number, tercero: string) => comprobante({ tipo: "compra", total, tercero, formaDePago: id(TARJETAS) });
    const r = ok(pago({ importe: 3_000, comprobantes: [deTarjeta(1_000, PROVEEDOR), deTarjeta(2_000, "recPROVEEDOR00002")] }, { contraparte: { tipo: "tarjeta" } }));
    expect(resumen(r.asiento.lineas)).toEqual([
      [TARJETAS, 1_000, 0, "ARS", 1_000, 1],
      [TARJETAS, 2_000, 0, "ARS", 2_000, 1],
      [BANCO, 0, 3_000, "ARS", 3_000, 1],
    ]);
    expect(r.asiento.lineas.every((l) => l.proveedor === null)).toBe(true);
    expect(r.asiento.concepto).toBe("Pago de tarjeta de crédito");
  });

  const c = comprobante({ tipo: "compra", total: 1_000 });
  it.each<[string, () => { ok: boolean }, string]>([
    ["compra de otro proveedor", () => pago({ importe: 1_000, comprobantes: [{ ...c, tercero: "recOTRO" }] }), M.otroProveedor],
    ["compra pendiente en Tarjetas pagada como Proveedores", () => pago({ importe: 1_000, comprobantes: [{ ...c, formaDePago: id(TARJETAS) }] }), M.otraDeuda(PROVEEDORES)],
    ["compra de contado", () => pago({ importe: 1_000, comprobantes: [{ ...c, formaDePago: id(CAJA) }] }), M.otraDeuda(PROVEEDORES)],
    ["compra en cuenta corriente en el resumen de la tarjeta", () => pago({ importe: 1_000, comprobantes: [c] }, { contraparte: { tipo: "tarjeta" } }), M.otraDeuda(TARJETAS)],
    ["retención sufrida en un pago", () => pago({ importe: 900, retenciones: [[RET_GAN, 100]], comprobantes: [c] }), M.retencionPracticada(RET_GAN)],
    ["una venta", () => pago({ importe: 1_000, comprobantes: [comprobante({ total: 1_000 })] }), M.soloCompras],
  ])("%s → error", (_n, r, mensaje) => expect(error(r())).toBe(mensaje));
});

// ── Tolerancia de redondeo (D2, D3) ──────────────────────────────────────────

describe("tolerancia de redondeo", () => {
  const TC = 1033.3333;
  const SALDO = 10_000_000; // $ 100.000,00

  it("es ROUND(medio centavo de dólar × TC; 2)", () => {
    expect([TC, 1000, 1, 1000.5, 0.5, 2.9999].map(toleranciaRedondeo)).toEqual([517, 500, 1, 500, 0, 1]);
  });

  it("D2: $ 100.000,00 a TC 1.033,3333: USD 96,77 cancela el saldo con resto $ 4,34 a pérdida; USD 96,78 se rechaza", () => {
    const venta = comprobante({ total: SALDO });
    const r = ok(cobranza({ moneda: "USD", importe: 9_677, tc: TC, comprobantes: [venta] }));
    expect(resumen(r.asiento.lineas)).toEqual([
      [BANCO_USD, 9_999_566, 0, "USD", 9_677, TC],
      [DEUDORES, 0, SALDO, "ARS", SALDO, 1],
      [PERDIDA, 434, 0, "ARS", 434, 1],
    ]);
    expect(r.resto).toBe(434);
    expect(saldoPendiente(venta, r.aplicaciones)).toEqual({ ok: true, aplicado: SALDO, saldo: 0 });
    expect(error(cobranza({ moneda: "USD", importe: 9_678, tc: TC, comprobantes: [venta] }))).toBe(CANCELACION_MESSAGES.noCoincide(-600, 517));
  });

  it("D2 en un pago: el mismo resto es ganancia (se pagó menos)", () => {
    const r = ok(pago({ moneda: "USD", importe: 9_677, tc: TC, comprobantes: [comprobante({ tipo: "compra", total: SALDO })] }));
    expect(r.diferencia).toEqual({ importe: 434, lado: "ganancia" });
  });

  it("siempre hay un importe en dólares que cancela un saldo en pesos (3.000 saldos seguidos, con sus empates de redondeo)", () => {
    for (let total = SALDO; total < SALDO + 3_000; total++) {
      const u = Math.round(total / TC);
      expect([u - 1, u, u + 1].some((usd) => cancelarComprobantes({ operacion: "cobranza", moneda: "ARS", dinero: { moneda: "USD", importe: usd, tc: TC }, retenciones: [], aplicaciones: [{ aplicado: total, tcLibros: 1 }] }).ok)).toBe(true);
    }
  });

  it("D3: dinero + retenciones al TC asignado contra lo aplicado; la diferencia de cambio nunca absorbe un error de tipeo", () => {
    const usd = () => comprobante({ moneda: "USD", total: 100_000, tcLibros: 900 });
    // USD 100,00 a TC 1.033,3333 = $ 103.333,33; tolerancia $ 5,17.
    const con = (pesos: number) => cobranza({ importe: pesos, tc: TC, comprobantes: [usd()], importes: [10_000] });
    expect(con(10_333_333 - 517).ok).toBe(true);
    expect(con(10_333_333 + 517).ok).toBe(true);
    expect(error(con(10_333_333 - 518))).toBe(CANCELACION_MESSAGES.noCoincide(518, 517));
    expect(error(con(10_333_333 + 518))).toBe(CANCELACION_MESSAGES.noCoincide(-518, 517));
    expect(con(1_033_333).ok).toBe(false); // un cero de menos
    // En dólares sin retenciones, lo aplicado es exactamente lo cobrado.
    const enDolares = (importe: number) => cobranza({ moneda: "USD", importe, tc: TC, comprobantes: [usd()], importes: [10_000] });
    expect(enDolares(10_000).ok).toBe(true);
    for (const x of [9_999, 10_001]) expect(enDolares(x).ok).toBe(false);
  });

  it("TC ausente o con más de 4 decimales cuando hay dólares → error; TC de libros ≠ 1 en pesos → error", () => {
    expect(cobranza({ moneda: "USD", importe: 100, comprobantes: [comprobante({ total: 100_000 })] }).ok).toBe(false);
    expect(cobranza({ importe: 100_000, tc: 1000.00001, comprobantes: [comprobante({ moneda: "USD", total: 100, tcLibros: 1000 })] }).ok).toBe(false);
    expect(error(cobranza({ importe: 100, comprobantes: [comprobante({ total: 100, tcLibros: 2 })] }))).toBe(CANCELACION_MESSAGES.tcLibrosArs);
  });
});

describe("propiedad: cualquier combinación coherente arma un asiento válido y balanceado", () => {
  // Generador determinista (mulberry32).
  let semilla = 0x6a06;
  const rnd = () => {
    semilla |= 0;
    semilla = (semilla + 0x6d2b79f5) | 0;
    let t = Math.imul(semilla ^ (semilla >>> 15), 1 | semilla);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const entero = (min: number, max: number) => min + Math.floor(rnd() * (max - min + 1));
  // TC en pesos por dólar: siempre ≥ 1.
  const TCS = [1033.3333, 1000.0001, 999.9999, 1.0001, 1450.5, 1000.5, 3.3333];
  const tc = () => (rnd() < 0.3 ? TCS[entero(0, TCS.length - 1)] : entero(10_000, 30_000_000) / 10_000);

  it.each<["cobranza" | "pago", MonedaLinea, MonedaLinea]>(
    (["cobranza", "pago"] as const).flatMap((o) => (["ARS", "USD"] as const).flatMap((c) => (["ARS", "USD"] as const).map((d) => [o, c, d] as ["cobranza" | "pago", MonedaLinea, MonedaLinea]))),
  )("%s · comprobante %s con dinero %s (300 combinaciones)", (operacion, monedaC, monedaD) => {
    for (let i = 0; i < 300; i++) {
      const asignado = tc();
      const comprobantes = Array.from({ length: entero(1, 4) }, () =>
        comprobante({ tipo: operacion === "cobranza" ? "venta" : "compra", moneda: monedaC, total: entero(100_000, 90_000_000), tcLibros: monedaC === "USD" ? tc() : 1 }),
      );
      const importes = comprobantes.map((c) => (rnd() < 0.5 ? c.total : entero(100_000, c.total)));
      const A_ = importes.reduce((s, x) => s + x, 0);
      const aplicadoEnPesos = monedaC === "ARS" ? A_ : convertirAPesos(A_, asignado);
      const retenciones = Array.from({ length: entero(0, 3) }, () => entero(1, Math.max(1, Math.floor(aplicadoEnPesos / 10))));
      const ret = retenciones.reduce((s, x) => s + x, 0);
      const conTc = monedaC === "USD" || monedaD === "USD";
      // El dinero que corresponde: el importe en su moneda más cercano a lo aplicado menos las retenciones.
      const dinero = monedaD === "ARS" ? aplicadoEnPesos - ret : monedaC === "ARS" ? Math.round((A_ - ret) / asignado) : Math.round(A_ - ret / asignado);
      if (dinero <= 0) continue;
      const [r1, r2] = operacion === "cobranza" ? [RET_IVA, RET_GAN] : [RETP_IVA, RETP_GAN];
      const mov: Mov = { moneda: monedaD, importe: dinero, tc: conTc ? asignado : null, retenciones: retenciones.map((x, j) => [j % 2 ? r2 : r1, x]), comprobantes, importes };
      const r = ok(operacion === "cobranza" ? cobranza(mov) : pago(mov));
      expect(Math.abs(r.resto)).toBeLessThanOrEqual(conTc ? toleranciaRedondeo(asignado) : 0);
      expect(r.asiento.lineas.filter((l) => [GANANCIA, PERDIDA].includes(codigoDe(l.cuenta) as typeof GANANCIA)).length).toBeLessThanOrEqual(1);
    }
  });
});

describe("propiedad: los límites de la tolerancia, construidos (CC-F6-06a-FIX)", () => {
  let semilla = 0x06af1;
  const rnd = () => {
    semilla |= 0;
    semilla = (semilla + 0x6d2b79f5) | 0;
    let t = Math.imul(semilla ^ (semilla >>> 15), 1 | semilla);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const entero = (min: number, max: number) => min + Math.floor(rnd() * (max - min + 1));

  // Aritmética de referencia, independiente del código: TC en diezmilésimos y redondeo «mitad lejos del cero».
  const UNO = BigInt(10_000);
  const t4 = (tc: number) => BigInt(Math.round(tc * 10_000));
  const redondear = (x4: bigint) => {
    const abs = x4 < BigInt(0) ? -x4 : x4;
    const q = Number((abs * BigInt(2) + UNO) / (UNO * BigInt(2)));
    return x4 < BigInt(0) ? -q : q;
  };
  const enPesos = (usd: number, tc: number) => redondear(BigInt(usd) * t4(tc));
  const esEmpate = (x4: bigint) => (x4 < BigInt(0) ? -x4 : x4) % UNO === UNO / BigInt(2);
  /** ROUND(medio centavo de dólar × TC) en centavos de pesos. */
  const tolerancia = (tc: number) => Number((t4(tc) + BigInt(10_000)) / BigInt(20_000));

  // Tolerancia que redondea para arriba (1033,3333; 999,9999; 1001: empate), para abajo (1000,0001; 1000,4001;
  // 1000,01) y TC «x,5», que producen empates exactos al convertir importes impares.
  const TCS = [1033.3333, 999.9999, 1001, 1000.0001, 1000.4001, 1000.01, 1000.5, 999.5, 1450.5, 137.7777];
  const tcDe = (i: number) => (i % 3 === 2 ? entero(1_000_000, 30_000_000) / 10_000 : TCS[entero(0, TCS.length - 1)]);

  it("la tolerancia de los TC elegidos redondea para arriba y para abajo", () => {
    expect([1033.3333, 999.9999, 1001, 1000.0001, 1000.4001, 1000.01, 1000.5].map(toleranciaRedondeo)).toEqual([517, 500, 501, 500, 500, 500, 500]);
    for (const tc of TCS) expect(toleranciaRedondeo(tc)).toBe(tolerancia(tc));
  });

  /** Parte `total` en `n` importes positivos. */
  const partir = (total: number, n: number) => {
    const partes: number[] = [];
    let queda = total;
    for (let i = n; i > 1; i--) {
      const p = entero(1, Math.floor(queda / i));
      partes.push(p);
      queda -= p;
    }
    return [...partes, queda];
  };

  interface Caso {
    operacion: "cobranza" | "pago";
    monedaC: MonedaLinea;
    monedaD: MonedaLinea;
    tc: number;
    dinero: number;
    retenciones: number[];
    aplicados: number[];
    libros: number[];
  }
  const armar = (c: Caso) => {
    const comprobantes = c.aplicados.map((total, i) => comprobante({ tipo: c.operacion === "cobranza" ? "venta" : "compra", moneda: c.monedaC, total, tcLibros: c.libros[i] }));
    const [r1, r2] = c.operacion === "cobranza" ? [RET_IVA, RET_GAN] : [RETP_IVA, RETP_GAN];
    const mov: Mov = { moneda: c.monedaD, importe: c.dinero, tc: c.monedaC === "USD" || c.monedaD === "USD" ? c.tc : null, retenciones: c.retenciones.map((x, i) => [i % 2 ? r2 : r1, x]), comprobantes };
    return c.operacion === "cobranza" ? cobranza(mov) : pago(mov);
  };

  /** En el límite: aceptado, balanceado, pasa validarAsiento y la diferencia tiene el importe, la cuenta y el lado correctos. */
  function aceptado(c: Caso, resto: number) {
    const r = ok(armar(c));
    expect(r.resto).toBe(resto);
    const caja = c.monedaD === "ARS" ? c.dinero : enPesos(c.dinero, c.tc);
    const valor = caja + c.retenciones.reduce((s, x) => s + x, 0);
    const cancelado = c.aplicados.reduce((s, x, i) => s + (c.monedaC === "ARS" ? x : enPesos(x, c.libros[i])), 0);
    const ganancia = c.operacion === "cobranza" ? valor - cancelado : cancelado - valor;
    if (c.monedaC === "ARS") expect(ganancia).toBe(c.operacion === "cobranza" ? -resto || 0 : resto);
    const lineas = r.asiento.lineas.filter((l) => [GANANCIA, PERDIDA].includes(codigoDe(l.cuenta) as typeof GANANCIA));
    if (ganancia === 0) {
      expect(lineas).toEqual([]);
      expect(r.diferencia).toBeNull();
    } else {
      expect(r.diferencia).toEqual({ importe: Math.abs(ganancia), lado: ganancia > 0 ? "ganancia" : "perdida" });
      expect(resumen(lineas)).toEqual([[ganancia > 0 ? GANANCIA : PERDIDA, ganancia > 0 ? 0 : -ganancia, ganancia > 0 ? ganancia : 0, "ARS", Math.abs(ganancia), 1]]);
    }
  }
  const rechazado = (c: Caso, resto: number) => {
    const conTc = c.monedaC === "USD" || c.monedaD === "USD";
    expect(armar(c)).toEqual({ ok: false, error: CANCELACION_MESSAGES.noCoincide(resto, conTc ? tolerancia(c.tc) : 0) });
  };

  const COMBINACIONES = (["cobranza", "pago"] as const).flatMap((o) =>
    (["ARS", "USD"] as const).flatMap((c) => (["ARS", "USD"] as const).flatMap((d) => [false, true].map((ret) => [o, c, d, ret ? "con retenciones" : "sin retenciones"] as const))),
  );

  it.each(COMBINACIONES)("%s · comprobante %s con dinero %s · %s", (operacion, monedaC, monedaD, retTexto) => {
    const conRet = retTexto === "con retenciones";
    let empates = 0;
    for (let i = 0; i < 90; i++) {
      const n = 1 + (i % 3);
      const tc = tcDe(i);
      const tol = tolerancia(tc);
      const impar = (x: number) => (i % 2 ? x | 1 : x);
      const libros = (cantidad: number) => Array.from({ length: cantidad }, (_, j) => (monedaC === "ARS" ? 1 : (i + j) % 2 ? tc : tcDe(j)));
      const retenciones = () => (conRet ? Array.from({ length: 1 + (i % 2) }, () => entero(1, 5_000)) : []);
      const total = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
      const base = { operacion, monedaC, monedaD, tc };

      if (monedaC === "ARS" && monedaD === "ARS") {
        // Pesos con pesos: el límite es la igualdad exacta.
        const aplicados = Array.from({ length: n }, () => entero(10_000, 90_000_000));
        const r = retenciones();
        const exacto: Caso = { ...base, dinero: total(aplicados) - total(r), retenciones: r, aplicados, libros: libros(n) };
        aceptado(exacto, 0);
        rechazado({ ...exacto, dinero: exacto.dinero - 1 }, 1);
        rechazado({ ...exacto, dinero: exacto.dinero + 1 }, -1);
      } else if (monedaC === "ARS") {
        // Saldo en pesos cobrado en dólares: el saldo queda a exactamente ±tolerancia del banco más retenciones.
        const dinero = impar(entero(1_000, 90_000));
        const r = retenciones();
        if (esEmpate(BigInt(dinero) * t4(tc))) empates++;
        const valor = enPesos(dinero, tc) + total(r);
        for (const lado of [1, -1]) {
          const caso = (resto: number): Caso => ({ ...base, dinero, retenciones: r, aplicados: partir(valor + resto, n), libros: libros(n) });
          aceptado(caso(lado * tol), lado * tol);
          rechazado(caso(lado * (tol + 1)), lado * (tol + 1));
        }
      } else if (monedaD === "ARS") {
        // Dólares cobrados en pesos: el menor y el mayor importe en pesos aceptados, y un centavo más allá.
        const a = impar(entero(1_000, 90_000));
        const aplicados = partir(a, n);
        const r = retenciones();
        const exacto4 = BigInt(a) * t4(tc) - BigInt(total(r)) * UNO;
        if (esEmpate(exacto4)) empates++;
        const restoCon = (pesos: number) => redondear(exacto4 - BigInt(pesos) * UNO);
        const centro = redondear(exacto4);
        let menor = centro - tol - 3;
        while (restoCon(menor) > tol) menor++;
        let mayor = centro + tol + 3;
        while (restoCon(mayor) < -tol) mayor--;
        expect([restoCon(menor), restoCon(mayor)]).toEqual([tol, -tol]);
        const l = libros(n);
        const caso = (dinero: number): Caso => ({ ...base, dinero, retenciones: r, aplicados, libros: l });
        aceptado(caso(menor), tol);
        aceptado(caso(mayor), -tol);
        rechazado(caso(menor - 1), tol + 1);
        rechazado(caso(mayor + 1), -tol - 1);
      } else if (!conRet) {
        // Dólares con dólares sin retenciones: solo el importe exacto; un centavo de dólar de más o de menos ya no entra.
        const a = impar(entero(1_000, 90_000));
        const aplicados = partir(a, n);
        const caso = (dinero: number): Caso => ({ ...base, dinero, retenciones: [], aplicados, libros: libros(n) });
        const l = caso(a);
        aceptado(l, 0);
        for (const d of [-1, 1]) rechazado({ ...l, dinero: a + d }, redondear(BigInt(-d) * t4(tc)));
      } else {
        // Dólares con dólares y retenciones en pesos: la retención lleva el resto a ±tolerancia, y un centavo de peso más allá.
        const k = impar(entero(2, 60));
        const a = entero(1_000, 90_000);
        const aplicados = partir(a, n);
        const exacto4 = BigInt(k) * t4(tc);
        if (esEmpate(exacto4)) empates++;
        const restoCon = (ret: number) => redondear(exacto4 - BigInt(ret) * UNO);
        const l = libros(n);
        for (const lado of [1, -1]) {
          let ret = redondear(exacto4) - lado * tol - lado * 3;
          while (lado * restoCon(ret) < tol) ret -= lado;
          while (lado * restoCon(ret) > tol) ret += lado;
          const caso = (x: number): Caso => {
            const primera = i % 2 ? entero(1, x - 1) : null;
            return { ...base, dinero: a - k, retenciones: primera === null ? [x] : [primera, x - primera], aplicados, libros: l };
          };
          aceptado(caso(ret), lado * tol);
          rechazado(caso(ret - lado), lado * (tol + 1));
        }
      }
    }
    // Donde puede haber empates exactos de redondeo, la corrida los ejercitó.
    const puedeEmpatar = monedaC !== monedaD || (monedaC === "USD" && conRet);
    if (puedeEmpatar) expect(empates).toBeGreaterThan(0);
  });

  it("empates exactos (TC 1.000,5, tolerancia $ 5,00): a ±499,5 se redondea a ±500 y entra; a ±500,5 se rechaza", () => {
    const tc = 1000.5;
    const base = { operacion: "cobranza" as const, tc, retenciones: [], libros: [1000] };
    // Dólares en pesos: USD 100,01 × 1.000,5 = 10.006.000,5 centavos.
    const usd: Omit<Caso, "dinero"> = { ...base, monedaC: "USD", monedaD: "ARS", aplicados: [10_001] };
    aceptado({ ...usd, dinero: 10_005_501 }, 500);
    aceptado({ ...usd, dinero: 10_006_500 }, -500);
    rechazado({ ...usd, dinero: 10_005_500 }, 501);
    rechazado({ ...usd, dinero: 10_006_501 }, -501);
    // Pesos en dólares: el banco es ROUND(10.006.000,5) = 10.006.001.
    const ars = (saldo: number): Caso => ({ ...base, monedaC: "ARS", monedaD: "USD", dinero: 10_001, aplicados: [saldo], libros: [1] });
    aceptado(ars(10_006_501), 500);
    aceptado(ars(10_005_501), -500);
    rechazado(ars(10_006_502), 501);
    rechazado(ars(10_005_500), -501);
    // Dólares con dólares: un centavo de dólar (1.000,5 centavos de peso) cubierto con retención.
    const conRet = (ret: number): Caso => ({ ...base, monedaC: "USD", monedaD: "USD", dinero: 9_999, retenciones: [ret], aplicados: [10_000] });
    aceptado(conRet(501), 500);
    aceptado(conRet(1_500), -500);
    rechazado(conRet(500), 501);
    rechazado(conRet(1_501), -501);
  });
});

// ── Otros ────────────────────────────────────────────────────────────────────

const manual = (cuenta: string, lado: "debe" | "haber", importe: number, over: Record<string, unknown> = {}) => ({ cuenta: id(cuenta), lado, moneda: "ARS" as const, importe, tc: null, ...over });
const otros = (lineas: ReturnType<typeof manual>[], concepto = "Aporte") => armarAsientoOtros({ fecha: "2026-12-01", concepto, lineas }, PLAN);

describe("armarAsientoOtros", () => {
  it("líneas a mano, con UN y Proyecto cuando la cuenta los pide; USD con su TC", () => {
    const r = ok(otros([manual("5.1.1.01", "debe", 100_000, { unidadNegocio: "recUN", proyecto: "recPR" }), manual(BANCO_USD, "haber", 100, { moneda: "USD", tc: 1000 })]));
    expect(resumen(r.asiento.lineas)).toEqual([["5.1.1.01", 100_000, 0, "ARS", 100_000, 1], [BANCO_USD, 0, 100_000, "USD", 100, 1000]]);
    expect(r.asiento).toMatchObject({ origen: { origen: "Tesorería", tipoTesoreria: "Otros" }, concepto: "Otros · Aporte", clase: "Normal" });
    expect(otros([manual("5.1.1.01", "debe", 1), manual(BANCO, "haber", 1)])).toMatchObject({ ok: false, regla: 6 });
  });

  it("rubro 6: admitido acá y solo si todas las líneas son del rubro 6 (Clase No documentado)", () => {
    expect(ok(otros([manual(CAJA_B, "debe", 5_000), manual(PARTICULAR_SK, "haber", 5_000)])).asiento.clase).toBe("No documentado");
    expect(otros([manual(CAJA_B, "debe", 5_000), manual(BANCO, "haber", 5_000)])).toMatchObject({ ok: false, regla: 4, error: ASIENTO_MESSAGES.rubro6Mezclado });
    const lineas = ok(otros([manual(CAJA_B, "debe", 5_000), manual(PARTICULAR_LR, "haber", 5_000)])).asiento.lineas;
    for (const origen of [{ origen: "Tesorería" as const, tipoTesoreria: "Cobranza" as const }, { origen: "Venta" as const }]) expect(validarAsiento(lineas, origen, PLAN)).toMatchObject({ ok: false, regla: 5 });
  });

  it("regla 8 y balance: los de validarAsiento; no agrega ni corrige líneas", () => {
    expect(otros([manual(DEUDORES, "debe", 1), manual(BANCO, "haber", 1)])).toMatchObject({ ok: false, regla: 8 });
    expect(otros([manual(BANCO, "debe", 2), manual(CAJA, "haber", 1)])).toMatchObject({ ok: false, regla: 2 });
  });

  it("errores de la línea: importe, TC en pesos, USD sin TC; sin concepto", () => {
    expect(otros([manual(BANCO, "debe", 0), manual(CAJA, "haber", 1)])).toMatchObject({ ok: false, linea: 1 });
    expect(otros([manual(BANCO, "debe", 1, { tc: 2 }), manual(CAJA, "haber", 1)])).toMatchObject({ ok: false, linea: 1 });
    expect(otros([manual(BANCO, "debe", 1), manual(CAJA_USD, "haber", 1, { moneda: "USD" })])).toMatchObject({ ok: false, linea: 2 });
    expect(error(otros([manual(BANCO, "debe", 1), manual(CAJA, "haber", 1)], "  "))).toBe(M.concepto);
  });
});

// ── Transferencias y compra o venta de dólares ───────────────────────────────

const pata = (cuenta: string, importe: number, moneda: MonedaLinea = "ARS") => ({ cuenta: id(cuenta), moneda, importe });
const transferir = (o: Partial<TransferenciaParaAsiento> & Pick<TransferenciaParaAsiento, "origen" | "destino">) => armarAsientoTransferencia({ fecha: "2026-12-01", tc: null, libros: null, ...o }, PLAN);

describe("armarAsientoTransferencia", () => {
  it("misma moneda: un asiento, Debe destino, Haber origen", () => {
    const r = ok(transferir({ origen: pata(BANCO, 70_000), destino: pata(CAJA, 70_000) }));
    expect(resumen(r.asiento.lineas)).toEqual([[CAJA, 70_000, 0, "ARS", 70_000, 1], [BANCO, 0, 70_000, "ARS", 70_000, 1]]);
    expect(r.asiento.concepto).toBe(`Transferencia · ${BANCO} → ${CAJA}`);
  });

  it("dólares a dólares: las dos líneas al TC de referencia, sin diferencia", () => {
    const r = ok(transferir({ origen: pata(BANCO_USD, 100, "USD"), destino: pata(CAJA_USD, 100, "USD"), libros: { valor: 105_000, tc: 1050 } }));
    expect(r.asiento.lineas.map((l) => [l.debe + l.haber, l.tc])).toEqual([[105_000, 1050], [105_000, 1050]]);
    expect(r.diferencia).toBeNull();
  });

  it("compra de dólares: entran a su valor contable; con TC de referencia igual al de la operación no hay diferencia", () => {
    const r = ok(transferir({ origen: pata(BANCO, 120_000_000), destino: pata(BANCO_USD, 100_000, "USD"), tc: 1200, libros: { valor: 120_000_000, tc: 1200 } }));
    expect(resumen(r.asiento.lineas)).toEqual([[BANCO_USD, 120_000_000, 0, "USD", 100_000, 1200], [BANCO, 0, 120_000_000, "ARS", 120_000_000, 1]]);
    expect(r.asiento.concepto).toBe(`Compra de dólares · ${BANCO} → ${BANCO_USD}`);
    const conReferencia = ok(transferir({ origen: pata(BANCO, 120_000_000), destino: pata(BANCO_USD, 100_000, "USD"), tc: 1200, libros: { valor: 115_000_000, tc: 1150 } }));
    expect(conReferencia.diferencia).toEqual({ importe: 5_000_000, lado: "perdida" });
  });

  it("venta de dólares: salen a su valor contable y la diferencia contra los pesos es ganancia o pérdida", () => {
    const vender = (tcLibros: number) => ok(transferir({ origen: pata(BANCO_USD, 10_000, "USD"), destino: pata(BANCO, 12_000_000), tc: 1200, libros: { valor: 10_000 * tcLibros, tc: tcLibros } }));
    expect(resumen(vender(1100).asiento.lineas)).toEqual([[BANCO, 12_000_000, 0, "ARS", 12_000_000, 1], [BANCO_USD, 0, 11_000_000, "USD", 10_000, 1100], [GANANCIA, 0, 1_000_000, "ARS", 1_000_000, 1]]);
    expect(vender(1300).diferencia).toEqual({ importe: 1_000_000, lado: "perdida" });
  });

  it("entre monedas: los pesos tienen que coincidir con los dólares al TC de la operación dentro de la tolerancia; el resto va a diferencia", () => {
    const comprar = (pesos: number) => transferir({ origen: pata(BANCO, pesos), destino: pata(BANCO_USD, 10_000, "USD"), tc: 1033.3333, libros: { valor: 10_333_333, tc: 1033.3333 } });
    expect(ok(comprar(10_333_333 + 517)).diferencia).toEqual({ importe: 517, lado: "perdida" });
    expect(error(comprar(10_333_333 + 518))).toBe(M.noCoincideCambio(10_333_851, 10_333_333, 517));
  });

  it("el valor contable tiene que salir de los dólares por su TC de referencia (regla 7)", () => {
    const r = transferir({ origen: pata(BANCO_USD, 100_000, "USD"), destino: pata(BANCO, 120_000_000), tc: 1200, libros: { valor: 110_000_001, tc: 1100 } });
    expect(error(r)).toBe(M.valorLibros(110_000_001, 110_000_000));
  });

  const fx = { origen: pata(BANCO, 1_000), destino: pata(BANCO_USD, 1, "USD") };
  it.each<[string, Parameters<typeof transferir>[0], string]>([
    ["misma cuenta", { origen: pata(BANCO, 1), destino: pata(BANCO, 1) }, M.mismaCuenta],
    ["importes distintos en la misma moneda", { origen: pata(BANCO, 2), destino: pata(CAJA, 1) }, M.mismaMonedaImporte],
    ["TC en la misma moneda", { origen: pata(BANCO, 1), destino: pata(CAJA, 1), tc: 1 }, M.mismaMonedaTc],
    ["valor contable en pesos a pesos", { origen: pata(BANCO, 1), destino: pata(CAJA, 1), libros: { valor: 1, tc: 1 } }, M.sinValorLibros],
    ["entre monedas sin TC", { ...fx, libros: { valor: 1_000, tc: 1000 } }, M.tcOperacion],
    ["entre monedas sin valor contable", { ...fx, tc: 1000 }, M.faltaValorLibros],
    ["TC de referencia inválido", { ...fx, tc: 1000, libros: { valor: 1_000, tc: 0 } }, M.tcLibros],
    ["destino que no es de activo", { origen: pata(BANCO, 1), destino: pata(PROVEEDORES, 1) }, M.noEsActivo(PROVEEDORES)],
    ["origen que no es de activo", { origen: pata(PROVEEDORES, 1), destino: pata(BANCO, 1) }, M.noEsActivo(PROVEEDORES)],
  ])("%s → error", (_n, o, mensaje) => expect(error(transferir(o))).toBe(mensaje));

  it("Caja B: no recibe de un banco; sí de la cuenta particular no documentada de cada socio", () => {
    expect(error(transferir({ origen: pata(BANCO, 1), destino: pata(CAJA_B, 1) }))).toBe(M.cajaBDesdeBanco());
    expect(M.cajaBDesdeBanco()).toContain(`${PARTICULAR_SK} o ${PARTICULAR_LR}`);
    expect(error(transferir({ origen: pata("1.1.4.04", 1), destino: pata(CAJA_B, 1) }))).toBe(M.cajaBDesdeBanco());
    for (const socio of [PARTICULAR_SK, PARTICULAR_LR]) {
      const r = ok(transferir({ origen: pata(socio, 900), destino: pata(CAJA_B, 900) }));
      expect(r.asiento.clase).toBe("No documentado");
      expect(resumen(r.asiento.lineas)).toEqual([[CAJA_B, 900, 0, "ARS", 900, 1], [socio, 0, 900, "ARS", 900, 1]]);
    }
    // La cuenta particular solo es contrapartida de la Caja B, y la Caja B no manda plata a un banco.
    expect(error(transferir({ origen: pata(PARTICULAR_SK, 1), destino: pata(BANCO, 1) }))).toBe(M.noEsActivo(PARTICULAR_SK));
    expect(transferir({ origen: pata(CAJA_B, 1), destino: pata(BANCO, 1) })).toMatchObject({ ok: false, regla: 4 });
  });
});

// ── Balance sobre asientos de todos los armadores ────────────────────────────

describe("Balance sobre un set de asientos de Tesorería: Debe = Haber y Activo = Pasivo + PN", () => {
  it("con cobranzas, pagos, tarjeta, otros, transferencias, compra y venta de dólares y rubro 6", () => {
    const asientos = [
      ok(cobranza({ importe: 950, retenciones: [[RET_IVA, 50]], comprobantes: [comprobante({ total: 1_000 })] })),
      ok(cobranza({ moneda: "USD", importe: 10_000, tc: 1200, comprobantes: [comprobante({ moneda: "USD", total: 10_000, tcLibros: 1000 })] })),
      ok(cobranza({ moneda: "USD", importe: 9_677, tc: 1033.3333, comprobantes: [comprobante({ total: 10_000_000 })] })),
      ok(pago({ importe: 9_000_000, tc: 900, comprobantes: [comprobante({ tipo: "compra", moneda: "USD", total: 10_000, tcLibros: 1000 })] })),
      ok(pago({ importe: 800, retenciones: [[RETP_GAN, 200]], comprobantes: [comprobante({ tipo: "compra", total: 1_000 })] })),
      ok(pago({ importe: 400, comprobantes: [comprobante({ tipo: "compra", total: 400, formaDePago: id(TARJETAS) })] }, { contraparte: { tipo: "tarjeta" } })),
      ok(otros([manual("5.1.1.01", "debe", 777, { unidadNegocio: "recUN", proyecto: "recPR" }), manual(BANCO, "haber", 777)])),
      ok(otros([manual(CAJA_B, "debe", 5_000), manual(PARTICULAR_SK, "haber", 5_000)])),
      ok(transferir({ origen: pata(BANCO, 70_000), destino: pata(CAJA, 70_000) })),
      ok(transferir({ origen: pata(BANCO, 120_000_000), destino: pata(BANCO_USD, 100_000, "USD"), tc: 1200, libros: { valor: 115_000_000, tc: 1150 } })),
      ok(transferir({ origen: pata(BANCO_USD, 10_000, "USD"), destino: pata(BANCO, 12_000_000), tc: 1200, libros: { valor: 11_000_000, tc: 1100 } })),
      ok(transferir({ origen: pata(PARTICULAR_LR, 900), destino: pata(CAJA_B, 900) })),
    ];
    const movimientos = asientos.flatMap((r) => r.asiento.lineas.map((l) => ({ cuenta: l.cuenta, fecha: r.asiento.fecha, debe: l.debe, haber: l.haber, moneda: l.monedaOriginal, original: l.importeOriginal })));
    const cierre = parseCierreEjercicio("06-30");
    if (!cierre.ok) throw new Error(cierre.error);
    const acumulado = acumularSaldos(PLAN, movimientos, { desde: "2026-07-01", hasta: "2026-12-31" }, cierre.data);
    const secciones = ["normal", "noDocumentado"] as const;
    const sys = sumasYSaldos(PLAN, acumulado, secciones);
    const esp = situacionPatrimonial(PLAN, acumulado, secciones);
    expect(acumulado.desconocidas.size).toBe(0);
    expect([...sys.controles, ...esp.controles].filter((c) => !c.ok)).toEqual([]);
    expect(sys.controles.length + esp.controles.length).toBeGreaterThanOrEqual(6);
    for (const s of secciones) expect(esp.totales[s].activo).toBe(esp.totales[s].pasivo + esp.totales[s].pn);
    expect(esp.totales.noDocumentado.activo).toBe(5_900);
  });
});

// ── Cuentas del sistema ──────────────────────────────────────────────────────

describe("los armadores leen los códigos solo de CUENTAS_SISTEMA", () => {
  const ARCHIVOS = ["lib/contabilidad/moneda.ts", "lib/contabilidad/aplicaciones.ts", "lib/contabilidad/tesoreria.ts"];
  it.each(ARCHIVOS)("%s no escribe ningún código del sistema (ni dentro de un texto)", (file) => {
    const code = stripComments(read(file));
    expect([...CODIGOS_SISTEMA, ...PREFIJOS_SISTEMA].filter((c) => code.includes(c))).toEqual([]);
  });

  it("las cuentas que usan existen en el plan, son imputables y activas, y su Moneda es la que suponen", () => {
    const de = (codigo: string) => PLAN.find((c) => c.codigo === codigo)!;
    const ars = [...CUENTAS_SISTEMA.retencionesSufridasCobranzas, ...CUENTAS_SISTEMA.retencionesPracticadasPagos, GANANCIA, PERDIDA, CAJA_B, PARTICULAR_SK, PARTICULAR_LR];
    for (const codigo of ars) expect(de(codigo)).toMatchObject({ imputable: true, estado: "Activa", moneda: "ARS" });
    for (const codigo of [DEUDORES, PROVEEDORES, TARJETAS]) expect(de(codigo)).toMatchObject({ imputable: true, estado: "Activa", moneda: "Ambas" });
  });

  it("falta o está repetida la cuenta del sistema → error, sin asiento", () => {
    const c = comprobante({ total: 1_000 });
    const sin = armarAsientoCobranza({ ...movimiento({ importe: 1_000, comprobantes: [c] }), cliente: { id: CLIENTE, nombre: "x" } }, PLAN.filter((x) => x.codigo !== DEUDORES));
    expect(error(sin)).toBe(M.cuentaSistemaFalta(DEUDORES));
    const repetida = armarAsientoCobranza({ ...movimiento({ importe: 1_000, comprobantes: [c] }), cliente: { id: CLIENTE, nombre: "x" } }, [...PLAN, { ...PLAN.find((x) => x.codigo === DEUDORES)!, id: "recDUP" }]);
    expect(error(repetida)).toBe(M.cuentaSistemaRepetida(DEUDORES));
  });
});
