import ts from "typescript";
import { describe, expect, it } from "vitest";

import { CODIGOS_SISTEMA, PREFIJOS_SISTEMA } from "@/lib/contabilidad/cuentas-sistema";
import { read, sourceFiles } from "./source-files";

/**
 * CC-F6-01 (arquitectura): ningún literal de texto igual a un código del sistema (o al prefijo de
 * Caja y Bancos) puede aparecer en lib/, app/ ni components/ fuera de lib/contabilidad/cuentas-sistema.ts.
 * Se excluyen tests, scripts/ (y scripts/data/), Markdown y docs (no están en esas carpetas o no son código).
 */
const PROHIBIDOS = new Set([...CODIGOS_SISTEMA, ...PREFIJOS_SISTEMA]);
const CONSTANTE = "lib/contabilidad/cuentas-sistema.ts";

/** Textos de todos los literales de string y de las partes fijas de los templates. */
function literales(file: string, code: string): string[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) out.push(node.head.text, ...node.templateSpans.map((s) => s.literal.text));
    else if (ts.isJsxText(node)) out.push(node.text.trim());
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function codigosSistemaEn(file: string, code: string): string[] {
  return literales(file, code).filter((t) => PROHIBIDOS.has(t.trim()));
}

const FILES = ["lib", "app", "components"]
  .flatMap((d) => sourceFiles(d))
  .filter((f) => f !== CONSTANTE && !/\.test\.tsx?$/.test(f));

describe("códigos de cuentas del sistema solo en CUENTAS_SISTEMA", () => {
  it("hay archivos para revisar y la constante existe", () => {
    expect(FILES.length).toBeGreaterThan(100);
    expect(codigosSistemaEn(CONSTANTE, read(CONSTANTE)).length).toBeGreaterThanOrEqual(CODIGOS_SISTEMA.length);
  });

  it.each(FILES)("%s no tiene ningún código del sistema como literal", (file) => {
    expect(codigosSistemaEn(file, read(file))).toEqual([]);
  });

  it("el chequeo detecta comillas simples, dobles, templates, arrays y JSX; ignora comentarios y otros códigos", () => {
    const [deudores, iva] = CODIGOS_SISTEMA;
    expect(codigosSistemaEn("a.ts", `const a = "${deudores}"; const b = ['${iva}']; const c = \`${deudores}\`;`)).toEqual([deudores, iva, deudores]);
    expect(codigosSistemaEn("b.ts", `const p = \`${PREFIJOS_SISTEMA[0]}\${x}\`;`)).toEqual([PREFIJOS_SISTEMA[0]]);
    expect(codigosSistemaEn("c.tsx", `export const X = () => <span>${deudores}</span>;`)).toEqual([deudores]);
    expect(codigosSistemaEn("d.ts", `// ${deudores}\n/* ${iva} */ const ok = "5.9.9.99";`)).toEqual([]);
  });
});
