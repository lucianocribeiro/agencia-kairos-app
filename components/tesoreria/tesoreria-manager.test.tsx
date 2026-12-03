// @vitest-environment jsdom
/** CC-F6-06c1 (C5): los movimientos con asiento salen aparte en Tesorería, de solo lectura. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { ToastProvider } from "@/components/ui";

import { TesoreriaManager, type TesoreriaInicial } from "./tesoreria-manager";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const inicial = (contables: TesoreriaInicial["contables"]): TesoreriaInicial => ({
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
  contexto: { cuentas: [{ id: "recCUENTA00000001", nombre: "Banco", moneda: "ARS", saldoInicial: 0 }], tipos: [], categorias: [], socios: [], clientes: [], proveedores: [] },
  contables,
});
function pintar(contables: TesoreriaInicial["contables"]) {
  const donde = document.body.appendChild(document.createElement("div"));
  root = createRoot(donde);
  act(() =>
    root!.render(
      <ToastProvider>
        <TesoreriaManager today="2026-12-03" initial={inicial(contables)} />
      </ToastProvider>,
    ),
  );
}
const seccion = () => document.querySelector('section[aria-label="Movimientos con asiento contable"]');

describe("Tesorería · movimientos con asiento contable", () => {
  it("se listan aparte, sin botones de editar ni borrar", () => {
    pintar([{ id: "recMOV00000000001", numero: 7, fecha: "2026-10-20", movimiento: "Cobranza", tipoContable: "Cobranza", cuenta: "1.1.1.04 · Banco U$S", moneda: "USD", importe: 123_456, tcAsignado: 1200.5, cliente: "QA Cliente", descripcion: "Pago de octubre" }]);
    for (const texto of ["1.1.1.04 · Banco U$S", "US$ 1.234,56", "1.200,5", "QA Cliente", "Pago de octubre"]) expect(seccion()!.textContent).toContain(texto);
    expect(seccion()!.querySelectorAll("button")).toHaveLength(0);
  });

  it("sin movimientos contables la pantalla queda como siempre", () => {
    pintar([]);
    expect(seccion()).toBeNull();
  });
});
