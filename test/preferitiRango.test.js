const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// Un preferito che Rango non riconosce non deve portarsi dietro la schermata.
//
// Rango risponde con un involucro anche quando l'indirizzo non lo conosce:
// l'oggetto c'e', `token` dentro e' nullo. La guardia guardava l'involucro,
// quindi leggere `.decimals` sollevava, e quel `throw` usciva dal ciclo dei
// preferiti fino al catch della rotta: 500 su **tutta** `/api/assets` per
// colpa di una riga sola. Con il 500 l'applicazione ripiega sulla cache, che
// mostra i preferiti appena tolti e non ha quelli appena messi.
// Si prova prima il percorso dentro il progetto, poi il pacchetto: qui si
// sostituiscono tutti e due, e `Helpers/` sta nel progetto pur non
// cominciando per punto.
const stub = (relativo, exports) => {
  let risolto;
  try {
    risolto = require.resolve(path.join(__dirname, "..", relativo));
  } catch {
    risolto = require.resolve(relativo);
  }
  require.cache[risolto] = { id: risolto, filename: risolto, loaded: true, exports };
};

const registri = [];
let rispostaToken = null;
const chiamateToken = [];

stub("rango-sdk-basic", {
  RangoClient: class {
    async tokenBalance() {
      return { balance: 1500000 };
    }
    async token(argomenti) {
      chiamateToken.push(argomenti);
      return rispostaToken;
    }
  },
});

stub("./src/dao.js", {
  filterAddresses: async () => [{ id: 1, coin_type: "SOL", address: "8Egwaj", wallet_id: "w-1" }],
  fetchBookmarkedTokens: async () => [
    { id: 117, token_id: "usdc-usd-coin", symbol: "USDC", chain: "SOL", asset_type: "SPL", address: "EbTKFza" },
  ],
  isWalletOwnedByDevice: async () => true,
  getWalletById: async (id) => ({ id }),
});

stub("./src/service.js", {
  getLatestCoinRates: async () => ({ solana: { usd: 200 } }),
  leggiSaldo: async () => ({ balance: 2, unitaBase: "2000000000", decimali: 9 }),
  convertCoinsToAmount: () => 400,
});

stub("./src/sysLogger.js", {
  logToDb: (tipo, azione, dettagli, livello) => registri.push({ azione, dettagli, livello }),
});
stub("Helpers/sendNotification.js", { sendNotification: async () => ({}) });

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

const chiedi = async (valuta) => {
  const res = fintaRisposta();
  await controllers.fetchAssets(
    { query: { wallet_id: "w-1", selected_currency: valuta, network: "MAINNET" }, device: { id: 42 } },
    res
  );
  return res;
};

test("answers even when Rango does not know a bookmarked token", async () => {
  registri.length = 0;
  rispostaToken = { token: null };

  const res = await chiedi("eur");

  assert.equal(res.statusCode, 200, `risposta inattesa: ${JSON.stringify(res.payload)}`);
  assert.equal(res.payload.result, true);
});

test("keeps the unknown token in the list instead of dropping it", async () => {
  registri.length = 0;
  rispostaToken = { token: null };

  const res = await chiedi("eur");

  const preferiti = res.payload.data.bookmarked_tokens;
  assert.equal(preferiti.length, 1, "il preferito deve restare nell'elenco");
  assert.equal(preferiti[0].symbol, "USDC");
  assert.equal(preferiti[0].balance.converted_balance, null, "senza prezzo non si inventa un controvalore");
});

test("records the unknown token, because it usually means a wrong address", async () => {
  registri.length = 0;
  rispostaToken = { token: null };

  await chiedi("eur");

  const riga = registri.find((r) => r.azione === "controllers.fetchAssets.tokenUnknownToRango");
  assert.ok(riga, "il caso non deve restare senza traccia");
  assert.equal(riga.livello, "WARN");
  assert.equal(riga.dettagli.token_symbol, "USDC");
  assert.equal(riga.dettagli.blockchain, "SOLANA", "la catena va tradotta prima di chiedere a Rango");
});

test("still converts the balance when Rango does know the token", async () => {
  registri.length = 0;
  rispostaToken = { token: { decimals: 6, usdPrice: 1 } };

  const res = await chiedi("usd");

  const preferito = res.payload.data.bookmarked_tokens[0];
  assert.equal(res.statusCode, 200);
  assert.equal(preferito.balance.balance, 1.5, "1500000 unita' base con sei decimali");
  assert.equal(preferito.balance.balance_units, "1500000", "le unita' intere si conservano prima di dividere");
  assert.equal(preferito.balance.balance_decimals, 6);
  assert.equal(preferito.balance.converted_balance, 1.5);
});

test("asks Rango with the long chain name, not the one the addresses use", async () => {
  chiamateToken.length = 0;
  rispostaToken = { token: { decimals: 6, usdPrice: 1 } };

  await chiedi("usd");

  assert.equal(chiamateToken[0].blockchain, "SOLANA", "SOL e' la grafia degli indirizzi, non quella di Rango");
});
