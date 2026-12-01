import type { Metadata } from "next";

import { Guarded } from "@/components/auth/guarded";
import { DiarioPage, type SearchParams } from "@/components/contabilidad/server/diario-page";

/** La página lee el Diario en el servidor (mismo límite que la API). */
export const maxDuration = 300;

export const metadata: Metadata = { title: "Diario" };

/** Contabilidad › Diario (solo Admin). */
export default function Page(props: { searchParams?: SearchParams } = {}) {
  return (
    <Guarded admin>
      <DiarioPage searchParams={props.searchParams} />
    </Guarded>
  );
}
