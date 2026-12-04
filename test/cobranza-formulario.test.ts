/**
 * CC-F6-06c2: lógica pura del formulario de cobranza (lib/contabilidad/cobranza-formulario.ts). La
 * clasificación de los 409 se fija contra los textos REALES del servidor (COBRANZA_MESSAGES): si cambian,
 * este test falla antes que la pantalla.
 */
import { describe, expect, it, vi } from "vitest";

import {
  clasificarRespuesta,
  conservarMarcadas,
  cuentasCaja,
  cuentasRetencion,
  evaluarCobranza,
  formVacio,
  leerImporte,
  leerTc,
  nuevoRequestId,
  RESPUESTA_MESSAGES,
  varianteDeConflicto,
  type CuentaPlan,
} from "@/lib/contabilidad/cobranza-formulario";
import type { VentaCobrable } from "@/lib/contabilidad/cobranzas";
import { CUENTAS_SISTEMA } from "@/lib/contabilidad/cuentas-sistema";
import { COBRANZA_MESSAGES } from "@/lib/contabilidad/server/cobranzas";
import { parseNumberInput } from "@/lib/format";
import { toCents } from "@/lib/ventas-compras/money";

const c = (id: string, codigo: string, moneda: CuentaPlan["moneda"], extra: Partial<CuentaPlan> = {}): CuentaPlan => ({ id, codigo, nombre: id, moneda, imputable: true, estado: "Activa", requiereUN: false, requiereProyecto: false, ...extra });
const P = CUENTAS_SISTEMA.cajaYBancosPrefijo;
const PLAN: CuentaPlan[] = [
  c("recCAJA", `${P}01`, "ARS"),
  c("recUSD", `${P}04`, "USD"),
  c("recAMBAS", `${P}05`, "Ambas"),
  c("recINACT", `${P}09`, "ARS", { estado: "Inactiva" }),
  c("recNOIMP", `${P}10`, "ARS", { imputable: false }),
  c("recCAJAB", CUENTAS_SISTEMA.cajaB, "ARS"),
  c("recDEUD", CUENTAS_SISTEMA.deudoresPorVentas, "Ambas"),
  ...CUENTAS_SISTEMA.retencionesSufridasCobranzas.map((codigo, i) => c(`recRET${i}`, codigo, "ARS")),
  c("recPRACT", CUENTAS_SISTEMA.retencionesPracticadasPagos[0], "ARS"),
  c("recGAN", CUENTAS_SISTEMA.diferenciaDeCambioGanancia, "ARS"),
  c("recPER", CUENTAS_SISTEMA.diferenciaDeCambioPerdida, "ARS"),
];
const VENTAS: VentaCobrable[] = [
  { id: "recV1", comprobante: "Factura E 1", fecha: "2026-10-01", moneda: "USD", tc: 1000, total: 10_000, aplicado: 0, saldo: 10_000 },
  { id: "recV2", comprobante: "Factura A 2", fecha: "2026-10-01", moneda: "ARS", tc: 1, total: 500_000, aplicado: 100_000, saldo: 400_000 },
];
const CTX = { cliente: { id: "recCLI", nombre: "QA" }, ventas: VENTAS, plan: PLAN, bloqueada: false };

describe("listas de cuentas", () => {
  it("Caja y Bancos: 1.1.1.xx imputable, activa, en pesos o dólares; sin Caja B", () => {
    expect(cuentasCaja(PLAN).map((x) => x.id)).toEqual(["recCAJA", "recUSD"]);
  });
  it("retenciones: exactamente las sufridas de CUENTAS_SISTEMA, en su orden", () => {
    expect(cuentasRetencion(PLAN).map((x) => x.codigo)).toEqual([...CUENTAS_SISTEMA.retencionesSufridasCobranzas]);
  });
});

describe("lectura de importes y TC", () => {
  it.each([
    ["1.234,56", 123_456],
    ["1234,5", 123_450],
    ["0,01", 1],
    ["1234.56", 123_456],
  ])("%s → %s centavos", (t, cents) => expect(leerImporte(t)).toEqual({ ok: true, valor: cents }));
  it.each(["", "  ", "0", "-5", "1,234", "abc", "12.5"])("«%s» no es un importe", (t) => expect(leerImporte(t).ok).toBe(false));
  it("TC con hasta 4 decimales", () => {
    expect(leerTc("1.033,3333")).toEqual({ ok: true, valor: 1033.3333 });
    expect(leerTc("1.033,33333").ok).toBe(false);
    expect(leerTc("0").ok).toBe(false);
  });
});

describe("evaluarCobranza", () => {
  it("el cuerpo usa textos es-AR que el servidor lee como los mismos centavos y TC que la vista previa", () => {
    const f = { ...formVacio("2026-12-04", "recCLI"), marcadas: { recV1: "40" }, cuentaId: "recCAJA", importe: "48000,5", importeTocado: true, tc: "1200,0125" };
    const ev = evaluarCobranza(f, CTX);
    // 40 × 1200,0125 = 48.000,50: cierra exacto.
    expect(ev.vista.estado).toBe("ok");
    expect(ev.cuerpo).toEqual({ fecha: "2026-12-04", clienteId: "recCLI", cuentaId: "recCAJA", importe: "48.000,50", tcAsignado: "1.200,0125", aplicaciones: [{ ventaId: "recV1", importe: "40,00" }] });
    expect(toCents(parseNumberInput(ev.cuerpo!.importe)!)).toBe(4_800_050);
    expect(parseNumberInput(ev.cuerpo!.tcAsignado)).toBe(1200.0125);
  });

  it("sin cuerpo si falta algo, si hay errores, si el asiento no cuadra o si el cliente está bloqueado", () => {
    const base = { ...formVacio("2026-12-04", "recCLI"), marcadas: { recV2: "4.000" }, cuentaId: "recCAJA" };
    expect(evaluarCobranza(base, CTX).cuerpo).toEqual(expect.objectContaining({ importe: "4.000,00" }));
    expect(evaluarCobranza({ ...base, marcadas: {} }, CTX).faltan).toContain("Marcá al menos una venta.");
    expect(evaluarCobranza({ ...base, marcadas: { recV2: "4.000,01" } }, CTX).cuerpo).toBeNull();
    expect(evaluarCobranza({ ...base, importe: "3.999", importeTocado: true }, CTX).vista.estado).toBe("rechazada");
    expect(evaluarCobranza({ ...base, importe: "3.999", importeTocado: true }, CTX).cuerpo).toBeNull();
    expect(evaluarCobranza(base, { ...CTX, bloqueada: true }).cuerpo).toBeNull();
    expect(evaluarCobranza({ ...base, fecha: "2026-02-30" }, CTX).cuerpo).toBeNull();
    expect(evaluarCobranza({ ...base, descripcion: "x".repeat(2001) }, CTX).errores.descripcion).toBeDefined();
  });

  it("pesos con pesos no lleva TC; con dólares el TC es obligatorio", () => {
    const ars = evaluarCobranza({ ...formVacio("2026-12-04", "recCLI"), marcadas: { recV2: "10" }, cuentaId: "recCAJA", tc: "1000" }, CTX);
    expect(ars.conTc).toBe(false);
    expect(ars.cuerpo).not.toHaveProperty("tcAsignado");
    const usd = evaluarCobranza({ ...formVacio("2026-12-04", "recCLI"), marcadas: { recV2: "10" }, cuentaId: "recUSD", importe: "1", importeTocado: true }, CTX);
    expect(usd.conTc).toBe(true);
    expect(usd.errores.tc).toBe("Ingresá el TC del día.");
    expect(usd.cuerpo).toBeNull();
  });

  it("una retención fuera de las cuatro sufridas es error del campo", () => {
    const ev = evaluarCobranza({ ...formVacio("2026-12-04", "recCLI"), marcadas: { recV2: "10" }, cuentaId: "recCAJA", retenciones: [{ key: "k", cuentaId: "recPRACT", importe: "1" }] }, CTX);
    expect(ev.errores.retenciones.k.cuenta).toBe("Elegí la cuenta de la retención.");
    expect(ev.cuerpo).toBeNull();
  });
});

describe("conservarMarcadas («Actualizar saldos»)", () => {
  it("conserva lo válido, ajusta lo que supera el saldo nuevo y quita lo que ya no está", () => {
    const r = conservarMarcadas({ recV1: "50", recV2: "4.000,01", recV9: "1" }, VENTAS);
    expect(r).toEqual({ marcadas: { recV1: "50", recV2: "4.000,00" }, ajustadas: ["Factura A 2"], quitadas: ["recV9"] });
  });
});

describe("clasificarRespuesta", () => {
  it("409: cada variante, con los textos reales del servidor", () => {
    expect(varianteDeConflicto(COBRANZA_MESSAGES.enCurso)).toBe("enCurso");
    expect(varianteDeConflicto(COBRANZA_MESSAGES.repetido)).toBe("repetido");
    expect(varianteDeConflicto(COBRANZA_MESSAGES.clienteIncompleto([{ movimientoId: "recM1", motivo: "sin Aplicaciones" }]))).toBe("incompleta");
    expect(varianteDeConflicto(COBRANZA_MESSAGES.clienteIncompleto([{ movimientoId: "recM1", motivo: "x" }, { movimientoId: "recM2", motivo: "y" }]))).toBe("incompleta");
    for (const m of [COBRANZA_MESSAGES.superaSaldo("Factura A 1"), COBRANZA_MESSAGES.ventaNoCobrable("Factura A 1", "Sin saldo pendiente"), COBRANZA_MESSAGES.ventaDeOtroCliente]) expect(varianteDeConflicto(m)).toBe("saldo");
  });

  it("en curso: el texto propio; los demás 409, el del servidor tal cual", () => {
    expect(clasificarRespuesta(409, { error: COBRANZA_MESSAGES.enCurso })).toEqual({ tipo: "conflicto", variante: "enCurso", mensaje: RESPUESTA_MESSAGES.enCurso });
    expect(clasificarRespuesta(409, { error: COBRANZA_MESSAGES.repetido })).toEqual({ tipo: "conflicto", variante: "repetido", mensaje: COBRANZA_MESSAGES.repetido });
  });

  it("cada estado", () => {
    const ok = { ok: true, movimientoId: "recM", asientoId: "recA", moneda: "ARS", ventas: [], diferencia: null };
    expect(clasificarRespuesta(201, ok)).toEqual({ tipo: "exito", data: { movimientoId: "recM", asientoId: "recA", moneda: "ARS", ventas: [], diferencia: null } });
    expect(clasificarRespuesta(201, {})).toMatchObject({ tipo: "incierta" });
    expect(clasificarRespuesta(400, { error: "Elegí un cliente." })).toEqual({ tipo: "validacion", mensaje: "Elegí un cliente." });
    expect(clasificarRespuesta(422, {})).toEqual({ tipo: "validacion", mensaje: RESPUESTA_MESSAGES.validacion });
    expect(clasificarRespuesta(415, { error: "x" })).toMatchObject({ tipo: "validacion" });
    expect(clasificarRespuesta(401, { error: "Tenés que iniciar sesión." })).toEqual({ tipo: "sesion", mensaje: RESPUESTA_MESSAGES.sesion });
    expect(clasificarRespuesta(403, { error: "Forbidden" })).toEqual({ tipo: "permiso", mensaje: RESPUESTA_MESSAGES.permiso });
    expect(clasificarRespuesta(404, { error: COBRANZA_MESSAGES.ventaNoExiste })).toEqual({ tipo: "conflicto", variante: "saldo", mensaje: COBRANZA_MESSAGES.ventaNoExiste });
    expect(clasificarRespuesta(503, { error: COBRANZA_MESSAGES.noLeido })).toEqual({ tipo: "reintentable", mensaje: COBRANZA_MESSAGES.noLeido });
    expect(clasificarRespuesta(500, { error: "con recM1" })).toEqual({ tipo: "incierta", mensaje: "con recM1", sinRespuesta: false });
    expect(clasificarRespuesta(504, {})).toEqual({ tipo: "incierta", mensaje: RESPUESTA_MESSAGES.sinDetalle, sinRespuesta: false });
    expect(clasificarRespuesta(0, {})).toEqual({ tipo: "incierta", mensaje: RESPUESTA_MESSAGES.sinRespuesta, sinRespuesta: true });
  });
});

describe("nuevoRequestId", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  it("un UUID v4, distinto cada vez (también sin crypto.randomUUID)", () => {
    expect(nuevoRequestId()).toMatch(UUID);
    expect(nuevoRequestId()).not.toBe(nuevoRequestId());
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: (b: Uint8Array) => real.getRandomValues(b) });
    try {
      expect(nuevoRequestId()).toMatch(UUID);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
