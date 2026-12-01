import type { Metadata } from "next";

import { Guarded } from "@/components/auth/guarded";
import { AsientoPage } from "@/components/contabilidad/server/asiento-page";

export const maxDuration = 300;

export const metadata: Metadata = { title: "Asiento" };

/** Contabilidad › Diario › un asiento (solo Admin). */
export default function Page(props: { params: Promise<{ id: string }> }) {
  return (
    <Guarded admin>
      <AsientoPage params={props.params} />
    </Guarded>
  );
}
