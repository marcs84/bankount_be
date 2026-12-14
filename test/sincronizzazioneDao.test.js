const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// `src/dao.js` parla con il database attraverso `global.connection`, che
// `index.js` riempie all'avvio. Qui al suo posto c'e' un finto banco che
// registra le query: basta a provare che cosa la sincronizzazione chiede
// davvero, senza aprire nessuna connessione.
const stub = (relativo, exports) => {
  const risolto = require.resolve(path.join(__dirname, "..", relativo));
  require.cache[risolto] = { id: risolto, filename: risolto, loaded: true, exports };
};

stub("src/sysLogger.js", { logToDb: () => {} });

const serverErrors = require("../src/server/serverErrors");

const eseguite = [];
let risposta = [];
let errore = null;

global.connection = {
  query: (sql, params, cb) => {
    const callback = typeof params === "function" ? params : cb;
    eseguite.push({ sql, params: typeof params === "function" ? [] : params });
    if (errore) {
      const e = errore;
      errore = null;
      return callback(e);
    }
    return callback(null, Array.isArray(risposta) ? risposta : risposta);
  },
  getConnection: (cb) => {
    const conn = {
      beginTransaction: (fn) => {
        eseguite.push({ sql: "BEGIN", params: [] });
        fn(null);
      },
      query: (sql, params, fn) => {
        const callback = typeof params === "function" ? params : fn;
        eseguite.push({ sql, params: typeof params === "function" ? [] : params });
        return callback(null, Array.isArray(risposta) ? risposta : risposta);
      },
      commit: (fn) => {
        eseguite.push({ sql: "COMMIT", params: [] });
        fn(null);
      },
      rollback: (fn) => fn(),
      release: () => {},
      destroy: () => {},
    };
    cb(null, conn);
  },
};

const dao = require("../src/dao");

const azzera = () => {
  eseguite.length = 0;
  risposta = [];
  errore = null;
};

const sql = () => eseguite.map((q) => q.sql.replace(/\s+/g, " ").trim());

test("creating a wallet no longer asks whether the name is taken", async () => {
  azzera();
  risposta = { insertId: 1 };

  await dao.createWallet("w-nuovo", "Nome Gia' Usato", "phone", 1, 42, 42);

  const query = sql();
  assert.equal(query.length, 2, `query inattese: ${JSON.stringify(query)}`);
  assert.match(query[0], /^INSERT INTO wallet/, "si passa dritti all'inserimento");
  assert.match(query[1], /^UPDATE wallet SET is_active = 0/);
  assert.ok(
    !query.some((q) => /SELECT .* FROM wallet/.test(q)),
    "nessuna lettura preventiva dei nomi: non proteggeva nessun vincolo e bloccava per sempre i portafogli creati a server spento"
  );
});

test("a duplicate row is reported as the duplicate id it is", async () => {
  azzera();
  const duplicato = new Error("Duplicate entry");
  duplicato.code = "ER_DUP_ENTRY";
  errore = duplicato;

  await assert.rejects(
    () => dao.createWallet("w-gia-presente", "Un Nome", "phone", 1, 42, 42),
    (e) => {
      assert.equal(e.code, serverErrors.CODICE_ID_PORTAFOGLIO_ESISTENTE);
      assert.match(e.message, /id already exists/, "l'unica chiave univoca e' PRIMARY KEY (id), non il nome");
      return true;
    }
  );
});

test("the registration reads the device row with a lock", async () => {
  azzera();
  risposta = [];

  await dao.verifyDevice("identificativo-nuovo", "chiave", "token", "en");

  const query = sql();
  const lettura = query.find((q) => q.startsWith("SELECT * FROM device"));
  assert.ok(lettura, `nessuna lettura del dispositivo: ${JSON.stringify(query)}`);
  assert.match(
    lettura,
    /FOR UPDATE$/,
    "senza il lucchetto due registrazioni simultanee dello stesso identificativo inseriscono entrambe, e il dispositivo resta murato a 401"
  );
  assert.equal(query[0], "BEGIN", "la lettura deve stare dentro la transazione");
  assert.ok(query.indexOf(lettura) > 0);
});

test("an update with no fields carries its own code", async () => {
  azzera();

  await assert.rejects(
    () => dao.updateWallet("w-1", {}),
    (e) => {
      assert.equal(e.code, serverErrors.CODICE_NESSUN_CAMPO);
      return true;
    }
  );
});

test("the last active wallet cannot be switched off, and says why", async () => {
  azzera();
  // La prima lettura trova il portafoglio, la seconda conta gli attivi del
  // dispositivo: uno solo, quindi il bersaglio e' l'ultimo.
  risposta = [{ id: "w-1", device_id: 42 }];

  await assert.rejects(
    () => dao.updateWallet("w-1", { is_active: 0 }),
    (e) => {
      assert.equal(e.code, serverErrors.CODICE_ULTIMO_PORTAFOGLIO_ATTIVO);
      return true;
    }
  );
});

test("the sync status of an address is written only for its own owner", async () => {
  azzera();
  risposta = { affectedRows: 1 };

  await dao.updateAddressTatumStatus(42, 55, "SYNCED");

  assert.equal(eseguite.length, 1);
  assert.match(eseguite[0].sql.replace(/\s+/g, " ").trim(), /WHERE id = \? AND id_utente = \?$/);
  assert.deepEqual(eseguite[0].params, ["SYNCED", 55, 42]);
});
