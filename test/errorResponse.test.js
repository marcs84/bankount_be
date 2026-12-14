const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const risolto = require.resolve(path.join(__dirname, "..", "src/sysLogger.js"));
const registrati = [];
require.cache[risolto] = {
  id: risolto,
  filename: risolto,
  loaded: true,
  exports: { logToDb: (tipo, azione, dettaglio) => registrati.push({ tipo, azione, dettaglio }) },
};

const { hideInternalErrors, MESSAGGIO_NEUTRO } = require("../src/server/errorResponse");

const contesto = (statusCode) => {
  const req = { originalUrl: "/api/qualcosa", method: "GET", path: "/api/qualcosa" };
  const res = { statusCode, inviato: null };
  res.json = (body) => {
    res.inviato = body;
    return res;
  };
  hideInternalErrors(req, res, () => {});
  return { req, res };
};

test("withholds the internal detail of a failure from the caller", () => {
  registrati.length = 0;
  const { res } = contesto(500);

  res.json({
    result: false,
    message: "An error occurred while retrieving list of transactions: Unknown column 'wallets.id'",
    error: "Unknown column 'wallets.id' in 'field list'",
  });

  assert.deepEqual(res.inviato, { result: false, message: MESSAGGIO_NEUTRO });
  assert.ok(!JSON.stringify(res.inviato).includes("wallets"), "nessun frammento di query deve raggiungere il chiamante");
});

test("keeps the detail where it is useful, in the log", () => {
  registrati.length = 0;
  const { res } = contesto(500);

  res.json({ result: false, message: "boom", error: "dettaglio interno" });

  assert.equal(registrati.length, 1);
  assert.equal(registrati[0].dettaglio.error, "dettaglio interno");
  assert.equal(registrati[0].dettaglio.path, "/api/qualcosa");
});

test("leaves the successful responses untouched", () => {
  const { res } = contesto(200);
  const corpo = { result: true, data: { addresses: [1, 2, 3] } };

  res.json(corpo);

  assert.deepEqual(res.inviato, corpo);
});

test("leaves the client errors untouched, they explain what to correct", () => {
  for (const stato of [400, 401, 404, 429]) {
    const { res } = contesto(stato);
    const corpo = { result: false, message: "wallet_id is required" };

    res.json(corpo);

    assert.deepEqual(res.inviato, corpo, `lo stato ${stato} deve conservare il messaggio`);
  }
});

test("carries the underlying error code to the log and not to the caller", () => {
  // `internal_code` e' la diagnosi: ER_DUP_ENTRY, ECONNREFUSED, il codice
  // dell'eccezione che ha fatto fallire la richiesta. Si chiama cosi' e non
  // `code` apposta, perche' `code` e' il contratto con il chiamante. Prima si
  // chiamava `code` e non arrivava da nessuna parte: ne' qui ne' al client.
  registrati.length = 0;
  const { res } = contesto(500);

  res.json({ result: false, message: "boom", error: "Duplicate entry", internal_code: "ER_DUP_ENTRY" });

  assert.equal(registrati[0].dettaglio.internal_code, "ER_DUP_ENTRY");
  assert.ok(!("internal_code" in res.inviato), "la diagnosi non deve lasciare il server");
  assert.deepEqual(res.inviato, { result: false, message: MESSAGGIO_NEUTRO });
});

test("records a null when there is no underlying code", () => {
  registrati.length = 0;
  const { res } = contesto(500);

  res.json({ result: false, message: "boom" });

  assert.equal(registrati[0].dettaglio.internal_code, null);
});

test("lets a definitive 4xx keep its contract code", () => {
  // La regola intera in due righe: il 4xx passa con il suo `code` e dice
  // "non ritentare"; il 500 esce nudo e la mancanza del campo dice "ritenta".
  const definitivo = contesto(409);
  definitivo.res.json({ result: false, message: "Wallet id already exists", code: "WALLET_ID_EXISTS" });
  assert.equal(definitivo.res.inviato.code, "WALLET_ID_EXISTS");

  const temporaneo = contesto(500);
  temporaneo.res.json({ result: false, message: "boom", internal_code: "ECONNREFUSED" });
  assert.equal(temporaneo.res.inviato.code, undefined);
});
