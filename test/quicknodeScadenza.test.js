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

require.cache[require.resolve("../src/sysLogger.js")] = {
  id: require.resolve("../src/sysLogger.js"),
  filename: require.resolve("../src/sysLogger.js"),
  loaded: true,
  exports: { logToDb: () => {} },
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
