// @vitest-environment jsdom
/**
 * CC-F6-06c2: «Nueva operación» › Cobranza. Fetch falso ESTRICTO en los dos sentidos: cada pedido tiene que
 * tener una respuesta prevista (método y URL exactos; uno sin respuesta hace fallar el test) y, al terminar,
 * toda respuesta prevista tuvo que consumirse, salvo las marcadas `opcional` (pedidos que pueden pasar o no).
 */
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CuentaPlan } from "@/lib/contabilidad/cobranza-formulario";
import { CUENTAS_SISTEMA } from "@/lib/contabilidad/cuentas-sistema";
import type { PendientesDeCobranza } from "@/lib/contabilidad/cobranzas";

vi.mock("next/link", () => ({ default: ({ href, children, className }: { href: string; children: ReactNode; className?: string }) => <a href={href} className={className}>{children}</a> }));

const { TesoreriaManager } = await import("./tesoreria-manager");
const { ToastProvider } = await import("@/components/ui");
type TesoreriaInicial = import("./tesoreria-manager").TesoreriaInicial;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ── Datos ───────────────────────────────────────────────────────────────────

const cuenta = (id: string, codigo: string, nombre: string, moneda: CuentaPlan["moneda"], extra: Partial<CuentaPlan> = {}): CuentaPlan => ({
  id,
  codigo,
  nombre,
  moneda,
  imputable: true,
  estado: "Activa",
  requiereUN: false,
  requiereProyecto: false,
  ...extra,
});
const [RET_IIBB, RET_IVA, RET_GAN, RET_SUSS] = CUENTAS_SISTEMA.retencionesSufridasCobranzas;
const ID = {
  cajaArs: "recCAJAARS0000001",
  bancoUsd: "recBANCOUSD000001",
  cajaB: "recCAJAB000000001",
  inactiva: "recBANCOINACT0001",
  ambas: "recBANCOAMBAS0001",
  agrupadora: "recCAJAYBANCOS001",
  deudores: "recDEUDORES000001",
  retIibb: "recRETIIBB0000001",
  retIva: "recRETIVA00000001",
  retGan: "recRETGAN00000001",
  retSuss: "recRETSUSS0000001",
  otroTributo: "recOTROTRIB000001",
  ganancia: "recDIFGANANCIA001",
  perdida: "recDIFPERDIDA0001",
  cliente: "recCLIENTE0000001",
  otroCliente: "recCLIENTE0000002",
  usd1: "recVENTAUSD000001",
  usd2: "recVENTAUSD000002",
  ars3: "recVENTAARS000003",
  mov: "recMOVIMIENTO0001",
  asiento: "recASIENTO0000001",
};
const PLAN: CuentaPlan[] = [
  cuenta(ID.cajaArs, `${CUENTAS_SISTEMA.cajaYBancosPrefijo}01`, "Caja pesos", "ARS"),
  cuenta(ID.bancoUsd, `${CUENTAS_SISTEMA.cajaYBancosPrefijo}04`, "Banco U$S", "USD"),
  cuenta(ID.inactiva, `${CUENTAS_SISTEMA.cajaYBancosPrefijo}09`, "Banco cerrado", "ARS", { estado: "Inactiva" }),
  cuenta(ID.ambas, `${CUENTAS_SISTEMA.cajaYBancosPrefijo}05`, "Banco bimonetario", "Ambas"),
  cuenta(ID.agrupadora, "1.1.1", "Caja y Bancos", "Ambas", { imputable: false }),
  cuenta(ID.cajaB, CUENTAS_SISTEMA.cajaB, "Caja B", "ARS"),
  cuenta(ID.deudores, CUENTAS_SISTEMA.deudoresPorVentas, "Deudores por ventas", "Ambas"),
  cuenta(ID.retIibb, RET_IIBB, "Ret. IIBB sufridas", "ARS"),
  cuenta(ID.retIva, RET_IVA, "Ret. IVA sufridas", "ARS"),
  cuenta(ID.retGan, RET_GAN, "Ret. Ganancias sufridas", "ARS"),
  cuenta(ID.retSuss, RET_SUSS, "Ret. SUSS sufridas", "ARS"),
  cuenta(ID.otroTributo, CUENTAS_SISTEMA.otrosTributosCompras[1], "Percepción IIBB", "ARS"),
  cuenta(ID.ganancia, CUENTAS_SISTEMA.diferenciaDeCambioGanancia, "Diferencia de cambio (ganancia)", "ARS"),
  cuenta(ID.perdida, CUENTAS_SISTEMA.diferenciaDeCambioPerdida, "Diferencia de cambio (pérdida)", "ARS"),
];

const PENDIENTES: PendientesDeCobranza = {
  tipo: "cobranza",
  cliente: { id: ID.cliente, nombre: "QA Cliente" },
  ventas: [
    { id: ID.usd1, comprobante: "Factura E 00001-00000001", fecha: "2026-10-01", moneda: "USD", tc: 1000, total: 10_000, aplicado: 0, saldo: 10_000 },
    { id: ID.usd2, comprobante: "Factura E 00001-00000002", fecha: "2026-10-15", moneda: "USD", tc: 1050, total: 20_000, aplicado: 5_000, saldo: 15_000 },
    { id: ID.ars3, comprobante: "Factura A 00002-00000003", fecha: "2026-11-02", moneda: "ARS", tc: 1, total: 10_000_000, aplicado: 0, saldo: 10_000_000 },
  ],
  noDisponibles: [
    { id: "recVENTASINAS0004", comprobante: "Factura A 00002-00000004", fecha: "2026-09-01", motivo: "Sin asiento" },
    { id: "recVENTANC0000005", comprobante: "Nota de Crédito A 00002-00000005", fecha: "2026-09-02", motivo: "Nota de crédito" },
    { id: "recVENTASALDO0006", comprobante: "Factura A 00002-00000006", fecha: "2026-09-03", motivo: "Sin saldo pendiente" },
  ],
  cobranzasIncompletas: [],
};

const INICIAL: TesoreriaInicial = {
  cuenta: { id: "recCUENTA00000001", nombre: "Banco", moneda: "ARS", saldoInicial: 0 },
  range: { desde: "2026-01-01", hasta: "2026-12-31" },
  filas: [],
  cantidad: 0,
  pagina: 1,
  paginas: 1,
  saldoActual: 0,
  saldoInicioPeriodo: 0,
  saldoFinPeriodo: 0,
  totales: { entradas: 0, salidas: 0, neto: 0, pesos: 0, impacto: 0, cuentaSocio: 0 },
  contexto: {
    cuentas: [{ id: "recCUENTA00000001", nombre: "Banco", moneda: "ARS", saldoInicial: 0 }],
    tipos: [],
    categorias: [],
    socios: [],
    clientes: [
      { id: ID.cliente, nombre: "QA Cliente" },
      { id: ID.otroCliente, nombre: "Otro SA" },
    ],
    proveedores: [],
  },
  contables: [],
};

// ── Fetch falso estricto ────────────────────────────────────────────────────

type Respuesta = { status: number; body?: unknown; texto?: string } | "red" | Promise<Response>;
const URL_PEND = (cliente: string) => `/api/admin/tesoreria/pendientes?tipo=cobranza&cliente=${cliente}`;
const URL_POST = "/api/admin/tesoreria/cobranzas";
const URL_LISTA = "/api/admin/tesoreria?cuenta=recCUENTA00000001&desde=2026-01-01&hasta=2026-12-31&pagina=1";

type Prevista = { r: Respuesta; opcional: boolean };
let rutas: Map<string, Prevista[]>;
let inesperados: string[];
let llamadas: { metodo: string; url: string; body: unknown }[];
const responder = (r: Respuesta): Promise<Response> => {
  if (r === "red") return Promise.reject(new TypeError("Failed to fetch"));
  if (r instanceof Promise) return r;
  return Promise.resolve(new Response(r.texto ?? JSON.stringify(r.body ?? {}), { status: r.status, headers: { "content-type": r.texto ? "text/html" : "application/json" } }));
};
/**
 * Encola respuestas para `METODO url`; cada pedido consume exactamente una (sin respuesta prevista → falla).
 * `{ opcional: true, r }`: puede quedar sin consumir; el resto que sobre al final hace fallar el test.
 */
function prever(metodo: string, url: string, ...rs: (Respuesta | { opcional: true; r: Respuesta })[]) {
  const k = `${metodo} ${url}`;
  const nuevas = rs.map((x): Prevista => (typeof x === "object" && !(x instanceof Promise) && "opcional" in x ? { r: x.r, opcional: true } : { r: x as Respuesta, opcional: false }));
  rutas.set(k, [...(rutas.get(k) ?? []), ...nuevas]);
}
const posts = () => llamadas.filter((l) => l.metodo === "POST");

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  rutas = new Map();
  inesperados = [];
  llamadas = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const metodo = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      llamadas.push({ metodo, url, body });
      const cola = rutas.get(`${metodo} ${url}`);
      if (!cola || cola.length === 0) {
        inesperados.push(`${metodo} ${url}`);
        return Promise.resolve(new Response("{}", { status: 599 }));
      }
      return responder(cola.shift()!.r);
    }),
  );
  window.scrollTo = () => {};
  sessionStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  expect(inesperados).toEqual([]);
  const sobrantes = [...rutas].flatMap(([k, cola]) => cola.filter((x) => !x.opcional).map(() => k));
  expect(sobrantes, "respuestas previstas que nadie pidió").toEqual([]);
});

// ── Ayudas ──────────────────────────────────────────────────────────────────

const flush = async (n = 4) => {
  for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
function pintar(plan: CuentaPlan[] | null = PLAN) {
  act(() =>
    root.render(
      <ToastProvider>
        <TesoreriaManager today="2026-12-04" initial={INICIAL} plan={plan} />
      </ToastProvider>,
    ),
  );
}
const boton = (texto: string, scope: ParentNode = container) => [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === texto) ?? null;
const clic = async (el: Element | null) => {
  if (!el) throw new Error("no está el elemento");
  await act(async () => (el as HTMLElement).click());
};
/** El control asociado al label que empieza con `texto` (FormField: label[for] → id). */
function campo<T extends HTMLElement = HTMLInputElement>(texto: string): T {
  const label = [...container.querySelectorAll("label")].find((l) => l.textContent?.replace("*", "").trim().startsWith(texto));
  if (!label) throw new Error(`no hay label «${texto}»`);
  const el = document.getElementById(label.htmlFor);
  if (!el) throw new Error(`el label «${texto}» no apunta a nada`);
  return el as T;
}
const hay = (texto: string) => [...container.querySelectorAll("label")].some((l) => l.textContent?.replace("*", "").trim().startsWith(texto));
async function escribir(el: HTMLInputElement | HTMLTextAreaElement, valor: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, valor);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function elegir(el: HTMLSelectElement, valor: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, valor);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const fila = (ventaId: string) => container.querySelector<HTMLTableRowElement>(`tr[data-venta="${ventaId}"]`)!;
const check = (ventaId: string) => fila(ventaId).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const importeDe = (ventaId: string) => fila(ventaId).querySelector<HTMLInputElement>("input[inputmode]");
const submit = () => boton("Registrar cobranza") ?? boton("Registrando…")!;
const vista = () => container.querySelector<HTMLElement>("section[data-vista]")!;
/** Las líneas de la vista previa: [cuenta, cliente, moneda y TC, debe, haber] con el texto de cada celda. */
const lineas = () => [...vista().querySelectorAll("tbody tr[data-rol]")].map((tr) => [tr.getAttribute("data-rol"), ...[...tr.querySelectorAll("td")].map((td) => td.textContent?.trim())]);
const resultado = () => container.querySelector<HTMLElement>("[data-resultado]");

async function abrir(plan: CuentaPlan[] | null = PLAN) {
  pintar(plan);
  await clic(boton("Nueva operación"));
  await elegir(campo<HTMLSelectElement>("Tipo"), "cobranza");
}
async function abrirConCliente(p: PendientesDeCobranza = PENDIENTES) {
  prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...p } });
  await abrir();
  await elegir(campo<HTMLSelectElement>("Cliente"), ID.cliente);
  await flush();
}
/** USD cobrado en pesos: US$ 40 de la factura 1 (TC libros 1.000) con $ 48.000 a TC 1.200. */
async function cargarUsdEnPesos({ pesos = "48.000,00", tc = "1.200", retencion }: { pesos?: string; tc?: string; retencion?: string } = {}) {
  await abrirConCliente();
  await clic(check(ID.usd1));
  await escribir(importeDe(ID.usd1)!, "40,00");
  await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
  await escribir(campo("Importe cobrado"), pesos);
  await escribir(campo("TC asignado"), tc);
  if (retencion) {
    await clic(boton("Agregar retención"));
    await elegir(campo<HTMLSelectElement>("Cuenta de la retención 1"), ID.retIibb);
    await escribir(campo("Importe de la retención 1"), retencion);
  }
}
/** Pesos con pesos: $ 60.000 aplicados a la factura 3, retención $ 1.000, importe sugerido. */
async function cargarArs() {
  await abrirConCliente();
  await clic(check(ID.ars3));
  await escribir(importeDe(ID.ars3)!, "60.000,00");
  await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
  await clic(boton("Agregar retención"));
  await elegir(campo<HTMLSelectElement>("Cuenta de la retención 1"), ID.retIibb);
  await escribir(campo("Importe de la retención 1"), "1.000");
}
const CUERPO_ARS = {
  fecha: "2026-12-04",
  clienteId: ID.cliente,
  cuentaId: ID.cajaArs,
  importe: "59.000,00",
  aplicaciones: [{ ventaId: ID.ars3, importe: "60.000,00" }],
  retenciones: [{ cuentaId: ID.retIibb, importe: "1.000,00" }],
};
const EXITO = {
  ok: true,
  movimientoId: ID.mov,
  asientoId: ID.asiento,
  moneda: "ARS",
  ventas: [{ ventaId: ID.ars3, aplicado: 6_000_000, saldo: 4_000_000, estado: "Pendiente" }],
  diferencia: null,
};

// ── Entrada y Tipo ──────────────────────────────────────────────────────────

describe("Tesorería · Nueva operación (CC-F6-06c2)", () => {
  it("la acción convive con «Nuevo movimiento» (el de siempre, sin cambios) y empieza por el Tipo", async () => {
    pintar();
    expect(boton("Nueva operación")).not.toBeNull();
    expect(boton("Nuevo movimiento")).not.toBeNull();
    expect(container.textContent).toContain("«Nuevo movimiento» es la carga de siempre, sin asiento.");

    await clic(boton("Nuevo movimiento"));
    expect(boton("Nuevo movimiento")).toBeNull();
    expect(container.textContent).toContain("Nuevo movimiento");
    expect(hay("Tipo de operación")).toBe(true);
    await clic(boton("Cancelar"));

    await clic(boton("Nueva operación"));
    const tipo = campo<HTMLSelectElement>("Tipo");
    expect(tipo.required).toBe(true);
    expect([...tipo.options].map((o) => [o.textContent, o.disabled])).toEqual([
      ["Elegí el tipo", false],
      ["Cobranza", false],
      ["Pago a proveedores · Próximamente", true],
      ["Otros · Próximamente", true],
    ]);
    expect(hay("Cliente")).toBe(false);
    await elegir(tipo, "cobranza");
    expect(hay("Cliente")).toBe(true);
    expect(boton("Nueva operación")).toBeNull();
    expect(boton("Nuevo movimiento")).toBeNull();
  });

  it("sin Plan de cuentas avisa y no muestra el formulario", async () => {
    await abrir(null);
    expect(container.textContent).toContain("No pudimos leer el Plan de cuentas");
    expect(hay("Cliente")).toBe(false);
  });
});

// ── Cliente y pendientes ────────────────────────────────────────────────────

describe("Cobranza · cliente y ventas pendientes", () => {
  it("elegir el cliente pide sus pendientes y lista las ventas cobrables", async () => {
    let soltar!: (r: Response) => void;
    prever("GET", URL_PEND(ID.cliente), new Promise<Response>((r) => (soltar = r)));
    await abrir();
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.cliente);
    expect(container.textContent).toContain("Cargando las ventas pendientes…");
    await act(async () => soltar(new Response(JSON.stringify({ ok: true, ...PENDIENTES }), { status: 200 })));
    await flush();
    expect(llamadas.map((l) => `${l.metodo} ${l.url}`)).toEqual([`GET ${URL_PEND(ID.cliente)}`]);
    expect(fila(ID.usd1).textContent).toContain("Factura E 00001-00000001");
    expect([...fila(ID.usd2).querySelectorAll("td")].map((td) => td.textContent?.trim()).slice(1, 7)).toEqual(["Factura E 00001-00000002", "15/10/2026", "USD", "US$ 200,00", "US$ 50,00", "US$ 150,00"]);
    expect(fila(ID.ars3).textContent).toContain("$ 100.000,00");
    expect(container.textContent).toContain("Saldo pendiente de QA Cliente: $ 100.000,00 · US$ 250,00 (3 ventas).");
  });

  it("la búsqueda filtra los clientes", async () => {
    await abrir();
    await escribir(campo("Buscar cliente"), "otro");
    expect([...campo<HTMLSelectElement>("Cliente").options].map((o) => o.textContent)).toEqual(["Elegí el cliente", "Otro SA"]);
    await escribir(campo("Buscar cliente"), "zzz");
    expect([...campo<HTMLSelectElement>("Cliente").options].map((o) => o.textContent)).toEqual(["Ningún cliente coincide"]);
  });

  it("sin ventas con saldo: estado vacío", async () => {
    await abrirConCliente({ ...PENDIENTES, ventas: [], noDisponibles: [] });
    expect(container.textContent).toContain("Este cliente no tiene ventas con saldo pendiente para cobrar.");
  });

  it.each([
    [500, "Hay una fila de Aplicaciones mal formada: recAPLICACION0001."],
    [503, "No pudimos leer Aplicaciones. Probá de nuevo."],
    [404, "El cliente no existe."],
  ])("error %s: el mensaje del servidor tal cual", async (status, error) => {
    prever("GET", URL_PEND(ID.cliente), { status, body: { error } });
    await abrir();
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.cliente);
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(error);
    expect(container.querySelector("tr[data-venta]")).toBeNull();
  });

  it("No se pueden cobrar: bloque cerrado con motivo y la pista de «sin asiento»", async () => {
    await abrirConCliente();
    const det = container.querySelector("details")!;
    expect(det.open).toBe(false);
    expect(det.querySelector("summary")?.textContent).toBe("No se pueden cobrar (3)");
    const items = [...det.querySelectorAll("li")].map((li) => li.textContent);
    expect(items[0]).toContain("Factura A 00002-00000004 · 01/09/2026 · Sin asiento");
    expect(items[0]).toContain("Asignale una categoría en Ventas › editar para generar su asiento.");
    expect(items[1]).toContain("Nota de crédito");
    expect(items[1]).not.toContain("Asignale");
    expect(items[2]).toContain("Sin saldo pendiente");
  });

  it("con una cobranza incompleta: banner rojo arriba de todo y no se puede registrar", async () => {
    await abrirConCliente({ ...PENDIENTES, cobranzasIncompletas: [{ movimientoId: "recMOVROTO0000001", motivo: "sin Aplicaciones" }] });
    const banner = container.querySelector('[role="alert"]')!;
    expect(banner.textContent).toContain("Este cliente tiene una cobranza incompleta");
    expect(banner.textContent).toContain("recMOVROTO0000001: sin Aplicaciones");
    expect(banner.textContent).toContain("setup:tesoreria-contabilidad --verify");
    expect(check(ID.ars3).disabled).toBe(true);
    expect(submit().disabled).toBe(true);
    expect(container.textContent).toContain(`Para registrar falta: Este cliente tiene una cobranza incompleta`);
  });
});

// ── Ventas: moneda, importes, tope ──────────────────────────────────────────

describe("Cobranza · ventas marcadas", () => {
  it("marcar una venta en USD deshabilita las de pesos, y al revés", async () => {
    await abrirConCliente();
    await clic(check(ID.usd1));
    expect(check(ID.usd2).disabled).toBe(false);
    expect(check(ID.ars3).disabled).toBe(true);
    expect(check(ID.ars3).title).toBe("Una cobranza cancela comprobantes de una sola moneda");
    expect(document.getElementById(check(ID.ars3).getAttribute("aria-describedby")!)?.textContent).toContain("Una cobranza cancela comprobantes de una sola moneda");
    expect(fila(ID.ars3).textContent).toContain("Otra moneda");

    await clic(check(ID.usd1));
    await clic(check(ID.ars3));
    expect(check(ID.usd1).disabled).toBe(true);
    expect(check(ID.usd2).disabled).toBe(true);
  });

  it("el importe aplicado arranca en el saldo; vacío, 0, más que el saldo o mal escrito dan error en línea; «Saldo total» lo repone", async () => {
    await abrirConCliente();
    await clic(check(ID.usd2));
    const input = importeDe(ID.usd2)!;
    expect(input.value).toBe("150,00");
    expect(container.querySelector(`label[for="${input.id}"]`)?.textContent).toBe("Importe aplicado a Factura E 00001-00000002 (USD)");
    const error = () => (input.getAttribute("aria-describedby") ? document.getElementById(input.getAttribute("aria-describedby")!)?.textContent : null);

    for (const [valor, esperado] of [
      ["", "Ingresá el importe."],
      ["0", "Tiene que ser mayor a 0."],
      ["150,01", "Supera el saldo pendiente (US$ 150,00)."],
      ["abc", "No es un importe válido (ej.: 1.234,56)."],
      ["12.5", "No es un importe válido (ej.: 1.234,56). Para decimales usá coma (ej.: 12,5)."],
      ["1,234", "Hasta 2 decimales."],
    ]) {
      await escribir(input, valor);
      expect(error()).toBe(esperado);
      expect(input.getAttribute("aria-invalid")).toBe("true");
    }
    await clic(boton("Saldo total", fila(ID.usd2)));
    expect(input.value).toBe("150,00");
    expect(error()).toBeNull();
  });

  it("con 50 ventas marcadas no se puede marcar otra y se explica el tope", async () => {
    const ventas = Array.from({ length: 51 }, (_, i) => ({ id: `recVENTA${String(i).padStart(9, "0")}`, comprobante: `Factura A 00001-${String(i).padStart(8, "0")}`, fecha: "2026-11-01", moneda: "ARS" as const, tc: 1, total: 100, aplicado: 0, saldo: 100 }));
    await abrirConCliente({ ...PENDIENTES, ventas, noDisponibles: [] });
    for (const v of ventas.slice(0, 50)) await clic(check(v.id));
    expect(check(ventas[50].id).disabled).toBe(true);
    expect(container.textContent).toContain("Hasta 50 ventas por cobranza: registrá el resto en otra cobranza.");
    expect(check(ventas[0].id).disabled).toBe(false);
  });
});

// ── Cuenta, importe, TC y retenciones ──────────────────────────────────────

describe("Cobranza · cuenta, importe, TC y retenciones", () => {
  it("la cuenta lista solo Caja y Bancos imputables y activas, en pesos o dólares, como «código nombre · moneda»", async () => {
    await abrirConCliente();
    const p = CUENTAS_SISTEMA.cajaYBancosPrefijo;
    expect([...campo<HTMLSelectElement>("Cuenta de Caja y Bancos").options].map((o) => o.textContent)).toEqual(["Elegí la cuenta", `${p}01 Caja pesos · ARS`, `${p}04 Banco U$S · USD`]);
  });

  it("la moneda del dinero sale de la cuenta", async () => {
    await abrirConCliente();
    expect(hay("Importe cobrado (moneda de la cuenta)")).toBe(true);
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.bancoUsd);
    expect(hay("Importe cobrado (USD)")).toBe(true);
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    expect(hay("Importe cobrado (ARS)")).toBe(true);
  });

  it("el TC aparece solo con dólares y entonces es obligatorio", async () => {
    await abrirConCliente();
    await clic(check(ID.ars3));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    expect(hay("TC asignado")).toBe(false);
    expect(submit().disabled).toBe(false);

    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.bancoUsd);
    expect(hay("TC asignado")).toBe(true);
    expect(campo("TC asignado").required).toBe(true);
    await escribir(campo("Importe cobrado"), "100,00");
    expect(submit().disabled).toBe(true);
    expect(container.textContent).toContain("el TC");
    await escribir(campo("TC asignado"), "1.000,12345");
    expect(document.getElementById(campo("TC asignado").getAttribute("aria-describedby")!.split(" ")[1])?.textContent).toBe("El TC tiene que ser mayor a 0 y tener hasta 4 decimales.");

    // Pesos en una cuenta en pesos, pero una venta en USD: también pide TC.
    await clic(check(ID.ars3));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    expect(hay("TC asignado")).toBe(false);
    await clic(check(ID.usd1));
    expect(hay("TC asignado")).toBe(true);
  });

  it("retenciones: solo las cuatro sufridas, se agregan y se quitan, hasta 20, en pesos", async () => {
    await abrirConCliente();
    await clic(boton("Agregar retención"));
    expect([...campo<HTMLSelectElement>("Cuenta de la retención 1").options].map((o) => o.textContent)).toEqual([
      "Elegí la cuenta",
      `${RET_IIBB} Ret. IIBB sufridas`,
      `${RET_IVA} Ret. IVA sufridas`,
      `${RET_GAN} Ret. Ganancias sufridas`,
      `${RET_SUSS} Ret. SUSS sufridas`,
    ]);
    expect(hay("Importe de la retención 1 ($)")).toBe(true);
    await clic(boton("Agregar retención"));
    expect(hay("Cuenta de la retención 2")).toBe(true);
    await clic(container.querySelector('button[aria-label="Quitar la retención 1"]'));
    expect(hay("Cuenta de la retención 2")).toBe(false);
    for (let i = 1; i < 20; i++) await clic(boton("Agregar retención"));
    expect(container.querySelectorAll("[data-retencion]")).toHaveLength(20);
    expect(boton("Agregar retención")!.disabled).toBe(true);
    expect(container.textContent).toContain("Hasta 20 retenciones por cobranza.");
  });

  it("pesos con pesos: sugiere total aplicado − retenciones y nunca pisa lo que escribió el usuario", async () => {
    await cargarArs();
    expect(campo("Importe cobrado").value).toBe("59.000,00");
    expect(container.textContent).toContain("Sugerido: total aplicado menos retenciones.");
    await escribir(campo("Importe cobrado"), "58.000,00");
    await escribir(campo("Importe de la retención 1"), "500");
    expect(campo("Importe cobrado").value).toBe("58.000,00");
  });

  it("la explicación del TC habla del caso que tiene enfrente", async () => {
    await cargarUsdEnPesos();
    expect(container.textContent).toContain("Factura en dólares cobrada en pesos: se aplican los pesos cobrados ÷ TC. Se aplican US$ 40,00 a la factura: $ 48.000,00 ÷ 1.200.");
  });
});

// ── Vista previa ────────────────────────────────────────────────────────────

describe("Cobranza · vista previa del asiento", () => {
  const p = CUENTAS_SISTEMA.cajaYBancosPrefijo;
  const D = `${CUENTAS_SISTEMA.deudoresPorVentas} Deudores por ventas`;
  const cuadra = () => vista().querySelector("[data-cuadra]")?.textContent;

  it("factura USD cobrada en pesos con retención: ganancia", async () => {
    await cargarUsdEnPesos({ pesos: "46.000", retencion: "2.000" });
    expect(lineas()).toEqual([
      ["caja", `${p}01 Caja pesos`, "—", "ARS", "46.000,00", ""],
      ["retencion", `${RET_IIBB} Ret. IIBB sufridasRetención sufrida`, "—", "ARS", "2.000,00", ""],
      ["deudores", D, "QA ClienteFactura E 00001-00000001", "US$ 40,00 × 1.000", "", "40.000,00"],
      ["diferencia", `${CUENTAS_SISTEMA.diferenciaDeCambioGanancia} Diferencia de cambio (ganancia)Diferencia de cambio: ganancia`, "—", "ARS", "", "8.000,00"],
    ]);
    expect(cuadra()).toBe("Cuadra");
    expect(vista().textContent).toContain("Totales48.000,0048.000,00");
    expect(vista().textContent).toContain("Diferencia de cambio: ganancia de $ 8.000,00.");
  });

  it("factura USD cobrada en pesos a un TC menor: pérdida", async () => {
    await cargarUsdEnPesos({ pesos: "36.000", tc: "900" });
    expect(lineas().map((l) => [l[0], l[4], l[5]])).toEqual([
      ["caja", "36.000,00", ""],
      ["deudores", "", "40.000,00"],
      ["diferencia", "4.000,00", ""],
    ]);
    expect(lineas()[2][1]).toContain(`${CUENTAS_SISTEMA.diferenciaDeCambioPerdida} Diferencia de cambio (pérdida)Diferencia de cambio: pérdida`);
    expect(vista().textContent).toContain("Diferencia de cambio: pérdida de $ 4.000,00.");
    expect(cuadra()).toBe("Cuadra");
  });

  it("factura USD cobrada en dólares: la caja al TC del día, Deudores al TC de la factura", async () => {
    await abrirConCliente();
    await clic(check(ID.usd1));
    await escribir(importeDe(ID.usd1)!, "40");
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.bancoUsd);
    await escribir(campo("Importe cobrado"), "40");
    await escribir(campo("TC asignado"), "1.100");
    expect(lineas()).toEqual([
      ["caja", `${p}04 Banco U$S`, "—", "US$ 40,00 × 1.100", "44.000,00", ""],
      ["deudores", D, "QA ClienteFactura E 00001-00000001", "US$ 40,00 × 1.000", "", "40.000,00"],
      ["diferencia", `${CUENTAS_SISTEMA.diferenciaDeCambioGanancia} Diferencia de cambio (ganancia)Diferencia de cambio: ganancia`, "—", "ARS", "", "4.000,00"],
    ]);
    expect(container.textContent).toContain("Factura en dólares cobrada en dólares: se aplican los dólares cobrados.");
    expect(cuadra()).toBe("Cuadra");
  });

  it("factura en pesos cobrada en dólares: sin diferencia si cierra exacto; con redondeo, la diferencia y su explicación (D2)", async () => {
    await abrirConCliente();
    await clic(check(ID.ars3));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.bancoUsd);
    await escribir(campo("Importe cobrado"), "100");
    await escribir(campo("TC asignado"), "1.000");
    expect(lineas()).toEqual([
      ["caja", `${p}04 Banco U$S`, "—", "US$ 100,00 × 1.000", "100.000,00", ""],
      ["deudores", D, "QA ClienteFactura A 00002-00000003", "ARS", "", "100.000,00"],
    ]);
    expect(vista().textContent).not.toContain("Diferencia de cambio:");

    await escribir(campo("Importe cobrado"), "96,77");
    await escribir(campo("TC asignado"), "1.033,3333");
    expect(lineas().map((l) => [l[0], l[4], l[5]])).toEqual([
      ["caja", "99.995,66", ""],
      ["deudores", "", "100.000,00"],
      ["diferencia", "4,34", ""],
    ]);
    expect(container.textContent).toContain("US$ 96,77 × 1.033,3333 = $ 99.995,66 aplicados a la factura (marcaste $ 100.000,00).");
    expect(cuadra()).toBe("Cuadra");

    // Un centavo de dólar más ya no es redondeo: el mensaje del armador en lugar de la tabla.
    await escribir(campo("Importe cobrado"), "96,78");
    expect(vista().getAttribute("data-vista")).toBe("rechazada");
    expect(vista().querySelector('[role="alert"]')?.textContent).toBe("El dinero más las retenciones supera lo aplicado: sobran $ 6,00 (se admiten hasta $ 5,17 de redondeo).");
    expect(cuadra()).toBe("No cuadra");
    expect(submit().disabled).toBe(true);
  });

  it("pesos con pesos: caja, retención y Deudores; un importe que no cierra muestra el mensaje (D3)", async () => {
    await cargarArs();
    expect(lineas()).toEqual([
      ["caja", `${p}01 Caja pesos`, "—", "ARS", "59.000,00", ""],
      ["retencion", `${RET_IIBB} Ret. IIBB sufridasRetención sufrida`, "—", "ARS", "1.000,00", ""],
      ["deudores", D, "QA ClienteFactura A 00002-00000003", "ARS", "", "60.000,00"],
    ]);
    expect(cuadra()).toBe("Cuadra");
    expect(hay("TC asignado")).toBe(false);

    await escribir(campo("Importe cobrado"), "58.000");
    expect(vista().querySelector('[role="alert"]')?.textContent).toBe("El dinero más las retenciones no alcanza para lo aplicado: faltan $ 1.000,00.");
    expect(cuadra()).toBe("No cuadra");
    expect(submit().disabled).toBe(true);
  });

  it("más que el saldo: el mensaje del armador en la vista previa", async () => {
    await cargarArs();
    await escribir(importeDe(ID.ars3)!, "100.000,01");
    expect(vista().querySelector('[role="alert"]')?.textContent).toBe("El importe aplicado supera el saldo pendiente del comprobante.");
    expect(submit().disabled).toBe(true);
  });

  it("incompleta: lo explica y no muestra Cuadra / No cuadra", async () => {
    await abrirConCliente();
    expect(vista().getAttribute("data-vista")).toBe("incompleta");
    expect(vista().querySelector("[data-cuadra]")).toBeNull();
  });
});

// ── Envío ───────────────────────────────────────────────────────────────────

describe("Cobranza · envío", () => {
  it("manda exactamente el cuerpo esperado: textos es-AR, requestId, solo las ventas marcadas", async () => {
    await cargarArs();
    await escribir(campo<HTMLTextAreaElement>("Descripción"), "  Cobro de noviembre ");
    prever("POST", URL_POST, { status: 201, body: EXITO });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    await clic(submit());
    await flush();
    const [post] = posts();
    expect(post.url).toBe(URL_POST);
    const { requestId, ...resto } = post.body as Record<string, unknown>;
    expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(resto).toEqual({ ...CUERPO_ARS, descripcion: "Cobro de noviembre" });
  });

  it("con dólares manda el TC; varias ventas en el orden de su ID", async () => {
    await abrirConCliente();
    await clic(check(ID.usd2));
    await clic(check(ID.usd1));
    await escribir(importeDe(ID.usd1)!, "100");
    await escribir(importeDe(ID.usd2)!, "150");
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.bancoUsd);
    await escribir(campo("Importe cobrado"), "250");
    await escribir(campo("TC asignado"), "1200,5");
    prever("POST", URL_POST, { status: 400, body: { error: "Revisá los datos." } });
    await clic(submit());
    await flush();
    const { requestId: _r, ...resto } = posts()[0].body as Record<string, unknown>;
    void _r;
    expect(resto).toEqual({
      fecha: "2026-12-04",
      clienteId: ID.cliente,
      cuentaId: ID.bancoUsd,
      importe: "250,00",
      tcAsignado: "1.200,5",
      aplicaciones: [
        { ventaId: ID.usd1, importe: "100,00" },
        { ventaId: ID.usd2, importe: "150,00" },
      ],
    });
  });

  it("201: panel de éxito con el movimiento, «Ver asiento», saldos y estado; el formulario se limpia y se recarga lo demás", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 201, body: EXITO }, { status: 201, body: EXITO });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES, ventas: [{ ...PENDIENTES.ventas[2], aplicado: 6_000_000, saldo: 4_000_000 }] } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL, contables: [{ id: ID.mov, numero: 9, fecha: "2026-12-04", movimiento: "Cobranza", tipoContable: "Cobranza", cuenta: "Caja pesos", moneda: "ARS", importe: 5_900_000, tcAsignado: null, cliente: "QA Cliente", descripcion: "" }] } });
    await clic(submit());
    await flush();
    const panel = container.querySelector<HTMLElement>('[aria-label="Cobranza registrada"]')!;
    expect(document.activeElement).toBe(panel);
    expect(panel.textContent).toContain(`Movimiento ${ID.mov}`);
    expect(panel.querySelector("a")!.getAttribute("href")).toBe(`/contabilidad/diario/${ID.asiento}`);
    expect(panel.textContent).toContain("Factura A 00002-00000003: aplicado $ 60.000,00 · saldo $ 40.000,00 · Pendiente");
    expect(panel.textContent).not.toContain("Diferencia de cambio");
    // Limpio: el cliente sigue, sin ventas marcadas ni retenciones; los pendientes y la sección, recargados.
    expect(campo<HTMLSelectElement>("Cliente").value).toBe(ID.cliente);
    expect(check(ID.ars3).checked).toBe(false);
    expect(fila(ID.ars3).textContent).toContain("$ 40.000,00");
    expect(container.querySelectorAll("[data-retencion]")).toHaveLength(0);
    expect(container.querySelector('section[aria-label="Movimientos con asiento contable"]')?.textContent).toContain("QA Cliente");
    expect(llamadas.map((l) => `${l.metodo} ${l.url}`)).toEqual([`GET ${URL_PEND(ID.cliente)}`, `POST ${URL_POST}`, `GET ${URL_PEND(ID.cliente)}`, `GET ${URL_LISTA}`]);

    // La siguiente cobranza lleva un requestId nuevo.
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    await clic(check(ID.ars3));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    await clic(submit());
    await flush();
    expect(posts()).toHaveLength(2);
    expect((posts()[1].body as { requestId: string }).requestId).not.toBe((posts()[0].body as { requestId: string }).requestId);
  });

  it("201 con diferencia de cambio: la muestra con su lado", async () => {
    await cargarUsdEnPesos();
    prever("POST", URL_POST, { status: 201, body: { ...EXITO, moneda: "USD", ventas: [{ ventaId: ID.usd1, aplicado: 4_000, saldo: 6_000, estado: "Pendiente" }], diferencia: { importe: 800_000, lado: "ganancia" } } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    await clic(submit());
    await flush();
    const panel = container.querySelector('[aria-label="Cobranza registrada"]')!;
    expect(panel.textContent).toContain("Factura E 00001-00000001: aplicado US$ 40,00 · saldo US$ 60,00 · Pendiente");
    expect(panel.textContent).toContain("Diferencia de cambio: ganancia de $ 8.000,00.");
  });

  it("doble clic: un solo POST", async () => {
    await cargarArs();
    let soltar!: (r: Response) => void;
    prever("POST", URL_POST, new Promise<Response>((r) => (soltar = r)));
    const b = submit();
    await act(async () => {
      b.click();
      b.click();
    });
    expect(submit().textContent).toBe("Registrando…");
    expect(submit().disabled).toBe(true);
    await act(async () => soltar(new Response(JSON.stringify({ error: "No se pudo guardar la cobranza. No se guardó nada; probá de nuevo." }), { status: 503 })));
    await flush();
    expect(posts()).toHaveLength(1);
  });

  it.each([400, 422])("%s: el mensaje junto al formulario, los datos quedan y se reenvía con el MISMO requestId", async (status) => {
    await cargarArs();
    prever("POST", URL_POST, { status, body: { error: "La cuenta 1.1.1.01 no está activa o no es imputable." } }, { status: 201, body: EXITO });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    await clic(submit());
    await flush();
    const panel = resultado()!;
    expect(panel.getAttribute("data-resultado")).toBe("validacion");
    expect(panel.textContent).toContain("La cuenta 1.1.1.01 no está activa o no es imputable.");
    expect(document.activeElement).toBe(panel);
    expect(check(ID.ars3).checked).toBe(true);
    expect(campo("Importe cobrado").value).toBe("59.000,00");
    expect(submit().disabled).toBe(false);
    await clic(submit());
    await flush();
    expect(posts()).toHaveLength(2);
    expect(posts()[1].body).toEqual(posts()[0].body);
  });

  it.each([
    [401, "Tu sesión expiró. Iniciá sesión de nuevo y volvé a Tesorería."],
    [403, "No tenés permiso para registrar cobranzas."],
  ])("%s: mensaje propio y ningún reintento automático", async (status, texto) => {
    await cargarArs();
    prever("POST", URL_POST, { status, body: { error: status === 401 ? "Tenés que iniciar sesión." : "Forbidden" } });
    await clic(submit());
    await flush(8);
    expect(resultado()!.textContent).toContain(texto);
    expect(resultado()!.textContent).not.toContain("Forbidden");
    expect(posts()).toHaveLength(1);
  });

  it("409 sin saldo: el mensaje del servidor y «Actualizar saldos» recarga y conserva lo que sigue valiendo", async () => {
    await abrirConCliente();
    await clic(check(ID.usd1));
    await clic(check(ID.usd2));
    await escribir(importeDe(ID.usd1)!, "30");
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.bancoUsd);
    await escribir(campo("Importe cobrado"), "180");
    await escribir(campo("TC asignado"), "1.100");
    const msg = "El importe aplicado a Factura E 00001-00000002 supera su saldo pendiente.";
    prever("POST", URL_POST, { status: 409, body: { error: msg } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(resultado()!.textContent).toContain(msg);
    expect(boton("Actualizar saldos")).not.toBeNull();

    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES, ventas: [PENDIENTES.ventas[0], { ...PENDIENTES.ventas[1], aplicado: 15_000, saldo: 5_000 }, PENDIENTES.ventas[2]] } });
    await clic(boton("Actualizar saldos"));
    await flush();
    expect(importeDe(ID.usd1)!.value).toBe("30");
    expect(importeDe(ID.usd2)!.value).toBe("50,00");
    expect(container.textContent).toContain("Saldos actualizados. Se ajustó al saldo actual: Factura E 00001-00000002.");
    expect(resultado()).toBeNull();
  });

  it("409 de cobranza incompleta: recarga y muestra el banner", async () => {
    await cargarArs();
    prever("POST", URL_POST, {
      status: 409,
      body: { error: "Este cliente tiene una cobranza incompleta: movimiento recMOVROTO0000001 (sin Aplicaciones). No se guardó nada." },
    });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES, cobranzasIncompletas: [{ movimientoId: "recMOVROTO0000001", motivo: "sin Aplicaciones" }] } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    await clic(submit());
    await flush();
    expect(resultado()!.textContent).toContain("movimiento recMOVROTO0000001 (sin Aplicaciones)");
    expect(container.textContent).toContain("Este cliente tiene una cobranza incompleta");
    expect(submit().disabled).toBe(true);
  });

  it("409 de requestId en curso: el aviso de esperar y verificar", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 409, body: { error: "Esta cobranza ya se está registrando. Esperá unos segundos y revisá Tesorería antes de volver a cargarla." } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(resultado()!.textContent).toContain("Ya se está registrando esta cobranza; esperá y verificá en Movimientos con asiento contable.");
    expect(boton("Actualizar saldos")).toBeNull();
  });

  it("409 de requestId con otros datos: el mensaje y «Empezar de nuevo» (requestId nuevo)", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 409, body: { error: "Este pedido ya se usó para otra cobranza. Recargá la pantalla y cargala de nuevo." } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(resultado()!.textContent).toContain("Este pedido ya se usó para otra cobranza.");
    await clic(boton("Empezar de nuevo", resultado()!));
    expect(resultado()).toBeNull();
    expect(campo<HTMLSelectElement>("Cliente").value).toBe("");
  });

  it("503: «No se escribió nada», Reintentar manda el MISMO requestId", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 503, body: { error: "No pudimos verificar los datos de la cobranza. No se guardó nada; probá de nuevo." } }, { status: 201, body: EXITO });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    await clic(submit());
    await flush();
    expect(resultado()!.textContent).toContain("No se escribió nada. Podés reintentar.");
    expect(resultado()!.textContent).toContain("No pudimos verificar los datos de la cobranza.");
    await clic(boton("Reintentar"));
    await flush();
    expect(posts()).toHaveLength(2);
    expect((posts()[1].body as { requestId: string }).requestId).toBe((posts()[0].body as { requestId: string }).requestId);
    expect(container.querySelector('[aria-label="Cobranza registrada"]')).not.toBeNull();
  });

  it("500: el mensaje del servidor TAL CUAL, la instrucción, sin reintento y el formulario bloqueado hasta cerrarlo", async () => {
    await cargarArs();
    const msg = "La cobranza quedó incompleta (movimiento recMOV0000000ROTO: sin confirmar). No vuelvas a cargarla: avisá a un administrador para que corra npm run setup:tesoreria-contabilidad -- --verify.";
    prever("POST", URL_POST, { status: 500, body: { error: msg } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    const panel = resultado()!;
    expect(panel.getAttribute("data-resultado")).toBe("incierta");
    expect(panel.querySelector("p.whitespace-pre-wrap")?.textContent).toBe(msg);
    expect(panel.textContent).toContain("No vuelvas a cargar esta cobranza. Pasale este mensaje al administrador del sistema y verificá con setup:tesoreria-contabilidad --verify.");
    expect(boton("Reintentar")).toBeNull();
    expect(submit().disabled).toBe(true);
    expect(container.querySelector<HTMLFieldSetElement>("form fieldset")!.disabled).toBe(true);
    expect(boton("Empezar de nuevo")!.disabled).toBe(true);
    expect(posts()).toHaveLength(1);
    // Se recarga la sección de movimientos (puede haber quedado algo) y cerrar es la única salida.
    expect(llamadas.some((l) => l.url === URL_LISTA)).toBe(true);
    await clic(boton("Cerrar formulario", panel));
    expect(hay("Cliente")).toBe(false);
    expect(boton("Nueva operación")).not.toBeNull();
  });

  it("500 sin JSON (p. ej. un corte): texto propio en castellano, nunca el HTML", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 504, texto: "<html>Gateway Timeout</html>" });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(resultado()!.textContent).toContain("El servidor respondió con un error sin detalle.");
    expect(resultado()!.textContent).not.toContain("Gateway");
    expect(submit().disabled).toBe(true);
  });

  it("error de red sin respuesta: igual que un 500 (no se reintenta)", async () => {
    await cargarArs();
    prever("POST", URL_POST, "red");
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(resultado()!.getAttribute("data-resultado")).toBe("incierta");
    expect(resultado()!.textContent).toContain("No hubo respuesta del servidor: no sabemos si la cobranza se registró.");
    expect(resultado()!.textContent).toContain("No vuelvas a cargar esta cobranza.");
    expect(submit().disabled).toBe(true);
    expect(posts()).toHaveLength(1);
  });

  it("«Empezar de nuevo» limpia el formulario y cambia el requestId", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 400, body: { error: "Revisá." } }, { status: 400, body: { error: "Revisá." } });
    await clic(submit());
    await flush();
    await clic(boton("Empezar de nuevo", container.querySelector("form")!));
    expect(campo<HTMLSelectElement>("Cliente").value).toBe("");
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.cliente);
    await flush();
    await clic(check(ID.ars3));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    await clic(submit());
    await flush();
    expect((posts()[1].body as { requestId: string }).requestId).not.toBe((posts()[0].body as { requestId: string }).requestId);
  });

  it("accesibilidad: los campos tienen label y el error del campo va por aria-describedby", async () => {
    await abrirConCliente();
    await escribir(campo("Importe cobrado"), "abc");
    const input = campo("Importe cobrado");
    const ids = input.getAttribute("aria-describedby")!.split(" ");
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toContain("No es un importe válido (ej.: 1.234,56).");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    for (const l of ["Fecha", "Buscar cliente", "Cliente", "Cuenta de Caja y Bancos", "Importe cobrado", "Descripción"]) expect(campo(l)).toBeTruthy();
  });
});

// ── CC-F6-06c2-FIX1 ─────────────────────────────────────────────────────────

const PENDIENTES_B: PendientesDeCobranza = {
  ...PENDIENTES,
  cliente: { id: ID.otroCliente, nombre: "Otro SA" },
  ventas: [{ id: "recVENTAOTRO00001", comprobante: "Factura A 00003-00000001", fecha: "2026-11-05", moneda: "ARS", tc: 1, total: 500_000, aplicado: 0, saldo: 500_000 }],
  noDisponibles: [],
};
/** Una respuesta que el test suelta cuando quiere. */
function diferida() {
  let soltar!: (r: Response) => void;
  const promesa = new Promise<Response>((r) => (soltar = r));
  return { promesa, soltar: (status: number, body: unknown) => act(async () => soltar(new Response(JSON.stringify(body), { status }))) };
}
const banner = () => container.querySelector<HTMLElement>("[data-incierta]");
const guardadas = () => JSON.parse(sessionStorage.getItem("kairos:cobranza-incierta:v1") ?? "[]") as { clienteId: string; mensaje: string }[];
const MSG_500 = "La cobranza quedó incompleta (movimiento recMOV0000000ROTO: sin confirmar).";
/** Carga la cobranza en pesos y la manda: 500 (incierta). Las recargas que dispara quedan previstas. */
async function cobranzaIncierta(lista: Respuesta = { status: 200, body: { ok: true, ...INICIAL } }) {
  await cargarArs();
  prever("POST", URL_POST, { status: 500, body: { error: MSG_500 } });
  prever("GET", URL_LISTA, lista);
  prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
  await clic(submit());
  await flush();
}
async function reabrirCon(clienteId: string, p: PendientesDeCobranza = PENDIENTES) {
  await clic(boton("Nueva operación"));
  await elegir(campo<HTMLSelectElement>("Tipo"), "cobranza");
  prever("GET", URL_PEND(clienteId), { status: 200, body: { ok: true, ...p } });
  await elegir(campo<HTMLSelectElement>("Cliente"), clienteId);
  await flush();
}

describe("FIX1 · resultado incierto: sobrevive a cerrar y abrir el formulario", () => {
  it("500 → cerrar → abrir → mismo cliente: banner, submit deshabilitado, «Ya revisé» recién después de las recargas; luego requestId nuevo y nada de lo anterior", async () => {
    const lista = diferida();
    await cobranzaIncierta(lista.promesa);
    // En el mismo formulario: registro guardado para el cliente que envió, banner y «Ya revisé» deshabilitado.
    expect(guardadas()).toEqual([expect.objectContaining({ clienteId: ID.cliente, mensaje: MSG_500 })]);
    expect(banner()!.getAttribute("role")).toBe("alert");
    expect(boton("Ya revisé, continuar")!.disabled).toBe(true);
    const primero = (posts()[0].body as { requestId: string }).requestId;

    await clic(boton("Cerrar formulario", resultado()!));
    await reabrirCon(ID.cliente);
    const b = banner()!;
    expect(b.textContent).toMatch(/La última cobranza de este cliente quedó con resultado incierto \(\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}\)\. Antes de registrar otra, revisá en «Movimientos con asiento contable» si se registró\./);
    expect(b.textContent).toContain(MSG_500);
    expect([...campo<HTMLSelectElement>("Cliente").options].find((o) => o.value === ID.cliente)?.textContent).toBe("QA Cliente — resultado incierto");
    expect([...campo<HTMLSelectElement>("Cliente").options].find((o) => o.value === ID.otroCliente)?.textContent).toBe("Otro SA");
    // Se puede armar todo (la vista previa se ve), pero no enviar.
    await clic(check(ID.ars3));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    expect(vista().getAttribute("data-vista")).toBe("ok");
    expect(submit().disabled).toBe(true);
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(posts()).toHaveLength(1);
    // La lista de movimientos todavía no volvió: no se puede confirmar.
    expect(boton("Ya revisé, continuar")!.disabled).toBe(true);
    await lista.soltar(200, { ok: true, ...INICIAL });
    await flush();
    expect(boton("Ya revisé, continuar")!.disabled).toBe(false);

    await clic(boton("Ya revisé, continuar"));
    expect(banner()).toBeNull();
    expect(guardadas()).toEqual([]);
    expect(check(ID.ars3).checked).toBe(false);
    expect(campo<HTMLSelectElement>("Cuenta de Caja y Bancos").value).toBe("");
    await clic(check(ID.ars3));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    prever("POST", URL_POST, { status: 400, body: { error: "Revisá." } });
    await clic(submit());
    await flush();
    expect(posts()).toHaveLength(2);
    expect((posts()[1].body as { requestId: string }).requestId).not.toBe(primero);
    expect(posts()[1].body).not.toHaveProperty("retenciones");
  });

  it("después de un resultado incierto nunca sale otro POST: Enter, clic, cambiar un campo, cambiar de cliente y volver", async () => {
    await cobranzaIncierta();
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await clic(submit());
    await escribir(campo("Importe cobrado"), "1");
    await clic(submit());
    prever("GET", URL_PEND(ID.otroCliente), { status: 200, body: { ok: true, ...PENDIENTES_B } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.otroCliente);
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.cliente);
    await flush();
    await clic(submit());
    expect(posts()).toHaveLength(1);
    expect(submit().disabled).toBe(true);
  });

  it("el registro es por cliente: no bloquea a otro, y cambiar de cliente y volver lo conserva", async () => {
    await cobranzaIncierta();
    await clic(boton("Cerrar formulario", resultado()!));
    await reabrirCon(ID.otroCliente, PENDIENTES_B);
    expect(banner()).toBeNull();
    await clic(check("recVENTAOTRO00001"));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    expect(submit().disabled).toBe(false);
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.cliente);
    await flush();
    expect(banner()).not.toBeNull();
    prever("GET", URL_PEND(ID.otroCliente), { status: 200, body: { ok: true, ...PENDIENTES_B } });
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.otroCliente);
    await flush();
    expect(banner()).toBeNull();
    expect(guardadas().map((g) => g.clienteId)).toEqual([ID.cliente]);
  });

  it("sessionStorage: con el registro guardado y la pantalla recién montada, el bloqueo sigue", async () => {
    sessionStorage.setItem("kairos:cobranza-incierta:v1", JSON.stringify([{ clienteId: ID.cliente, clienteNombre: "QA Cliente", creadaEn: "2026-12-04T13:00:00.000Z", mensaje: "Texto guardado." }]));
    await abrirConCliente();
    expect(banner()!.textContent).toContain("Texto guardado.");
    expect(banner()!.textContent).toContain("(04/12/2026 10:00)");
    await clic(check(ID.ars3));
    await elegir(campo<HTMLSelectElement>("Cuenta de Caja y Bancos"), ID.cajaArs);
    expect(submit().disabled).toBe(true);
    // La página se leyó después del registro y los pendientes ya se recargaron: se puede confirmar.
    expect(boton("Ya revisé, continuar")!.disabled).toBe(false);
  });

  it("sessionStorage con JSON roto o datos inválidos: se ignora, sin error", async () => {
    sessionStorage.setItem("kairos:cobranza-incierta:v1", "{no es json");
    await abrirConCliente();
    expect(banner()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    sessionStorage.setItem("kairos:cobranza-incierta:v1", JSON.stringify([{ clienteId: ID.cliente }, "x", null]));
    await abrirConCliente();
    expect(banner()).toBeNull();
  });

  it("si el almacenamiento falla, el bloqueo en memoria sigue funcionando", async () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("bloqueado");
    });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("cuota");
    });
    try {
      await cobranzaIncierta();
      await clic(boton("Cerrar formulario", resultado()!));
      await reabrirCon(ID.cliente);
      expect(banner()!.textContent).toContain(MSG_500);
      expect(submit().disabled).toBe(true);
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});

describe("FIX1 · 409 y estados: fail closed", () => {
  it("un 409 con un texto nuevo: incierto, sin «Actualizar saldos», sin reenvío, con registro y recargas", async () => {
    await cargarArs();
    const nuevo = "Algo que el formulario no conoce todavía.";
    prever("POST", URL_POST, { status: 409, body: { error: nuevo } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(resultado()!.getAttribute("data-resultado")).toBe("incierta");
    expect(resultado()!.textContent).toContain(nuevo);
    expect(resultado()!.textContent).toContain("No vuelvas a cargar esta cobranza.");
    expect(boton("Actualizar saldos")).toBeNull();
    expect(boton("Reintentar")).toBeNull();
    expect(submit().disabled).toBe(true);
    expect(guardadas()).toEqual([expect.objectContaining({ clienteId: ID.cliente, mensaje: nuevo })]);
    await clic(submit());
    expect(posts()).toHaveLength(1);
  });

  it("409 conocido escrito distinto (sin tildes, mayúsculas, espacios, sin punto): se reconoce", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 409, body: { error: "  EL IMPORTE APLICADO A Factura A 00002-00000003   SUPERA SU SALDO PENDIENTE" } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(resultado()!.getAttribute("data-resultado")).toBe("conflicto");
    expect(boton("Actualizar saldos")).not.toBeNull();
    expect(guardadas()).toEqual([]);
  });

  it("201 con un cuerpo inválido: incierto, sin panel de éxito, sin limpiar ni requestId nuevo", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 201, body: { ...EXITO, ventas: [{}] } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(container.querySelector('[aria-label="Cobranza registrada"]')).toBeNull();
    expect(resultado()!.getAttribute("data-resultado")).toBe("incierta");
    expect(resultado()!.textContent).toContain("El servidor respondió que registró la cobranza, pero la respuesta no se puede leer.");
    expect(check(ID.ars3).checked).toBe(true);
    expect(guardadas()).toHaveLength(1);
    expect(submit().disabled).toBe(true);
  });

  it("429: «Reintentar» con el MISMO requestId", async () => {
    await cargarArs();
    prever("POST", URL_POST, { status: 429, body: { error: "Demasiados pedidos. No se guardó nada." } }, { status: 400, body: { error: "Revisá." } });
    await clic(submit());
    await flush();
    expect(resultado()!.getAttribute("data-resultado")).toBe("reintentable");
    await clic(boton("Reintentar"));
    await flush();
    expect(posts()[1].body).toEqual(posts()[0].body);
  });

  it.each([200, 202, 302, 408, 413, 415, 502, 504])("%s: incierto, con registro y sin reenvío", async (status) => {
    await cargarArs();
    prever("POST", URL_POST, { status, body: { error: "Detalle del servidor." } });
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await clic(submit());
    await flush();
    expect(resultado()!.getAttribute("data-resultado")).toBe("incierta");
    expect(submit().disabled).toBe(true);
    expect(guardadas()).toHaveLength(1);
  });
});

describe("FIX1 · carreras", () => {
  it("cambio rápido de cliente A→B: la respuesta tardía de A se descarta", async () => {
    const a = diferida();
    prever("GET", URL_PEND(ID.cliente), a.promesa);
    prever("GET", URL_PEND(ID.otroCliente), { status: 200, body: { ok: true, ...PENDIENTES_B } });
    await abrir();
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.cliente);
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.otroCliente);
    await flush();
    expect(fila("recVENTAOTRO00001")).not.toBeNull();
    await a.soltar(200, { ok: true, ...PENDIENTES });
    await flush();
    expect(fila("recVENTAOTRO00001")).not.toBeNull();
    expect(container.querySelector(`tr[data-venta="${ID.ars3}"]`)).toBeNull();
    expect(campo<HTMLSelectElement>("Cliente").value).toBe(ID.otroCliente);
  });

  it("cambio de cliente con un POST en curso: no cambia, y el resultado incierto queda para el cliente que ENVIÓ", async () => {
    await cargarArs();
    const post = diferida();
    prever("POST", URL_POST, post.promesa);
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await act(async () => submit().click());
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.otroCliente);
    await post.soltar(500, { error: MSG_500 });
    await flush();
    expect(guardadas().map((g) => g.clienteId)).toEqual([ID.cliente]);
    expect(campo<HTMLSelectElement>("Cliente").value).toBe(ID.cliente);
  });

  it("cambio de cliente con un POST en curso que termina bien: el éxito es del cliente que envió", async () => {
    await cargarArs();
    const post = diferida();
    prever("POST", URL_POST, post.promesa);
    prever("GET", URL_LISTA, { status: 200, body: { ok: true, ...INICIAL } });
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await act(async () => submit().click());
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.otroCliente);
    await post.soltar(201, EXITO);
    await flush();
    expect(container.querySelector('[aria-label="Cobranza registrada"]')!.textContent).toContain("QA Cliente");
    expect(campo<HTMLSelectElement>("Cliente").value).toBe(ID.cliente);
    expect(guardadas()).toEqual([]);
  });
});

describe("FIX1 · retenciones", () => {
  it("solo las cuatro sufridas que estén activas, imputables y en pesos", async () => {
    const plan = PLAN.map((c) => (c.id === ID.retIva ? { ...c, estado: "Inactiva" as const } : c.id === ID.retGan ? { ...c, imputable: false } : c.id === ID.retSuss ? { ...c, moneda: "USD" as const } : c));
    prever("GET", URL_PEND(ID.cliente), { status: 200, body: { ok: true, ...PENDIENTES } });
    await abrir(plan);
    await elegir(campo<HTMLSelectElement>("Cliente"), ID.cliente);
    await flush();
    await clic(boton("Agregar retención"));
    expect([...campo<HTMLSelectElement>("Cuenta de la retención 1").options].map((o) => o.textContent)).toEqual(["Elegí la cuenta", `${RET_IIBB} Ret. IIBB sufridas`]);
  });
});
