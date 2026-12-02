/**
 * Resolución de módulos para los scripts que importan código .ts de la app con
 * `node --experimental-strip-types` (CC-F6-04c: `setup:asientos --verify` usa `armarAsientoVenta`).
 * Node no conoce el alias `@/` de tsconfig ni las importaciones sin extensión: este hook las
 * resuelve a `<raíz>/<ruta>.ts` (o `/index.ts`). Lo demás sigue el camino normal de Node.
 * Se carga con `--import ./scripts/lib/ts-paths.mjs` (ver package.json). Solo resuelve: no
 * transforma código y nunca importa `server-only` (los módulos que usa el script son puros).
 */
import { existsSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const RAIZ = fileURLToPath(new URL("../../", import.meta.url));

/** La ruta .ts de un especificador sin extensión (o null si no hay archivo). */
function aTs(base) {
  for (const p of [`${base}.ts`, `${base}/index.ts`]) if (existsSync(p) && statSync(p).isFile()) return p;
  return null;
}

/** Para `ts-paths.test.ts`: cómo se resuelve un especificador desde un archivo (sin registrar nada). */
export function resolverTs(especificador, desdeUrl) {
  if (especificador.startsWith("@/")) return aTs(`${RAIZ}${especificador.slice(2)}`);
  if ((especificador.startsWith("./") || especificador.startsWith("../")) && desdeUrl?.startsWith("file:") && !/\.[cm]?[jt]s$/.test(especificador)) {
    return aTs(fileURLToPath(new URL(especificador, desdeUrl)));
  }
  return null;
}

registerHooks({
  resolve(especificador, contexto, siguiente) {
    const ts = resolverTs(especificador, contexto.parentURL);
    return ts ? { url: pathToFileURL(ts).href, shortCircuit: true } : siguiente(especificador, contexto);
  },
});
