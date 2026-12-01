/**
 * Motor contable puro (CC-F6-02b): validarAsiento (las 8 reglas y su orden), Clase, bimonetaridad
 * (los 4 casos, el espejo del pago y redondeos), numeración por ejercicio y reglas de links.
 */
import { describe, expect, it } from "vitest";

import {
  ASIENTO_MESSAGES,
  claseDeLineas,
  validarAsiento,
  validarCuentas,
  validarVinculosAplicacion,
  validarVinculosAsiento,
  VINCULO_MESSAGES,
  type CuentaContable,
  type Linea,
  type Origen,
} from "@/lib/contabilidad/asientos";
import { CODIGOS_SISTEMA, CUENTAS_SISTEMA } from "@/lib/contabilidad/cuentas-sistema";
import { aplicarDinero, convertirAPesos, MONEDA_MESSAGES, type Aplicacion } from "@/lib/contabilidad/moneda";
import { BORRADOR_HUERFANO_MS, compararAntiguedad, detectarInconsistencias, elegirVigente, elegirVigenteSano, esVigenteSano, hayErrores, lineaActivaValida } from "@/lib/contabilidad/integridad";
import { ejercicioDe, NUMERACION_MESSAGES, numerarAsientos, parseCierreEjercicio, type AsientoParaNumerar } from "@/lib/contabilidad/numeracion";
import { esTcValido } from "@/lib/contabilidad/tipo-cambio";

const cuenta = (id: string, codigo: string, extra: Partial<CuentaContable> = {}): CuentaContable => ({
  id,
  codigo,
  imputable: true,
  estado: "Activa",
  moneda: "ARS",
  requiereUN: false,
  requiereProyecto: false,
  ...extra,
});

const C = {
  caja: cuenta("recCAJA0000000001", "1.1.1.01"),
  cajaUsd: cuenta("recCAJAUSD0000001", "1.1.1.02", { moneda: "USD" }),
  deudores: cuenta("recDEUDORES000001", CUENTAS_SISTEMA.deudoresPorVentas, { moneda: "Ambas" }),
  proveedores: cuenta("recPROVEEDORES001", CUENTAS_SISTEMA.proveedores, { moneda: "Ambas" }),
  capital: cuenta("recCAPITAL0000001", "3.1.1.01"),
  honorarios: cuenta("recHONORARIOS0001", "4.1.1.01", { requiereUN: true, requiereProyecto: true }),
  titulo: cuenta("recTITULO00000001", "1.1.1", { imputable: false }),
  inactiva: cuenta("recINACTIVA000001", "5.9.9.01", { estado: "Inactiva" }),
  cajaB: cuenta("recCAJAB000000001", CUENTAS_SISTEMA.cajaB),
  gasto6: cuenta("recGASTO600000001", "6.4.1.01"),
  ganancia: cuenta("recGANANCIA000001", CUENTAS_SISTEMA.diferenciaDeCambioGanancia),
  perdida: cuenta("recPERDIDA0000001", CUENTAS_SISTEMA.diferenciaDeCambioPerdida),
};
const CUENTAS = Object.values(C);

let orden = 0;
const base = { unidadNegocio: null, proyecto: null, cliente: null, proveedor: null };
/** Línea en pesos (centavos). */
const ars = (c: CuentaContable, debe: number, haber: number, extra: Partial<Linea> = {}): Linea => ({
  cuenta: c.id,
  debe,
  haber,
  monedaOriginal: "ARS",
  importeOriginal: debe || haber,
  tc: 1,
  ...base,
  orden: ++orden,
  ...extra,
});
/** Línea en dólares: `original` en centavos de USD; Debe o Haber = ROUND(original × TC; 2). */
const usd = (c: CuentaContable, lado: "debe" | "haber", original: number, tc: number, extra: Partial<Linea> = {}): Linea => {
  const pesos = convertirAPesos(original, tc);
  return { cuenta: c.id, debe: lado === "debe" ? pesos : 0, haber: lado === "haber" ? pesos : 0, monedaOriginal: "USD", importeOriginal: original, tc, ...base, orden: ++orden, ...extra };
};

const OTROS: Origen = { origen: "Tesorería", tipoTesoreria: "Otros" };
const COBRANZA: Origen = { origen: "Tesorería", tipoTesoreria: "Cobranza" };
const VENTA: Origen = { origen: "Venta" };

const ok = (lineas: Linea[], origen: Origen = OTROS) => expect(validarAsiento(lineas, origen, CUENTAS)).toEqual({ ok: true });
const falla = (lineas: Linea[], origen: Origen, regla: number, error: string, linea?: number) =>
  expect(validarAsiento(lineas, origen, CUENTAS)).toEqual({ ok: false, regla, error, ...(linea ? { linea } : {}) });

describe("CUENTAS_SISTEMA (CC-F6-02b)", () => {
  it("expone por nombre las cuentas que usa el motor, y son cuentas del sistema protegidas", () => {
    expect(CUENTAS_SISTEMA).toMatchObject({
      deudoresPorVentas: "1.1.2.01",
      proveedores: "2.1.1.01",
      ivaDebitoFiscal: "2.1.3.01",
      ivaCreditoFiscal: "1.1.3.01",
      diferenciaDeCambioGanancia: "4.2.1.02",
      diferenciaDeCambioPerdida: "5.4.1.03",
    });
    for (const k of ["deudoresPorVentas", "proveedores", "ivaDebitoFiscal", "ivaCreditoFiscal", "diferenciaDeCambioGanancia", "diferenciaDeCambioPerdida"] as const) {
      expect(CODIGOS_SISTEMA).toContain(CUENTAS_SISTEMA[k]);
    }
  });

  it("las Regularizadoras no están: el motor lee la marca, no el código", () => {
    expect(CODIGOS_SISTEMA).not.toContain("1.1.2.02");
    expect(CODIGOS_SISTEMA).not.toContain("1.2.1.99");
  });
});

describe("validarAsiento · las 8 reglas", () => {
  it("un asiento correcto pasa (ARS, USD, con UN/Proyecto, Cliente y Proveedor)", () => {
    ok([ars(C.caja, 100_00, 0), ars(C.capital, 0, 100_00)]);
    ok([usd(C.cajaUsd, "debe", 1_000_00, 1050.5), ars(C.capital, 0, 1_050_500_00)]);
    ok([ars(C.deudores, 121_00, 0, { cliente: "recCLIENTE0000001" }), ars(C.honorarios, 0, 121_00, { unidadNegocio: "recUN000000000001", proyecto: "recPROY0000000001" })], VENTA);
    ok([ars(C.proveedores, 50_00, 0, { proveedor: "recPROV0000000001" }), ars(C.caja, 0, 50_00)], { origen: "Tesorería", tipoTesoreria: "PagoAProveedores" });
  });

  it("1 · al menos 2 líneas; Debe o Haber > 0, nunca los dos", () => {
    falla([ars(C.caja, 100_00, 0)], OTROS, 1, ASIENTO_MESSAGES.pocasLineas);
    falla([ars(C.caja, 100_00, 0), ars(C.capital, 0, 0)], OTROS, 1, ASIENTO_MESSAGES.importeLinea(2), 2);
    falla([ars(C.caja, 100_00, 100_00), ars(C.capital, 0, 0)], OTROS, 1, ASIENTO_MESSAGES.importeLinea(1), 1);
    falla([ars(C.caja, -100_00, 0), ars(C.capital, 0, -100_00)], OTROS, 1, ASIENTO_MESSAGES.importeLinea(1), 1);
    falla([ars(C.caja, 100.5, 0), ars(C.capital, 0, 100.5)], OTROS, 1, ASIENTO_MESSAGES.importeLinea(1), 1);
  });

  it("2 · Σ Debe = Σ Haber en centavos de ARS", () => {
    falla([ars(C.caja, 100_00, 0), ars(C.capital, 0, 99_99)], OTROS, 2, ASIENTO_MESSAGES.desbalanceado(100_00, 99_99));
    expect(ASIENTO_MESSAGES.desbalanceado(123_456_78, 1)).toBe("El asiento no balancea: el Debe suma $ 123.456,78 y el Haber $ 0,01.");
    ok([ars(C.caja, 33_33, 0), ars(C.caja, 66_67, 0), ars(C.capital, 0, 100_00)]);
  });

  it("3 · cuentas imputables, activas y de la moneda de la línea", () => {
    falla([ars(C.caja, 1_00, 0), ars({ ...C.capital, id: "recNOEXISTE000001" }, 0, 1_00)], OTROS, 3, ASIENTO_MESSAGES.cuentaInexistente(2), 2);
    falla([ars(C.titulo, 1_00, 0), ars(C.capital, 0, 1_00)], OTROS, 3, ASIENTO_MESSAGES.cuentaNoImputable(1, "1.1.1"), 1);
    falla([ars(C.caja, 1_00, 0), ars(C.inactiva, 0, 1_00)], OTROS, 3, ASIENTO_MESSAGES.cuentaInactiva(2, "5.9.9.01"), 2);
    // USD solo acepta USD; ARS solo ARS; Ambas las dos.
    falla([ars(C.cajaUsd, 1_00, 0), ars(C.capital, 0, 1_00)], OTROS, 3, ASIENTO_MESSAGES.monedaCuenta(1, "1.1.1.02", "USD"), 1);
    falla([usd(C.caja, "debe", 1_00, 1000), ars(C.capital, 0, 1_000_00)], OTROS, 3, ASIENTO_MESSAGES.monedaCuenta(1, "1.1.1.01", "ARS"), 1);
    ok([usd(C.deudores, "debe", 1_00, 1000, { cliente: "recCLIENTE0000001" }), ars(C.deudores, 0, 1_000_00, { cliente: "recCLIENTE0000001" })]);
  });

  it("4 · rubro 6 cerrado: si una línea es del rubro 6, todas", () => {
    falla([ars(C.cajaB, 1_00, 0), ars(C.capital, 0, 1_00)], OTROS, 4, ASIENTO_MESSAGES.rubro6Mezclado);
    ok([ars(C.cajaB, 1_00, 0), ars(C.gasto6, 0, 1_00)]);
  });

  it("5 · rubro 6 solo con Tesorería «Otros» (nunca Venta, Compra, Migración, Apertura ni Cierre)", () => {
    const r6 = () => [ars(C.gasto6, 1_00, 0), ars(C.cajaB, 0, 1_00)];
    for (const origen of [{ origen: "Venta" }, { origen: "Compra" }, { origen: "Migración" }, { origen: "Apertura" }, { origen: "Cierre" }, COBRANZA, { origen: "Tesorería", tipoTesoreria: "PagoAProveedores" }] as Origen[]) {
      falla(r6(), origen, 5, ASIENTO_MESSAGES.rubro6Origen);
    }
    ok(r6(), OTROS);
  });

  it("6 · Requiere UN y Requiere Proyecto", () => {
    falla([ars(C.caja, 1_00, 0), ars(C.honorarios, 0, 1_00, { proyecto: "recPROY0000000001" })], OTROS, 6, ASIENTO_MESSAGES.requiereUN(2, "4.1.1.01"), 2);
    falla([ars(C.caja, 1_00, 0), ars(C.honorarios, 0, 1_00, { unidadNegocio: "recUN000000000001" })], OTROS, 6, ASIENTO_MESSAGES.requiereProyecto(2, "4.1.1.01"), 2);
  });

  it("7 · moneda: USD con TC > 0 y Debe/Haber = ROUND(original × TC; 2); ARS con TC 1 y original = importe", () => {
    const capital = (pesos: number) => ars(C.capital, 0, pesos);
    falla([{ ...usd(C.cajaUsd, "debe", 1_00, 1000), tc: 0 }, capital(1_000_00)], OTROS, 7, ASIENTO_MESSAGES.tcInvalido(1), 1);
    falla([{ ...usd(C.cajaUsd, "debe", 1_00, 1000), importeOriginal: 0 }, capital(1_000_00)], OTROS, 7, ASIENTO_MESSAGES.importeOriginalInvalido(1), 1);
    falla([{ ...usd(C.cajaUsd, "debe", 1_00, 1000), debe: 1_000_01 }, capital(1_000_01)], OTROS, 7, ASIENTO_MESSAGES.conversion(1), 1);
    falla([{ ...ars(C.caja, 1_00, 0), tc: 1.5 }, capital(1_00)], OTROS, 7, ASIENTO_MESSAGES.arsTc(1), 1);
    falla([{ ...ars(C.caja, 1_00, 0), importeOriginal: 2_00 }, capital(1_00)], OTROS, 7, ASIENTO_MESSAGES.arsTc(1), 1);
    // Redondeo como Excel: 0,15 USD × 1003,3 = 150,495 → 150,50 (no 150,49).
    ok([usd(C.cajaUsd, "debe", 15, 1003.3), capital(150_50)]);
    expect(convertirAPesos(15, 1003.3)).toBe(150_50);
  });

  it("8 · Deudores por ventas exige Cliente y Proveedores exige Proveedor (también en Tesorería «Otros»)", () => {
    falla([ars(C.deudores, 1_00, 0), ars(C.capital, 0, 1_00)], OTROS, 8, ASIENTO_MESSAGES.requiereCliente(1), 1);
    falla([ars(C.caja, 1_00, 0), ars(C.proveedores, 0, 1_00)], OTROS, 8, ASIENTO_MESSAGES.requiereProveedor(2), 2);
  });

  it("el orden es fijo: devuelve el PRIMER error", () => {
    // 1 antes que 2 y 3
    falla([ars(C.titulo, 1_00, 0)], OTROS, 1, ASIENTO_MESSAGES.pocasLineas);
    // 2 antes que 3
    falla([ars(C.titulo, 1_00, 0), ars(C.capital, 0, 2_00)], OTROS, 2, ASIENTO_MESSAGES.desbalanceado(1_00, 2_00));
    // 3 antes que 4 y 8
    falla([ars(C.deudores, 1_00, 0), ars(C.inactiva, 0, 1_00)], OTROS, 3, ASIENTO_MESSAGES.cuentaInactiva(2, "5.9.9.01"), 2);
    // 4 antes que 5
    falla([ars(C.cajaB, 1_00, 0), ars(C.capital, 0, 1_00)], VENTA, 4, ASIENTO_MESSAGES.rubro6Mezclado);
    // 5 antes que 6
    falla([ars(C.gasto6, 1_00, 0), ars(C.cajaB, 0, 1_00)], VENTA, 5, ASIENTO_MESSAGES.rubro6Origen);
    // 6 antes que 7
    falla([{ ...ars(C.honorarios, 1_00, 0), tc: 2 }, ars(C.capital, 0, 1_00)], OTROS, 6, ASIENTO_MESSAGES.requiereUN(1, "4.1.1.01"), 1);
    // 7 antes que 8
    falla([ars(C.deudores, 1_00, 0), { ...ars(C.capital, 0, 1_00), tc: 2 }], OTROS, 7, ASIENTO_MESSAGES.arsTc(2), 2);
  });

  it("nota de crédito (Signo −1): el llamador invierte Debe y Haber y el asiento valida igual", () => {
    const factura = [ars(C.deudores, 121_00, 0, { cliente: "recCLIENTE0000001" }), ars(C.honorarios, 0, 121_00, { unidadNegocio: "recUN000000000001", proyecto: "recPROY0000000001" })];
    const nc = factura.map((l) => ({ ...l, debe: l.haber, haber: l.debe }));
    ok(factura, VENTA);
    ok(nc, VENTA);
  });

  it("Clase: «No documentado» si las líneas son del rubro 6; si no, «Normal»", () => {
    expect(claseDeLineas([ars(C.gasto6, 1_00, 0), ars(C.cajaB, 0, 1_00)], CUENTAS)).toBe("No documentado");
    expect(claseDeLineas([ars(C.caja, 1_00, 0), ars(C.capital, 0, 1_00)], CUENTAS)).toBe("Normal");
  });
});

// ── Bimonetaridad ──────────────────────────────────────────────────────────

const balancea = (a: Aplicacion) => expect(a.lineas.reduce((s, l) => s + l.debe, 0)).toBe(a.lineas.reduce((s, l) => s + l.haber, 0));
/** Las propuestas pasan validarAsiento con la caja y la contraparte reales (y su moneda). */
function validaComoAsiento(a: Aplicacion, cajaUsd: boolean, op: "cobranza" | "pago") {
  const porCodigo = new Map(CUENTAS.map((c) => [c.codigo, c]));
  const lineas: Linea[] = a.lineas.map((p, i) => ({
    cuenta: p.rol === "caja" ? (cajaUsd ? C.cajaUsd.id : C.caja.id) : porCodigo.get(p.codigo!)!.id,
    debe: p.debe,
    haber: p.haber,
    monedaOriginal: p.monedaOriginal,
    importeOriginal: p.importeOriginal,
    tc: p.tc,
    ...base,
    cliente: op === "cobranza" && p.rol === "contraparte" ? "recCLIENTE0000001" : null,
    proveedor: op === "pago" && p.rol === "contraparte" ? "recPROV0000000001" : null,
    orden: i + 1,
  }));
  expect(validarAsiento(lineas, op === "cobranza" ? COBRANZA : { origen: "Tesorería", tipoTesoreria: "PagoAProveedores" }, CUENTAS)).toEqual({ ok: true });
}
const aplicar = (...args: Parameters<typeof aplicarDinero>) => {
  const r = aplicarDinero(...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};

describe("moneda.ts · aplicación de una cobranza (y el pago, espejo)", () => {
  it("factura USD cobrada en pesos: aplicado USD = ARS ÷ TC asignado; diferencia a 4.2.1.02 o 5.4.1.03", () => {
    // Factura USD 1.000 a TC 1.000; se cobran $ 1.050.000 a TC asignado 1.050 → USD 1.000 aplicados, ganancia $ 50.000.
    const a = aplicar("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "ARS", importe: 1_050_000_00, tc: 1050 });
    expect(a).toMatchObject({ aplicado: 1_000_00, caja: 1_050_000_00, cancelado: 1_000_000_00, diferencia: { importe: 50_000_00, lado: "ganancia" } });
    expect(a.lineas).toEqual([
      { rol: "caja", codigo: null, debe: 1_050_000_00, haber: 0, monedaOriginal: "ARS", importeOriginal: 1_050_000_00, tc: 1 },
      { rol: "contraparte", codigo: CUENTAS_SISTEMA.deudoresPorVentas, debe: 0, haber: 1_000_000_00, monedaOriginal: "USD", importeOriginal: 1_000_00, tc: 1000 },
      { rol: "diferencia", codigo: CUENTAS_SISTEMA.diferenciaDeCambioGanancia, debe: 0, haber: 50_000_00, monedaOriginal: "ARS", importeOriginal: 50_000_00, tc: 1 },
    ]);
    balancea(a);
    validaComoAsiento(a, false, "cobranza");
    // Con un TC asignado menor que el de la factura: pérdida.
    const b = aplicar("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "ARS", importe: 950_000_00, tc: 950 });
    expect(b).toMatchObject({ aplicado: 1_000_00, diferencia: { importe: 50_000_00, lado: "perdida" } });
    expect(b.lineas[2]).toMatchObject({ codigo: CUENTAS_SISTEMA.diferenciaDeCambioPerdida, debe: 50_000_00, haber: 0 });
    balancea(b);
    validaComoAsiento(b, false, "cobranza");
  });

  it("factura USD cobrada en dólares: Debe caja = USD × TC (del día); Haber Deudores = USD × TC de la factura", () => {
    // USD 1.000 de una factura a TC 1.000, cobrados a TC 980 → pérdida $ 20.000.
    const a = aplicar("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "USD", importe: 1_000_00, tc: 980 });
    expect(a).toMatchObject({ aplicado: 1_000_00, caja: 980_000_00, cancelado: 1_000_000_00, diferencia: { importe: 20_000_00, lado: "perdida" } });
    expect(a.lineas[0]).toEqual({ rol: "caja", codigo: null, debe: 980_000_00, haber: 0, monedaOriginal: "USD", importeOriginal: 1_000_00, tc: 980 });
    balancea(a);
    validaComoAsiento(a, true, "cobranza");
    // Mismo TC: sin diferencia (2 líneas).
    const b = aplicar("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "USD", importe: 1_000_00, tc: 1000 });
    expect(b.diferencia).toBeNull();
    expect(b.lineas).toHaveLength(2);
  });

  it("factura ARS cobrada en dólares: aplicado ARS = USD × TC asignado; sin diferencia", () => {
    // USD 1.000 a TC asignado 1.000 → $ 1.000.000 aplicados a una factura en pesos.
    const a = aplicar("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "USD", importe: 1_000_00, tc: 1000 });
    expect(a).toMatchObject({ aplicado: 1_000_000_00, caja: 1_000_000_00, cancelado: 1_000_000_00, diferencia: null });
    expect(a.lineas).toEqual([
      { rol: "caja", codigo: null, debe: 1_000_000_00, haber: 0, monedaOriginal: "USD", importeOriginal: 1_000_00, tc: 1000 },
      { rol: "contraparte", codigo: CUENTAS_SISTEMA.deudoresPorVentas, debe: 0, haber: 1_000_000_00, monedaOriginal: "ARS", importeOriginal: 1_000_000_00, tc: 1 },
    ]);
    validaComoAsiento(a, true, "cobranza");
  });

  it("factura ARS cobrada en pesos: aplicado = ARS, sin TC ni diferencia", () => {
    const a = aplicar("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "ARS", importe: 121_00, tc: null });
    expect(a).toMatchObject({ aplicado: 121_00, caja: 121_00, cancelado: 121_00, diferencia: null });
    expect(a.lineas.map((l) => [l.debe, l.haber, l.tc])).toEqual([
      [121_00, 0, 1],
      [0, 121_00, 1],
    ]);
    validaComoAsiento(a, false, "cobranza");
  });

  it("pago (espejo): Debe Proveedores, Haber caja, y ganancia/pérdida al revés", () => {
    // Compra USD 1.000 a TC 1.000 pagada con USD 1.000 a TC 980: se pagó menos → ganancia $ 20.000.
    const a = aplicar("pago", { moneda: "USD", tc: 1000 }, { moneda: "USD", importe: 1_000_00, tc: 980 });
    expect(a).toMatchObject({ caja: 980_000_00, cancelado: 1_000_000_00, diferencia: { importe: 20_000_00, lado: "ganancia" } });
    expect(a.lineas).toEqual([
      { rol: "caja", codigo: null, debe: 0, haber: 980_000_00, monedaOriginal: "USD", importeOriginal: 1_000_00, tc: 980 },
      { rol: "contraparte", codigo: CUENTAS_SISTEMA.proveedores, debe: 1_000_000_00, haber: 0, monedaOriginal: "USD", importeOriginal: 1_000_00, tc: 1000 },
      { rol: "diferencia", codigo: CUENTAS_SISTEMA.diferenciaDeCambioGanancia, debe: 0, haber: 20_000_00, monedaOriginal: "ARS", importeOriginal: 20_000_00, tc: 1 },
    ]);
    balancea(a);
    validaComoAsiento(a, true, "pago");
    // Pagada en pesos a un TC mayor: pérdida.
    const b = aplicar("pago", { moneda: "USD", tc: 1000 }, { moneda: "ARS", importe: 1_050_000_00, tc: 1050 });
    expect(b.diferencia).toEqual({ importe: 50_000_00, lado: "perdida" });
    expect(b.lineas[2]).toMatchObject({ codigo: CUENTAS_SISTEMA.diferenciaDeCambioPerdida, debe: 50_000_00, haber: 0 });
    balancea(b);
    validaComoAsiento(b, false, "pago");
    for (const [comp, dinero] of [
      [{ moneda: "ARS", tc: 1 }, { moneda: "USD", importe: 10_00, tc: 1234.5678 }],
      [{ moneda: "ARS", tc: 1 }, { moneda: "ARS", importe: 10_00, tc: null }],
    ] as const) {
      const p = aplicar("pago", comp, dinero);
      balancea(p);
      validaComoAsiento(p, dinero.moneda === "USD", "pago");
    }
  });

  it("redondeos: siempre balancea en centavos y las líneas validan (incluye TC con 4 decimales y montos chicos)", () => {
    // $ 100 a TC 3 → USD 33,33 (redondeo); a TC de factura 2,9999 → $ 99,99; ganancia $ 0,01.
    const a = aplicar("cobranza", { moneda: "USD", tc: 2.9999 }, { moneda: "ARS", importe: 100_00, tc: 3 });
    expect(a).toMatchObject({ aplicado: 33_33, cancelado: 99_99, diferencia: { importe: 1, lado: "ganancia" } });
    // Mitad lejos del cero como Excel: USD 0,15 × 1003,3 = 150,495 → 150,50.
    expect(aplicar("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "USD", importe: 15, tc: 1003.3 }).aplicado).toBe(150_50);
    let semilla = 7;
    const azar = () => (semilla = (semilla * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 300; i++) {
      const tcComp = Math.round((800 + azar() * 600) * 10000) / 10000;
      const tcDin = Math.round((800 + azar() * 600) * 10000) / 10000;
      const importe = 1 + Math.floor(azar() * 5_000_000_00);
      for (const op of ["cobranza", "pago"] as const) {
        for (const [comp, din] of [
          ["USD", "ARS"],
          ["USD", "USD"],
          ["ARS", "USD"],
          ["ARS", "ARS"],
        ] as const) {
          const r = aplicarDinero(op, { moneda: comp, tc: comp === "USD" ? tcComp : 1 }, { moneda: din, importe, tc: din === "ARS" && comp === "ARS" ? null : tcDin });
          if (!r.ok) {
            expect(r.error).toBe(MONEDA_MESSAGES.muyChico);
            continue;
          }
          balancea(r.data);
          validaComoAsiento(r.data, din === "USD", op);
        }
      }
    }
  });

  it("errores: importe ≤ 0, TC faltante y montos que no llegan a un centavo", () => {
    expect(aplicarDinero("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "ARS", importe: 0, tc: null })).toEqual({ ok: false, error: MONEDA_MESSAGES.importe });
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "ARS", importe: 100_00, tc: null })).toEqual({ ok: false, error: MONEDA_MESSAGES.tc });
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 0 }, { moneda: "ARS", importe: 100_00, tc: 1000 })).toEqual({ ok: false, error: MONEDA_MESSAGES.tcComprobante });
    expect(aplicarDinero("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "USD", importe: 10_00, tc: 0 })).toEqual({ ok: false, error: MONEDA_MESSAGES.tc });
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "ARS", importe: 1, tc: 1000 })).toEqual({ ok: false, error: MONEDA_MESSAGES.muyChico });
  });
});

// ── Numeración ─────────────────────────────────────────────────────────────

const asiento = (id: string, fecha: string, createdTime = "2026-07-01T10:00:00.000Z", estado = "Vigente"): AsientoParaNumerar => ({ id, fecha, createdTime, estado });
const numeros = (asientos: AsientoParaNumerar[], cierre = "06-30") => {
  const r = numerarAsientos(asientos, cierre);
  if (!r.ok) throw new Error(r.error);
  return Object.fromEntries([...r.data].map(([id, n]) => [id, `${n.ejercicio}/${n.numero}`]));
};

describe("numeración por ejercicio", () => {
  it("el ejercicio empieza el día siguiente al cierre: 30/06 cierra 2026, 01/07 abre 2027", () => {
    const cierre = { mes: 6, dia: 30 };
    expect(ejercicioDe("2026-06-30", cierre)).toBe(2026);
    expect(ejercicioDe("2026-07-01", cierre)).toBe(2027);
    expect(ejercicioDe("2027-01-15", cierre)).toBe(2027);
    expect(ejercicioDe("2026-12-31", { mes: 12, dia: 31 })).toBe(2026);
    expect(ejercicioDe("2027-01-01", { mes: 12, dia: 31 })).toBe(2027);
  });

  it("correlativo desde 1 en cada ejercicio, por Fecha", () => {
    expect(numeros([asiento("recC", "2026-07-02"), asiento("recA", "2026-06-29"), asiento("recB", "2026-06-30"), asiento("recD", "2026-07-01")])).toEqual({
      recA: "2026/1",
      recB: "2026/2",
      recD: "2027/1",
      recC: "2027/2",
    });
  });

  it("misma fecha: por createdTime y, si coincide (precisión de segundos), por ID", () => {
    expect(
      numeros([
        asiento("recZ", "2026-07-01", "2026-07-01T10:00:00.000Z"),
        asiento("recB", "2026-07-01", "2026-07-01T10:00:05.000Z"),
        asiento("recA", "2026-07-01", "2026-07-01T10:00:05.000Z"),
      ]),
    ).toEqual({ recZ: "2027/1", recA: "2027/2", recB: "2027/3" });
  });

  it("los Anulados no llevan número; borrar o regenerar no deja huecos", () => {
    const todos = [asiento("rec1", "2026-07-01"), asiento("rec2", "2026-07-02"), asiento("rec3", "2026-07-03")];
    expect(numeros([...todos.slice(0, 1), { ...todos[1], estado: "Anulado" }, todos[2]])).toEqual({ rec1: "2027/1", rec3: "2027/2" });
    // Se borra el 2: el 3 pasa a ser el 2.
    expect(numeros([todos[0], todos[2]])).toEqual({ rec1: "2027/1", rec3: "2027/2" });
    // Se regenera el 1 (registro nuevo, createdTime posterior, misma fecha): sigue siendo el 1.
    expect(numeros([asiento("rec9", "2026-07-01", "2026-07-09T00:00:00.000Z"), todos[1], todos[2]])).toEqual({ rec9: "2027/1", rec2: "2027/2", rec3: "2027/3" });
  });

  it("un Parámetro inválido es un error (no se usa un valor por defecto)", () => {
    for (const malo of ["", "30/06", "6-30", "13-01", "06-31", "02-29", "00-10", "2026-06-30", null, 630]) {
      expect(numerarAsientos([asiento("rec1", "2026-07-01")], malo)).toMatchObject({ ok: false });
      expect(parseCierreEjercicio(malo)).toMatchObject({ ok: false });
    }
    expect(parseCierreEjercicio("06-30")).toEqual({ ok: true, data: { mes: 6, dia: 30 } });
    expect(parseCierreEjercicio("12-31")).toEqual({ ok: true, data: { mes: 12, dia: 31 } });
    expect(numerarAsientos([asiento("rec1", "2026-02-30")], "06-30")).toMatchObject({ ok: false });
  });
});

// ── Links ──────────────────────────────────────────────────────────────────

describe("reglas de links", () => {
  const v = (venta: string[] = [], compra: string[] = [], tesoreria: string[] = []) => ({ venta, compra, tesoreria });
  it("asiento: a lo sumo uno de Venta, Compra o Tesorería; exactamente el de su origen", () => {
    expect(validarVinculosAsiento("Venta", v(["recV"]))).toBeNull();
    expect(validarVinculosAsiento("Compra", v([], ["recC"]))).toBeNull();
    expect(validarVinculosAsiento("Tesorería", v([], [], ["recT"]))).toBeNull();
    expect(validarVinculosAsiento("Migración", v())).toBeNull();
    expect(validarVinculosAsiento("Venta", v())).toBe(VINCULO_MESSAGES.falta("Venta"));
    expect(validarVinculosAsiento("Venta", v([], ["recC"]))).toBe(VINCULO_MESSAGES.falta("Venta"));
    expect(validarVinculosAsiento("Venta", v(["recV", "recW"]))).toBe(VINCULO_MESSAGES.masDeUno);
    expect(validarVinculosAsiento("Tesorería", v(["recV"], [], ["recT"]))).toBe(VINCULO_MESSAGES.masDeUno);
    expect(validarVinculosAsiento("Apertura", v([], ["recC"], ["recT"]))).toBe(VINCULO_MESSAGES.masDeUno);
  });

  it("aplicación: exactamente un movimiento de Tesorería y exactamente una Venta o una Compra", () => {
    expect(validarVinculosAplicacion({ movimientoTesoreria: ["recT"], venta: ["recV"], compra: [] })).toBeNull();
    expect(validarVinculosAplicacion({ movimientoTesoreria: ["recT"], venta: [], compra: ["recC"] })).toBeNull();
    expect(validarVinculosAplicacion({ movimientoTesoreria: [], venta: ["recV"], compra: [] })).toBe(VINCULO_MESSAGES.aplicacionMovimiento);
    expect(validarVinculosAplicacion({ movimientoTesoreria: ["recT", "recU"], venta: ["recV"], compra: [] })).toBe(VINCULO_MESSAGES.aplicacionMovimiento);
    expect(validarVinculosAplicacion({ movimientoTesoreria: ["recT"], venta: ["recV"], compra: ["recC"] })).toBe(VINCULO_MESSAGES.aplicacionComprobante);
    expect(validarVinculosAplicacion({ movimientoTesoreria: ["recT"], venta: [], compra: [] })).toBe(VINCULO_MESSAGES.aplicacionComprobante);
  });
});

// ── CC-F6-02b-FIX ──────────────────────────────────────────────────────────

describe("tipo de cambio: un solo validador (finito, > 0, hasta 4 decimales)", () => {
  const validos = [1, 1.2345, 1050.25, 0.0001, 999999.9999];
  const invalidos = [1.23456, 0, -1, -1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.00001, 0.1 + 0.2];
  it("esTcValido", () => {
    for (const tc of validos) expect(esTcValido(tc)).toBe(true);
    for (const tc of invalidos) expect(esTcValido(tc)).toBe(false);
    for (const x of ["1", null, undefined, {}]) expect(esTcValido(x)).toBe(false);
  });

  it("validarAsiento (regla 7, misma posición en el orden) acepta 1,2345 y 1 y rechaza el resto", () => {
    for (const tc of validos) {
      ok([usd(C.cajaUsd, "debe", 100_00, tc), ars(C.capital, 0, convertirAPesos(100_00, tc))]);
    }
    for (const tc of invalidos) {
      const linea = { ...usd(C.cajaUsd, "debe", 100_00, 1), tc };
      falla([linea, ars(C.capital, 0, linea.debe)], OTROS, 7, ASIENTO_MESSAGES.tcInvalido(1), 1);
    }
    expect(ASIENTO_MESSAGES.tcInvalido(1)).toBe("Línea 1: una línea en USD necesita un tipo de cambio mayor a 0 y con hasta 4 decimales.");
    // Sigue antes de la regla 8 y después de la 6.
    falla([{ ...usd(C.deudores, "debe", 1_00, 1), tc: 1.23456 }, ars(C.capital, 0, 1_00)], OTROS, 7, ASIENTO_MESSAGES.tcInvalido(1), 1);
  });

  it("aplicarDinero usa el mismo validador (TC del comprobante y TC del dinero)", () => {
    for (const tc of validos) {
      expect(aplicarDinero("cobranza", { moneda: "USD", tc }, { moneda: "USD", importe: 1_000_000_00, tc }).ok).toBe(true);
      expect(aplicarDinero("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "USD", importe: 1_000_000_00, tc }).ok).toBe(true);
    }
    for (const tc of invalidos) {
      expect(aplicarDinero("cobranza", { moneda: "USD", tc }, { moneda: "ARS", importe: 100_00, tc: 1000 })).toEqual({ ok: false, error: MONEDA_MESSAGES.tcComprobante });
      expect(aplicarDinero("pago", { moneda: "USD", tc: 1000 }, { moneda: "ARS", importe: 100_00, tc })).toEqual({ ok: false, error: MONEDA_MESSAGES.tc });
      expect(aplicarDinero("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "USD", importe: 100_00, tc })).toEqual({ ok: false, error: MONEDA_MESSAGES.tc });
    }
  });
});

describe("validarCuentas (reglas 3 a 6, las que se repiten antes de activar)", () => {
  it("mismos errores y orden que validarAsiento para las cuentas", () => {
    const lineas = [ars(C.caja, 1_00, 0), ars(C.capital, 0, 1_00)];
    expect(validarCuentas(lineas, OTROS, CUENTAS)).toEqual({ ok: true });
    const inactiva = CUENTAS.map((c) => (c.id === C.caja.id ? { ...c, estado: "Inactiva" as const } : c));
    expect(validarCuentas(lineas, OTROS, inactiva)).toEqual({ ok: false, regla: 3, error: ASIENTO_MESSAGES.cuentaInactiva(1, "1.1.1.01"), linea: 1 });
    const usdAhora = CUENTAS.map((c) => (c.id === C.caja.id ? { ...c, moneda: "USD" as const } : c));
    expect(validarCuentas(lineas, OTROS, usdAhora)).toMatchObject({ ok: false, regla: 3 });
    const exigeUn = CUENTAS.map((c) => (c.id === C.capital.id ? { ...c, requiereUN: true } : c));
    expect(validarCuentas(lineas, OTROS, exigeUn)).toMatchObject({ ok: false, regla: 6, linea: 2 });
  });
});

describe("integridad por origen: gana el más nuevo; duplicados y restos", () => {
  const a = (id: string, createdTime: string, estado: string, tesoreria: string[] = [], venta: string[] = []) => ({ id, createdTime, estado, venta, compra: [], tesoreria });

  it("elegirVigente: el más nuevo por createdTime y, si empatan, por ID; los Anulados no cuentan", () => {
    expect(elegirVigente([])).toEqual({ ganador: null, perdedores: [] });
    expect(elegirVigente([a("recB", "2026-07-01T10:00:00.000Z", "Anulado")])).toEqual({ ganador: null, perdedores: [] });
    expect(
      elegirVigente([
        a("recB", "2026-07-02T10:00:00.000Z", "Vigente"),
        a("recA", "2026-07-01T10:00:00.000Z", "Vigente"),
        a("recC", "2026-07-02T10:00:00.000Z", "Vigente"),
        a("recZ", "2026-07-09T10:00:00.000Z", "Anulado"),
      ]),
    ).toEqual({ ganador: "recC", perdedores: ["recA", "recB"] });
    expect(compararAntiguedad({ id: "recA", createdTime: "2026-07-01T10:00:01.000Z" }, { id: "recB", createdTime: "2026-07-01T10:00:00.000Z" })).toBeGreaterThan(0);
  });

  it("detectarInconsistencias: errores (duplicados, sin origen, menos de 2 líneas, desbalanceado) y avisos (borradores, líneas sueltas y colgadas)", () => {
    const ahora = Date.parse("2026-07-01T12:00:00.000Z");
    const v = (id: string, createdTime: string, origen: string, tesoreria: string[] = [], venta: string[] = []) => ({ ...a(id, createdTime, "Vigente", tesoreria, venta), origen });
    const asientos = [
      v("rec1", "2026-07-01T10:00:00.000Z", "Tesorería", ["recT1"]),
      v("rec2", "2026-07-01T11:00:00.000Z", "Tesorería", ["recT1"]),
      v("rec3", "2026-07-01T10:00:00.000Z", "Tesorería", ["recT2"]),
      v("rec4", "2026-07-01T10:00:00.000Z", "Venta", [], ["recV1"]),
      v("rec5", "2026-07-01T10:30:00.000Z", "Venta", [], ["recV1"]),
      v("rec9", "2026-07-01T10:30:00.000Z", "Venta"), // Vigente de Venta sin link → error
      v("rec10", "2026-07-01T10:30:00.000Z", "Migración"), // Migración sin link: está bien
      a("rec6", "2026-07-01T11:00:00.000Z", "Anulado"), // borrador huérfano (1 h)
      a("rec7", "2026-07-01T11:55:00.000Z", "Anulado"), // 5 minutos: todavía no
      a("rec8", "2026-07-01T09:00:00.000Z", "Anulado", ["recT3"]), // anulado pero vinculado: no es borrador
      a("rec11", "2026-07-01T11:00:00.000Z", ""), // Estado vacío, sin vincular: también es un resto (FIX3)
      a("rec12", "2026-07-01T11:00:00.000Z", "Otro"), // Estado inválido, sin vincular: también
    ];
    const par = (asiento: string, debe: number, haber: number) => [
      { id: `recL${asiento}a`, asiento: [asiento], debe, haber: 0 },
      { id: `recL${asiento}b`, asiento: [asiento], debe: 0, haber },
    ];
    const lineas = [
      ...par("rec1", 100.5, 100.5),
      ...par("rec2", 10, 10),
      ...par("rec4", 1, 1),
      ...par("rec5", 1, 1),
      ...par("rec9", 1, 1),
      ...par("rec10", 1234.56, 1234.56),
      ...par("rec3", 100, 99.99), // desbalanceado
      { id: "recLsuelta", asiento: [] },
      { id: "recLcolgada", asiento: ["recNOEXISTE"], debe: 1, haber: 0 },
    ];
    expect(detectarInconsistencias(asientos, lineas, ahora)).toEqual({
      duplicados: [
        { tabla: "tesoreria", origen: "recT1", asientos: ["rec1", "rec2"] },
        { tabla: "ventas", origen: "recV1", asientos: ["rec4", "rec5"] },
      ],
      vigentesSinOrigen: ["rec9"],
      vigentesConPocasLineas: [],
      vigentesDesbalanceados: ["rec3"],
      vigentesConImportesInvalidos: [],
      vigentesConLineasInvalidas: [],
      vigentesOrigenDesconocido: [],
      borradores: ["rec11", "rec12", "rec6"],
      lineasSueltas: ["recLsuelta"],
      lineasColgadas: ["recLcolgada"],
    });
    // Menos de 2 líneas (una o ninguna) es error; el balance se mira en centavos.
    const pocas = detectarInconsistencias([v("recX", "2026-07-01T10:00:00.000Z", "Migración"), v("recY", "2026-07-01T10:00:00.000Z", "Migración")], [{ id: "recL1", asiento: ["recX"], debe: 1, haber: 0 }], ahora);
    expect(pocas.vigentesConPocasLineas).toEqual(["recX", "recY"]);
    expect(pocas.vigentesDesbalanceados).toEqual(["recX"]);
    expect(hayErrores(pocas)).toBe(true);
    const vacio = detectarInconsistencias([], [], ahora);
    expect(vacio).toEqual({ duplicados: [], vigentesSinOrigen: [], vigentesConPocasLineas: [], vigentesDesbalanceados: [], vigentesConImportesInvalidos: [], vigentesConLineasInvalidas: [], vigentesOrigenDesconocido: [], borradores: [], lineasSueltas: [], lineasColgadas: [] });
    expect(hayErrores(vacio)).toBe(false);
    expect(hayErrores({ ...vacio, borradores: ["rec1"], lineasSueltas: ["recL"], lineasColgadas: ["recL"] })).toBe(false);
    expect(BORRADOR_HUERFANO_MS).toBe(10 * 60 * 1000);
  });
});

describe("cierre del ejercicio 02-29", () => {
  it("se rechaza con un mensaje claro", () => {
    expect(parseCierreEjercicio("02-29")).toEqual({ ok: false, error: NUMERACION_MESSAGES.cierre29Febrero });
    expect(NUMERACION_MESSAGES.cierre29Febrero).toMatch(/no puede ser 02-29/);
    expect(numerarAsientos([asiento("rec1", "2026-07-01")], "02-29")).toEqual({ ok: false, error: NUMERACION_MESSAGES.cierre29Febrero });
    expect(parseCierreEjercicio("02-28")).toEqual({ ok: true, data: { mes: 2, dia: 28 } });
  });
});

describe("FIX2 · TC sin máximo arbitrario; el desborde se controla en la conversión", () => {
  it("esTcValido: exactamente finito, > 0 y hasta 4 decimales (1e21 pasa)", () => {
    expect(esTcValido(1e15)).toBe(true);
    expect(esTcValido(1e21)).toBe(true);
    expect(esTcValido(1.5e300)).toBe(true);
    expect(esTcValido(Number.MAX_VALUE)).toBe(true);
    expect(esTcValido(1.23456)).toBe(false);
  });

  it("regla 7: si el importe en pesos no es un entero seguro de centavos → error, en la misma posición", () => {
    const enorme = { ...usd(C.cajaUsd, "debe", 100_00, 1), tc: 1e21, debe: 1 };
    falla([enorme, ars(C.capital, 0, 1)], OTROS, 7, ASIENTO_MESSAGES.desborde(1), 1);
    const infinito = { ...usd(C.cajaUsd, "debe", 100_00, 1), tc: Number.MAX_VALUE, debe: 1 };
    falla([infinito, ars(C.capital, 0, 1)], OTROS, 7, ASIENTO_MESSAGES.desborde(1), 1);
    // Valores comunes: sin cambios.
    ok([usd(C.cajaUsd, "debe", 1_000_00, 1050.25), ars(C.capital, 0, 1_050_250_00)]);
  });

  it("aplicarDinero: el mismo control en los tres casos con conversión", () => {
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "USD", importe: 100_00, tc: 1e21 })).toEqual({ ok: false, error: MONEDA_MESSAGES.desborde });
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1e21 }, { moneda: "USD", importe: 100_00, tc: 1000 })).toEqual({ ok: false, error: MONEDA_MESSAGES.desborde });
    expect(aplicarDinero("pago", { moneda: "ARS", tc: 1 }, { moneda: "USD", importe: 100_00, tc: Number.MAX_VALUE })).toEqual({ ok: false, error: MONEDA_MESSAGES.desborde });
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1e21 }, { moneda: "ARS", importe: 100_00, tc: 1000 })).toEqual({ ok: false, error: MONEDA_MESSAGES.desborde });
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "USD", importe: 1_000_00, tc: 980 }).ok).toBe(true);
  });
});

describe("FIX3 · esVigenteSano / elegirVigenteSano (gana el más nuevo SANO)", () => {
  const asiento = (id: string, createdTime: string, extra: Partial<{ origen: string; tesoreria: string[]; venta: string[]; estado: string }> = {}) => ({
    id,
    createdTime,
    estado: "Vigente",
    origen: "Tesorería",
    venta: [] as string[],
    compra: [] as string[],
    tesoreria: ["recT1"],
    ...extra,
  });
  const lineas = (id: string, pares: [unknown, unknown][]) => pares.map(([debe, haber], i) => ({ id: `${id}L${i}`, asiento: [id], debe: debe as number, haber: haber as number }));
  const sano = (id: string, t: string) => ({ asiento: asiento(id, t), lineas: lineas(id, [[10, 0], [0, 10]]) });

  it("definición exacta", () => {
    expect(esVigenteSano(sano("recA", "2026-07-01T10:00:00.000Z"), "recT1")).toBe(true);
    const casos = [
      { asiento: asiento("recA", "x"), lineas: null }, // líneas ilegibles
      { asiento: asiento("recA", "x"), lineas: [] },
      { asiento: asiento("recA", "x"), lineas: lineas("recA", [[10, 0]]) },
      { asiento: asiento("recA", "x"), lineas: lineas("recA", [[10, 0], [0, 9.99]]) },
      { asiento: asiento("recA", "x"), lineas: lineas("recA", [["10", 0], [0, 10]]) },
      { asiento: asiento("recA", "x"), lineas: lineas("recA", [[Number.NaN, 0], [0, 10]]) },
      { asiento: asiento("recA", "x"), lineas: lineas("recA", [[null, 0], [0, 10]]) },
      { asiento: asiento("recA", "x", { tesoreria: [] }), lineas: lineas("recA", [[10, 0], [0, 10]]) }, // sin link a su origen
      { asiento: asiento("recA", "x", { origen: "Venta" }), lineas: lineas("recA", [[10, 0], [0, 10]]) }, // Origen Venta sin link a Venta
      { asiento: asiento("recA", "x"), lineas: [...lineas("recA", [[10, 0]]), { id: "recX", asiento: ["recA", "recB"], debe: 0, haber: 10 }] }, // línea doblemente vinculada
      { asiento: asiento("recA", "x"), lineas: [...lineas("recA", [[10, 0], [0, 10]]), lineas("recA", [[10, 0]])[0]] }, // línea repetida
      { asiento: asiento("recA", "x", { estado: "Anulado" }), lineas: lineas("recA", [[10, 0], [0, 10]]) },
    ];
    for (const c of casos) expect(esVigenteSano(c, "recT1")).toBe(false);
    // Con otro registro de origen esperado, tampoco.
    expect(esVigenteSano(sano("recA", "x"), "recOTRO")).toBe(false);
    // Migración no tiene registro de origen: sano con sus líneas.
    expect(esVigenteSano({ asiento: asiento("recM", "x", { origen: "Migración", tesoreria: [] }), lineas: lineas("recM", [[1.23, 0], [0, 1.23]]) })).toBe(true);
  });

  it("elegirVigenteSano: sano más nuevo; los no sanos pierden aunque sean más nuevos; sin sanos no pierde nadie", () => {
    const viejo = sano("recA", "2026-07-01T10:00:00.000Z");
    const malo = { asiento: asiento("recZ", "2026-07-09T10:00:00.000Z"), lineas: [] };
    expect(elegirVigenteSano([viejo, malo], "recT1")).toEqual({ ganador: "recA", perdedores: ["recZ"], noSanos: ["recZ"], sinSanos: false });
    const nuevo = sano("recB", "2026-07-02T10:00:00.000Z");
    expect(elegirVigenteSano([viejo, nuevo, malo], "recT1")).toEqual({ ganador: "recB", perdedores: ["recA", "recZ"], noSanos: ["recZ"], sinSanos: false });
    const empateX = sano("recX", "2026-07-01T10:00:00.000Z");
    const empateY = sano("recY", "2026-07-01T10:00:00.000Z");
    expect(elegirVigenteSano([empateY, empateX]).ganador).toBe("recY");
    expect(elegirVigenteSano([malo, { asiento: asiento("recW", "2026-07-03T10:00:00.000Z"), lineas: null }])).toEqual({ ganador: null, perdedores: [], noSanos: ["recZ", "recW"], sinSanos: true });
    expect(elegirVigenteSano([])).toEqual({ ganador: null, perdedores: [], noSanos: [], sinSanos: false });
  });
});

describe("FIX3 · --verify: importes faltantes no son 0; Origen desconocido es error", () => {
  const ahora = Date.parse("2026-07-01T12:00:00.000Z");
  const v = (id: string, origen: string | null, links: Partial<{ tesoreria: string[]; venta: string[] }> = {}) => ({
    id,
    createdTime: "2026-07-01T10:00:00.000Z",
    estado: "Vigente",
    origen,
    venta: links.venta ?? [],
    compra: [],
    tesoreria: links.tesoreria ?? [],
  });
  const dos = (id: string, a: unknown, b: unknown) => [
    { id: `${id}a`, asiento: [id], debe: a as number, haber: 0 },
    { id: `${id}b`, asiento: [id], debe: 0, haber: b as number },
  ];

  it("una línea con Debe o Haber vacío, nulo o no numérico → error (no se toma como 0); con datos válidos no cambia nada", () => {
    const asientos = [v("recA", "Migración"), v("recB", "Migración"), v("recC", "Migración"), v("recD", "Migración")];
    const lineas = [
      ...dos("recA", 10, 10),
      { id: "recBa", asiento: ["recB"], debe: 0, haber: 0 },
      { id: "recBb", asiento: ["recB"], haber: 0 }, // Debe vacío (no viene)
      ...dos("recC", null, null),
      ...dos("recD", "10", 10),
    ];
    const r = detectarInconsistencias(asientos, lineas, ahora);
    expect(r.vigentesConImportesInvalidos).toEqual(["recB", "recC", "recD"]);
    expect(r.vigentesDesbalanceados).toEqual([]);
    expect(hayErrores(r)).toBe(true);
    expect(hayErrores(detectarInconsistencias([v("recA", "Migración")], dos("recA", 10, 10), ahora))).toBe(false);
    // La regla de salud usa el mismo criterio.
    expect(esVigenteSano({ asiento: v("recB", "Migración"), lineas: lineas.filter((l) => l.asiento[0] === "recB") })).toBe(false);
  });

  it("Origen vacío o desconocido → error; Migración, Apertura y Cierre sin registro de origen → sin error", () => {
    const asientos = [v("recN", null), v("recX", "Otra cosa"), v("recM", "Migración"), v("recAp", "Apertura"), v("recCi", "Cierre"), v("recT", "Tesorería", { tesoreria: ["recT1"] })];
    const lineas = asientos.flatMap((a) => dos(a.id, 5, 5));
    const r = detectarInconsistencias(asientos, lineas, ahora);
    expect(r.vigentesOrigenDesconocido).toEqual(["recN", "recX"]);
    expect(r.vigentesSinOrigen).toEqual([]);
    expect(hayErrores(r)).toBe(true);
    expect(hayErrores(detectarInconsistencias(asientos.slice(2), lineas, ahora))).toBe(false);
  });
});

describe("FIX3 · aplicarDinero: un aplicado que no es entero seguro se rechaza antes de usarlo", () => {
  it("caso de la auditoría: $ 1e15 centavos con TC asignado y TC del comprobante 0,0001 → desborde (la división da 1e19)", () => {
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 0.0001 }, { moneda: "ARS", importe: 1e15, tc: 0.0001 })).toEqual({ ok: false, error: MONEDA_MESSAGES.desborde });
    expect(aplicarDinero("pago", { moneda: "USD", tc: 0.0001 }, { moneda: "ARS", importe: 1e15, tc: 0.0001 })).toEqual({ ok: false, error: MONEDA_MESSAGES.desborde });
  });

  it("un desborde por rama: USD/ARS (división), USD/USD (caja y cancelado), ARS/USD (aplicado); ARS/ARS no convierte", () => {
    const desborde = { ok: false, error: MONEDA_MESSAGES.desborde };
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "ARS", importe: 9e15, tc: 0.0001 })).toEqual(desborde);
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "USD", importe: 9e15, tc: 1000 })).toEqual(desborde);
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1e6 }, { moneda: "USD", importe: 9e12, tc: 1 })).toEqual(desborde);
    expect(aplicarDinero("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "USD", importe: 9e15, tc: 1000 })).toEqual(desborde);
    expect(aplicarDinero("cobranza", { moneda: "ARS", tc: 1 }, { moneda: "ARS", importe: 9e15, tc: null }).ok).toBe(true);
    expect(aplicarDinero("cobranza", { moneda: "USD", tc: 1000 }, { moneda: "ARS", importe: 1_050_000_00, tc: 1050 }).ok).toBe(true);
  });
});

describe("FIX4 · un solo predicado de línea activa (salud y --verify)", () => {
  const ahora = Date.parse("2026-07-01T12:00:00.000Z");
  const v = (id: string) => ({ id, createdTime: "2026-07-01T10:00:00.000Z", estado: "Vigente", origen: "Migración", venta: [], compra: [], tesoreria: [] });
  const ls = (id: string, pares: [number, number][]) => pares.map(([debe, haber], i) => ({ id: `${id}L${i}`, asiento: [id], debe, haber }));

  it("lineaActivaValida", () => {
    expect(lineaActivaValida({ debe: 10, haber: 0 })).toBe(true);
    expect(lineaActivaValida({ debe: 0, haber: 0.01 })).toBe(true);
    for (const l of [{ debe: 0, haber: 0 }, { debe: 1, haber: 1 }, { debe: -1, haber: 0 }, { debe: 0, haber: -5 }, { debe: 1e300, haber: 0 }, { debe: null, haber: 1 }, { debe: Number.NaN, haber: 1 }]) {
      expect(lineaActivaValida(l)).toBe(false);
    }
  });

  it("[0,0], negativos balanceados y los dos lados positivos → error de --verify y no sano; nota de crédito y multilínea válidas → bien", () => {
    const casos: [string, [number, number][], boolean][] = [
      ["recCero", [[0, 0], [0, 0]], false],
      ["recNeg", [[-10, 0], [0, -10]], false],
      ["recAmbos", [[10, 10], [0, 0]], false],
      ["recNC", [[0, 121], [121, 0]], true], // nota de crédito: Debe y Haber invertidos
      ["recMulti", [[100, 0], [21, 0], [0, 121]], true],
    ];
    for (const [id, pares, valido] of casos) {
      const r = detectarInconsistencias([v(id)], ls(id, pares), ahora);
      expect(r.vigentesConLineasInvalidas).toEqual(valido ? [] : [id]);
      expect(hayErrores(r)).toBe(!valido);
      expect(esVigenteSano({ asiento: v(id), lineas: ls(id, pares) })).toBe(valido);
    }
  });
});
