import { decodeJwt } from "jose";
import { describe, expect, it } from "vitest";

import { signSessionToken, verifySessionToken } from "./token";

const SECRET = "k".repeat(44);
const data = { userId: "recAAAAAAAAAAAAAA", pf: "0123456789abcdef" };

describe("token de sesión", () => {
  it("payload: solo sub, iat y pf", async () => {
    const token = await signSessionToken(data, SECRET);
    expect(Object.keys(decodeJwt(token)).sort()).toEqual(["iat", "pf", "sub"]);
    expect(await verifySessionToken(token, SECRET)).toMatchObject({ sub: data.userId, pf: data.pf });
  });

  it("vence a las 12 h (sin sliding)", async () => {
    const iat = Math.floor(Date.now() / 1000);
    const token = await signSessionToken(data, SECRET, iat);
    expect(await verifySessionToken(token, SECRET, new Date((iat + 11 * 3600) * 1000))).not.toBeNull();
    expect(await verifySessionToken(token, SECRET, new Date((iat + 12 * 3600 + 1) * 1000))).toBeNull();
  });

  it("rechaza otro secreto, token alterado, vacío o iat futuro", async () => {
    const token = await signSessionToken(data, SECRET);
    expect(await verifySessionToken(token, "z".repeat(44))).toBeNull();
    // Se cambia el PRIMER carácter de la firma por otro: sus 6 bits son todos datos, así que los bytes de
    // la firma siempre cambian. (Antes «…xx» no alteraba un token que ya terminaba en «xx», y el último
    // carácter tiene bits de relleno: cambiarlo puede no cambiar la firma decodificada.)
    const [cabecera, cuerpo, firma] = token.split(".");
    const alterado = `${cabecera}.${cuerpo}.${firma[0] === "A" ? "B" : "A"}${firma.slice(1)}`;
    expect(alterado).not.toBe(token);
    expect(await verifySessionToken(alterado, SECRET)).toBeNull();
    expect(await verifySessionToken(undefined, SECRET)).toBeNull();
    expect(await verifySessionToken(token, undefined)).toBeNull();
    const future = await signSessionToken(data, SECRET, Math.floor(Date.now() / 1000) + 3600);
    expect(await verifySessionToken(future, SECRET)).toBeNull();
  });
});
