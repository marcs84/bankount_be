const test = require("node:test");
const assert = require("node:assert/strict");

// La registrazione di un indirizzo nella lista di QuickNode non aveva scadenza,
// e la sincronizzazione la aspetta una volta per indirizzo, in fila. Se
// QuickNode appende invece di rifiutare, il client molla dopo dieci secondi
// mentre il server continua a scrivere: nessuno dei due sa piu' che cosa sia
// successo. Qui si prova che la chiamata ha un limite e che un limite superato
// non fa cadere la sincronizzazione.
const chiamate = [];
let prossimaRisposta = { data: { code: 200 } };

require.cache[require.resolve("axios")] = {
  id: require.resolve("axios"),
  filename: require.resolve("axios"),
  loaded: true,
  exports: {
    default: {
      post: async (url, corpo, config) => {
        chiamate.push({ url, corpo, config });
        if (prossimaRisposta instanceof Error) throw prossimaRisposta;
        return prossimaRisposta;
      },
      get: async () => ({ data: {} }),
      // Il client di Rango si costruisce al caricamento di service.js e vuole
      // la sua istanza: qui basta che esista.
      create: () => ({
        get: async () => ({ data: {} }),
        post: async () => ({ data: {} }),
        interceptors: { request: { use: () => {} }, response: { use: () => {} } },
      }),
    },
  },
};

const registrati = [];
require.cache[require.resolve("../src/sysLogger.js")] = {
  id: require.resolve("../src/sysLogger.js"),
  filename: require.resolve("../src/sysLogger.js"),
  loaded: true,
  exports: {
    logToDb: (tipo, azione, dettaglio, livello) => registrati.push({ tipo, azione, dettaglio, livello }),
  },
};

const service = require("../src/service");

test("the address registration cannot hang forever", async () => {
  chiamate.length = 0;
  prossimaRisposta = { data: { code: 200 } };

  const esito = await service.storeAddressInQuicknode("0xqualunque");

  assert.equal(esito, true);
  assert.equal(chiamate.length, 1);
  assert.ok(chiamate[0].config.timeout > 0, "senza scadenza la chiamata resta appesa quanto vuole il sistema operativo");
  assert.ok(
    chiamate[0].config.timeout <= 10000,
    "oltre i dieci secondi del client il server lavorerebbe per nessuno"
  );
  assert.ok("x-api-key" in chiamate[0].config.headers, "gli header restano dov erano: la scadenza si aggiunge, non li sostituisce");
});

test("a registration that times out does not break the synchronisation", async () => {
  chiamate.length = 0;
  const scaduta = new Error("timeout of 5000ms exceeded");
  scaduta.code = "ECONNABORTED";
  prossimaRisposta = scaduta;

  const esito = await service.storeAddressInQuicknode("0xqualunque");

  assert.equal(esito, false, "l'indirizzo viene scritto lo stesso, come NOT-SYNCED, e il ritentativo se ne rioccupa");
});

test("posts to the real list service when nothing is configured", async () => {
  chiamate.length = 0;
  delete process.env.QUICKNODE_LISTS_URL;
  prossimaRisposta = { data: { code: 200 } };

  await service.storeAddressInQuicknode("0xqualunque");

  assert.equal(chiamate[0].url, "https://api.quicknode.com/kv/rest/v1/lists");
  assert.equal(chiamate[0].corpo.key, "registered-addresses");
});

test("can be pointed elsewhere, which is the only way to try this live", async () => {
  // Senza questo l'unico modo di collaudare la registrazione dal vivo era
  // scrivere un indirizzo di prova nella lista dei clienti veri.
  chiamate.length = 0;
  process.env.QUICKNODE_LISTS_URL = "http://127.0.0.1:3999/kv/rest/v1/lists";
  prossimaRisposta = { data: { code: 200 } };

  await service.storeAddressInQuicknode("0xqualunque");

  assert.equal(chiamate[0].url, "http://127.0.0.1:3999/kv/rest/v1/lists");
  delete process.env.QUICKNODE_LISTS_URL;
});

test("records a refusal that arrives inside a 200", async () => {
  // Sesto modo di fallire, e l'unico che non lasciava traccia: trasporto a
  // posto, rifiuto nel corpo. Si usciva con `undefined` e senza registro.
  chiamate.length = 0;
  registrati.length = 0;
  prossimaRisposta = { data: { code: 400, msg: "Invalid list item" } };

  const esito = await service.storeAddressInQuicknode("0xqualunque");

  assert.equal(esito, false, "non e' true: l'indirizzo resta NOT-SYNCED");
  assert.equal(registrati.length, 1, "il rifiuto non deve piu' essere silenzioso");
  assert.equal(registrati[0].azione, "service.storeAddressInQuicknode.refused");
  assert.equal(registrati[0].dettaglio.code, 400);
  assert.equal(registrati[0].dettaglio.msg, "Invalid list item");
});

test("tells a refusal apart from an unreachable service", async () => {
  registrati.length = 0;
  prossimaRisposta = { data: { code: 402, msg: "Payment required" } };
  await service.storeAddressInQuicknode("0xqualunque");
  const rifiuto = registrati[0].azione;

  registrati.length = 0;
  prossimaRisposta = new Error("connect ECONNREFUSED 127.0.0.1:443");
  await service.storeAddressInQuicknode("0xqualunque");
  const irraggiungibile = registrati[0].azione;

  assert.notEqual(rifiuto, irraggiungibile, "nel registro i due casi devono restare distinguibili");
});
