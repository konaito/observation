// 偽の Cloudflare Access。鍵を自分で作り、公開鍵を /cdn-cgi/access/certs で返し、POST /sign に渡した値に署名した JWT を返す。別のアプリの JWT にするときは /sign?aud=<aud>。
// executions-local.sh が CF_ACCESS_TEAM_DOMAIN に向ける。鍵と JWT は、ファイルにもログにも書かない。
// 使い方: bun fake-access.ts <port> <aud>
export {}

const [portArg, aud] = process.argv.slice(2)
if (!portArg || !aud) {
  console.error("usage: bun fake-access.ts <port> <aud>")
  process.exit(2)
}

const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }
const { publicKey, privateKey } = (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair
const certs = { keys: [{ ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "local", alg: "RS256", use: "sig" }] }
const iss = `http://127.0.0.1:${portArg}`
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

async function sign(claims: Record<string, unknown>, aud: string): Promise<string> {
  const iat = Math.floor(Date.now() / 1000)
  const text = `${part({ alg: "RS256", kid: "local" })}.${part({ ...claims, iss, aud, iat, exp: iat + 3600 })}`
  return `${text}.${Buffer.from(await crypto.subtle.sign(algorithm.name, privateKey, new TextEncoder().encode(text))).toString("base64url")}`
}

Bun.serve({
  port: Number(portArg),
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname === "/cdn-cgi/access/certs") return Response.json(certs)
    if (request.method === "POST" && pathname === "/sign") return new Response(await sign((await request.json()) as Record<string, unknown>, searchParams.get("aud") ?? aud))
    return new Response("no route", { status: 404 })
  },
})
console.log(`fake access on ${portArg}`)
