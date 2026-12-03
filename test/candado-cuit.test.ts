import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CANDADO_CUIT_MESSAGES, CUIT_ESPERA_MAX_MS, CuitOcupadoError, cuitsDeClaves, cuitsOcupados, enExclusivaDeCuits } from "@/lib/ventas-compras/server/candado-cuit";
import { enExclusivaDeOrigen, origenesOcupados } from "@/lib/contabilidad/server/asientos";

/** CC-F6-05b-FIX1 (B-01b): candado por CUIT de la importación de Compras, dentro del proceso. */

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
/** Una puerta que se abre a mano. */
function puerta() {
  let abrir!: () => void;
  const abierta = new Promise<void>((r) => (abrir = r));
  return { abrir, abierta };
}
/** Falla si `p` no termina en `ms` (detecta un deadlock sin colgar la suite). */
const aTiempo = <T,>(p: Promise<T>, ms = 1000) =>
  Promise.race([p, new Promise<never>((_, ko) => setTimeout(() => ko(new Error("deadlock: no terminó a tiempo")), ms))]);

describe("enExclusivaDeCuits", () => {
  it("mismo CUIT → una tanda después de la otra", async () => {
    const orden: string[] = [];
    const p = puerta();
    const a = enExclusivaDeCuits(["30111111118"], async () => {
      orden.push("a:entra");
      await p.abierta;
      orden.push("a:sale");
    });
    const b = enExclusivaDeCuits(["30111111118"], async () => {
      orden.push("b:entra");
    });
    await tick();
    await tick();
    expect(orden).toEqual(["a:entra"]); // b espera
    p.abrir();
    await aTiempo(Promise.all([a, b]));
    expect(orden).toEqual(["a:entra", "a:sale", "b:entra"]);
    expect(cuitsOcupados()).toBe(0);
  });

  it("CUITs distintos → corren en paralelo (barrera: las dos tienen que estar adentro a la vez)", async () => {
    let adentro = 0;
    const p = puerta();
    const correr = (cuit: string) =>
      enExclusivaDeCuits([cuit], async () => {
        if (++adentro === 2) p.abrir();
        await p.abierta;
      });
    await aTiempo(Promise.all([correr("30111111118"), correr("27222222226")]));
    expect(cuitsOcupados()).toBe(0);
  });

  it("varios CUITs se toman en orden: [A, B] y [B, A] a la vez no se trancan; un CUIT compartido serializa", async () => {
    const orden: string[] = [];
    const p = puerta();
    const x = enExclusivaDeCuits(["2", "1"], async () => {
      orden.push("x");
      await p.abierta;
    });
    const y = enExclusivaDeCuits(["1", "2"], async () => {
      orden.push("y");
    });
    await tick();
    expect(orden).toEqual(["x"]);
    p.abrir();
    await aTiempo(Promise.all([x, y]));
    expect(orden).toEqual(["x", "y"]);
  });

  it("reentrante: la misma cadena puede volver a pedir su CUIT sin esperarse", async () => {
    const r = await aTiempo(enExclusivaDeCuits(["1"], () => enExclusivaDeCuits(["1", "2"], async () => "ok")));
    expect(r).toBe("ok");
    expect(cuitsOcupados()).toBe(0);
  });

  it("libera el candado aunque la tanda lance", async () => {
    await expect(enExclusivaDeCuits(["1"], async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(aTiempo(enExclusivaDeCuits(["1"], async () => "sigue"))).resolves.toBe("sigue");
    expect(cuitsOcupados()).toBe(0);
  });

  it("sin deadlock con el candado por origen: CUIT → origen (la importación) contra origen solo (edición/borrado de Comprobantes)", async () => {
    const ref = { tabla: "compras" as const, id: "recCOMPRA000000001" };
    const orden: string[] = [];
    const p = puerta();
    // La edición de una Compra tiene el candado del origen (y nunca pide uno de CUIT).
    const edicion = enExclusivaDeOrigen(ref, async () => {
      orden.push("edicion:entra");
      await p.abierta;
      orden.push("edicion:sale");
    });
    // La importación toma el CUIT y, adentro, el mismo origen: espera a la edición, sin ciclo.
    const importacion = enExclusivaDeCuits(["30111111118"], () =>
      enExclusivaDeOrigen(ref, async () => {
        orden.push("importacion:origen");
      }),
    );
    // Otra tanda del mismo CUIT espera a la importación.
    const otra = enExclusivaDeCuits(["30111111118"], async () => {
      orden.push("otra");
    });
    await tick();
    p.abrir();
    await aTiempo(Promise.all([edicion, importacion, otra]));
    expect(orden).toEqual(["edicion:entra", "edicion:sale", "importacion:origen", "otra"]);
    expect(cuitsOcupados()).toBe(0);
    expect(origenesOcupados()).toBe(0);
  });
});

describe("CC-F6-05b-FIX2 · espera acotada por el candado de CUIT", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const avanzar = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** Una tanda que toma los candados y se queda adentro hasta que se abre su puerta. */
  function tenedor(cuits: string[]) {
    const p = puerta();
    const fin = enExclusivaDeCuits(cuits, async () => {
      await p.abierta;
      return "tenedor";
    });
    return { abrir: p.abrir, fin };
  }
  /** Una tanda que espera; `estado` guarda cómo terminó. */
  function esperador(cuits: string[]) {
    const fn = vi.fn(async () => "corrió");
    const estado: { valor?: string; error?: unknown } = {};
    const fin = enExclusivaDeCuits(cuits, fn).then(
      (v) => void (estado.valor = v),
      (e: unknown) => void (estado.error = e),
    );
    return { fn, estado, fin };
  }

  it("la espera máxima es de 90 s; vencida → CuitOcupadoError sin correr la tanda; el que tiene el candado no se entera", async () => {
    expect(CUIT_ESPERA_MAX_MS).toBe(90_000);
    const a = tenedor(["1"]);
    const b = esperador(["1"]);
    await avanzar(CUIT_ESPERA_MAX_MS - 1);
    expect(b.estado).toEqual({});
    await avanzar(1);
    expect(b.estado.error).toBeInstanceOf(CuitOcupadoError);
    expect((b.estado.error as Error).message).toBe(CANDADO_CUIT_MESSAGES.ocupado);
    expect(b.fn).not.toHaveBeenCalled();
    a.abrir();
    await expect(a.fin).resolves.toBe("tenedor");
    await avanzar(0);
    expect(cuitsOcupados()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("el que venció sale de la cola: el siguiente sigue esperando al que tiene el candado (no se lo salta) y corre cuando se libera", async () => {
    const a = tenedor(["1"]);
    const b = esperador(["1"]);
    await avanzar(60_000);
    const c = esperador(["1"]);
    await avanzar(30_000); // vence b
    expect(b.estado.error).toBeInstanceOf(CuitOcupadoError);
    expect(c.estado).toEqual({});
    expect(c.fn).not.toHaveBeenCalled();
    a.abrir();
    await avanzar(0);
    expect(c.estado).toEqual({ valor: "corrió" });
    await a.fin;
    expect(cuitsOcupados()).toBe(0);
  });

  it("el plazo es uno solo para todos los CUITs de la tanda; al vencer suelta los que ya había tomado", async () => {
    const primero = tenedor(["1"]);
    const segundo = tenedor(["2"]);
    const b = esperador(["1", "2"]);
    await avanzar(60_000);
    primero.abrir(); // b toma «1» y sigue esperando «2» con lo que le queda del plazo
    await avanzar(29_999);
    expect(b.estado).toEqual({});
    await avanzar(1);
    expect(b.estado.error).toBeInstanceOf(CuitOcupadoError);
    const libre = esperador(["1"]); // «1» quedó libre
    await avanzar(0);
    expect(libre.estado).toEqual({ valor: "corrió" });
    segundo.abrir();
    await Promise.all([primero.fin, segundo.fin]);
    await avanzar(0);
    expect(cuitsOcupados()).toBe(0);
  });

  it("la toma reentrante nunca vence, y una anidada de otro CUIT (ya se pudo haber escrito) no tiene plazo", async () => {
    const otro = tenedor(["2"]);
    const seguir = puerta();
    const pasos: string[] = [];
    const externa = enExclusivaDeCuits(["1"], async () => {
      await seguir.abierta;
      await enExclusivaDeCuits(["1"], async () => void pasos.push("reentrante"));
      await enExclusivaDeCuits(["1", "2"], async () => void pasos.push("anidada"));
    });
    await avanzar(CUIT_ESPERA_MAX_MS * 3);
    seguir.abrir();
    await avanzar(0);
    expect(pasos).toEqual(["reentrante"]);
    await avanzar(CUIT_ESPERA_MAX_MS * 3);
    otro.abrir();
    await expect(externa).resolves.toBeUndefined();
    expect(pasos).toEqual(["reentrante", "anidada"]);
    await otro.fin;
    expect(cuitsOcupados()).toBe(0);
  });

  it("se libera también si la tanda se aborta (AbortError) y el que esperaba corre", async () => {
    const p = puerta();
    const a = enExclusivaDeCuits(["1"], async () => {
      await p.abierta;
      throw new DOMException("abortado", "AbortError");
    });
    const rechazo = expect(a).rejects.toThrow("abortado");
    const b = esperador(["1"]);
    p.abrir();
    await avanzar(0);
    await rechazo;
    expect(b.estado).toEqual({ valor: "corrió" });
    expect(cuitsOcupados()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("cuitsDeClaves", () => {
  it("toma el documento del emisor de cada Clave ARCA, sin repetir y ordenado; ignora lo que no tiene forma de clave", () => {
    expect(cuitsDeClaves(["11|2|1|30111111118", "11|2|2|30111111118", "1|3|9|27222222226", "basura", 7, "11|2|3|abc"])).toEqual(["27222222226", "30111111118"]);
    expect(cuitsDeClaves(undefined)).toEqual([]);
    expect(cuitsDeClaves("11|2|1|30111111118")).toEqual([]);
  });
});
