"use client";

import { ChevronDown, ChevronRight, Eye } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui";
import { cn } from "@/lib/cn";
import { mostrarCelda } from "@/lib/contabilidad/diario";
import type { ColumnaReporte, FilaReporte } from "@/lib/contabilidad/saldos";

/**
 * Tabla de un reporte contable (CC-F6-03b): Balance (las tres vistas) y Mayores. Muestra exactamente
 * las filas y columnas del modelo (el mismo del Excel). Tabla desde md, tarjetas en mobile.
 *
 * - Importes negativos: con signo menos y en rojo.
 * - `colapsable`: los títulos se expanden y colapsan (todo expandido al cargar).
 * - `hrefCuenta`: la cuenta de la fila abre su Mayor.
 * - `onVerAsiento`: columna «Ver asiento» en las filas con asiento (abre el panel).
 */
export function TablaReporte({
  columnas,
  filas,
  colapsable = false,
  hrefCuenta,
  onVerAsiento,
  caption,
}: {
  columnas: readonly ColumnaReporte[];
  filas: readonly FilaReporte[];
  colapsable?: boolean;
  hrefCuenta?: (f: FilaReporte) => string | null;
  onVerAsiento?: (asientoId: string) => void;
  caption?: string;
}) {
  const [colapsados, setColapsados] = useState<ReadonlySet<string>>(new Set());
  const padreDe = useMemo(() => new Map(filas.filter((f) => f.codigo).map((f) => [f.codigo!, f.padre])), [filas]);
  const oculta = (f: FilaReporte) => {
    if (!colapsable) return false;
    for (let p = f.padre; p; p = padreDe.get(p) ?? null) if (colapsados.has(p)) return true;
    return false;
  };
  const toggle = (codigo: string) =>
    setColapsados((s) => {
      const n = new Set(s);
      if (n.has(codigo)) n.delete(codigo);
      else n.add(codigo);
      return n;
    });
  const visibles = filas.filter((f) => !oculta(f));
  const conAsiento = Boolean(onVerAsiento);

  const primeraCelda = (f: FilaReporte, compacta = false) => {
    const texto = mostrarCelda("text", f.celdas[0]);
    const href = f.cuentaId && f.tipo !== "total" ? hrefCuenta?.(f) : null;
    return (
      <span className="flex items-start gap-1" style={compacta ? undefined : { paddingLeft: `${f.profundidad * 1}rem` }}>
        {colapsable && f.tieneHijos && f.codigo ? (
          <button
            type="button"
            onClick={() => toggle(f.codigo!)}
            aria-expanded={!colapsados.has(f.codigo)}
            aria-label={`${colapsados.has(f.codigo) ? "Expandir" : "Colapsar"} ${texto}`}
            className="mt-0.5 shrink-0 rounded text-muted hover:text-strong"
          >
            {colapsados.has(f.codigo) ? <ChevronRight aria-hidden="true" className="size-4" /> : <ChevronDown aria-hidden="true" className="size-4" />}
          </button>
        ) : colapsable ? (
          <span aria-hidden="true" className="inline-block w-4 shrink-0" />
        ) : null}
        {href ? (
          <Link href={href} className="text-accent-text underline-offset-2 hover:underline">
            {texto}
          </Link>
        ) : (
          <span>{texto}</span>
        )}
      </span>
    );
  };

  const valor = (c: ColumnaReporte, v: FilaReporte["celdas"][number]) => {
    const texto = mostrarCelda(c.tipo, v);
    return typeof v === "number" && v < 0 && c.tipo === "money" ? <span className="text-danger">{texto}</span> : texto;
  };

  /** Ancho de cada columna de texto (celda y encabezado iguales): la cuenta y el concepto, anchos; fecha, número y moneda, sin cortar. */
  const anchoTexto = (key: string) =>
    key === "cuenta" ? "min-w-64" : key === "concepto" ? "min-w-56" : key === "fecha" || key === "numero" || key === "moneda" || key === "origen" ? "whitespace-nowrap" : "min-w-32";

  const claseFila = (f: FilaReporte) =>
    cn(
      f.tipo === "seccion" && "bg-surface text-xs font-semibold uppercase tracking-wide text-muted",
      f.tipo === "titulo" && "font-medium text-strong",
      f.tipo === "subtotal" && "font-semibold text-strong",
      f.tipo === "total" && "bg-surface font-semibold text-strong",
      f.tipo === "calculada" && "italic",
    );

  return (
    <>
      <div className="relative hidden w-full max-w-full overflow-x-auto rounded-lg border border-line md:block">
        <table className="w-full border-collapse text-left text-sm">
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead className="bg-surface text-xs uppercase tracking-wide text-muted">
            <tr>
              {columnas.map((c) => (
                // Encabezados de texto: pueden ocupar dos renglones (no se cortan a la derecha).
                <th key={c.key} scope="col" className={cn("px-3 py-2 align-bottom font-medium", c.tipo !== "text" ? "whitespace-nowrap text-right" : anchoTexto(c.key))}>
                  {c.label}
                </th>
              ))}
              {conAsiento && (
                <th scope="col" className="px-3 py-2 align-bottom font-medium">
                  <span className="sr-only">Acciones</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-line bg-card">
            {visibles.map((f, r) => (
              <tr key={`${f.codigo ?? ""}-${r}`} className={claseFila(f)}>
                {columnas.map((c, i) => (
                  <td key={c.key} className={cn("px-3 py-2", c.tipo !== "text" ? "whitespace-nowrap text-right tabular-nums" : anchoTexto(c.key))}>
                    {i === 0 ? primeraCelda(f) : valor(c, f.celdas[i])}
                  </td>
                ))}
                {conAsiento && (
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    {f.asientoId && (
                      <Button variant="ghost" size="sm" onClick={() => onVerAsiento!(f.asientoId!)} aria-label={`Ver asiento ${mostrarCelda("text", f.celdas[columnas.findIndex((c) => c.key === "numero")] ?? "")}`.trim()}>
                        <Eye aria-hidden="true" className="size-4" />
                        Ver asiento
                      </Button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="flex flex-col gap-2 md:hidden">
        {visibles.map((f, r) => (
          <li key={`${f.codigo ?? ""}-${r}`} className={cn("flex flex-col gap-1 rounded-md border border-line px-3 py-2 text-sm", f.tipo === "total" || f.tipo === "seccion" ? "bg-surface" : "bg-card", claseFila(f))} style={{ marginLeft: `${Math.min(f.profundidad, 4) * 0.5}rem` }}>
            {primeraCelda(f, true)}
            {columnas.slice(1).map((c, j) => {
              const v = f.celdas[j + 1];
              if (v === null || v === "") return null;
              return (
                <span key={c.key} className="flex justify-between gap-3 text-xs">
                  <span className="text-muted">{c.label}</span>
                  <span className={cn("text-right", c.tipo !== "text" && "tabular-nums")}>{valor(c, v)}</span>
                </span>
              );
            })}
            {f.asientoId && onVerAsiento && (
              <Button variant="secondary" size="sm" onClick={() => onVerAsiento(f.asientoId!)} className="self-start">
                <Eye aria-hidden="true" className="size-4" />
                Ver asiento
              </Button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}
