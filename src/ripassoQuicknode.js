// Il ripasso degli indirizzi che QuickNode non ha mai accettato.
//
// Il recupero principale avviene altrove: quando il client ripassa i suoi
// indirizzi, `sync-address` ritenta la registrazione di quelli rimasti
// NOT-SYNCED. Ma quello aspetta che qualcuno apra l'applicazione, e nel
// frattempo l'indirizzo non e' nella lista che i webhook interrogano: una
// transazione in entrata non vista non si recupera dopo, perche' la cronologia
// si legge dal database e non dalla catena. Nella copia dei dati di produzione
// c'erano quattro indirizzi fermi da otto mesi e uno da cinque settimane.
//
// Questa passata ripara senza aspettare nessuno. E' sicura per costruzione:
// tocca solo le righe rimaste indietro, QuickNode scarta i duplicati -- 2753
// elementi, 2753 distinti, verificato -- e un indirizzo gia' registrato non
// viene nemmeno guardato.
const dao = require("./dao");
const service = require("./service");
const sysLogger = require("./sysLogger");
const { conLucchetto } = require("./lucchetto");

// Lo stesso lucchetto fra processi del catalogo: due istanze dietro lo stesso
// database farebbero la stessa passata, cioe' il doppio delle chiamate a un
// servizio che si paga.
const NOME_LUCCHETTO = "quicknode:ripasso";

const LIMITE_PREDEFINITO = 200;
// Le 4:10, perche' la notte e' gia' piena e le 3:30 erano occupate:
//
//   00:00         la sincronizzazione del catalogo, la piu' pesante
//   03:10-03:15   il salvataggio del database (con RandomizedDelaySec=5m)
//   03:30         la purga dei registri (RITENZIONE_CRON_PREDEFINITO)
//   04:10         questo
//
// Il salvataggio usa --single-transaction, quindi la sua fotografia sarebbe
// coerente comunque; e' la purga che non ha senso affiancare, perche'
// scrivono tutte e due a lotti sullo stesso database.
const PIANIFICAZIONE_PREDEFINITA = "10 4 * * *";

// Se QuickNode e' giu', fallisce il primo come il duecentesimo, e ciascuno
// costa cinque secondi di scadenza: duecento indirizzi sono un quarto d'ora
// buttato. Dopo cinque fallimenti di fila la corsa si ferma, e quella dopo
// ritrova le stesse righe dove le ha lasciate.
const FALLIMENTI_CONSECUTIVI_MAX = 5;

// Accesa di suo. Si spegne con QUICKNODE_SWEEP_ENABLED=false, non lasciando la
// variabile vuota: una passata che non parte perche' nessuno ha riempito un
// campo e' indistinguibile da una che non serve.
const attivo = () => process.env.QUICKNODE_SWEEP_ENABLED !== "false";

const pianificazione = () => process.env.QUICKNODE_SWEEP_CRON || PIANIFICAZIONE_PREDEFINITA;

const limiteConfigurato = () => {
  const letto = Number(process.env.QUICKNODE_SWEEP_LIMIT);
  return Number.isFinite(letto) && letto > 0 ? Math.floor(letto) : LIMITE_PREDEFINITO;
};

/// Ripresenta a QuickNode gli indirizzi mai accettati, con il lucchetto in
/// mano. Solleva `LucchettoOccupato` se un'altra corsa ce l'ha: chi chiama
/// decide se e' un guasto o un "ripassa domani".
const ripassa = async (opzioni = {}) => {
  const limite = Number.isFinite(opzioni.limite) && opzioni.limite > 0 ? Math.floor(opzioni.limite) : limiteConfigurato();
  const origine = opzioni.origine || "cron";

  return conLucchetto(NOME_LUCCHETTO, async () => {
    const righe = await dao.getAddressesToRegister(limite);
    const indirizzi = (righe || []).map((riga) => riga.address).filter(Boolean);

    let registrati = 0;
    let falliti = 0;
    let consecutivi = 0;
    let interrotto = false;

    for (const indirizzo of indirizzi) {
      const accettato = await service.storeAddressInQuicknode(indirizzo);

      if (accettato) {
        // Tutte le righe con quell'indirizzo, non una: la registrazione e' una
        // proprieta' dell'indirizzo nella lista, non del dispositivo che lo
        // possiede. Lo stesso indirizzo sta in piu' portafogli -- nella copia
        // di produzione uno compariva in 179 righe.
        await dao.setAddressRegistered(indirizzo);
        registrati++;
        consecutivi = 0;
        continue;
      }

      falliti++;
      consecutivi++;

      if (consecutivi >= FALLIMENTI_CONSECUTIVI_MAX) {
        interrotto = true;
        break;
      }
    }

    const esito = {
      origine,
      limite,
      trovati: indirizzi.length,
      registrati,
      falliti,
      interrotto,
    };

    // Il motivo di ogni singolo fallimento lo scrive gia'
    // `storeAddressInQuicknode`: qui si registra l'esito della corsa, che e'
    // l'unica riga da guardare per sapere se il recupero sta funzionando.
    sysLogger.logToDb(
      "SYSTEM_EVENT",
      "quicknode.ripasso.esito",
      esito,
      interrotto ? "ERROR" : falliti > 0 ? "WARN" : "INFO"
    );

    return esito;
  });
};

module.exports = {
  ripassa,
  attivo,
  pianificazione,
  limiteConfigurato,
  NOME_LUCCHETTO,
  LIMITE_PREDEFINITO,
  PIANIFICAZIONE_PREDEFINITA,
  FALLIMENTI_CONSECUTIVI_MAX,
};
