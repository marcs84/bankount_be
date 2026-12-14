const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-for-unit-tests";

// `deviceLogin` era l'unico posto in cui il vecchio campo `code_route` arrivava
// davvero al chiamante, e portava 1004 sia per "credenziali assenti" sia per
// "credenziali sbagliate" -- lo stesso numero che valeva anche per gli errori di
// creazione indirizzo. Qui si fissa il vocabolario che l'ha sostituito.
const stub = (relativo, exports) => {
  const risolto = require.resolve(path.join(__dirname, "..", relativo));
  require.cache[risolto] = { id: risolto, filename: risolto, loaded: true, exports };
};

const finto = { errore: null, id: 7 };

stub("src/dao.js", {});
stub("src/service.js", {
  devicelogin: async () => {
    if (finto.errore) throw finto.errore;
    return finto.id;
  },
});
stub("src/sysLogger.js", { logToDb: () => {} });
stub("Helpers/sendNotification.js", { sendNotification: async () => ({}) });

const serverErrors = require("../src/server/serverErrors");
const controllers = require("../src/controllers/controllers");

const fakeRes = () => ({
  statusCode: 200,
  corpo: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(corpo) {
    this.corpo = corpo;
    return this;
  },
});

const accedi = async (body, errore = null) => {
  finto.errore = errore;
  const res = fakeRes();
  await controllers.deviceLogin({ body, ip: "203.0.113.9", socket: {} }, res);
  return res;
};

const credenzialiNonValide = () => {
  const errore = new Error("Invalid credentials");
  errore.code = "ER_INVALID_CREDENTIALS";
  return errore;
};

test("issues a token when the credentials are good", async () => {
  const res = await accedi({ identifier: "dispositivo-vero", passkey: "giusta", device_token: "d1" });

  assert.equal(res.statusCode, 200);
  assert.equal(res.corpo.result, true);
  assert.ok(res.corpo.data.token, "deve tornare un token");
  assert.equal(res.corpo.data.id, 7);
});

test("answers 400 with BAD_REQUEST when a credential is missing", async () => {
  const res = await accedi({ identifier: "dispositivo-vero" });

  assert.equal(res.statusCode, 400);
  assert.equal(res.corpo.code, serverErrors.CODICE_RICHIESTA_MALFORMATA);
});

test("answers 401 with INVALID_CREDENTIALS when they are wrong", async () => {
  const res = await accedi(
    { identifier: "dispositivo-vero", passkey: "sbagliata", device_token: "d1" },
    credenzialiNonValide()
  );

  assert.equal(res.statusCode, 401);
  assert.equal(res.corpo.code, serverErrors.CODICE_CREDENZIALI_NON_VALIDE);
});

test("tells the two definitive failures apart", async () => {
  // Prima erano lo stesso numero. Chi ritenta ha bisogno di distinguerli:
  // "manca un campo" si corregge nella richiesta, "passkey sbagliata" no.
  const assente = await accedi({ identifier: "dispositivo-vero" });
  const sbagliata = await accedi(
    { identifier: "dispositivo-vero", passkey: "sbagliata", device_token: "d1" },
    credenzialiNonValide()
  );

  assert.notEqual(assente.corpo.code, sbagliata.corpo.code);
});

test("never puts the old code_route in a body again", async () => {
  const corpi = [
    (await accedi({ identifier: "dispositivo-vero" })).corpo,
    (
      await accedi(
        { identifier: "dispositivo-vero", passkey: "sbagliata", device_token: "d1" },
        credenzialiNonValide()
      )
    ).corpo,
    (
      await accedi(
        { identifier: "dispositivo-vero", passkey: "giusta", device_token: "d1" },
        new Error("il database non risponde")
      )
    ).corpo,
  ];

  for (const corpo of corpi) {
    assert.ok(!("code_route" in corpo), `code_route non deve piu' comparire: ${JSON.stringify(corpo)}`);
  }
});

test("a temporary failure answers 500 and carries no contract code", async () => {
  // Il corpo viene poi sostituito da hideInternalErrors; cio' che conta qui e'
  // che il controller non ci metta un `code`, perche' la sua assenza e' quello
  // che dice a chi ritenta che riprovare piu' tardi puo' riuscire.
  const guasto = new Error("connect ECONNREFUSED 127.0.0.1:3306");
  guasto.code = "ECONNREFUSED";

  const res = await accedi({ identifier: "dispositivo-vero", passkey: "giusta", device_token: "d1" }, guasto);

  assert.equal(res.statusCode, 500);
  assert.equal(res.corpo.code, undefined, "nessun codice di contratto dentro un 500");
  assert.equal(res.corpo.internal_code, "ECONNREFUSED", "la diagnosi viaggia a parte, e non lascia il server");
});
