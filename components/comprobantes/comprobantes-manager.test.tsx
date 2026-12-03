// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FilaListado } from "@/lib/ventas-compras/listado";
import type { ListadoInicial } from "./comprobantes-manager";

vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }));
const { ComprobantesManager } = await import("./comprobantes-manager");
const { ToastProvider } = await import("@/components/ui");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fila = (over: Partial<FilaListado>): FilaListado => ({
  id: "recCOMPROBANTE001",
  clave: "11|2|7|30711111118",
  datos: { fecha: "2026-10-15", tipo: "11 - Factura C", puntoVenta: 2, numeroDesde: 7, denominacionReceptor: "QA Cliente", nroDocReceptor: "30711111118", moneda: "$", impTotal: 1210 },
  importes: { total: 121000, iva: 21000, neto: 100000, impacto: 0, cuentaSocio: 0 },
  contraparte: { id: "recCLIENTE0000001", nombre: "QA Cliente" },
  mesDevengado: "2026-10-01",
  proyecto: null,
  unidadNegocio: null,
  categoria: null,
  socio: null,
  observaciones: "",
  guardado: { mesDevengado: "", proyecto: "", unidadNegocio: "", categoria: "", socio: "", observaciones: "" },
  control: "OK",
  ...over,
});

const INITIAL: ListadoInicial = {
  range: { desde: "2026-01-01", hasta: "2026-12-31" },
  filas: [fila({}), fila({ id: "recCOMPROBANTE002", clave: "11|2|8|30722222221", contraparte: null, control: "Cliente sin identificar" })],
  cantidad: 2,
  pagina: 1,
  paginas: 1,
  totales: { total: 242000, iva: 42000, neto: 200000, impacto: 0, cuentaSocio: 0 },
  opciones: {
    contrapartes: [],
    contexto: { proyectos: [], unidades: [], categorias: [], socios: [], categoriaVentasPorDefecto: { nombre: "Ingresos por servicios", id: null } },
  },
};

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  window.scrollTo = () => {};
  act(() =>
    root.render(
      <ToastProvider>
        <ComprobantesManager kind="ventas" today="2026-11-13" initial={INITIAL} />
      </ToastProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

describe("ComprobantesManager", () => {
  it("encabezado: «Subir Excel de ARCA» y «Sincronizar con ARCA» (CC-F5-03)", () => {
    const links = [...container.querySelectorAll("header a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([
      ["Subir Excel de ARCA", "/ventas/importar"],
      ["Sincronizar con ARCA", "/ventas/importar?origen=arca"],
    ]);
    expect(container.textContent).not.toContain("Importar desde ARCA");
  });

  it("totales del conjunto filtrado; filas con observaciones atenuadas (no en rojo)", () => {
    expect(container.textContent).toContain("2.420,00");
    expect(container.textContent).toContain("2.000,00");
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows[0].getAttribute("data-control")).toBe("ok");
    expect(rows[1].getAttribute("data-control")).toBe("observado");
    expect(rows[1].className).toContain("text-muted");
    expect(rows[1].innerHTML).not.toContain("text-danger");
  });

  it("borrar: el diálogo muestra Clave ARCA, Fecha, Denominación y Total $; Cancelar no borra; confirmar → DELETE", async () => {
    await act(async () => (container.querySelector('button[aria-label="Borrar 11|2|7|30711111118"]') as HTMLButtonElement).click());
    const dialog = document.querySelector('[role="alertdialog"]')!;
    for (const text of ["11|2|7|30711111118", "15/10/2026", "QA Cliente", "1.210,00"]) expect(dialog.textContent).toContain(text);
    await act(async () => ([...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cancelar") as HTMLButtonElement).click());
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => (container.querySelector('button[aria-label="Borrar 11|2|7|30711111118"]') as HTMLButtonElement).click());
    fetchMock.mockReturnValueOnce(json(200, { ok: true, id: "recCOMPROBANTE001" }));
    fetchMock.mockReturnValueOnce(json(200, { ok: true, ...INITIAL, filas: [INITIAL.filas[1]], cantidad: 1 }));
    await act(async () => ([...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === "Sí, borrar") as HTMLButtonElement).click());
    await act(async () => {});
    expect(fetchMock.mock.calls[0][0]).toBe("/api/admin/comprobantes/ventas/recCOMPROBANTE001");
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("DELETE");
  });
});

describe("CC-F6-04c · Ventas: cuenta contable en la edición y columnas de la lista", () => {
  const cuenta = (id: string, codigo: string, nombre: string, extra: Partial<{ requiereUN: boolean; requiereProyecto: boolean; estado: "Activa" | "Inactiva" }> = {}) => ({
    regularizadora: false,
    id,
    codigo,
    nombre,
    imputable: true,
    estado: "Activa" as const,
    moneda: "ARS" as const,
    requiereUN: false,
    requiereProyecto: false,
    ...extra,
  });
  const plan = [
    cuenta("recC11201", "1.1.2.01", "Deudores por ventas"),
    cuenta("recC21301", "2.1.3.01", "IVA Débito Fiscal"),
    cuenta("recC41101", "4.1.1.01", "Honorarios por consultoría", { requiereUN: true, requiereProyecto: true }),
    cuenta("recC42103", "4.2.1.03", "Otros ingresos"),
    cuenta("recC42101", "4.2.1.01", "Intereses ganados"),
    cuenta("recC61101", "6.1.1.01", "Caja B"),
  ];
  const contable = (over: Partial<NonNullable<FilaListado["contable"]>> = {}): NonNullable<FilaListado["contable"]> => ({
    cuenta: "recC42103",
    cuentaOt: null,
    asiento: "recASIENTO0000001",
    signo: 1,
    importes: { total: 121000, iva: 21000, otros: 0, neto: 100000 },
    clientePorCuit: { id: "recCLIENTE0000001", nombre: "QA Cliente" },
    ...over,
  });
  const CONTABLE: ListadoInicial = {
    ...INITIAL,
    filas: [
      fila({ contable: contable() }),
      fila({ id: "recCOMPROBANTE002", clave: "11|2|8|30722222221", categoria: { id: "recCATEGORIA00001", nombre: "Ingresos por servicios" }, contable: contable({ cuenta: null, asiento: null }) }),
      fila({ id: "recCOMPROBANTE003", clave: "11|2|9|30733333331", contable: contable({ asiento: null }) }),
    ],
    opciones: { ...INITIAL.opciones, contexto: { ...INITIAL.opciones.contexto, contable: { plan, cuentaPorDefecto: "recC42103", avisoPorDefecto: null } } },
  };
  /** La pantalla guarda el `initial` en su estado: para otro listado se vuelve a montar. */
  const montar = (initial: ListadoInicial) => {
    act(() => root.unmount());
    root = createRoot(container);
    act(() =>
      root.render(
        <ToastProvider>
          <ComprobantesManager kind="ventas" today="2026-11-13" initial={initial} />
        </ToastProvider>,
      ),
    );
  };
  beforeEach(() => montar(CONTABLE));
  const campo = (label: string) => {
    const l = [...container.querySelectorAll("label")].find((x) => x.textContent?.trim().startsWith(label))!;
    return container.querySelector<HTMLSelectElement>(`#${CSS.escape(l.htmlFor)}`)!;
  };
  const elegir = (s: HTMLSelectElement, v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(s, v);
      s.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const editar = (clave: string) => act(async () => (container.querySelector(`button[aria-label="Editar ${clave}"]`) as HTMLButtonElement).click());

  it("lista: Categoría = «código nombre» de la cuenta, o la vieja con «legado»; «Ver asiento» al Diario, o «Falta asiento»", () => {
    const filas = [...container.querySelectorAll("tbody tr")];
    expect(filas[0].textContent).toContain("4.2.1.03 Otros ingresos");
    const ver = filas[0].querySelector("a[href^='/contabilidad/diario/']");
    expect([ver?.textContent, ver?.getAttribute("href")]).toEqual(["Ver asiento", "/contabilidad/diario/recASIENTO0000001"]);
    expect(filas[1].textContent).toContain("Ingresos por servicios");
    expect(filas[1].textContent).toContain("legado");
    expect(filas[1].querySelector("a[href^='/contabilidad/diario/']")).toBeNull();
    expect(filas[2].textContent).toContain("Falta asiento");
    expect([...container.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(expect.arrayContaining(["Categoría", "Asiento"]));
  });

  it("edición: selector «código nombre» solo con cuentas válidas, precargado con la guardada; legado de solo lectura; el Control del asiento cambia con la cuenta", async () => {
    await editar("11|2|7|30711111118");
    const s = campo("Categoría (cuenta)");
    expect(s.value).toBe("recC42103");
    const opciones = [...s.options].map((o) => o.textContent);
    expect(opciones).toEqual(expect.arrayContaining(["4.2.1.03 Otros ingresos", "4.2.1.01 Intereses ganados", "4.1.1.01 Honorarios por consultoría"]));
    expect(opciones.join("|")).not.toMatch(/6\.1\.1\.01|1\.1\.2\.01|2\.1\.3\.01/);
    expect(container.textContent).toContain("Categoría (legado)");
    expect(container.textContent).toContain("Control del asiento");
    expect(container.textContent).not.toContain("Cuenta Otros Tributos");
    await elegir(s, "recC41101");
    expect(container.textContent).toContain("La cuenta requiere");
    fetchMock.mockReturnValueOnce(json(200, { ok: true, id: "recCOMPROBANTE001" })).mockImplementation(() => json(200, { ok: true, ...CONTABLE }));
    await elegir(s, "recC42101");
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Guardar")!.click());
    await act(async () => {});
    const patch = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toMatchObject({ cuenta: "recC42101" });
    expect(JSON.parse(String((patch[1] as RequestInit).body))).not.toHaveProperty("categoria");
  });

  it("CC-F6-04d: una Venta de Factura A sin cuenta ni asiento se ve «Sin cuenta · Factura A» y «Falta asiento» (no como vieja); al editar, el aviso de Factura A", async () => {
    montar({ ...CONTABLE, filas: [fila({ contable: contable({ cuenta: null, asiento: null, facturaA: true }) })] });
    const [r] = [...container.querySelectorAll("tbody tr")];
    expect(r.textContent).toContain("Sin cuenta");
    expect(r.textContent).toContain("Factura A");
    expect(r.textContent).toContain("Falta asiento");
    expect(r.textContent).not.toContain("legado");
    await editar("11|2|7|30711111118");
    expect(container.textContent).toContain("Factura A sin asiento: elegí la cuenta y al guardar se registra su asiento.");
  });

  it("con Otros Tributos: aparece el selector de su cuenta", async () => {
    montar({ ...CONTABLE, filas: [fila({ contable: contable({ importes: { total: 131000, iva: 21000, otros: 10000, neto: 100000 } }) })] });
    await editar("11|2|7|30711111118");
    expect(container.textContent).toContain("Cuenta Otros Tributos");
  });
});

// ── Compras (CC-F6-05c) ──────────────────────────────────────────────────────

describe("Compras · lista y edición con cuentas (CC-F6-05c)", () => {
  const cuentaC = (id: string, codigo: string, nombre: string, extra: Record<string, unknown> = {}) => ({ id, codigo, nombre, imputable: true, estado: "Activa" as const, moneda: "ARS" as const, requiereUN: false, requiereProyecto: false, regularizadora: false, ...extra });
  const plan = [
    cuentaC("recC52104", "5.2.1.04", "Alquileres"),
    cuentaC("recC51101", "5.1.1.01", "Honorarios de consultores", { requiereUN: true, requiereProyecto: true }),
    cuentaC("recC11301", "1.1.3.01", "IVA Crédito Fiscal"),
    cuentaC("recC11381", "1.1.3.81", "Otros tributos a imputar"),
    cuentaC("recC21101", "2.1.1.01", "Proveedores", { moneda: "Ambas" }),
    cuentaC("recC11101", "1.1.1.01", "Caja $"),
    cuentaC("recC42103", "4.2.1.03", "Otros ingresos"),
  ];
  const PROV = "recPROVEEDOR00001";
  const contableCompra = (over: Record<string, unknown> = {}) => ({ cuenta: "recC52104", cuentaOt: null, formaDePago: "recC21101", asignacion: "SK", asiento: "recASIENTO0000009", signo: 1, importes: { total: 121000, iva: 21000, otros: 0, neto: 100000 }, ...over });
  const compra = (over: Partial<FilaListado>): FilaListado =>
    fila({
      datos: { fecha: "2026-10-15", tipo: "11 - Factura C", puntoVenta: 2, numeroDesde: 7, denominacionEmisor: "QA Proveedor", nroDocEmisor: "30733333331", moneda: "$", impTotal: 1210, totalIva: 210 },
      contraparte: { id: PROV, nombre: "QA Proveedor" },
      asignacion: "SK",
      contableCompra: contableCompra(),
      ...over,
    });
  const inicial: ListadoInicial = {
    ...INITIAL,
    filas: [
      compra({}),
      compra({ id: "recCOMPROBANTE002", clave: "11|2|8|30733333331", asignacion: null, categoria: { id: "recCATEGORIA00001", nombre: "Gastos varios" }, contableCompra: contableCompra({ cuenta: null, formaDePago: null, asignacion: null, asiento: null }) }),
      compra({ id: "recCOMPROBANTE003", clave: "11|2|9|30733333331", contableCompra: contableCompra({ asiento: null }) }),
    ],
    opciones: {
      contrapartes: [{ id: PROV, nombre: "QA Proveedor" }, { id: "recPROVEEDOR00002", nombre: "QA Otro" }],
      contexto: { ...INITIAL.opciones.contexto, contableCompras: { plan, cuentaPorDefecto: null, avisoPorDefecto: null, formaDePagoPorDefecto: "recC21101", sociosAsignacion: { SK: "recSOCIOSK0000001", LR: null } } },
    },
  };
  const montar = (initial: ListadoInicial) => {
    act(() => root.unmount());
    root = createRoot(container);
    act(() =>
      root.render(
        <ToastProvider>
          <ComprobantesManager kind="compras" today="2026-11-13" initial={initial} />
        </ToastProvider>,
      ),
    );
  };
  beforeEach(() => montar(inicial));
  const campo = (label: string) => {
    const l = [...container.querySelectorAll("form label")].find((x) => x.textContent?.trim().startsWith(label)) as HTMLLabelElement | undefined;
    return l ? container.querySelector<HTMLSelectElement>(`#${CSS.escape(l.htmlFor)}`) : null;
  };
  const elegir = (s: HTMLSelectElement, v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(s, v);
      s.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const editar = (clave: string) => act(async () => (container.querySelector(`button[aria-label="Editar ${clave}"]`) as HTMLButtonElement).click());
  const guardar = async () => {
    fetchMock.mockReturnValueOnce(json(200, { ok: true })).mockImplementation(() => json(200, { ok: true, ...inicial }));
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Guardar")!.click());
    await act(async () => {});
    const patch = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "PATCH")!;
    return JSON.parse(String((patch[1] as RequestInit).body)) as Record<string, unknown>;
  };

  it("columnas: Categoría «código nombre» (la vieja, «legado»), Forma de pago, Asignación y «Ver asiento» / «Falta asiento»", () => {
    expect([...container.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(expect.arrayContaining(["Categoría", "Forma de pago", "Asignación", "Asiento"]));
    // CC-F6-06b: la columna ya está (sus casos, en el describe de saldos).
    expect([...container.querySelectorAll("thead th")].map((th) => th.textContent)).toContain("Saldo pendiente");
    const filas = [...container.querySelectorAll("tbody tr")];
    expect(filas[0].textContent).toContain("5.2.1.04 Alquileres");
    expect(filas[0].textContent).toContain("2.1.1.01 Proveedores");
    expect(filas[0].textContent).toContain("SK");
    const ver = filas[0].querySelector("a[href^='/contabilidad/diario/']");
    expect([ver?.textContent, ver?.getAttribute("href")]).toEqual(["Ver asiento", "/contabilidad/diario/recASIENTO0000009"]);
    expect(filas[1].textContent).toContain("Gastos varios");
    expect(filas[1].textContent).toContain("legado");
    expect(filas[1].querySelector("a[href^='/contabilidad/diario/']")).toBeNull();
    expect(filas[2].textContent).toContain("Falta asiento");
  });

  it("filtro por Asignación (Corporativo / SK / LR / Sin asignación): viaja en la consulta", async () => {
    const filtro = [...container.querySelectorAll('section[aria-label="Filtros"] label')].find((l) => l.textContent?.trim() === "Asignación") as HTMLLabelElement;
    const s = container.querySelector<HTMLSelectElement>(`#${CSS.escape(filtro.htmlFor)}`)!;
    expect([...s.options].map((o) => o.textContent)).toEqual(["Todas", "Corporativo", "SK", "LR", "Sin asignación"]);
    fetchMock.mockImplementation(() => json(200, { ok: true, ...inicial }));
    await elegir(s, "LR");
    await act(async () => {});
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain("asignacion=LR");
  });

  it("edición: selectores «código nombre» precargados; la Categoría vieja de solo lectura; sin «Imputar a socio»; el Control cambia con lo elegido", async () => {
    await editar("11|2|7|30711111118");
    const cat = campo("Categoría (cuenta)")!;
    expect(cat.value).toBe("recC52104");
    expect([...cat.options].map((o) => o.textContent).join("|")).not.toMatch(/4\.2\.1\.03|2\.1\.1\.01/);
    expect(campo("Forma de pago")!.value).toBe("recC21101");
    expect([...campo("Forma de pago")!.options].map((o) => o.textContent)).toEqual(expect.arrayContaining(["2.1.1.01 Proveedores", "1.1.1.01 Caja $"]));
    expect(campo("Proveedor")!.value).toBe(PROV);
    expect(campo("Asignación")!.value).toBe("SK");
    expect(campo("Imputar a socio")).toBeNull();
    expect(campo("Cuenta Otros Tributos")).toBeNull();
    expect(container.textContent).toContain("Categoría (legado)");
    expect(container.textContent).toContain("OK: el asiento se puede registrar.");
    await elegir(campo("Proveedor")!, "");
    expect(container.textContent).toContain("Proveedor sin identificar");
    await elegir(campo("Proveedor")!, PROV);
    await elegir(cat, "recC51101");
    expect(container.textContent).toContain("La cuenta requiere Proyecto");
  });

  it("guardar manda de lo contable solo lo que cambió (nunca socio ni Categoría vieja)", async () => {
    await editar("11|2|7|30711111118");
    await elegir(campo("Forma de pago")!, "recC11101");
    const body = await guardar();
    expect(body).toMatchObject({ formaDePago: "recC11101" });
    for (const k of ["cuenta", "cuentaOt", "proveedor", "asignacion", "socio", "categoria"]) expect(body).not.toHaveProperty(k);
  });

  it("Compra vieja: guardar sin tocar lo contable no manda ninguna de esas claves; con Otros Tributos aparece su selector", async () => {
    await editar("11|2|8|30733333331");
    expect(campo("Categoría (cuenta)")!.value).toBe("");
    expect(campo("Asignación")!.value).toBe("");
    expect(container.textContent).not.toContain("Control del asiento");
    const body = await guardar();
    for (const k of ["cuenta", "cuentaOt", "formaDePago", "proveedor", "asignacion"]) expect(body).not.toHaveProperty(k);
    montar({ ...inicial, filas: [compra({ contableCompra: contableCompra({ importes: { total: 131000, iva: 21000, otros: 10000, neto: 100000 } }) })] });
    await editar("11|2|7|30711111118");
    expect(campo("Cuenta Otros Tributos")).not.toBeNull();
    expect(container.textContent).toContain("Falta cuenta de Otros Tributos");
  });

  it("el error del servidor se muestra en el formulario", async () => {
    await editar("11|2|7|30711111118");
    fetchMock.mockReturnValueOnce(json(400, { error: "No se puede registrar el asiento de esta compra: Falta forma de pago." }));
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Guardar")!.click());
    await act(async () => {});
    expect(container.textContent).toContain("No se puede registrar el asiento de esta compra: Falta forma de pago.");
  });
});

describe("CC-F6-06b · Saldo pendiente en las listas", () => {
  const saldo = (over: Record<string, unknown> = {}) => ({ moneda: "ARS" as const, saldo: 121000, estado: "Pendiente" as const, nota: null, cantidadAplicaciones: 0, total: 121000, contado: false, ...over });
  const CON: ListadoInicial = {
    ...INITIAL,
    filas: [
      fila({ saldo: saldo({ cantidadAplicaciones: 2, saldo: 99950 }) }),
      fila({ id: "recCOMPROBANTE002", clave: "11|2|8|30722222221", saldo: saldo({ moneda: "USD", saldo: 0, estado: "Cancelada", nota: "Sin asiento" }) }),
      fila({ id: "recCOMPROBANTE003", clave: "13|2|9|30733333331", saldo: saldo({ saldo: null, estado: null, nota: "Nota de crédito" }) }),
    ],
    cantidad: 3,
  };
  const montar = (initial: ListadoInicial, kind: "ventas" | "compras" = "ventas") => {
    act(() => root.unmount());
    root = createRoot(container);
    act(() =>
      root.render(
        <ToastProvider>
          <ComprobantesManager kind={kind} today="2026-11-13" initial={initial} />
        </ToastProvider>,
      ),
    );
  };
  const celdas = () => {
    const i = [...container.querySelectorAll("thead th")].findIndex((th) => th.textContent === "Saldo pendiente");
    return [...container.querySelectorAll("tbody tr")].map((tr) => tr.querySelectorAll("td")[i].textContent);
  };

  it.each(["ventas", "compras"] as const)("%s: columna en la moneda del comprobante, con estado; sin saldo, un guion y el motivo", (kind) => {
    montar(CON, kind);
    expect(celdas()).toEqual(["$ 999,50Pendiente", "USD 0,00Cancelada · Sin asiento", "—Nota de crédito"]);
  });

  it("filtro Estado (Todas / Pendiente / Cancelada): viaja en la consulta", async () => {
    montar(CON);
    const label = [...container.querySelectorAll('section[aria-label="Filtros"] label')].find((l) => l.textContent?.trim() === "Estado") as HTMLLabelElement;
    const s = container.querySelector<HTMLSelectElement>(`#${CSS.escape(label.htmlFor)}`)!;
    expect([...s.options].map((o) => o.textContent)).toEqual(["Todas", "Pendiente", "Cancelada"]);
    fetchMock.mockImplementation(() => json(200, { ok: true, ...CON }));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(s, "pendiente");
      s.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {});
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain("estado=pendiente");
  });

  it("al editar un comprobante con aplicaciones se avisa qué no se puede cambiar; sin aplicaciones, nada", async () => {
    montar(CON);
    const editar = (clave: string) => act(async () => (container.querySelector(`button[aria-label="Editar ${clave}"]`) as HTMLButtonElement).click());
    await editar("11|2|7|30711111118");
    expect(container.textContent).toContain("Con cobranzas aplicadas no se puede borrar ni cambiar el Cliente");
    await editar("11|2|8|30722222221");
    expect(container.textContent).not.toContain("Tiene aplicaciones");
  });

  it("si no hay saldos, se muestra el motivo", () => {
    montar({ ...INITIAL, avisoSaldos: "No pudimos leer las aplicaciones: el saldo pendiente no está disponible. Probá de nuevo." });
    expect(container.textContent).toContain("el saldo pendiente no está disponible");
    expect(celdas()).toEqual(["—", "—"]);
  });
});
