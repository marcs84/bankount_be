const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// Nel sistema convivono due grafie per le stesse catene: `SOL` e `BNB` negli
// indirizzi e nelle transazioni, `SOLANA` e `BSC` nel catalogo dei token.
// La rotta del catalogo non traduceva, quindi una richiesta con la grafia
// corta usciva in un `WHERE blockchain IN ('SOL')` e rispondeva 200 con lista
// vuota: indistinguibile da "questa catena non ha token".
const stub = (relativo, exports) => {
  let risolto;
  try {
    risolto = require.resolve(path.join(__dirname, "..", relativo));
  } catch {
    risolto = require.resolve(relativo);
  }
  require.cache[risolto] = { id: risolto, filename: risolto, loaded: true, exports };
};

const catenaChiesta = [];
const registri = [];

stub("src/dao.js", {
  fetchTokenMetadata: async ({ chains }) => {
    catenaChiesta.push(chains);
    return { data: [], total: 0 };
  },
});

stub("src/service.js", { CATENE_CATALOGO: ["ETH", "BSC", "SOLANA", "BTC"] });

stub("src/sysLogger.js", {
  logToDb: (tipo, azione, dettagli, livello) => registri.push({ azione, dettagli, livello }),
});
stub("Helpers/sendNotification.js", { sendNotification: async () => ({}) });

// La rotta chiede il cambio euro a ogni corsa: senza questo la prova
// uscirebbe in rete e dipenderebbe da un servizio di terzi.
stub("axios", {
  get: async () => {
    throw new Error("nessuna rete nelle prove");
  },
  post: async () => ({ data: {} }),
});

// Il client Rango si costruisce all import del controller e chiede
// `axios.create`, che lo stub qui sopra non ha. Questa rotta non lo usa,
// quindi basta un guscio.
stub("rango-sdk-basic", { RangoClient: class {} });

const controllers = require("../src/controllers/controllers");

const fintaRisposta = () => {
  const res = { statusCode: null, payload: null };
  res.status = (codice) => {
    res.statusCode = codice;
    return res;
  };
  res.json = (corpo) => {
    res.payload = corpo;
    return res;
  };
  return res;
};

const chiedi = async (blockchains) => {
  const res = fintaRisposta();
  await controllers.fetchRangoMetadata({ query: { blockchains } }, res);
  return res;
};

test("translates the short chain spelling into the one the catalogue uses", async () => {
  catenaChiesta.length = 0;

  await chiedi("SOL");

  assert.deepEqual(catenaChiesta[0], ["SOLANA"], "SOL e' la grafia degli indirizzi, non quella del catalogo");
});

test("translates BNB into BSC as well", async () => {
  catenaChiesta.length = 0;

  await chiedi("BNB");

  assert.deepEqual(catenaChiesta[0], ["BSC"]);
});

test("leaves the spellings that are already right alone", async () => {
  catenaChiesta.length = 0;

  await chiedi("SOLANA,BSC,ETH,BTC");

  assert.deepEqual(catenaChiesta[0], ["SOLANA", "BSC", "ETH", "BTC"]);
});

test("accepts a mixed list, lower case and spaces included", async () => {
  catenaChiesta.length = 0;

  await chiedi(" sol , eth ");

  assert.deepEqual(catenaChiesta[0], ["SOLANA", "ETH"]);
});

test("records a chain it does not recognise, instead of answering an empty list in silence", async () => {
  registri.length = 0;

  await chiedi("POLYGON");

  const riga = registri.find((r) => r.azione === "controllers.fetchRangoMetadata.unknownChain");
  assert.ok(riga, "una grafia sconosciuta non deve restare senza traccia");
  assert.equal(riga.livello, "WARN");
  assert.deepEqual(riga.dettagli.sconosciute, ["POLYGON"]);
});

test("records nothing when every chain is known", async () => {
  registri.length = 0;

  await chiedi("SOL,BNB");

  assert.equal(
    registri.filter((r) => r.azione === "controllers.fetchRangoMetadata.unknownChain").length,
    0,
    "le grafie corte sono legittime: tradotte, non segnalate"
  );
});

test("still refuses a request without any chain", async () => {
  const res = await chiedi(undefined);

  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.result, false);
});
