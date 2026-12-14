const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// `resolveDevice` non aveva nessuna prova, e faceva uscire due guasti opposti
// con la stessa risposta: un 401 muto. Un dispositivo che non esiste piu' e un
// database irraggiungibile chiedono al chiamante cose contrarie -- smettere nel
// primo caso, riprovare nel secondo -- e la risposta non le distingueva.
const stub = (relativo, exports) => {
  const risolto = require.resolve(path.join(__dirname, "..", relativo));
  require.cache[risolto] = { id: risolto, filename: risolto, loaded: true, exports };
};

const registrati = [];
stub("src/sysLogger.js", {
  logToDb: (tipo, azione, dettaglio, livello) => registrati.push({ tipo, azione, dettaglio, livello }),
});

const finto = { errore: null, dispositivi: null };
stub("src/dao.js", {
  verifyDeviceDetails: async () => {
    if (finto.errore) throw finto.errore;
    return finto.dispositivi;
  },
});

const serverErrors = require("../src/server/serverErrors");
const { resolveDevice, notFound } = require("../src/server/deviceContext");

const fakeRes = () => ({
  statusCode: null,
  corpo: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(corpo) {
    this.corpo = corpo;
    return this;
  },
  sendStatus(code) {
    this.statusCode = code;
    this.corpo = null;
    return this;
  },
});

const esegui = async (errore, dispositivi) => {
  registrati.length = 0;
  finto.errore = errore;
  finto.dispositivi = dispositivi;
  const req = { user: { identifier: "dispositivo-vero" }, path: "/api/wallet" };
  const res = fakeRes();
  let proseguito = false;
  await resolveDevice(req, res, () => {
    proseguito = true;
  });
  return { req, res, proseguito };
};

// Com'e' fatto il rifiuto definitivo che arriva dal dao.
const irrisolvibile = () => {
  const errore = new Error("Failed to retrieve device");
  errore.code = serverErrors.CODICE_DISPOSITIVO_NON_RISOLTO;
  return errore;
};

test("lets a resolved device through and puts it on the request", async () => {
  const { req, res, proseguito } = await esegui(null, [{ id: 42, identifier: "dispositivo-vero" }]);

  assert.equal(proseguito, true);
  assert.equal(req.device.id, 42);
  assert.equal(res.statusCode, null);
});

test("answers 401 with a definitive code when the device cannot be resolved", async () => {
  const { res, proseguito } = await esegui(irrisolvibile());

  assert.equal(proseguito, false, "non deve raggiungere il controller");
  assert.equal(res.statusCode, 401);
  assert.equal(res.corpo.result, false);
  assert.equal(res.corpo.code, serverErrors.CODICE_DISPOSITIVO_NON_RISOLTO);
});

test("answers 500 without a code when the read itself failed", async () => {
  // Il guasto e' temporaneo: la domanda "questo dispositivo esiste?" e' rimasta
  // senza risposta. Un 401 definitivo qui fermerebbe la coda di
  // sincronizzazione per sempre durante un guasto del database.
  const { res, proseguito } = await esegui(new Error("Failed to retrieve device: connect ECONNREFUSED"));

  assert.equal(proseguito, false);
  assert.equal(res.statusCode, 500);
  assert.equal(res.corpo.code, undefined, "un fallimento temporaneo non porta codice: assenza vuol dire ritenta");
});

test("records which of the two failures happened", async () => {
  await esegui(irrisolvibile());
  assert.equal(registrati.length, 1);
  assert.equal(registrati[0].dettaglio.definitivo, true);
  assert.equal(registrati[0].livello, "WARN");

  await esegui(new Error("Failed to retrieve device: boom"));
  assert.equal(registrati.length, 1);
  assert.equal(registrati[0].dettaglio.definitivo, false);
  assert.equal(registrati[0].livello, "ERROR", "un guasto del server non e' un evento di routine");
});

test("notFound keeps saying that there is nothing to retry", () => {
  const res = fakeRes();

  notFound(res, "wallet not found");

  assert.equal(res.statusCode, 404);
  assert.equal(res.corpo.code, serverErrors.CODICE_NON_TROVATO);
  assert.equal(res.corpo.message, "wallet not found", "il testo del messaggio non deve cambiare");
});
