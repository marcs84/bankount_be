const sysLogger = require("../sysLogger");

// `internal_code` porta il codice dell'eccezione sottostante (`ER_DUP_ENTRY`,
// `ECONNREFUSED`, ...). Si chiama cosi' e non `code` apposta: `code` e' il
// contratto con il chiamante, questo e' la diagnosi, e finisce solo qui.
//
// I controller costruiscono le risposte di errore concatenando il messaggio
// dell'eccezione: nomi di tabella, frammenti di query e percorsi finivano cosi'
// al chiamante. Il dettaglio serve a chi gestisce il server, non a chi lo
// interroga: viene registrato e sostituito con una risposta neutra.
const MESSAGGIO_NEUTRO = "Internal server error";

const hideInternalErrors = (req, res, next) => {
  const inviaJson = res.json.bind(res);

  res.json = (body) => {
    if (res.statusCode < 500 || !body || typeof body !== "object") {
      return inviaJson(body);
    }

    sysLogger.logToDb(
      "SYSTEM_ERROR",
      "response.internalDetailWithheld",
      {
        path: req.originalUrl || req.path,
        method: req.method,
        status: res.statusCode,
        message: body.message ?? null,
        error: body.error ?? null,
        internal_code: body.internal_code ?? null,
      },
      "ERROR"
    );

    return inviaJson({ result: false, message: MESSAGGIO_NEUTRO });
  };

  next();
};

module.exports = { hideInternalErrors, MESSAGGIO_NEUTRO };
