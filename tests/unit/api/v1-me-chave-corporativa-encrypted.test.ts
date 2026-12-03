/**
 * /api/v1/me/chave-corporativa with STORAGE_ENCRYPTION_KEY active (production setup).
 *
 * `api_keys.key` is stored as an `enc:v1:` envelope; the route must hand the owner the
 * decrypted `sk-...` secret, never the envelope. Own file: the encryption module reads its
 * key once per process.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-chave-corp-enc-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "synthetic-chave-corp-storage-key-0001";
process.env.API_KEY_SECRET = "synthetic-chave-corp-api-key-secret";
process.env.DISABLE_SQLITE_AUTO_BACKUP = "true";
process.env.OMNIROUTE_DISABLE_REDIS_AUTH_CACHE = "1";
const CENTRAL = "http://127.0.0.1:9";
process.env.ESTEIRA_CENTRAL_URL = CENTRAL;

const core = await import("../../../src/lib/db/core.ts");
const apiKeysDb = await import("../../../src/lib/db/apiKeys.ts");
const route = await import("../../../src/app/api/v1/me/chave-corporativa/route.ts");

const originalFetch = globalThis.fetch;
const TOKEN = "tok-falso-sessao-enc";
const EMAIL = "fulano.da-silva@exemplo.test";
const NOME = "fulano-da-silva";

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (!String(input).startsWith(CENTRAL)) return originalFetch(input, init);
  return Response.json({
    email: EMAIL,
    validaAte: "2030-01-01T00:00:00Z",
    nome: "Fulano",
    papel: "dev",
  });
}) as typeof fetch;

function post(body: unknown) {
  return route.POST(
    new Request("http://localhost/api/v1/me/chave-corporativa", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    })
  );
}

function reset() {
  route.ipLimiter.reset();
  route.tokenLimiter.reset();
  route.globalLimiter.reset();
  route.emailLimiter.reset();
  core.getDbInstance().prepare("DELETE FROM api_keys").run();
  apiKeysDb.clearApiKeyCaches();
}

function storedKey(id: string): string {
  const row = core.getDbInstance().prepare("SELECT key FROM api_keys WHERE id = ?").get(id) as {
    key: string;
  };
  return row.key;
}

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("chave guardada cifrada: a rota devolve o sk- original, nunca enc:v1", async () => {
  reset();
  const created = await apiKeysDb.createApiKey(NOME, "0123456789abcdef");
  assert.ok(storedKey(created.id).startsWith("enc:v1:"), "premissa: a chave esta cifrada no banco");

  const found = apiKeysDb.getApiKeyByName(NOME);
  assert.equal(found?.storedAsHashOnly, false);
  assert.equal(found?.key, created.key);

  const res = await post({ email: EMAIL });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes("enc:v1"), "nunca entrega o envelope");
  assert.deepEqual(JSON.parse(text), { nome: NOME, chave: created.key, rotacionada: false });

  const res2 = await post({ email: EMAIL, rotacionar: true });
  const body2 = await res2.json();
  assert.equal(body2.rotacionada, false);
  assert.equal(body2.chave, created.key);
});

test("envelope que nao decifra: indisponivel (409 chave_so_hash), nunca enc:v1", async () => {
  reset();
  const created = await apiKeysDb.createApiKey(NOME, "0123456789abcdef");
  core
    .getDbInstance()
    .prepare("UPDATE api_keys SET key = ? WHERE id = ?")
    .run("enc:v1:aGFsZi1jb3JydXB0ZWQ=:aGFsZi1jb3JydXB0ZWQ=:aGFsZi1jb3JydXB0ZWQ=", created.id);
  const found = apiKeysDb.getApiKeyByName(NOME);
  assert.equal(found?.key, null);
  assert.equal(found?.storedAsHashOnly, true);

  const res = await post({ email: EMAIL });
  assert.equal(res.status, 409);
  const text = await res.text();
  assert.ok(!text.includes("enc:v1"));
  assert.equal(JSON.parse(text).error.code, "chave_so_hash");
});

test("envelope que nao decifra + rotacionar: rotaciona e entrega sk- decifrado", async () => {
  reset();
  const created = await apiKeysDb.createApiKey(NOME, "0123456789abcdef");
  core
    .getDbInstance()
    .prepare("UPDATE api_keys SET key = ? WHERE id = ?")
    .run("enc:v1:aGFsZi1jb3JydXB0ZWQ=:aGFsZi1jb3JydXB0ZWQ=:aGFsZi1jb3JydXB0ZWQ=", created.id);

  const res = await post({ email: EMAIL, rotacionar: true });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes("enc:v1"));
  const body = JSON.parse(text);
  assert.equal(body.rotacionada, true);
  assert.match(body.chave, /^sk-/);
  assert.notEqual(body.chave, created.key);
  assert.equal(await apiKeysDb.validateApiKey(body.chave), true);
  assert.ok(storedKey(created.id).startsWith("enc:v1:"));
  assert.equal(apiKeysDb.getApiKeyByName(NOME)?.key, body.chave);
});

test("so hash cifrado (key = hash no envelope): tratado como so hash", async () => {
  reset();
  const created = await apiKeysDb.createApiKey(NOME, "0123456789abcdef");
  const { encryptApiKeySecret } = await import("../../../src/lib/db/apiKeys/secretAtRest.ts");
  const hash = (
    core.getDbInstance().prepare("SELECT key_hash FROM api_keys WHERE id = ?").get(created.id) as {
      key_hash: string;
    }
  ).key_hash;
  core
    .getDbInstance()
    .prepare("UPDATE api_keys SET key = ? WHERE id = ?")
    .run(encryptApiKeySecret(hash), created.id);
  const found = apiKeysDb.getApiKeyByName(NOME);
  assert.equal(found?.storedAsHashOnly, true);
  assert.equal(found?.key, null);
});
