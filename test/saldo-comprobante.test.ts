/**
 * CC-F6-06b, partes puras: el saldo y estado de un comprobante guardado, la lectura estricta de una fila
 * de Aplicaciones y la comparación canónica de lo que una aplicación necesita que no cambie.
 */
import { describe, expect, it } from "vitest";

import { cambiosProtegidos, leerFilaGuardada, type DatosProtegidos, type FilaAplicacion } from "@/lib/contabilidad/aplicaciones";
import { saldoDeComprobante, SALDO_NOTAS as N, type ComprobanteParaSaldo } from "@/lib/contabilidad/saldo-comprobante";

const base: ComprobanteParaSaldo = { tipo: "venta", id: "recV", moneda: "$", tipoCambio: null, impTotal: 1000, signo: 1, conCuenta: true };
const compra: ComprobanteParaSaldo = { ...base, tipo: "compra", id: "recC", formaDePago: { codigo: "2.1.1.01" } };
const a = (importe: number, tipo: "venta" | "compra" = "venta"): FilaAplicacion => ({ venta: tipo === "venta" ? "recV" : null, compra: tipo === "compra" ? "recC" : null, importe });
const s = (c: Partial<ComprobanteParaSaldo>, filas: FilaAplicacion[] = []) => {
  const r = saldoDeComprobante({ ...base, ...c }, filas);
  return [r.moneda, r.saldo, r.estado, r.nota];
};

describe("saldoDeComprobante", () => {
  it("parcial, múltiple y cancelado, en centavos de la moneda del comprobante", () => {
    expect(s({})).toEqual(["ARS", 100_000, "Pendiente", null]);
    expect(s({}, [a(30_000)])).toEqual(["ARS", 70_000, "Pendiente", null]);
    expect(s({}, [a(30_000), a(70_000)])).toEqual(["ARS", 0, "Cancelada", null]);
  });

  it("USD: el saldo va en dólares y se cancela cuando los dólares aplicados llegan al total", () => {
    expect(s({ moneda: "DOL", tipoCambio: 1000, impTotal: 100 })).toEqual(["USD", 10_000, "Pendiente", null]);
    expect(s({ moneda: "USD", tipoCambio: null, impTotal: 100 }, [a(4_000), a(6_000)])).toEqual(["USD", 0, "Cancelada", null]);
  });

  it.each<[string, Partial<ComprobanteParaSaldo>, FilaAplicacion[], unknown[]]>([
    ["nota de crédito", { signo: -1 }, [], ["ARS", null, null, N.notaDeCredito]],
    ["nota de crédito con aplicaciones", { signo: -1 }, [a(1)], ["ARS", null, null, N.notaDeCreditoConAplicaciones]],
    ["tipo no reconocido", { signo: 0 }, [], ["ARS", null, null, N.tipo]],
    ["moneda no soportada", { moneda: "EUR" }, [], [null, null, null, N.moneda]],
    ["pesos con TC distinto de 1", { tipoCambio: 1000 }, [], [null, null, null, N.moneda]],
    ["sin moneda con TC distinto de 1", { moneda: "", tipoCambio: 1000 }, [], [null, null, null, N.moneda]],
    ["sin Total", { impTotal: null }, [], ["ARS", null, null, N.total]],
    ["Total negativo", { impTotal: -1 }, [], ["ARS", null, null, N.total]],
    ["aplicado de más", {}, [a(100_001)], ["ARS", null, null, N.deMas]],
    ["fila mal formada", {}, [{ venta: "recV", compra: "recC", importe: 1 }], ["ARS", null, null, N.mal]],
  ])("%s → sin saldo, con el motivo", (_n, c, filas, esperado) => {
    expect(s(c, filas)).toEqual(esperado);
  });

  it("viejos: Total menos lo aplicado, con la marca de que faltan datos; nada inventado", () => {
    expect(s({ conCuenta: false }, [a(1)])).toEqual(["ARS", 99_999, "Pendiente", N.sinAsiento]);
    const r = saldoDeComprobante({ ...compra, formaDePago: null }, []);
    expect([r.saldo, r.estado, r.nota]).toEqual([100_000, "Pendiente", N.sinFormaDePago]);
  });

  it("compra de contado (Caja y Bancos) nace cancelada, sin ninguna fila; con filas, se marca para revisar", () => {
    for (const codigo of ["1.1.1.01", "1.1.1.04"]) {
      const r = saldoDeComprobante({ ...compra, formaDePago: { codigo } }, []);
      expect([r.saldo, r.estado, r.nota, r.contado, r.cantidadAplicaciones]).toEqual([0, "Cancelada", N.contado, true, 0]);
    }
    expect(saldoDeComprobante({ ...compra, formaDePago: { codigo: "1.1.1.01" } }, [a(1, "compra")]).nota).toBe(N.contadoConAplicaciones);
    expect(saldoDeComprobante({ ...compra, signo: -1, formaDePago: { codigo: "1.1.1.01" } }, []).saldo).toBeNull();
  });

  it("cuenta corriente (Proveedores o Tarjetas): pendiente hasta que las aplicaciones llegan al total; forma desconocida → sin saldo", () => {
    for (const codigo of ["2.1.1.01", "2.1.1.03"]) {
      expect(saldoDeComprobante({ ...compra, formaDePago: { codigo } }, []).estado).toBe("Pendiente");
      expect(saldoDeComprobante({ ...compra, formaDePago: { codigo } }, [a(100_000, "compra")]).estado).toBe("Cancelada");
    }
    expect(saldoDeComprobante({ ...compra, formaDePago: { codigo: null } }, []).nota).toBe(N.formaDePago);
  });
});

describe("leerFilaGuardada (lectura estricta)", () => {
  const ok = { importe: 10.07, movimiento: ["recM"], venta: ["recV"], compra: undefined };
  it("fila sana: importe en centavos", () => {
    expect(leerFilaGuardada("recA", ok)).toEqual({ id: "recA", movimiento: "recM", venta: "recV", compra: null, importe: 1007 });
  });
  it.each<[string, Record<string, unknown>]>([
    ["importe texto", { importe: "10" }],
    ["importe 0", { importe: 0 }],
    ["importe negativo", { importe: -1 }],
    ["importe ausente", { importe: undefined }],
    ["importe NaN", { importe: Number.NaN }],
    ["importe infinito", { importe: Number.POSITIVE_INFINITY }],
    ["3 decimales", { importe: 10.005 }],
    ["centavos fuera de rango seguro", { importe: 1e15 }],
    ["venta no lista", { venta: "recV" }],
    ["venta null", { venta: null }],
    ["compra objeto", { compra: {} }],
    ["link con algo que no es texto", { venta: [1] }],
    ["las dos", { compra: ["recC"] }],
    ["ninguna", { venta: undefined }],
    ["sin movimiento", { movimiento: undefined }],
    ["dos movimientos", { movimiento: ["recM", "recN"] }],
  ])("%s → null", (_n, cambio) => {
    expect(leerFilaGuardada("recA", { ...ok, ...cambio })).toBeNull();
  });
});

describe("cambiosProtegidos (comparación canónica)", () => {
  const datos: DatosProtegidos = { importes: { impTotal: 1210, totalIva: 210, otrosTributos: null, iva21: 210 }, moneda: "$", tipoCambio: null, tipoComprobante: "recT", contraparte: "recX", formaDePago: "recF" };
  const con = (over: Partial<DatosProtegidos>, tipo: "venta" | "compra" = "compra") => cambiosProtegidos(tipo, datos, { ...datos, ...over });

  it("sin falsos positivos por formato: otra grafía de pesos, TC 1 o vacío, 0 o vacío, ruido de coma flotante", () => {
    expect(con({})).toEqual([]);
    for (const moneda of ["PES", "", null, " $ "]) expect(con({ moneda })).toEqual([]);
    expect(con({ tipoCambio: 1 })).toEqual([]);
    expect(con({ importes: { impTotal: 1210.0000000001, totalIva: 210, otrosTributos: 0, iva21: 210 } })).toEqual([]);
    expect(cambiosProtegidos("venta", { ...datos, moneda: "DOL" }, { ...datos, moneda: "USD" })).toEqual([]);
    expect(cambiosProtegidos("venta", { ...datos, contraparte: null }, { ...datos, contraparte: "" })).toEqual([]);
  });

  it.each<[string, Partial<DatosProtegidos>, string]>([
    ["Total", { importes: { ...datos.importes, impTotal: 1210.01 } }, "el Total"],
    ["IVA", { importes: { ...datos.importes, totalIva: 0 } }, "el IVA"],
    ["Otros Tributos", { importes: { ...datos.importes, otrosTributos: 1 } }, "los Otros Tributos"],
    ["otro importe", { importes: { ...datos.importes, iva21: 1 } }, "los importes"],
    ["Moneda", { moneda: "DOL" }, "la Moneda"],
    ["TC", { tipoCambio: 2 }, "el Tipo de cambio"],
    ["Signo (Tipo de comprobante)", { tipoComprobante: "recOTRO" }, "el Tipo de comprobante (Signo)"],
    ["Proveedor", { contraparte: "recY" }, "el Proveedor"],
    ["Forma de pago", { formaDePago: "recG" }, "la Forma de pago"],
    ["Forma de pago vaciada", { formaDePago: null }, "la Forma de pago"],
  ])("%s", (_n, over, esperado) => {
    expect(con(over)).toContain(esperado);
  });

  it("Ventas: la contraparte es el Cliente y no hay Forma de pago", () => {
    expect(con({ contraparte: null, formaDePago: "recG" }, "venta")).toEqual(["el Cliente"]);
  });
});
