"use client";

import { CheckCircle2, Download, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { getApi, query } from "@/components/horas/api";
import { PeriodFilter } from "@/components/horas/period-filter";
import { FormField, InlineMessage, Select } from "@/components/ui";
import { buttonClasses } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { CLASE_POR_DEFECTO, CLASES_FILTRO, type ClaseFiltro } from "@/lib/contabilidad/diario";
import {
  BALANCE_MESSAGES,
  ETIQUETAS_SECCION,
  textoDiferencia,
  VISTA_POR_DEFECTO,
  VISTAS_BALANCE,
  type ControlCuadre,
  type FilaReporte,
  type Seccion,
  type TablaReporte as Tabla,
  type VistaBalance,
} from "@/lib/contabilidad/saldos";
import { isoToDisplayDate } from "@/lib/format";
import type { DateRange } from "@/lib/horas/dates";

import { TablaReporte } from "./tabla-reporte";

/** Lo que devuelve GET /api/admin/contabilidad/balance (y la página en el primer render). */
export interface BalanceInicial {
  range: DateRange;
  clase: ClaseFiltro;
  vista: VistaBalance;
  secciones: Seccion[];
  inicioEjercicio: string;
  ejercicioActual: DateRange;
  sumasYSaldos: Tabla;
  situacion: Tabla;
  resultados: Tabla;
  controles: ControlCuadre[];
  avisos: string[];
}

const queryDe = (range: DateRange, clase: ClaseFiltro, vista?: VistaBalance) =>
  query({ desde: range.desde, hasta: range.hasta, clase: clase === CLASE_POR_DEFECTO ? "" : clase, vista: vista && vista !== VISTA_POR_DEFECTO ? vista : "" });

/**
 * Contabilidad › Balance: tres vistas en pestañas (Sumas y saldos, Situación patrimonial, Estado de
 * resultados) con los mismos filtros (período dentro de un ejercicio y Clase), los controles de cuadre
 * siempre a la vista y un Excel por vista.
 */
export function BalanceManager({ today, ejercicioActual, initial }: { today: string; ejercicioActual: DateRange; initial: BalanceInicial }) {
  const [range, setRange] = useState<DateRange>(initial.range);
  const [clase, setClase] = useState<ClaseFiltro>(initial.clase);
  const [vista, setVista] = useState<VistaBalance>(initial.vista);
  const [data, setData] = useState<BalanceInicial>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef(true);

  const reload = useCallback(async () => {
    setLoading(true);
    const res = await getApi(`/api/admin/contabilidad/balance${queryDe(range, clase)}`);
    setLoading(false);
    if (!res.ok) return setError(res.error ?? "No pudimos cargar el Balance.");
    setError(null);
    setData(res.data as unknown as BalanceInicial);
  }, [range, clase]);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void reload();
  }, [reload]);

  const tabla = vista === "situacion" ? data.situacion : vista === "resultados" ? data.resultados : data.sumasYSaldos;
  const excel = `/api/admin/contabilidad/balance/excel${queryDe(data.range, data.clase, vista)}`;
  const hrefCuenta = (f: FilaReporte) =>
    f.cuentaId ? `/contabilidad/mayores${query({ cuenta: f.cuentaId, desde: data.range.desde, hasta: data.range.hasta, clase: data.clase === CLASE_POR_DEFECTO ? "" : data.clase })}` : null;
  const esEjercicio = range.desde === ejercicioActual.desde && range.hasta === ejercicioActual.hasta;
  const fallan = data.controles.filter((c) => !c.ok);

  return (
    <div className="mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight text-strong">Balance</h1>
          <p className="text-sm text-muted">
            {vista === "situacion" ? `Al ${isoToDisplayDate(data.range.hasta)}` : `Del ${isoToDisplayDate(data.range.desde)} al ${isoToDisplayDate(data.range.hasta)}`} · Ejercicio iniciado el {isoToDisplayDate(data.inicioEjercicio)}
          </p>
        </div>
        <a href={excel} className={buttonClasses("primary", "md", "gap-2")} download aria-disabled={loading || undefined}>
          <Download aria-hidden="true" className="size-4" />
          Descargar Excel
        </a>
      </div>

      <section aria-label="Filtros" className="flex flex-col gap-4 rounded-lg border border-line bg-card p-4">
        <div className="flex flex-col gap-2">
          <PeriodFilter value={range} onChange={setRange} today={today} shortcuts={["mesActual", "mesAnterior", "trimestreActual"]} disabled={loading} />
          <div>
            <button
              type="button"
              aria-pressed={esEjercicio}
              disabled={loading}
              onClick={() => setRange(ejercicioActual)}
              className={cn(buttonClasses(esEjercicio ? "secondary" : "ghost", "sm"), esEjercicio && "text-accent-text")}
            >
              Ejercicio actual
            </button>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:w-64">
          <FormField label="Clase">
            <Select value={clase} onChange={(e) => setClase(e.target.value as ClaseFiltro)} options={CLASES_FILTRO} disabled={loading} />
          </FormField>
        </div>
        <p className="text-xs text-muted">
          {data.clase === "normal" ? "Libros formales: el rubro 6 (No documentado) queda afuera. Con «Todas» se suma como una sección aparte, con su propio resultado." : "El rubro 6 (No documentado) va siempre en su propia sección, nunca sumado a los libros formales."}
        </p>
      </section>

      {error && <InlineMessage tone="danger">{error}</InlineMessage>}

      <section aria-label="Controles de cuadre" className="flex flex-col gap-2">
        {fallan.map((c) => (
          <InlineMessage key={`${c.clave}-${c.seccion}`} tone="danger">
            {data.secciones.length > 1 ? `${ETIQUETAS_SECCION[c.seccion]} · ` : ""}
            {textoDiferencia(c)}
          </InlineMessage>
        ))}
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
          {data.controles.map((c) => (
            <li key={`${c.clave}-${c.seccion}`} className="flex items-center gap-1">
              {c.ok ? <CheckCircle2 aria-hidden="true" className="size-3.5 text-success" /> : <TriangleAlert aria-hidden="true" className="size-3.5 text-danger" />}
              <span>
                {data.secciones.length > 1 ? `${ETIQUETAS_SECCION[c.seccion]}: ` : ""}
                {c.label} · {c.ok ? "cierra" : "no cierra"}
              </span>
            </li>
          ))}
        </ul>
      </section>

      {data.avisos.map((a) => (
        <InlineMessage key={a} tone="info">
          {a}
        </InlineMessage>
      ))}

      <div className="flex flex-col gap-4">
        <div role="tablist" aria-label="Vistas del Balance" className="flex flex-wrap gap-1 border-b border-line">
          {VISTAS_BALANCE.map((v) => (
            <button
              key={v.value}
              type="button"
              role="tab"
              id={`tab-${v.value}`}
              aria-selected={vista === v.value}
              aria-controls="panel-balance"
              onClick={() => setVista(v.value)}
              className={cn(
                "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors",
                vista === v.value ? "border-accent text-strong" : "border-transparent text-muted hover:text-strong",
              )}
            >
              {v.label}
            </button>
          ))}
        </div>
        <div role="tabpanel" id="panel-balance" aria-labelledby={`tab-${vista}`} aria-busy={loading} className="flex flex-col gap-3">
          {vista === "situacion" && <p className="text-xs text-muted">{BALANCE_MESSAGES.situacionAFecha}</p>}
          {tabla.filas.length === 0 ? (
            <div className="rounded-lg border border-line bg-card px-4 py-10 text-center text-sm text-muted">No hay movimientos para los filtros elegidos.</div>
          ) : (
            <TablaReporte key={vista} columnas={tabla.columnas} filas={tabla.filas} colapsable={vista !== "resultados"} hrefCuenta={hrefCuenta} caption={VISTAS_BALANCE.find((v) => v.value === vista)?.titulo} />
          )}
        </div>
      </div>
    </div>
  );
}
