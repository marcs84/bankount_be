// Vocabolario dei codici di errore.
//
// La regola e' una sola, e sta nel codice di stato prima che nel vocabolario.
// `hideInternalErrors` sostituisce il corpo di ogni risposta da 500 in su,
// quindi un codice dentro un 500 non raggiungerebbe mai il chiamante. I casi
// definitivi rispondono percio' 4xx e portano un `code`; quelli temporanei
// restano un 500 o un 503 che non ne ha.
//
//   `code` presente -> riprovare dara' sempre lo stesso esito
//   `code` assente  -> riprovare piu' tardi puo' riuscire
//
// Qui c'era anche una serie di costanti numeriche che viaggiavano nel campo
// `code_route`: due valevano lo stesso numero, tre non erano usate da nessuno,
// e nessun chiamante conosciuto le leggeva. Sono state rimosse insieme al
// campo. Il codice dell'eccezione sottostante viaggia ora in `internal_code`,
// che non lascia mai il server: vedi src/server/errorResponse.js.

// --- richiesta ------------------------------------------------------------
const CODICE_RICHIESTA_MALFORMATA = "BAD_REQUEST";
const CODICE_NESSUN_CAMPO = "NO_FIELDS";
// L'oggetto non esiste oppure non appartiene a chi lo chiede: le due cose sono
// deliberatamente indistinguibili.
const CODICE_NON_TROVATO = "NOT_FOUND";

// --- portafogli -----------------------------------------------------------
const CODICE_ULTIMO_PORTAFOGLIO_ATTIVO = "LAST_ACTIVE_WALLET";
const CODICE_ID_PORTAFOGLIO_ESISTENTE = "WALLET_ID_EXISTS";

// --- autenticazione -------------------------------------------------------
// Questi quattro rispondono 401 e dicono al chiamante quale rimedio ha senso:
// autenticarsi di nuovo (i primi tre) oppure smettere, perche' per questa
// installazione rifare il login non cambiera' niente (l'ultimo).
const CODICE_CREDENZIALI_NON_VALIDE = "INVALID_CREDENTIALS";
const CODICE_TOKEN_ASSENTE = "TOKEN_MISSING";
const CODICE_TOKEN_NON_VALIDO = "TOKEN_INVALID";
const CODICE_DISPOSITIVO_NON_RISOLTO = "DEVICE_UNKNOWN";

// --- webhook --------------------------------------------------------------
const CODICE_FIRMA_NON_VALIDA = "INVALID_SIGNATURE";

module.exports = {
  CODICE_RICHIESTA_MALFORMATA,
  CODICE_NESSUN_CAMPO,
  CODICE_NON_TROVATO,
  CODICE_ULTIMO_PORTAFOGLIO_ATTIVO,
  CODICE_ID_PORTAFOGLIO_ESISTENTE,
  CODICE_CREDENZIALI_NON_VALIDE,
  CODICE_TOKEN_ASSENTE,
  CODICE_TOKEN_NON_VALIDO,
  CODICE_DISPOSITIVO_NON_RISOLTO,
  CODICE_FIRMA_NON_VALIDA,
};
