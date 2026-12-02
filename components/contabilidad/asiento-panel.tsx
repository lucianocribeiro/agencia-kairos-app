"use client";

import { ExternalLink, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";

import { getApi } from "@/components/horas/api";
import { InlineMessage } from "@/components/ui";
import { buttonClasses } from "@/components/ui/button";
import type { AsientoVista } from "@/lib/contabilidad/diario";

import { AsientoDetalle } from "./asiento-detalle";

export const rutaAsiento = (id: string) => `/contabilidad/diario/${id}`;

type Estado = { id: string; asiento: AsientoVista | null; error: string | null };

/**
 * Panel lateral «Ver asiento» (CC-F6-03a), reutilizable: con `asiento` lo muestra tal cual (la lista
 * del Diario ya tiene sus líneas); con solo `asientoId` lo pide a GET /api/admin/contabilidad/asientos/:id
 * (así lo pueden abrir Ventas, Compras y Tesorería cuando generen asientos, F6-04 a F6-06).
 * Modal: Escape o el fondo lo cierran y el foco no sale del panel.
 */
export function AsientoPanel({ asientoId, asiento: inicial, onClose }: { asientoId: string | null; asiento?: AsientoVista | null; onClose: () => void }) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const cerrar = useRef<HTMLButtonElement>(null);
  const [cargado, setCargado] = useState<Estado | null>(null);
  const propio = inicial && inicial.id === asientoId ? inicial : null;

  useEffect(() => {
    if (!asientoId || propio) return;
    let vigente = true;
    void getApi(`/api/admin/contabilidad/asientos/${encodeURIComponent(asientoId)}`).then((res) => {
      if (!vigente) return;
      setCargado(res.ok ? { id: asientoId, asiento: res.data.asiento as AsientoVista, error: null } : { id: asientoId, asiento: null, error: res.error ?? "No pudimos cargar el asiento." });
    });
    return () => {
      vigente = false;
    };
  }, [asientoId, propio]);

  useEffect(() => {
    if (!asientoId) return;
    const previous = document.activeElement as HTMLElement | null;
    cerrar.current?.focus();
    return () => previous?.focus?.();
  }, [asientoId]);

  if (!asientoId) return null;
  const actual = cargado?.id === asientoId ? cargado : null;
  const asiento = propio ?? actual?.asiento ?? null;
  const error = propio ? null : (actual?.error ?? null);

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab" || !panel.current) return;
    const focusable = [...panel.current.querySelectorAll<HTMLElement>("a[href], button:not([disabled])")];
    if (focusable.length === 0) return;
    const [firstEl, lastEl] = [focusable[0], focusable[focusable.length - 1]];
    if (event.shiftKey && document.activeElement === firstEl) {
      event.preventDefault();
      lastEl.focus();
    } else if (!event.shiftKey && document.activeElement === lastEl) {
      event.preventDefault();
      firstEl.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70" onKeyDown={onKeyDown} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} className="flex h-full w-full max-w-4xl flex-col border-l border-line bg-bg shadow-xl">
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-6">
          <h2 id={titleId} className="text-lg font-semibold text-strong">
            {asiento?.numero ? `Asiento ${asiento.numero}` : "Asiento"}
          </h2>
          <div className="flex items-center gap-2">
            <Link href={rutaAsiento(asientoId)} className={buttonClasses("ghost", "sm")}>
              <ExternalLink aria-hidden="true" className="size-4" />
              Abrir en página
            </Link>
            <button ref={cerrar} type="button" onClick={onClose} aria-label="Cerrar" className={buttonClasses("ghost", "sm", "px-2")}>
              <X aria-hidden="true" className="size-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          {error ? (
            <InlineMessage tone="danger">{error}</InlineMessage>
          ) : asiento ? (
            <AsientoDetalle asiento={asiento} />
          ) : (
            <p role="status" className="text-sm text-muted">
              Cargando…
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
