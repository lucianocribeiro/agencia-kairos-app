import type { Metadata } from "next";

import { Guarded } from "@/components/auth/guarded";
import { BalancePage } from "@/components/contabilidad/server/balance-page";
import type { SearchParams } from "@/components/contabilidad/server/diario-page";

/** La página lee en el servidor (mismo límite que la API). */
export const maxDuration = 300;

export const metadata: Metadata = { title: "Balance" };

/** Contabilidad › Balance (solo Admin). */
export default function Page(props: { searchParams?: SearchParams } = {}) {
  return (
    <Guarded admin>
      <BalancePage searchParams={props.searchParams} />
    </Guarded>
  );
}
