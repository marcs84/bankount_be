const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// Le funzioni della sincronizzazione non avevano nessuna prova: ne' syncWallets,
// ne' syncAddresses, ne' createWallet, ne' le due disattivazioni. Si cambiavano
// alla cieca. Qui si fissa prima quello che deve restare com'e' -- l'identita'
// presa dal token, i portafogli esistenti non toccati, l'inserimento che
// sopravvive a QuickNode irraggiungibile -- e poi quello che e' cambiato.
const stub = (relativo, exports) => {
  const risolto = require.resolve(path.join(__dirname, "..", relativo));
  require.cache[risolto] = { id: risolto, filename: risolto, loaded: true, exports };
};

const serverErrors = require("../src/server/serverErrors");

// Lo stato che ogni prova riscrive prima di chiamare il controller.
const finto = {
  portafogliDelDispositivo: [],
  indirizzoEsistente: null,
  esitoQuicknode: true,
  erroreCreazione: null,
  erroreAggiornamento: null,
  portafoglioDelDispositivo: true,
  nomeIndirizzoAggiornato: { id: 7 },
};

const chiamate = {
  updateWalletDuringSync: [],
  createWallet: [],
  insertAddress: [],
  storeAddressInQuicknode: [],
  updateAddressTatumStatus: [],
  setUnmatchedAddressesToInactive: [],
  setAllAddressesToInactive: [],
  updateAddressName: [],
  findDeviceDetails: [],
};

const azzera = () => {
  for (const chiave of Object.keys(chiamate)) {
    chiamate[chiave].length = 0;
  }
  finto.portafogliDelDispositivo = [];
  finto.indirizzoEsistente = null;
  finto.esitoQuicknode = true;
  finto.erroreCreazione = null;
  finto.erroreAggiornamento = null;
  finto.portafoglioDelDispositivo = true;
};

stub("src/dao.js", {
  getWalletsByDeviceId: async () => (finto.portafogliDelDispositivo.length ? finto.portafogliDelDispositivo : null),
  updateWalletDuringSync: async (id, aggiornamenti) => {
    chiamate.updateWalletDuringSync.push({ id, aggiornamenti });
  },
  createWallet: async (id, name, wallet_type, is_active, device_id, user_id) => {
    chiamate.createWallet.push({ id, name, wallet_type, is_active, device_id, user_id });
    if (finto.erroreCreazione) throw finto.erroreCreazione;
  },
  getWalletById: async (id) => ({ id, name: "qualunque" }),
  isWalletOwnedByDevice: async () => finto.portafoglioDelDispositivo,
  updateWallet: async () => {
    if (finto.erroreAggiornamento) throw finto.erroreAggiornamento;
  },
  getAddressByUserIdAndAddressAndChain: async () => finto.indirizzoEsistente,
  updateAddressStatus: async () => {},
  updateAddressTatumStatus: async (userId, addressId, status) => {
    chiamate.updateAddressTatumStatus.push({ userId, addressId, status });
  },
  setUnmatchedAddressesToInactive: async (userId, attivi) => {
    chiamate.setUnmatchedAddressesToInactive.push({ userId, attivi });
  },
  setAllAddressesToInactive: async (userId) => {
    chiamate.setAllAddressesToInactive.push(userId);
  },
  findMultipleAddressesByIds: async (ids) => ids.map((id) => ({ id })),
  updateAddressName: async (deviceId, walletId, addressId, nome) => {
    chiamate.updateAddressName.push({ deviceId, walletId, addressId, nome });
    return finto.nomeIndirizzoAggiornato;
  },
});

stub("src/service.js", {
  findDeviceDetails: async (identifier) => {
    chiamate.findDeviceDetails.push(identifier);
    return [{ id: 42, identifier }];
  },
  storeAddressInQuicknode: async (indirizzo) => {
    chiamate.storeAddressInQuicknode.push(indirizzo);
    return finto.esitoQuicknode;
  },
  insertAddress: async (payload) => {
    chiamate.insertAddress.push(payload[0]);
    return [900];
  },
});

stub("src/sysLogger.js", { logToDb: () => {} });
stub("Helpers/sendNotification.js", { sendNotification: async () => ({}) });

const controllers = require("../src/controllers/controllers");

const fintaRisposta = () => {
  const risposta = { statusCode: null, payload: null };
  risposta.status = (code) => {
    risposta.statusCode = code;
    return risposta;
  };
  risposta.json = (body) => {
    risposta.payload = body;
    return risposta;
  };
  return risposta;
};

// ---------------------------------------------------------------- da preservare

test("syncWallets takes the device from the token, never from the body", async () => {
  azzera();
  finto.portafogliDelDispositivo = [];
  const res = fintaRisposta();

  await controllers.syncWallets(
    { body: { user_id: 999, wallet_list: [{ id: "w-1", name: "Uno", wallet_type: "phone", is_active: 1 }] }, user: { identifier: "dispositivo-vero" } },
    res
  );

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.deepEqual(chiamate.findDeviceDetails, ["dispositivo-vero"]);
  assert.equal(chiamate.createWallet[0].device_id, 42, "il device_id viene dal token");
  assert.equal(chiamate.createWallet[0].user_id, 42, "e anche lo user_id, che non si sceglie dalla richiesta");
});

test("syncWallets does not let the client change a wallet it already has", async () => {
  azzera();
  finto.portafogliDelDispositivo = [{ id: "w-1", name: "Nome Del Server", wallet_type: "phone", is_active: 1 }];
  const res = fintaRisposta();

  await controllers.syncWallets(
    { body: { wallet_list: [{ id: "w-1", name: "Nome Del Client", wallet_type: "card", is_active: 0 }] }, user: { identifier: "d" } },
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(chiamate.createWallet.length, 0, "un portafoglio gia' noto non viene ricreato");
  assert.deepEqual(
    chiamate.updateWalletDuringSync[0].aggiornamenti,
    { name: "Nome Del Server", is_active: 1, wallet_type: "phone" },
    "la rotta riscrive i valori del database, non quelli del client: per i portafogli noti e' un no-op"
  );
});

test("syncWallets answers with the wallets read back from the database", async () => {
  azzera();
  finto.portafogliDelDispositivo = [{ id: "w-1", name: "Uno" }];
  const res = fintaRisposta();

  await controllers.syncWallets({ body: { wallet_list: [{ id: "w-1" }] }, user: { identifier: "d" } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload.data, [{ id: "w-1", name: "Uno" }], "senza questo elenco il 200 non diceva che cosa il server avesse conservato");
});

test("syncAddresses takes the device from the token", async () => {
  azzera();
  const res = fintaRisposta();

  await controllers.syncAddresses(
    { body: { userId: 999, addressList: [{ address: "0xuno", coin_type: "ETH", wallet_id: "w-1", address_name: "Primo", index: 0 }] }, device: { id: 42 } },
    res
  );

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(chiamate.insertAddress[0].user_id, 42);
});

test("an address is still stored when QuickNode refuses it", async () => {
  azzera();
  finto.esitoQuicknode = false;
  const res = fintaRisposta();

  await controllers.syncAddresses(
    { body: { addressList: [{ address: "0xuno", coin_type: "ETH", wallet_id: "w-1", address_name: "Primo", index: 0 }] }, device: { id: 42 } },
    res
  );

  assert.equal(res.statusCode, 200, "QuickNode irraggiungibile non deve far cadere la sincronizzazione");
  assert.equal(chiamate.insertAddress[0].tatumStatus, "NOT-SYNCED");
});

test("an empty address list still deactivates every address of the device", async () => {
  azzera();
  const res = fintaRisposta();

  await controllers.syncAddresses({ body: { addressList: [] }, device: { id: 42 } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(chiamate.setAllAddressesToInactive, [42]);
});

// ---------------------------------------------------------------- comportamento nuovo

test("retries the QuickNode registration of an address left behind", async () => {
  azzera();
  finto.indirizzoEsistente = { id: 55, tatumStatus: "NOT-SYNCED" };
  finto.esitoQuicknode = true;
  const res = fintaRisposta();

  await controllers.syncAddresses(
    { body: { addressList: [{ address: "0xuno", coin_type: "ETH", wallet_id: "w-1" }] }, device: { id: 42 } },
    res
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(chiamate.storeAddressInQuicknode, ["0xuno"], "l'indirizzo rimasto NOT-SYNCED va ripresentato");
  assert.deepEqual(chiamate.updateAddressTatumStatus, [{ userId: 42, addressId: 55, status: "SYNCED" }]);
});

test("a retry that fails again leaves the row as it was", async () => {
  azzera();
  finto.indirizzoEsistente = { id: 55, tatumStatus: "NOT-SYNCED" };
  finto.esitoQuicknode = false;
  const res = fintaRisposta();

  await controllers.syncAddresses(
    { body: { addressList: [{ address: "0xuno", coin_type: "ETH", wallet_id: "w-1" }] }, device: { id: 42 } },
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(chiamate.updateAddressTatumStatus.length, 0);
});

test("does not call QuickNode again for an address already registered", async () => {
  azzera();
  finto.indirizzoEsistente = { id: 55, tatumStatus: "SYNCED" };
  const res = fintaRisposta();

  await controllers.syncAddresses(
    { body: { addressList: [{ address: "0xuno", coin_type: "ETH", wallet_id: "w-1" }] }, device: { id: 42 } },
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(chiamate.storeAddressInQuicknode.length, 0, "chi e' gia' nella lista non va ripresentato a ogni sincronizzazione");
});

test("a malformed address list is a bad request, not a server fault", async () => {
  azzera();
  const res = fintaRisposta();

  await controllers.syncAddresses({ body: { addressList: "non-una-lista" }, device: { id: 42 } }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.code, serverErrors.CODICE_RICHIESTA_MALFORMATA);
  assert.equal(chiamate.insertAddress.length, 0, "niente deve essere scritto");
});

test("a missing wallet_id is a bad request, as the swagger always promised", async () => {
  azzera();
  const res = fintaRisposta();

  await controllers.updateWallet({ body: { updates: { name: "X" } }, device: { id: 42 } }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.code, serverErrors.CODICE_RICHIESTA_MALFORMATA);
});

test("a wallet of another device is not found, and says so with a code", async () => {
  azzera();
  finto.portafoglioDelDispositivo = false;
  const res = fintaRisposta();

  await controllers.updateWallet({ body: { wallet_id: "w-altrui", updates: { name: "X" } }, device: { id: 42 } }, res);

  assert.equal(res.statusCode, 404);
  assert.equal(res.payload.code, serverErrors.CODICE_NON_TROVATO);
});

test("an update with no fields is definitive, not a server fault", async () => {
  azzera();
  const errore = new Error("No fields to update");
  errore.code = serverErrors.CODICE_NESSUN_CAMPO;
  finto.erroreAggiornamento = errore;
  const res = fintaRisposta();

  await controllers.updateWallet({ body: { wallet_id: "w-1", updates: {} }, device: { id: 42 } }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.code, serverErrors.CODICE_NESSUN_CAMPO);
  assert.equal(res.payload.message, "No fields to update", "il messaggio viaggia nudo, senza il prefisso dei 500");
});

test("deactivating the last active wallet is a conflict, and retrying will not help", async () => {
  azzera();
  const errore = new Error("Atleast 1 wallet should be active");
  errore.code = serverErrors.CODICE_ULTIMO_PORTAFOGLIO_ATTIVO;
  finto.erroreAggiornamento = errore;
  const res = fintaRisposta();

  await controllers.updateWallet({ body: { wallet_id: "w-1", updates: { is_active: 0 } }, device: { id: 42 } }, res);

  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.code, serverErrors.CODICE_ULTIMO_PORTAFOGLIO_ATTIVO);
});

test("re-creating a wallet that already exists is a conflict with a code of its own", async () => {
  azzera();
  const errore = new Error("Wallet id already exists");
  errore.code = serverErrors.CODICE_ID_PORTAFOGLIO_ESISTENTE;
  finto.erroreCreazione = errore;
  const res = fintaRisposta();

  await controllers.createNewWallet(
    { body: { id: "w-1", name: "Uno", wallet_type: "phone", is_active: 1 }, device: { id: 42 } },
    res
  );

  assert.equal(res.statusCode, 409, "e' il caso di chi ritenta una creazione gia' riuscita");
  assert.equal(res.payload.code, serverErrors.CODICE_ID_PORTAFOGLIO_ESISTENTE);
});

test("the same conflict surfaces through the wallet sync too", async () => {
  azzera();
  const errore = new Error("Wallet id already exists");
  errore.code = serverErrors.CODICE_ID_PORTAFOGLIO_ESISTENTE;
  finto.erroreCreazione = errore;
  const res = fintaRisposta();

  await controllers.syncWallets({ body: { wallet_list: [{ id: "w-1", name: "Uno" }] }, user: { identifier: "d" } }, res);

  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.code, serverErrors.CODICE_ID_PORTAFOGLIO_ESISTENTE);
});

test("renaming an address without the required fields writes nothing", async () => {
  azzera();
  const res = fintaRisposta();

  await controllers.updateAddress({ body: { wallet_id: "w-1", address_id: 7 }, device: { id: 42 } }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.code, serverErrors.CODICE_RICHIESTA_MALFORMATA);
  assert.equal(chiamate.updateAddressName.length, 0);
});

test("an empty address name is a legitimate rename, not a missing field", async () => {
  azzera();
  const res = fintaRisposta();

  await controllers.updateAddress({ body: { wallet_id: "w-1", address_id: 7, address_name: "" }, device: { id: 42 } }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(chiamate.updateAddressName.length, 1);
});
