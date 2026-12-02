import Link from "next/link";
import type { ReactNode } from "react";

import { InlineMessage } from "@/components/ui";
import { cn } from "@/lib/cn";
import { COLUMNAS_DIARIO, DIARIO_MESSAGES, filasDiario, mostrarCelda, type AsientoVista, type FilaDiario } from "@/lib/contabilidad/diario";
import { isoToDisplayDate } from "@/lib/format";

/**
 * Detalle de un asiento y sus líneas (CC-F6-03a). Sin estado: lo usan la lista del Diario, el panel
 * «Ver asiento» y la página /contabilidad/diario/[id]. Las líneas salen de `filasDiario`, el mismo
 * modelo del Excel.
 */

/** Columnas de línea (desde «Cuenta»): las de asiento van en la cabecera. */
const PRIMERA_DE_LINEA = COLUMNAS_DIARIO.findIndex((c) => c.key === "cuenta");
const COLS_LINEA = COLUMNAS_DIARIO.slice(PRIMERA_DE_LINEA).map((c, i) => ({ ...c, i: i + PRIMERA_DE_LINEA }));
const idx = (key: (typeof COLUMNAS_DIARIO)[number]["key"]) => COLUMNAS_DIARIO.findIndex((c) => c.key === key);
const celda = (f: FilaDiario, key: (typeof COLUMNAS_DIARIO)[number]["key"]) => mostrarCelda(COLUMNAS_DIARIO[idx(key)].tipo, f.celdas[idx(key)]);
const esDebe = (f: FilaDiario) => (f.celdas[idx("debe")] ?? 0) !== 0;
/** Ancho mínimo de las columnas de texto (celda y encabezado iguales). */
const anchoTexto = (key: string) => (key === "cuenta" ? "min-w-48" : key === "tercero" || key === "proyecto" ? "min-w-32" : "whitespace-nowrap");

/** Las líneas del asiento (y su total): tabla desde md, tarjetas en mobile. */
export function LineasAsiento({ asiento }: { asiento: AsientoVista }) {
  const filas = filasDiario([asiento]);
  return (
    <>
      <div className="hidden w-full overflow-x-auto rounded-lg border border-line md:block">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="bg-surface text-xs uppercase tracking-wide text-muted">
            <tr>
              {COLS_LINEA.map((c) => (
                // Los encabezados de texto pueden ocupar dos renglones: «Cliente o proveedor» ya no se corta a la derecha (CC-F6-03b).
                <th key={c.key} scope="col" className={cn("px-3 py-2 align-bottom font-medium", c.tipo !== "text" ? "whitespace-nowrap text-right" : anchoTexto(c.key))}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line bg-card">
            {filas.map((f, r) => (
              <tr key={r} className={cn(f.tipo === "total" && "bg-surface font-semibold text-strong")}>
                {COLS_LINEA.map((c) => (
                  <td key={c.key} className={cn("px-3 py-2", c.tipo !== "text" ? "whitespace-nowrap text-right tabular-nums" : anchoTexto(c.key))}>
                    {f.tipo === "total" && c.key === "cuenta" ? "Total" : mostrarCelda(c.tipo, f.celdas[c.i])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="flex flex-col gap-2 md:hidden">
        {filas.map((f, r) =>
          f.tipo === "total" ? (
            <li key={r} className="flex items-center justify-between gap-3 rounded-md border border-line bg-surface px-3 py-2 text-sm font-semibold text-strong">
              <span>Total</span>
              <span className="flex flex-col items-end tabular-nums">
                <span>Debe {celda(f, "debe")}</span>
                <span>Haber {celda(f, "haber")}</span>
              </span>
            </li>
          ) : (
            <li key={r} className="flex flex-col gap-1 rounded-md border border-line bg-card px-3 py-2 text-sm">
              <span className="font-medium text-strong">{celda(f, "cuenta")}</span>
              <span className="flex justify-between gap-3 tabular-nums">
                <span className="text-muted">{esDebe(f) ? "Debe" : "Haber"}</span>
                <span className="text-text">{esDebe(f) ? celda(f, "debe") : celda(f, "haber")}</span>
              </span>
              <span className="text-xs text-muted">
                {[
                  `${celda(f, "moneda")} ${celda(f, "importeOriginal")}`.trim(),
                  celda(f, "tc") && `TC ${celda(f, "tc")}`,
                  celda(f, "un") && `UN ${celda(f, "un")}`,
                  celda(f, "proyecto") && `Proyecto ${celda(f, "proyecto")}`,
                  celda(f, "tercero"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </li>
          ),
        )}
      </ul>
    </>
  );
}

/** Cabecera completa del asiento (detalle): número, fecha, concepto, origen, clase y estado. */
export function AsientoDetalle({ asiento }: { asiento: AsientoVista }) {
  const datos: { label: string; valor: ReactNode }[] = [
    { label: "Número", valor: asiento.numero ?? "Sin número" },
    { label: "Fecha", valor: isoToDisplayDate(asiento.fecha) || "Sin fecha" },
    {
      label: "Origen",
      valor: asiento.origenRuta ? (
        <Link href={asiento.origenRuta} className="text-accent-text underline">
          {asiento.origen}
        </Link>
      ) : (
        asiento.origen || "Sin origen"
      ),
    },
    { label: "Clase", valor: asiento.clase || "Sin clase" },
    { label: "Estado", valor: asiento.estado || "Sin estado" },
  ];
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <span className="text-xs uppercase tracking-wide text-muted">Concepto</span>
        <p className="text-base font-medium text-strong">{asiento.concepto || "Sin concepto"}</p>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {datos.map((d) => (
          <div key={d.label} className="flex flex-col gap-0.5">
            <dt className="text-xs uppercase tracking-wide text-muted">{d.label}</dt>
            <dd className="text-sm text-text">{d.valor}</dd>
          </div>
        ))}
      </dl>
      {asiento.estado !== "Vigente" && <InlineMessage tone="info">{DIARIO_MESSAGES.anulado}</InlineMessage>}
      {asiento.incompleto && <InlineMessage tone="danger">{DIARIO_MESSAGES.lineasIncompletas}</InlineMessage>}
      <LineasAsiento asiento={asiento} />
    </div>
  );
}
