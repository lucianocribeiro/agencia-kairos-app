/**
 * CC-F6-06c2: lógica pura del formulario de cobranza (lib/contabilidad/cobranza-formulario.ts). La
 * clasificación de los 409 se fija contra los textos REALES del servidor (COBRANZA_MESSAGES): si cambian,
 * este test falla antes que la pantalla.
 */
import { describe, expect, it, vi } from "vitest";

import {
  agregarIncierta,
  CLAVE_INCIERTAS,
  claseDe409,
  clasesDe409,
  escribirInciertas,
  leerInciertas,
  MENSAJES_409,
  parsearRespuestaCobranza,
  quitarIncierta,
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
import { SALDO_NOTAS } from "@/lib/contabilidad/saldo-comprobante";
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
    // FIX1 (Fix 3): un 201 válido tiene al menos una venta.
    const venta = { ventaId: "recV", aplicado: 100, saldo: 0, estado: "Cancelada" };
    const ok = { ok: true, movimientoId: "recM", asientoId: "recA", moneda: "ARS", ventas: [venta], diferencia: null };
    expect(clasificarRespuesta(201, ok)).toEqual({ tipo: "exito", data: { movimientoId: "recM", asientoId: "recA", moneda: "ARS", ventas: [venta], diferencia: null } });
    expect(clasificarRespuesta(201, {})).toMatchObject({ tipo: "incierta" });
    expect(clasificarRespuesta(400, { error: "Elegí un cliente." })).toEqual({ tipo: "validacion", mensaje: "Elegí un cliente." });
    expect(clasificarRespuesta(422, {})).toEqual({ tipo: "validacion", mensaje: RESPUESTA_MESSAGES.validacion });
    // FIX1 (Fix 2e): fuera de 400 / 422, un 4xx no listado es incierto.
    expect(clasificarRespuesta(415, { error: "x" })).toMatchObject({ tipo: "incierta" });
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

// ── CC-F6-06c2-FIX1 ─────────────────────────────────────────────────────────

describe("FIX1 · 409: lista cerrada, fijada contra el servidor", () => {
  const S = COBRANZA_MESSAGES;
  const motivos = [...Object.values(SALDO_NOTAS), "Tipo de cambio sin determinar", "Sin saldo pendiente"];
  /** Todos los 409 que el servidor puede mandar (server/cobranzas.ts), con la clase esperada. */
  const DEL_SERVIDOR: [string, string][] = [
    [S.enCurso, "enCurso"],
    [S.repetido, "repetido"],
    [S.clienteIncompleto([{ movimientoId: "recM1", motivo: "sin Aplicaciones" }]), "incompleta"],
    [S.clienteIncompleto([{ movimientoId: "recM1", motivo: "sin asiento Vigente" }, { movimientoId: "recM2", motivo: "lo aplicado no coincide" }]), "incompleta"],
    [S.ventaDeOtroCliente, "saldo"],
    [S.superaSaldo("Factura A 00001-00000001"), "saldo"],
    ...motivos.map((m): [string, string] => [S.ventaNoCobrable("Factura E 00002-00000009", m), "saldo"]),
  ];

  it("los textos copiados son idénticos a los del servidor", () => {
    expect(MENSAJES_409.enCurso).toBe(S.enCurso);
    expect(MENSAJES_409.repetido).toBe(S.repetido);
    expect(MENSAJES_409.ventaDeOtroCliente).toBe(S.ventaDeOtroCliente);
    const una = [{ movimientoId: "recM1", motivo: "x" }];
    const dos = [...una, { movimientoId: "recM2", motivo: "y" }];
    expect(MENSAJES_409.clienteIncompleto(una)).toBe(S.clienteIncompleto(una));
    expect(MENSAJES_409.clienteIncompleto(dos)).toBe(S.clienteIncompleto(dos));
    for (const m of motivos) expect(MENSAJES_409.ventaNoCobrable("Factura A 1", m)).toBe(S.ventaNoCobrable("Factura A 1", m));
    expect(MENSAJES_409.superaSaldo("Factura A 1")).toBe(S.superaSaldo("Factura A 1"));
  });

  it.each(DEL_SERVIDOR)("«%s» cae en exactamente una clase (%s)", (texto, clase) => {
    expect(clasesDe409(texto)).toEqual([clase]);
  });

  it("escrito distinto: sin tildes, punto final de más o de menos, espacios, mayúsculas", () => {
    expect(claseDe409("Esta cobranza ya se esta registrando. Espera unos segundos y revisa Tesoreria antes de volver a cargarla.")).toBe("enCurso");
    expect(claseDe409(S.repetido.replace(/\.$/, ""))).toBe("repetido");
    expect(claseDe409(`${S.ventaDeOtroCliente}..`)).toBe("saldo");
    expect(claseDe409(`   ${S.superaSaldo("Factura A 1").replace(/ /g, "   ")}  `)).toBe("saldo");
    expect(claseDe409(S.enCurso.toUpperCase())).toBe("enCurso");
  });

  it("un texto desconocido (o recortado) → desconocido → incierto", () => {
    for (const t of ["Algo nuevo.", "Este cliente tiene una cobranza incompleta.", "", "El importe aplicado supera su saldo pendiente."]) expect(claseDe409(t)).toBe("desconocido");
    expect(clasificarRespuesta(409, { error: "Algo nuevo." })).toEqual({ tipo: "incierta", mensaje: "Algo nuevo.", sinRespuesta: false });
    expect(clasificarRespuesta(409, {})).toMatchObject({ tipo: "incierta" });
  });
});

describe("FIX1 · tabla de estados", () => {
  const VENTA = { ventaId: "recV", aplicado: 100, saldo: 0, estado: "Cancelada" };
  const OK = { ok: true, movimientoId: "recM", asientoId: "recA", moneda: "ARS", ventas: [VENTA], diferencia: null };
  it.each([
    [201, OK, "exito"],
    [201, { ...OK, ok: false }, "incierta"],
    [200, OK, "incierta"],
    [202, {}, "incierta"],
    [204, {}, "incierta"],
    [301, {}, "incierta"],
    [302, {}, "incierta"],
    [400, { error: "x" }, "validacion"],
    [422, { error: "x" }, "validacion"],
    [401, {}, "sesion"],
    [403, {}, "permiso"],
    [404, { error: "x" }, "conflicto"],
    [405, {}, "incierta"],
    [408, {}, "incierta"],
    [413, {}, "incierta"],
    [415, {}, "incierta"],
    [429, {}, "reintentable"],
    [500, {}, "incierta"],
    [502, {}, "incierta"],
    [503, {}, "reintentable"],
    [504, {}, "incierta"],
    [0, {}, "incierta"],
  ])("%s → %s", (status, data, tipo) => expect(clasificarRespuesta(status, data).tipo).toBe(tipo));
});

describe("FIX1 · parsearRespuestaCobranza (201 estricto)", () => {
  const base = { ok: true, movimientoId: "recM", asientoId: "recA", moneda: "USD", ventas: [{ ventaId: "recV", aplicado: 4_000, saldo: 6_000, estado: "Pendiente" }], diferencia: { importe: 800_000, lado: "ganancia" } };
  it("válidos: cada caso de moneda; claves de más se toleran", () => {
    expect(parsearRespuestaCobranza(base)).toEqual({ movimientoId: "recM", asientoId: "recA", moneda: "USD", ventas: base.ventas, diferencia: base.diferencia });
    expect(parsearRespuestaCobranza({ ...base, diferencia: { importe: 434, lado: "perdida" } })?.diferencia).toEqual({ importe: 434, lado: "perdida" });
    expect(parsearRespuestaCobranza({ ...base, moneda: "ARS", diferencia: null, ventas: [{ ventaId: "recV", aplicado: 6_000_000, saldo: 0, estado: "Cancelada" }], extra: 1 })).not.toBeNull();
  });
  it.each([
    ["sin ok", { ...base, ok: undefined }],
    ["ok false", { ...base, ok: false }],
    ["movimientoId vacío", { ...base, movimientoId: "" }],
    ["asientoId vacío", { ...base, asientoId: " " }],
    ["moneda rara", { ...base, moneda: "EUR" }],
    ["ventas [{}]", { ...base, ventas: [{}] }],
    ["ventas vacío", { ...base, ventas: [] }],
    ["más de 50 ventas", { ...base, ventas: Array.from({ length: 51 }, (_, i) => ({ ...base.ventas[0], ventaId: `recV${i}` })) }],
    ["aplicado con decimales", { ...base, ventas: [{ ...base.ventas[0], aplicado: 40.5 }] }],
    ["aplicado 0", { ...base, ventas: [{ ...base.ventas[0], aplicado: 0 }] }],
    ["aplicado NaN", { ...base, ventas: [{ ...base.ventas[0], aplicado: Number.NaN }] }],
    ["saldo texto", { ...base, ventas: [{ ...base.ventas[0], saldo: "6000" }] }],
    ["saldo negativo", { ...base, ventas: [{ ...base.ventas[0], saldo: -1 }] }],
    ["estado desconocido", { ...base, ventas: [{ ...base.ventas[0], estado: "Parcial" }] }],
    ["diferencia lado raro", { ...base, diferencia: { importe: 1, lado: "neutro" } }],
    ["diferencia importe texto", { ...base, diferencia: { importe: "800000", lado: "ganancia" } }],
    ["diferencia importe 0", { ...base, diferencia: { importe: 0, lado: "ganancia" } }],
    ["sin diferencia", { ...base, diferencia: undefined }],
    ["no es JSON (lo que deja callApi)", {}],
    ["null", null],
    ["un array", [base]],
  ])("inválido: %s", (_n, json) => {
    expect(parsearRespuestaCobranza(json)).toBeNull();
    expect(clasificarRespuesta(201, json).tipo).toBe("incierta");
  });
});

describe("FIX1 · cuentas de retención", () => {
  it("fuera: inactiva, no imputable, en dólares", () => {
    const [ret0, ret1, ret2, ret3] = CUENTAS_SISTEMA.retencionesSufridasCobranzas;
    const plan = [c("rA", ret0, "ARS"), c("rB", ret1, "ARS", { estado: "Inactiva" }), c("rC", ret2, "ARS", { imputable: false }), c("rD", ret3, "USD")];
    expect(cuentasRetencion(plan).map((x) => x.id)).toEqual(["rA"]);
  });
});

describe("FIX1 · registro de operaciones inciertas", () => {
  const op = (clienteId: string, creadaEn: string, mensaje = "m") => ({ clienteId, clienteNombre: clienteId, creadaEn, mensaje });
  const memoria = () => {
    const datos = new Map<string, string>();
    return { getItem: (k: string) => datos.get(k) ?? null, setItem: (k: string, v: string) => void datos.set(k, v), removeItem: (k: string) => void datos.delete(k), datos };
  };
  it("uno por cliente (gana el más nuevo), hasta 50; quitar borra solo ese", () => {
    let m = agregarIncierta({}, op("A", "2026-12-04T10:00:00Z", "viejo"));
    m = agregarIncierta(m, op("A", "2026-12-04T11:00:00Z", "nuevo"));
    expect(Object.values(m)).toEqual([op("A", "2026-12-04T11:00:00Z", "nuevo")]);
    for (let i = 0; i < 60; i++) m = agregarIncierta(m, op(`C${i}`, new Date(Date.UTC(2026, 11, 5, 0, i)).toISOString()));
    expect(Object.keys(m)).toHaveLength(50);
    expect(m.A).toBeUndefined();
    expect(m.C59).toBeDefined();
    expect(quitarIncierta(m, "C59").C59).toBeUndefined();
  });
  it("guardar y leer; vacío borra la clave", () => {
    const s = memoria();
    escribirInciertas(s, { A: op("A", "2026-12-04T10:00:00Z") });
    expect(leerInciertas(s)).toEqual({ A: op("A", "2026-12-04T10:00:00Z") });
    escribirInciertas(s, {});
    expect(s.datos.has(CLAVE_INCIERTAS)).toBe(false);
  });
  it("datos rotos o inválidos se ignoran; un almacenamiento que lanza no rompe nada", () => {
    const s = memoria();
    for (const crudo of ["{no json", "{}", "42", JSON.stringify([{ clienteId: "A" }, null, op("B", "no es fecha"), op("C", "2026-12-04T10:00:00Z")])]) {
      s.datos.set(CLAVE_INCIERTAS, crudo);
      expect(() => leerInciertas(s)).not.toThrow();
    }
    expect(Object.keys(leerInciertas(s))).toEqual(["C"]);
    const roto = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => { throw new Error("x"); } };
    expect(leerInciertas(roto)).toEqual({});
    expect(() => escribirInciertas(roto, { A: op("A", "2026-12-04T10:00:00Z") })).not.toThrow();
    expect(leerInciertas(null)).toEqual({});
  });
});
