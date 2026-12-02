import type { Metadata } from "next";

import { Guarded } from "@/components/auth/guarded";
import { MayoresPage } from "@/components/contabilidad/server/mayores-page";
import type { SearchParams } from "@/components/contabilidad/server/diario-page";

/** La página lee en el servidor (mismo límite que la API). */
export const maxDuration = 300;

export const metadata: Metadata = { title: "Mayores" };

/** Contabilidad › Mayores (solo Admin). */
export default function Page(props: { searchParams?: SearchParams } = {}) {
  return (
    <Guarded admin>
      <MayoresPage searchParams={props.searchParams} />
    </Guarded>
  );
}
