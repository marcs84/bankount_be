const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// Il ripasso notturno ripara gli indirizzi che QuickNode non ha mai accettato
// senza aspettare che qualcuno apra l'applicazione. Le cose che devono valere:
// una chiamata per indirizzo, la riga aggiornata solo quando l'indirizzo e'
// stato davvero accettato, il lucchetto preso, e soprattutto che una corsa con
// QuickNode giu' si fermi invece di consumare duecento scadenze da cinque
// secondi l'una.
const stub = (relativo, exports) => {
  const risolto = require.resolve(path.join(__dirname, "..", relativo));
  require.cache[risolto] = { id: risolto, filename: risolto, loaded: true, exports };
};

const finto = {
  daRegistrare: [],
  accetta: () => true,
};

const chiamate = {
  quicknode: [],
  segnati: [],
  lucchetti: [],
  limiti: [],
};

const registrati = [];

const azzera = () => {
  for (const chiave of Object.keys(chiamate)) chiamate[chiave].length = 0;
  registrati.length = 0;
  finto.daRegistrare = [];
  finto.accetta = () => true;
};

stub("src/dao.js", {
  getAddressesToRegister: async (limite) => {
    chiamate.limiti.push(limite);
    return finto.daRegistrare.slice(0, limite).map((address) => ({ address }));
  },
  setAddressRegistered: async (address) => {
    chiamate.segnati.push(address);
  },
});

stub("src/service.js", {
  storeAddressInQuicknode: async (address) => {
    chiamate.quicknode.push(address);
    return finto.accetta(address);
  },
});

stub("src/sysLogger.js", {
  logToDb: (tipo, azione, dettaglio, livello) => registrati.push({ tipo, azione, dettaglio, livello }),
});

class LucchettoOccupatoFinto extends Error {}

stub("src/lucchetto.js", {
  conLucchetto: async (nome, lavoro) => {
    chiamate.lucchetti.push(nome);
    return lavoro();
  },
  LucchettoOccupato: LucchettoOccupatoFinto,
});

const ripassoQuicknode = require("../src/ripassoQuicknode");

test("registers every address it was given, exactly once each", async () => {
  azzera();
  finto.daRegistrare = ["0xaaa", "0xbbb", "0xccc"];

  const esito = await ripassoQuicknode.ripassa({ origine: "prova" });

  assert.deepEqual(chiamate.quicknode, ["0xaaa", "0xbbb", "0xccc"]);
  assert.deepEqual(chiamate.segnati, ["0xaaa", "0xbbb", "0xccc"]);
  assert.equal(esito.registrati, 3);
  assert.equal(esito.falliti, 0);
  assert.equal(esito.trovati, 3);
});

test("does nothing at all when nothing is left behind", async () => {
  azzera();

  const esito = await ripassoQuicknode.ripassa();

  assert.equal(chiamate.quicknode.length, 0, "niente da fare non deve costare nessuna chiamata");
  assert.equal(esito.trovati, 0);
  assert.equal(esito.registrati, 0);
});

test("leaves the row alone when QuickNode does not accept", async () => {
  azzera();
  finto.daRegistrare = ["0xaaa"];
  finto.accetta = () => false;

  const esito = await ripassoQuicknode.ripassa();

  assert.equal(chiamate.quicknode.length, 1);
  assert.equal(chiamate.segnati.length, 0, "la riga resta NOT-SYNCED: la prossima corsa la ritrova");
  assert.equal(esito.falliti, 1);
  assert.equal(esito.registrati, 0);
});

test("gives up once the service is clearly down", async () => {
  // Con QuickNode giu' fallisce il primo come il duecentesimo, e ciascuno
  // costa cinque secondi: senza questa resa, una corsa buttata via un quarto
  // d'ora e poi ricominciava la notte dopo.
  azzera();
  finto.daRegistrare = Array.from({ length: 50 }, (_, i) => `0x${i}`);
  finto.accetta = () => false;

  const esito = await ripassoQuicknode.ripassa();

  assert.equal(chiamate.quicknode.length, ripassoQuicknode.FALLIMENTI_CONSECUTIVI_MAX);
  assert.equal(esito.interrotto, true);
  assert.equal(esito.trovati, 50, "l'esito dice quanti ce n'erano, non quanti ne ha provati");
  assert.equal(registrati[0].livello, "ERROR");
});

test("a success resets the patience", async () => {
  // Quattro fallimenti, uno buono, altri quattro: nessuna serie arriva a
  // cinque, quindi la corsa deve finirli tutti e nove.
  azzera();
  finto.daRegistrare = ["f1", "f2", "f3", "f4", "ok", "f5", "f6", "f7", "f8"];
  finto.accetta = (address) => address === "ok";

  const esito = await ripassoQuicknode.ripassa();

  assert.equal(chiamate.quicknode.length, 9);
  assert.equal(esito.interrotto, false);
  assert.equal(esito.registrati, 1);
  assert.equal(esito.falliti, 8);
});

test("runs under the cross-process lock", async () => {
  azzera();
  finto.daRegistrare = ["0xaaa"];

  await ripassoQuicknode.ripassa();

  assert.deepEqual(chiamate.lucchetti, [ripassoQuicknode.NOME_LUCCHETTO],
    "due istanze dietro lo stesso database farebbero il doppio delle chiamate a un servizio che si paga");
});

test("asks the database for no more than the configured batch", async () => {
  azzera();
  finto.daRegistrare = ["0xaaa"];

  await ripassoQuicknode.ripassa({ limite: 7 });
  assert.equal(chiamate.limiti.at(-1), 7);

  await ripassoQuicknode.ripassa();
  assert.equal(chiamate.limiti.at(-1), ripassoQuicknode.LIMITE_PREDEFINITO, "senza configurazione, il valore di scorta");
});

test("is on unless somebody turns it off on purpose", async () => {
  delete process.env.QUICKNODE_SWEEP_ENABLED;
  assert.equal(ripassoQuicknode.attivo(), true, "acceso di suo: la passata e' idempotente e tocca solo chi e' rimasto indietro");

  process.env.QUICKNODE_SWEEP_ENABLED = "";
  assert.equal(ripassoQuicknode.attivo(), true, "una variabile vuota non e' un rifiuto, e' una variabile vuota");

  process.env.QUICKNODE_SWEEP_ENABLED = "false";
  assert.equal(ripassoQuicknode.attivo(), false);

  delete process.env.QUICKNODE_SWEEP_ENABLED;
});

test("does not share its slot with the other nightly jobs", () => {
  // La notte e' piena: catalogo a mezzanotte, salvataggio alle 3:10,
  // purga dei registri alle 3:30. Due lotti di scritture nello stesso minuto
  // non servono a nessuno, e il primo valore scelto era proprio quello della
  // purga.
  const { RITENZIONE_CRON_PREDEFINITO } = require("../src/admin/adminConfig");

  assert.notEqual(
    ripassoQuicknode.PIANIFICAZIONE_PREDEFINITA,
    RITENZIONE_CRON_PREDEFINITO,
    "il ripasso non deve partire nello stesso minuto della purga dei registri"
  );
  assert.notEqual(ripassoQuicknode.PIANIFICAZIONE_PREDEFINITA, "0 0 * * *", "ne' insieme al catalogo");
});

test("reports the run so that a recovery that stops working can be seen", async () => {
  azzera();
  finto.daRegistrare = ["0xaaa", "0xbbb"];
  finto.accetta = (address) => address === "0xaaa";

  await ripassoQuicknode.ripassa({ origine: "prova" });

  assert.equal(registrati.length, 1);
  assert.equal(registrati[0].azione, "quicknode.ripasso.esito");
  assert.equal(registrati[0].dettaglio.origine, "prova");
  assert.equal(registrati[0].dettaglio.registrati, 1);
  assert.equal(registrati[0].dettaglio.falliti, 1);
  assert.equal(registrati[0].livello, "WARN", "qualcosa non e' andato: non e' una riga da INFO");
});
