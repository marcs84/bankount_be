const dao = require("../dao");
const sysLogger = require("../sysLogger");
const serverErrors = require("./serverErrors");

// Il token dice quale dispositivo sta chiamando. Ogni endpoint che agisce su
// oggetti di un utente parte da qui, non dall'identificatore inviato nella
// richiesta: quello lo sceglie il chiamante e non prova nulla.
const resolveDevice = async (req, res, next) => {
  try {
    const devices = await dao.verifyDeviceDetails(req.user.identifier);
    req.device = devices[0];
    return next();
  } catch (error) {
    // Qui arrivavano due guasti diversi e uscivano tutti e due come 401 muto.
    // "Questo dispositivo non e' risolvibile" e' definitivo: rifare il login
    // non cambia niente. "La lettura non e' riuscita" e' temporaneo, e
    // spacciarlo per definitivo fermerebbe la coda di sincronizzazione per
    // sempre durante un guasto del database.
    const definitivo = error && error.code === serverErrors.CODICE_DISPOSITIVO_NON_RISOLTO;

    sysLogger.logToDb(
      "SYSTEM_EVENT",
      "deviceContext.resolveDevice.failed",
      {
        path: req.path,
        definitivo,
        error: error && error.message ? error.message : String(error),
      },
      definitivo ? "WARN" : "ERROR"
    );

    if (definitivo) {
      return res.status(401).json({
        result: false,
        message: "Device not recognised",
        code: serverErrors.CODICE_DISPOSITIVO_NON_RISOLTO,
      });
    }

    return res.status(500).json({
      result: false,
      message: "Failed to resolve device",
      error: error && error.message ? error.message : String(error),
    });
  }
};

// Un oggetto che non appartiene al chiamante viene trattato come inesistente:
// distinguere "non tuo" da "non c'e'" direbbe a chi sonda quali identificativi
// sono validi.
// Il `code` accanto al messaggio dice a chi ritenta che qui non c'e' niente da
// ritentare: l'oggetto non e' suo o non esiste, e riprovare dara' sempre lo
// stesso esito. Il testo del messaggio resta quello che era.
const notFound = (res, message) =>
  res.status(404).json({
    result: false,
    message,
    code: serverErrors.CODICE_NON_TROVATO,
  });

module.exports = { resolveDevice, notFound };
