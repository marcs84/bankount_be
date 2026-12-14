const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const fetch = require("node-fetch");
const sysLogger = require("./sysLogger");
const { conLucchetto, LucchettoOccupato } = require("./lucchetto");

// Le regole sui nomi dei file delle icone stanno tutte da una parte: le usa
// chi scrive la cache e chi la serve, e devono essere le stesse.
const icone = require("./server/iconaToken");

// I codici che distinguono un fallimento definitivo da uno temporaneo: chi
// ritenta deve poterlo sapere da un campo e non dal testo di un messaggio.
const serverErrors = require("./server/serverErrors");

const TOKEN_METADATA_BATCH_SIZE = 500;
const TOKEN_IMAGE_TIMEOUT_MS = 5000;

// Quante immagini si scaricano insieme. Una per volta, su trentamila token,
// voleva dire ore: la prima passata non arrivava in fondo in una notte.
const ICONE_IN_PARALLELO = 8;

// Quanti fallimenti di fila prima di smettere con un host.
//
// Qui entra cio' che riguarda l'host: un guasto di rete, o uno di quegli
// stati che dopo tre tentativi dice ancora no. Una risposta definitiva --
// 404, 403, 410 -- riguarda la singola immagine e non entra.
//
// La soglia pesa quanto l'host. Cinque va bene per uno che serve dieci
// immagini; per uno che ne serve cinquemila cinque sono un minuto sfortunato,
// e spegnerlo costa le altre 4995. Quindi l'uno per cento delle sue immagini,
// fra un minimo di cinque e un tetto, perche' nemmeno il piu' grande merita
// trecento tentativi a vuoto.
const FALLIMENTI_PER_SPEGNERE_HOST = 5;
const FALLIMENTI_MASSIMI_PER_SPEGNERE_HOST = 60;
const QUOTA_PER_SPEGNERE_HOST = 0.01;

// Gli stati che non sono un no, ma un "non adesso": l'host risponde e chiede
// tempo. Si riprova la stessa immagine, con una pausa che raddoppia.
const STATI_DA_RIPROVARE = new Set([408, 425, 429, 500, 502, 503, 504]);
const TENTATIVI_SE_RALLENTA = 3;
const ATTESA_BASE_SE_RALLENTA_MS = 1000;
const ATTESA_MASSIMA_SE_RALLENTA_MS = 15000;

// La seconda passata va piano per scelta: quello che riprova e' esattamente
// cio' che era andato male in fretta.
const PARALLELE_IN_RIPESCA = 2;

// Quanti host e quanti motivi per host finiscono nel registro.
const MOTIVI_PER_REGISTRO = 15;
const MOTIVI_PER_HOST = 6;

// Il nome del lucchetto che impedisce due sincronizzazioni insieme. Lo
// conosce solo questo file: chi altro lo prendesse si bloccherebbe a vicenda
// senza che si capisca perche'.
const LUCCHETTO_CATALOGO = "bankount:sync_token_metadata";

const SQL_INSERIMENTO_STAGING = `INSERT INTO token_metadata_staging
  (blockchain, symbol, name, isPopular, chainId, address, decimals, image, blockchainImage, usdPrice, supportedSwappers)
  VALUES ?`;

// Quanto puo' dimagrire il catalogo in una sola corsa prima che si rifiuti di
// sostituire quello in servizio. Sette decimi lasciano passare un giorno in
// cui il fornitore sfoltisce, e fermano la risposta mutilata.
const RAPPORTO_MINIMO_CATALOGO = 0.7;

const rapportoMinimoCatalogo = () => {
  const scelto = Number.parseFloat(process.env.TOKEN_METADATA_MIN_RATIO);
  if (!Number.isFinite(scelto) || scelto < 0 || scelto > 1) return RAPPORTO_MINIMO_CATALOGO;
  return scelto;
};

const passkeyMatches = (stored, provided) => {
  if (typeof stored !== "string" || typeof provided !== "string") return false;

  const a = Buffer.from(stored, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;

  return crypto.timingSafeEqual(a, b);
};

const logDbError = (action, error, meta = {}) => {
  try {
    sysLogger.logToDb(
      "DB_QUERY_ERROR",
      action,
      {
        error: error && error.message ? error.message : String(error),
        ...meta,
      },
      "ERROR"
    );
  } catch (e) {}
};

const getUserByVerificationToken = (token) => {
  const query = `SELECT * FROM utenti WHERE token_verifica = ?`;

  return new Promise((resolve, reject) => {
    connection.query(query, [token], (error, results) => {
      if (error) {
        reject("Error retrieving user by verification token: " + error.message);
        return;
      }

      if (results.length === 1) {
        const user = {
          id: results[0].id,
          email: results[0].email,
          password: results[0].password,
          masternode: results[0].masternode,
        };
        resolve(user);
      } else {
        reject("User not found for the given verification token.");
      }
    });
  });
};

const filterTransactions = (data) => {
  const { limit, offset, wallet_id, start_date, end_date, search, chain, network_type, device_id } = data;

  try {
    // Una transazione appartiene al dispositivo se uno dei due indirizzi
    // coinvolti e' fra i suoi: il legame passa dagli indirizzi, non dalla
    // colonna wallet_id della transazione, cosi' due dispositivi che
    // condividono la stessa seed vedono lo stesso movimento senza doverlo
    // duplicare.
    let body = `
            FROM
                transactions t
            WHERE EXISTS (
                SELECT 1
                FROM addresses a
                JOIN wallet w ON w.id = a.wallet_id
                WHERE a.id_utente = ?
                  AND (a.address = t.from_address OR a.address = t.destination_address)
                  {{WALLET_SCOPE}}
            )
            `;

    // Initialize the parameters array with the `device_id` first
    let params = [device_id];

    // Dynamically add conditions for each filter if provided
    if (wallet_id) {
      // Il portafoglio e' indicato: lo stato attivo non c'entra piu'. Chiederlo
      // in aggiunta rendeva la cronologia vuota ogni volta che il flag sul
      // server restava indietro rispetto a quello scelto sul telefono, e il
      // sintomo era indistinguibile da "questo portafoglio non ha movimenti".
      body = body.replace("{{WALLET_SCOPE}}", "AND a.wallet_id = ?");
      params.push(wallet_id);
    } else {
      // Senza portafoglio indicato si intende quello in uso, e qui lo stato
      // attivo e' l'unica cosa che dice quale sia.
      body = body.replace("{{WALLET_SCOPE}}", "AND w.is_active = 1");
    }

    if (start_date && end_date) {
      body += " AND t.data_insert BETWEEN ? AND ?";
      params.push(start_date, end_date);
    }

    if (search) {
      body += " AND (t.from_address LIKE CONCAT('%', ?, '%') OR t.destination_address LIKE CONCAT('%', ?, '%'))";
      params.push(search, search);
    }

    if (chain && chain != "ALL") {
      body += " AND t.chain = ?";
      params.push(chain);
    }

    if (network_type) {
      body += " AND t.network_type = ?";
      params.push(network_type);
    }

    // Il totale va calcolato prima di impaginare, altrimenti riporta la
    // dimensione della pagina e chi consuma l'API non sa quante pagine restano.
    const countQuery = `SELECT COUNT(*) AS total ${body}`;
    const countParams = [...params];

    let query = `SELECT t.* ${body} ORDER BY t.id DESC `;

    // Add LIMIT and OFFSET if provided
    if (limit) {
      query += " LIMIT ?";
      params.push(limit);
    }

    if (offset) {
      query += " OFFSET ?";
      params.push(offset * limit);
    }

    return new Promise((resolve, reject) => {
      connection.query(query, params, async (error, transactions) => {
        if (error) {
          logDbError("dao.filterTransactions.mainQuery", error, { query, params });
          reject("Error querying the transactions: " + error.message);
          return;
        }
        
        //for wallet address in each transaction check if from address belongs to it or destination address, and accordingly assign the transaction_type
        const walletAddresses = await new Promise((resolve, reject) => {
          const walletQuery = `SELECT * FROM addresses WHERE wallet_id = ?`;
          connection.query(walletQuery, [wallet_id], (error, results) => {
            if (error) {
              logDbError("dao.filterTransactions.walletAddresses", error, {
                query: walletQuery,
                params: [wallet_id],
              });
              reject("Error querying wallet addresses: " + error.message);
              return;
            }
            resolve(results);
          });
        });

        const totalCount = await new Promise((resolveCount, rejectCount) => {
          connection.query(countQuery, countParams, (countError, countRows) => {
            if (countError) {
              logDbError("dao.filterTransactions.countQuery", countError, {
                query: countQuery,
                params: countParams,
              });
              rejectCount("Error counting the transactions: " + countError.message);
              return;
            }
            resolveCount(countRows && countRows.length ? countRows[0].total : 0);
          });
        });

        // Le catene EVM scrivono lo stesso indirizzo in due grafie: la tabella
        // degli indirizzi conserva la forma con checksum EIP-55, mentre le
        // transazioni arrivano dal webhook tutte in minuscolo. Confrontarle
        // alla lettera lasciava ogni movimento ETH e BNB senza tipo. Le altre
        // catene usano base58, dove le maiuscole distinguono indirizzi diversi
        // e vanno quindi confrontate cosi' come sono.
        const perConfronto = (indirizzo) =>
          typeof indirizzo === "string" && indirizzo.startsWith("0x") ? indirizzo.toLowerCase() : indirizzo;

        const walletAddressesMap = walletAddresses.map((addressObj) => perConfronto(addressObj.address));
        transactions = transactions.map((tx) => {
          const inviata = walletAddressesMap.includes(perConfronto(tx.from_address));
          const ricevuta = walletAddressesMap.includes(perConfronto(tx.destination_address));
          // Quando entrambi gli indirizzi appartengono al wallet i fondi non lo
          // lasciano: il movimento e' un trasferimento interno, non un invio.
          tx.transaction_type = inviata && ricevuta ? "self-transfer" : inviata ? "outgoing" : ricevuta ? "incoming" : null;
          return tx;
        });
        resolve({ transactions, totalCount });
      });
    });
  } catch (error) {
    throw error;
  }
};

const getAddressByAddress = (cointype, address) => {
  return new Promise((resolve, reject) => {
    // Lo stesso indirizzo puo' comparire per piu' dispositivi che condividono
    // la seed: l'ordinamento rende stabile quale riga fornisce i metadati,
    // che con la lettura basata sugli indirizzi non determinano piu' chi vede
    // la transazione.
    const query = `SELECT * FROM addresses WHERE cointype = ? AND address LIKE ? ORDER BY id ASC`;
    connection.query(query, [cointype, `%${address}%`], (error, results) => {
      if (error) {
        reject("Error querying the address: " + error.message);
        return;
      }
      // Se esiste l'indirizzo. Piu' righe sono la norma, non un'anomalia: lo
      // stesso indirizzo compare per ogni portafoglio che lo possiede, e
      // l'ORDER BY qui sopra sta proprio a rendere stabile quale fornisce i
      // metadati. Pretendere una riga sola faceva cadere nel ramo "non
      // trovato" tutti gli indirizzi condivisi.
      if (results && results.length >= 1) {
        const addressRecord = {
          id: results[0].id,
          cointype: results[0].cointype,
          path: results[0].path,
          address: results[0].address,
          idUtente: results[0].id_utente,
          index: results[0].index,
          start_block: results[0].start_block,
          wallet_id: results[0].wallet_id,
        };
        resolve(addressRecord);
      } else {
        // Non trovato: null, non un oggetto vuoto. Chi chiama controlla
        // `== null`, e un oggetto vuoto superava il controllo per poi
        // presentarsi come un record con tutti i campi indefiniti.
        resolve(null);
      }
    });
  });
};

const getAllMatchingAddresses = (address, chain) => {
  return new Promise((resolve, reject) => {
    // Confronto esatto, non `LIKE '%indirizzo%'`: la ricerca per sottostringa
    // impediva di usare l'indice su `address` e, in linea di principio,
    // faceva corrispondere un indirizzo contenuto in un altro.
    const query = `SELECT addresses.*, device.selected_language, device.device_token FROM addresses JOIN device ON addresses.id_utente = device.id WHERE address = ? AND addresses.cointype = ? AND device.is_active=?`;
    connection.query(query, [address, chain, 1], (error, results) => {
      if (error) {
        reject("Error querying the address: " + error.message);
        return;
      }
      resolve(results);
    });
  });
};

const buildTransactionResponse = (row) => ({
  id: row.id,
  chain: row.chain,
  token: row.token,
  logo: row.logo,
  from_address: row.from_address,
  destination_address: row.destination_address,
  tx: row.tx,
  amount: row.amount,
  data_insert: row.data_insert,
  block_number: row.block_number,
  network_type: row.network_type,
  tx_status: row.tx_status,
});

const insertTransactionNew = ({
  isHistoryReceivedFromWebhook,
  chain,
  chain_id,
  network_type,
  block_number,
  gas,
  gas_price,
  type,
  block_hash,
  input,
  from_address,
  destination_address,
  tx,
  amount,
  logo = null,
  token = null,
  usd_price = null,
}) => {
  return new Promise((resolve, reject) => {
    // Un movimento e' identificato dalla transazione e dai due indirizzi, non
    // dal wallet che lo osserva: dispositivi diversi che condividono un
    // indirizzo aggiornano la stessa riga invece di crearne una propria.
    const query = `SELECT * FROM transactions WHERE tx = ? AND from_address = ? AND destination_address = ? AND network_type = ?`;
    const selectParams = [tx, from_address, destination_address, network_type];
    connection.query(query, selectParams, (err, results) => {
      if (err) {
        logDbError("dao.insertTransactionNew.selectExisting", err, {
          query: query,
          params: selectParams,
        });
        return reject(new Error("Error while inserting transaction data : " + err.message));
      }

      if (results.length) {
        const existingId = results[0].id;
        // Le due sorgenti conoscono porzioni diverse del movimento: l'app lo
        // annuncia appena trasmesso, il webhook lo osserva incluso in un blocco.
        // Ogni colonna conserva il valore gia' presente quando chi scrive non ha
        // il dato, cosi' l'ordine di arrivo non cambia il risultato. Solo il
        // webhook puo' promuovere lo stato a confermato.
        const query = `UPDATE transactions SET chain = COALESCE(?, chain), chain_id = COALESCE(?, chain_id), block_number = COALESCE(?, block_number), gas = COALESCE(?, gas), gas_price = COALESCE(?, gas_price), type = COALESCE(?, type), block_hash = COALESCE(?, block_hash), input = COALESCE(?, input), amount = COALESCE(?, amount), tx_status = COALESCE(?, tx_status), token = COALESCE(?, token), logo = COALESCE(?, logo), usd_price = COALESCE(?, usd_price) WHERE id = ?`;
        const values = [
          chain ?? null,
          chain_id ?? null,
          block_number ?? null,
          gas ?? null,
          gas_price ?? null,
          type ?? null,
          block_hash ?? null,
          input ?? null,
          amount ?? null,
          isHistoryReceivedFromWebhook ? "success" : null,
          token ?? null,
          logo ?? null,
          usd_price ?? null,
          existingId,
        ];

        connection.query(
          query,
          values,
          (error) => {
            if (error) {
              logDbError("dao.insertTransactionNew.updateExisting", error, { query: query, values });
              return reject(new Error("Error while inserting transaction data : " + error.message));
            }

            const selectQuery = `SELECT * FROM transactions WHERE id = ?`;
            connection.query(selectQuery, [existingId], (error, rows) => {
              if (error || rows.length === 0) {
                const errToUse = error || new Error("No rows");
                logDbError("dao.insertTransactionNew.fetchUpdated", errToUse, {
                  query: selectQuery,
                  params: [existingId],
                });
                return reject(new Error("Error while fetching updated transaction data : " + errToUse.message));
              }

              return resolve(buildTransactionResponse(rows[0]));
            });
          }
        );
      } else {
        const query = `INSERT INTO transactions(chain, chain_id, network_type, block_number, gas, gas_price, type, block_hash, input, from_address, destination_address, tx, amount, data_insert, tx_status, token, logo, usd_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        const values = [
          chain,
          chain_id,
          network_type,
          block_number,
          gas,
          gas_price,
          type,
          block_hash,
          input,
          from_address,
          destination_address,
          tx,
          amount,
          new Date(),
          isHistoryReceivedFromWebhook ? "success" : "pending", // tx_status will be 'success' if the transaction is received from webhook, otherwise 'pending',
          token,
          logo,
          usd_price,
        ];
        connection.query(
          query,
          values,
          (error, result) => {
            if (error) {
              logDbError("dao.insertTransactionNew.insertNew", error, { query: query, values });
              return reject(new Error("Error while inserting transaction : " + error.message));
            }

            const insertedId = result.insertId;
            const selectQuery = `SELECT * FROM transactions WHERE id = ?`;
            connection.query(selectQuery, [insertedId], (error, rows) => {
              if (error || rows.length === 0) {
                const errToUse = error || new Error("No rows");
                logDbError("dao.insertTransactionNew.fetchInserted", errToUse, {
                  query: selectQuery,
                  params: [insertedId],
                });
                return reject(new Error("Error while fetching inserted data : " + errToUse.message));
              }

              return resolve(buildTransactionResponse(rows[0]));
            });
          }
        );
      }
    });
  });
};

const insertTransactionNotification = (user_id, wallet_id, notification_title, notification_body, chain) => {
  return new Promise((resolve, reject) => {
    const query = `INSERT INTO transaction_notifications(user_id, wallet_id, notification_title, notification_body, chain) VALUES (?, ?, ?, ?, ?)`;
    const values = [user_id, wallet_id, notification_title, notification_body, chain];
    connection.query(
      query,
      values,
      (error, results) => {
        if (error) {
          logDbError("dao.insertTransactionNotification", error, { query: query, params: values });
          return reject(new Error("Error while inserting transaction notification : " + error.message));
        }

        return resolve(results);
      }
    );
  });
};

const getAddressesByUserIdAndCoinType = (id_utente, cointype) => {
  const queryAddresses = "SELECT * FROM addresses WHERE id_utente = ? AND cointype = ? ORDER BY `index`";

  return new Promise((resolve, reject) => {
    connection.query(queryAddresses, [id_utente, cointype], (error, results) => {
      if (error) {
        logDbError("dao.getAddressesByUserIdAndCoinType", error, { query: queryAddresses, params: [id_utente, cointype] });
        reject("Failed to get addresses.");
      } else {
        resolve(results);
      }
    });
  });
};

// const getMasternode = () => {
//   const queryInsertMasternode = "UPDATE utenti SET masternode = ? WHERE id = ?";

//   return new Promise((resolve, reject) => {
//     connection.query(queryInsertMasternode, [masternode, id_utente], (error, results) => {
//       if (error) {
//         reject("Failed to update masternode.");
//       } else {
//         resolve(results);
//       }
//     });
//   });
// };

const activateUser = (id_utente) => {
  const querySelectTokenData = "UPDATE utenti SET stato = 1 WHERE id = ?";

  return new Promise((resolve, reject) => {
    connection.query(querySelectTokenData, [id_utente], (error, results) => {
      if (error) {
        reject("Failed to update data.");
      } else {
        resolve(true);
      }
    });
  });
};

const isAddressOwnedByUser = (id_utente, address, cointype) => {
  return new Promise(async (resolve, reject) => {
    let query = `
        SELECT COUNT(*) > 0 AS address_belongs_to_user
        FROM addresses
        WHERE id_utente = ? AND address = ?;`;

    let moneroObj;
    if (cointype === "XMR") {
      moneroObj = (await getAddressesByUserIdAndCoinType(id_utente, cointype))[0].address;
    }
    let addressParam = cointype === "XMR" ? moneroObj : address;

    connection.query(query, [id_utente, addressParam], (error, results) => {
      if (error) {
        reject("Error during address ownership check: " + error.message);
      } else {
        resolve(results[0].address_belongs_to_user === 1);
      }
    });
  });
};

const registraOVerificaDispositivo = (identifier, passkey, device_token, selected_language) => {
  return new Promise((resolve, reject) => {
    connection.getConnection((err, conn) => {
      if (err) return reject(new Error("Failed to acquire DB connection: " + err.message));

      conn.beginTransaction((err) => {
        if (err) {
          conn.destroy();
          return reject(new Error("Transaction start error: " + err.message));
        }

        // `FOR UPDATE` e non una lettura semplice: la transazione c'era gia' ma
        // la SELECT non bloccava niente, cosi' due registrazioni simultanee
        // dello stesso identificativo non si vedevano a vicenda e inserivano
        // entrambe. Da li' `verifyDeviceDetails`, che risolve solo con
        // esattamente una riga, risponde 401 su ogni rotta per sempre e il
        // client non ha rimedio. Riprodotto prima della correzione: dodici
        // richieste insieme producevano cinque righe attive.
        const checkQuery = `SELECT * FROM device WHERE identifier = ? AND is_active=1 FOR UPDATE`;

        conn.query(checkQuery, [identifier], (error, results) => {
          if (error) {
            return conn.rollback(() => {
              conn.destroy(); // 🔥 key fix
              reject(new Error("Failed to retrieve device: " + error.message));
            });
          }

          if (results.length) {
            if (!passkeyMatches(results[0].passkey, passkey)) {
              return conn.rollback(() => {
                conn.release();
                const authError = new Error("Invalid credentials");
                authError.code = "ER_INVALID_CREDENTIALS";
                reject(authError);
              });
            } else {
              conn.query(
                `UPDATE device SET device_token = ?, selected_language = ?
                 WHERE id = ? AND is_active = 1`,
                [device_token, selected_language, results[0].id],
                (updateError) => {
                  if (updateError) {
                    return conn.rollback(() => {
                      conn.destroy();
                      reject(new Error("Failed to update device token: " + updateError.message));
                    });
                  }

                  conn.commit((err) => {
                    if (err) {
                      return conn.rollback(() => {
                        conn.destroy();
                        reject(new Error("Transaction commit error: " + err.message));
                      });
                    }

                    conn.release();
                    resolve(results[0].id);
                  });
                }
              );
            }
          } else {
            conn.query(
              `INSERT INTO device (identifier, passkey, device_token)
               VALUES (?, ?, ?)`,
              [identifier, passkey, device_token],
              (insertError, result) => {
                if (insertError) {
                  conn.destroy();
                  const err = new Error("Failed to register device");
                  // Il codice vero serve a chi decide se ritentare: due
                  // registrazioni simultanee dello stesso identificativo si
                  // bloccano a vicenda sul lucchetto dell'intervallo e una
                  // delle due esce in stallo, che e' un caso passeggero. Prima
                  // ogni errore dell'inserimento veniva etichettato
                  // ER_DUP_ENTRY, e la causa spariva.
                  err.code = insertError.code || "ER_DUP_ENTRY";
                  err.causa = insertError.message;
                  return reject(err);
                }

                conn.commit((err) => {
                  if (err) {
                    return conn.rollback(() => {
                      conn.destroy();
                      reject(err);
                    });
                  }

                  conn.release();
                  resolve(result.insertId);
                });
              }
            );
          }
        });
      });
    });
  });
};

// Due registrazioni simultanee dello stesso identificativo prendono entrambe il
// lucchetto dell'intervallo -- fra loro sono compatibili -- e poi si scontrano
// sull'inserimento: una vince, l'altra esce in stallo. L'invariante e' salvo in
// ogni caso, perche' nessuna riga doppia viene creata, ma senza questo secondo
// tentativo chi perde riceverebbe un errore per qualcosa che nel frattempo e'
// riuscito. Al secondo giro la riga c'e' e la registrazione diventa un accesso
// normale. Un solo ritentativo: se fallisce anche quello non e' contesa.
const ERRORI_DI_CONTESA = new Set(["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT", "ER_DUP_ENTRY"]);

const verifyDevice = async (identifier, passkey, device_token, selected_language) => {
  try {
    return await registraOVerificaDispositivo(identifier, passkey, device_token, selected_language);
  } catch (error) {
    if (!ERRORI_DI_CONTESA.has(error && error.code)) {
      throw error;
    }
    sysLogger.logToDb(
      "SYSTEM_EVENT",
      "dao.verifyDevice.contesa",
      // Senza l'identificativo: non e' fra le chiavi che `redact` oscura, ma e'
      // l'identita' di un'installazione, e per capire una contesa bastano il
      // codice e il momento.
      { code: error.code, causa: error.causa ?? error.message },
      "WARN"
    );
    return await registraOVerificaDispositivo(identifier, passkey, device_token, selected_language);
  }
};

// Lo stesso indirizzo appartiene legittimamente a piu' portafogli dello stesso
// utente: due portafogli importati dalla stessa seed derivano gli stessi
// indirizzi, ed e' il caso di una carta e del telefono che la recupera. Il
// resto del sistema lo prevede gia' -- le transazioni si leggono per indirizzo
// con lo scopo del portafoglio applicato attraverso questa tabella, e i webhook
// si diramano su tutte le righe corrispondenti -- quindi l'unicita' va valutata
// per portafoglio, non per utente.
//
// Un doppione sullo stesso portafoglio non e' un errore: e' una ripetizione
// della stessa richiesta, e restituire la riga che c'e' gia' la rende
// ripetibile. Prima invece veniva rifiutata, e dentro un Promise.all il rifiuto
// abbatteva l'intero lotto lasciando inserito cio' che era passato prima.
const insertUserAddress = async (userData) => {
  const results = await Promise.all(
    userData.map((item) => {
      return new Promise((resolve, reject) => {
        // Senza portafoglio indicato non c'e' niente per cui restringere, e
        // `wallet_id = NULL` non corrisponderebbe a nessuna riga: si
        // inserirebbe senza alcun controllo. In quel caso si torna al
        // confronto per utente, che e' il piu' stretto dei due.
        const perPortafoglio = item.wallet_id !== undefined && item.wallet_id !== null;

        const selectQuery = perPortafoglio
          ? `SELECT * FROM addresses WHERE id_utente = ? AND address = ? AND cointype = ? AND wallet_id = ?`
          : `SELECT * FROM addresses WHERE id_utente = ? AND address = ? AND cointype = ?`;

        const matches = perPortafoglio
          ? [item.user_id, item.address, item.coin_type, item.wallet_id]
          : [item.user_id, item.address, item.coin_type];

        connection.query(selectQuery, matches, (error, resultData) => {
          if (error) {
            return reject(error);
          } else if (resultData.length >= 1) {
            resolve(resultData[0].id);
          } else {
            const values = [item.coin_type, item.address, item.address_name, item.user_id, item.index, item.tatumStatus, item.wallet_id];
            const query =
              "INSERT INTO addresses (cointype, address, address_name, id_utente, `index`, tatumStatus, wallet_id) VALUES (?, ?, ?, ?, ?, ?, ?)";
            connection.query(query, values, (error, result) => {
              if (error) {
                reject(error);
              } else if (result) {
                resolve(result.insertId);
              } else {
                reject("Failed to retrieve the created record's ID.");
              }
            });
          }
        });
      });
    })
  );
  return results;
};

const verifyDeviceDetails = (identifier) => {
  const query = `SELECT * FROM device WHERE identifier = ? AND is_active=1`;
  const queryParams = [identifier];
  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        // La lettura non e' riuscita: la domanda "questo dispositivo esiste?"
        // resta senza risposta. Nessun codice, perche' riprovare puo' riuscire.
        reject(new Error("Failed to retrieve device: " + error.message));
      } else if (results.length === 1) {
        resolve(results);
      } else {
        // Zero righe (dispositivo disattivato o mai registrato) oppure piu'
        // d'una (registrazione corrotta): il dispositivo non e' risolvibile e
        // riprovare dara' sempre lo stesso esito.
        const irrisolvibile = new Error("Failed to retrieve device");
        irrisolvibile.code = serverErrors.CODICE_DISPOSITIVO_NON_RISOLTO;
        reject(irrisolvibile);
      }
    });
  });
};

// `walletId` e' facoltativo per non cambiare il significato delle chiamate che
// non lo passano, ma chi sincronizza gli indirizzi deve passarlo: lo stesso
// indirizzo appartiene a piu' portafogli dello stesso utente, e cercarlo senza
// restringere trovava la riga di un altro portafoglio. La sincronizzazione ne
// concludeva che l'indirizzo c'era gia' e non registrava mai quelli del
// portafoglio nuovo, che restava senza indirizzi sul server.
const getAddressByUserIdAndAddressAndChain = (userId, address, chain, walletId) => {
  const perPortafoglio = walletId !== undefined && walletId !== null;

  const query = perPortafoglio
    ? `SELECT * FROM addresses WHERE id_utente = ? AND address = ? AND cointype = ? AND wallet_id = ?`
    : `SELECT * FROM addresses WHERE id_utente = ? AND address = ? AND cointype = ?`;

  const queryParams = perPortafoglio
    ? [userId, address, chain, walletId]
    : [userId, address, chain];

  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to retrieve address: " + error.message));
      }
      if (results.length === 0) {
        return resolve(null); // No matching user or address found
      }
      return resolve(results[0]); // Return the first matching row
    });
  });
};

const setAllAddressesToInactive = (userId) => {
  const query = `UPDATE addresses SET addressStatus = 'Inactive' WHERE id_utente = ?`;
  const queryParams = [userId];
  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to set all addresses to inactive: " + error.message));
      }
      resolve(results);
    });
  });
};

const updateAddressStatus = (userId, address, status) => {
  const query = `UPDATE addresses SET addressStatus = ? WHERE id_utente = ? AND address = ?`;
  const queryParams = [status, userId, address];
  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to update address status: " + error.message));
      }
      resolve(results);
    });
  });
};

// `tatumStatus` veniva scritto solo all'inserimento e non lo rileggeva nessuno:
// un indirizzo registrato mentre QuickNode non rispondeva restava
// `NOT-SYNCED` per sempre, quindi fuori dalla lista e invisibile ai webhook.
// Questa e' la via per rimetterlo a posto quando il ritentativo riesce.
// Gli indirizzi che QuickNode non ha mai accettato, per il ripasso notturno.
//
// DISTINCT perche' `tatumStatus` e' per riga e lo stesso indirizzo puo' stare
// in piu' portafogli: nella copia di produzione 878 righe per 314 indirizzi, e
// uno di loro compariva 179 volte. Registrarlo una volta basta.
//
// Senza filtro su `addressStatus`: quella colonna oggi oscilla, perche' il
// client sincronizza un portafoglio per volta mentre la disattivazione agisce
// su tutto il dispositivo. Filtrarci sopra salterebbe proprio gli indirizzi dei
// portafogli non selezionati, cioe' quelli che il ripasso esiste per riprendere.
const getAddressesToRegister = (limite) => {
  const query = `SELECT DISTINCT address FROM addresses
     WHERE tatumStatus IS NULL OR tatumStatus <> 'SYNCED'
     LIMIT ?`;
  const queryParams = [Number(limite)];
  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to list addresses to register: " + error.message));
      }
      resolve(results);
    });
  });
};

// Segna registrato un indirizzo, su tutte le righe che lo portano.
//
// Non e' ristretta per dispositivo di proposito, al contrario di
// `updateAddressTatumStatus`: li' si aggiorna la riga di un dispositivo dopo una
// sua richiesta, qui si prende atto che un indirizzo e' nella lista di
// QuickNode. Essere nella lista e' una proprieta' dell'indirizzo, non di chi lo
// possiede, e la lista e' una sola per tutti.
const setAddressRegistered = (address) => {
  const query = `UPDATE addresses SET tatumStatus = 'SYNCED' WHERE address = ?`;
  const queryParams = [address];
  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to mark address as registered: " + error.message));
      }
      resolve(results);
    });
  });
};

const updateAddressTatumStatus = (userId, addressId, status) => {
  const query = `UPDATE addresses SET tatumStatus = ? WHERE id = ? AND id_utente = ?`;
  const queryParams = [status, addressId, userId];
  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to update address sync status: " + error.message));
      }
      resolve(results);
    });
  });
};

const setUnmatchedAddressesToInactive = (userId, activeAddresses) => {
  const query = `UPDATE addresses SET addressStatus = 'Inactive' WHERE id_utente = ? AND address NOT IN (?)`;
  const queryParams = [userId, activeAddresses];
  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to set unmatched addresses to inactive: " + error.message));
      }
      resolve(results);
    });
  });
};

const createWallet = async (id, name, wallet_type, is_active, device_id, user_id) => {
  const query = `INSERT INTO wallet(id, name, wallet_type, is_active, device_id, user_id) VALUES (?, ?, ?, ?, ?, ?)`;
  const queryParams = [id, name, wallet_type, is_active, device_id, user_id];

  // Qui c'era un rifiuto se il dispositivo aveva gia' un portafoglio con lo
  // stesso nome. Non proteggeva nessun vincolo: l'unica chiave univoca della
  // tabella e' PRIMARY KEY (id), `updateWallet` il nome duplicato lo accetta
  // da sempre, e l'identita' del portafoglio e' l'id. In compenso faceva due
  // danni. Primo: un portafoglio creato mentre il server non rispondeva non
  // poteva piu' essere sincronizzato, perche' ogni tentativo moriva su quel
  // nome, e per il client era un buco permanente. Secondo: scattando prima
  // dell'INSERT fondeva due casi diversi -- il nome occupato e il ritentativo
  // di una creazione gia' riuscita -- nello stesso identico errore, cosi' che
  // nemmeno il registro del server permetteva di distinguerli.
  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        if (error.code === "ER_DUP_ENTRY") {
          // L'unica chiave univoca della tabella e' PRIMARY KEY (id): qui il
          // duplicato e' l'id, non il nome, e il messaggio diceva il
          // contrario. E' il caso di chi ritenta una creazione di cui non ha
          // mai saputo l'esito: il portafoglio c'e' gia', ed e' un fallimento
          // definitivo, non un guasto da riprovare.
          const esistente = new Error("Wallet id already exists");
          esistente.code = serverErrors.CODICE_ID_PORTAFOGLIO_ESISTENTE;
          return reject(esistente);
        }
        return reject(new Error("Failed to create wallet : " + error.message));
      }
      connection.query("UPDATE wallet SET is_active = 0 WHERE device_id = ? AND id != ?", [device_id, id], (err, result) => {
        if (err) {
          return reject(new Error("Failed to create wallet : " + err.message));
        }
        return resolve(results);
      });
    });
  });
};

const updateWalletStatus = async (walletId, status) => {
  try {
    return new Promise((resolve, reject) => {
      //verify atleast and atmost 1 wallet for device should be active all the time
      connection.query(`SELECT * FROM wallet WHERE id = ?`, [walletId], (error, results) => {
        if (error) {
          return reject(new Error("Failed to update wallet: " + error.message));
        }
        //fetch all the wallets for this device
        if (status === 1) {
          // update all other wallets to be inactive
          connection.query(`UPDATE wallet SET is_active = 0 WHERE device_id = ?`, [results[0].device_id], (err, result) => {
            if (err) {
              return reject(new Error("Failed to update wallet: " + err.message));
            }
            //now update current wallet to active state
            connection.query(`UPDATE wallet SET is_active = 1 WHERE id = ?`, [walletId], (error, results) => {
              if (error) {
                return reject(new Error("Failed to update wallet: " + error.message));
              }
              return resolve(results);
            });
          });
        } else {
          connection.query(`SELECT * FROM wallet WHERE device_id = ? AND is_active = 1`, [results[0].device_id], (err, result) => {
            if (err) {
              return reject(new Error("Failed to update wallet: " + err.message));
            }
            if (result.length <= 1) {
              const ultimo = new Error("Atleast 1 wallet should be active");
              ultimo.code = serverErrors.CODICE_ULTIMO_PORTAFOGLIO_ATTIVO;
              return reject(ultimo);
            }
            connection.query(`UPDATE wallet SET is_active = 0 WHERE id = ?`, [walletId], (err, result) => {
              if (err) {
                return reject(new Error("Failed to update wallet: " + err.message));
              }
              return resolve(result);
            });
          });
        }
      });
    });
  } catch (error) {
    throw error;
  }
};

const updateWallet = async (wallet_id, updates) => {
  try {
    // Construct the SET clause dynamically based on the fields provided
    let setClause = [];
    let queryParams = [];

    if (updates.name != null) {
      setClause.push("name = ?");
      queryParams.push(updates.name);
    }
    if (updates.wallet_type != null) {
      setClause.push("wallet_type = ?");
      queryParams.push(updates.wallet_type);
    }
    if (updates.is_active != null) {
      // Checks for boolean value
      setClause.push("is_active = ?");
      queryParams.push(updates.is_active);
      return await updateWalletStatus(wallet_id, updates.is_active);
    }

    // If no fields are provided, return an error
    if (setClause.length === 0) {
      const nessunCampo = new Error("No fields to update");
      nessunCampo.code = serverErrors.CODICE_NESSUN_CAMPO;
      return Promise.reject(nessunCampo);
    }

    // Add walletId at the end of the queryParams
    queryParams.push(wallet_id);

    // Construct the final query
    const query = `UPDATE wallet SET ${setClause.join(", ")} WHERE id = ?`;

    return new Promise((resolve, reject) => {
      connection.query(query, queryParams, (error, result) => {
        if (error) {
          return reject(new Error("Failed to update wallet: " + error.message));
        }
        resolve(result);
      });
    });
  } catch (error) {
    throw error;
  }
};

const updateWalletDuringSync = async (wallet_id, updates) => {
  try {
    // Construct the SET clause dynamically based on the fields provided
    let setClause = [];
    let queryParams = [];

    if (updates.name != null) {
      setClause.push("name = ?");
      queryParams.push(updates.name);
    }
    if (updates.wallet_type != null) {
      setClause.push("wallet_type = ?");
      queryParams.push(updates.wallet_type);
    }
    if (updates.is_active != null) {
      // Checks for boolean value
      setClause.push("is_active = ?");
      queryParams.push(updates.is_active);
    }

    // If no fields are provided, return an error
    if (setClause.length === 0) {
      return Promise.reject(new Error("No fields to update"));
    }

    // Add walletId at the end of the queryParams
    queryParams.push(wallet_id);

    // Construct the final query
    const query = `UPDATE wallet SET ${setClause.join(", ")} WHERE id = ?`;

    return new Promise((resolve, reject) => {
      connection.query(query, queryParams, (error, result) => {
        if (error) {
          return reject(new Error("Failed to update wallet: " + error.message));
        }
        resolve(result);
      });
    });
  } catch (error) {
    throw new Error("Failed to update wallet during sync: " + error.message);
  }
};

const getWalletById = async (walletId) => {
  const query = `SELECT wallet.* FROM wallet JOIN device ON wallet.device_id = device.id WHERE wallet.id = ? AND device.is_active=1 ORDER BY wallet.created_at DESC`;
  const queryParams = [walletId];

  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to get wallet : " + error.message));
      }
      if (!results.length) {
        return resolve(null);
      }
      resolve(results[0]);
    });
  });
};

// Il wallet indicato nella richiesta va confermato prima di scriverci dentro:
// l'identificativo lo sceglie il chiamante.
const isWalletOwnedByDevice = (wallet_id, device_id) => {
  return new Promise((resolve, reject) => {
    const query = `SELECT 1 FROM wallet WHERE id = ? AND device_id = ? LIMIT 1`;
    connection.query(query, [wallet_id, device_id], (error, results) => {
      if (error) {
        logDbError("dao.isWalletOwnedByDevice", error, { query, params: [wallet_id, device_id] });
        return reject(new Error("Error while verifying wallet ownership : " + error.message));
      }
      resolve(results.length > 0);
    });
  });
};

const getWalletsByDeviceId = async (deviceId) => {
  const query = `SELECT wallet.* FROM wallet JOIN device ON wallet.device_id = device.id WHERE device_id = ? AND device.is_active=1 ORDER BY wallet.created_at DESC`;
  const queryParams = [deviceId];

  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to get wallets : " + error.message));
      }
      if (!results.length) {
        return resolve(null);
      }
      resolve(results);
    });
  });
};

const getWalletsByUserId = async (userId) => {
  const query = `SELECT wallet.* FROM wallet JOIN device ON wallet.device_id = device.id WHERE user_id = ? AND device.is_active=1 ORDER BY wallet.created_at DESC`;
  const queryParams = [userId];

  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to get wallets : " + error.message));
      }
      if (!results.length) {
        return resolve(null);
      }
      resolve(results);
    });
  });
};

const filterAddresses = (filters) => {
  let query =
    "SELECT id, cointype AS coin_type, address,address_name, id_utente AS user_id, `index`, start_block, tatumStatus AS tatum_status, addressStatus AS address_status, wallet_id  FROM addresses";
  let queryParams = [];
  if (filters) {
    query += " WHERE ";
    Object.keys(filters).map((filter, i) => {
      if (i > 0) {
        query += " AND ";
      }
      query += `${filter} = ?`;
      queryParams.push(filters[filter]);
    });
  }

  return new Promise((resolve, reject) => {
    connection.query(query, queryParams, (error, results) => {
      if (error) {
        return reject(new Error("Failed to get wallets : " + error.message));
      }
      if (!results.length) {
        return resolve(null);
      }
      resolve(results);
    });
  });
};

const findMultipleAddressesByIds = async (addressIds) => {
  const query =
    `SELECT id, cointype as coin_type, address, address_name, id_utente as user_id, ` +
    "`index`" +
    `, start_block, created_time, tatumStatus as tatum_status, addressStatus as address_status, wallet_id FROM addresses WHERE id IN (${addressIds.join(
      ", "
    )})`;
  return new Promise((resolve, reject) => {
    connection.query(query, [], (error, results) => {
      if (error) {
        return reject(new Error("Failed to fetch addresses : " + error.message));
      }
      if (!results.length) {
        return resolve(null);
      }
      return resolve(results);
    });
  });
};

const updateAddressName = async (user_id, wallet_id, address_id, address_name) => {
  const query = `UPDATE addresses SET address_name = ? WHERE id_utente = ? AND wallet_id = ? AND id = ?`;
  const matches = [address_name, user_id, wallet_id, address_id];
  return new Promise((resolve, reject) => {
    connection.query(query, matches, (error) => {
      if (error) {
        return reject(new Error("Failed to edit address name : " + error.message));
      }
      // La rilettura ripete il vincolo sul proprietario: se non restituisce
      // nulla l'indirizzo non e' del chiamante. Contare le righe modificate
      // non basterebbe, perche' rinominare con lo stesso nome non ne cambia.
      connection.query(
        "SELECT id, cointype AS coin_type, address,address_name, id_utente AS user_id, `index`, start_block, tatumStatus AS tatum_status, addressStatus AS address_status, wallet_id  FROM addresses WHERE id = ? AND id_utente = ? AND wallet_id = ?",
        [address_id, user_id, wallet_id],
        (error, results) => {
          if (error) {
            return reject(new Error("Failed to edit address name : " + error.message));
          }
          return resolve(results[0] ?? null);
        }
      );
    });
  });
};

const fetchRangoBlockchainData = async () => {
  return new Promise((resolve, reject) => {
    connection.query(`SELECT * FROM rango_blockchains`, [], (error, results) => {
      if (error) {
        return reject(new Error("Error while fetching rango blockchain data : " + error.message));
      }
      return resolve(results);
    });
  });
};

const bookmarkToken = async (token_id, wallet_id, user_id, name, symbol, rank, rev, type, chain, address, asset_type, logo) => {
  return new Promise((resolve, reject) => {
    const sql = `
      INSERT INTO bookmarked_tokens(token_id, wallet_id, user_id, name, symbol, \`rank\`, rev, \`type\`, chain, address, asset_type, logo)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1
        FROM bookmarked_tokens
        WHERE token_id = ? AND wallet_id = ? AND user_id = ? AND asset_type = ?
      )
    `;
    const params = [
      token_id,
      wallet_id,
      user_id,
      name,
      symbol,
      rank,
      rev,
      type,
      chain,
      address,
      asset_type,
      logo,
      token_id,
      wallet_id,
      user_id,
      asset_type,
    ];

    connection.query(sql, params, (error, results) => {
      if (error) {
        return reject(new Error(`Error while bookmark token : ${error.message}`));
      }

      if (results && results.insertId) {
        // Inserito ora: restituisci il record appena creato
        connection.query(`SELECT * FROM bookmarked_tokens WHERE id = ?`, [results.insertId], (err, result) => {
          if (err) {
            return reject(new Error(`Error while fetching bookmarked token : ${err.message}`));
          }
          return resolve(result[0]);
        });
      } else {
        // Esiste già: restituisci il record esistente
        connection.query(
          `SELECT * FROM bookmarked_tokens WHERE token_id = ? AND wallet_id = ? AND user_id = ? AND asset_type = ? LIMIT 1`,
          [token_id, wallet_id, user_id, asset_type],
          (err, result) => {
            if (err) {
              return reject(new Error(`Error while fetching bookmarked token : ${err.message}`));
            }
            return resolve(result[0]);
          }
        );
      }
    });
  });
};

const removeBookmarkedToken = async (id, user_id) => {
  return new Promise((resolve, reject) => {
    connection.query(`DELETE FROM bookmarked_tokens WHERE id = ? AND user_id = ?`, [id, user_id], (error, results) => {
      if (error) {
        return reject(new Error("Error while removing bookmarked token : " + error.message));
      }
      return resolve(results.affectedRows);
    });
  });
};

const fetchBookmarkedTokens = async (user_id, wallet_id) => {
  return new Promise((resolve, reject) => {
    connection.query(`SELECT * FROM bookmarked_tokens WHERE user_id = ? AND wallet_id = ?`, [user_id, wallet_id], (error, results) => {
      if (error) {
        return reject(new Error("Error while fetching bookmarked tokens : " + error.message));
      }
      return resolve(results);
    });
  });
};

const checkExistingCustomChainUrl = async (user_id, wallet_id, blockchain_name) => {
  return new Promise((resolve, reject) => {
    connection.query(
      `SELECT * FROM custom_urls WHERE user_id = ? AND wallet_id = ? AND blockchain_name = ?`,
      [user_id, wallet_id, blockchain_name],
      (error, results) => {
        if (error) {
          return reject(new Error("Error while fetching custom url : " + error.message));
        }
        if (results.length) {
          return resolve(results[0]);
        } else {
          return resolve(null);
        }
      }
    );
  });
};

const fetchCustomChainUrlsByWallet = async (user_id, wallet_id) => {
  return new Promise((resolve, reject) => {
    connection.query(`SELECT * FROM custom_urls WHERE user_id = ? AND wallet_id = ?`, [user_id, wallet_id], (err, results) => {
      if (err) {
        return reject(new Error("Error while fetching custom chain urls : ", err));
      }
      return resolve(results);
    });
  });
};

const storeCustomChainUrls = async (user_id, wallet_id, blockchain_name, node_url, explorer_url, crypto_currency_ticker, chain_id) => {
  return new Promise((resolve, reject) => {
    connection.query(
      `INSERT INTO custom_urls(user_id, wallet_id, blockchain_name, node_url, explorer_url, crypto_currency_ticker, chain_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [user_id, wallet_id, blockchain_name, node_url, explorer_url, crypto_currency_ticker, chain_id],
      (error, results) => {
        if (error) {
          return reject(new Error("Error while storing custom chain urls : " + error.message));
        }
        if (results.insertId) {
          connection.query(`SELECT * FROM custom_urls WHERE id = ?`, [results.insertId], (err, result) => {
            if (err) {
              return reject(new Error("Error while fetching custom chain url : " + error.message));
            }
            return resolve(result[0]);
          });
        } else {
          return resolve(null);
        }
      }
    );
  });
};

// La riga si aggiorna solo se appartiene al dispositivo che lo chiede: senza il
// vincolo su user_id un identificativo indovinato basta a dirottare il nodo di
// un altro wallet.
const updateCustomChainUrl = async (id, user_id, node_url, explorer_url) => {
  return new Promise((resolve, reject) => {
    const assignments = [];
    const values = [];

    if (node_url) {
      assignments.push("node_url = ?");
      values.push(node_url);
    }
    if (explorer_url) {
      assignments.push("explorer_url = ?");
      values.push(explorer_url);
    }
    if (!assignments.length) {
      return reject(new Error("No custom chain url field to update"));
    }

    const query = `UPDATE custom_urls SET ${assignments.join(", ")} WHERE id = ? AND user_id = ?`;
    values.push(id, user_id);

    connection.query(query, values, (error, results) => {
      if (error) {
        return reject(new Error("Error while updating custom chain url : " + error.message));
      }
      if (!results.affectedRows) {
        return resolve(null);
      }
      connection.query(`SELECT * FROM custom_urls WHERE id = ? AND user_id = ?`, [id, user_id], (err, result) => {
        if (err) {
          return reject(new Error("Error while fetching custom chain url : " + err.message));
        }
        return resolve(result[0] ?? null);
      });
    });
  });
};

const deleteCustomChainUrl = async (id, user_id) => {
  return new Promise((resolve, reject) => {
    connection.query(`DELETE FROM custom_urls WHERE id = ? AND user_id = ?`, [id, user_id], (error, results) => {
      if (error) return reject(new Error("Error while deleting custom chain url : " + error.message));
      return resolve(results.affectedRows);
    });
  });
};

const fetchDappsList = async (page, limit, key) => {
  return new Promise((resolve, reject) => {
    connection.query(`SELECT * FROM dapps_list WHERE title LIKE ? LIMIT ? OFFSET ?`, [`%${key}%`, limit, (page - 1) * limit], (err, results) => {
      if (err) {
        return reject(new Error("Error while fetching dapps list : " + err.message));
      }
      const data = { dappsList: results };
      connection.query(`SELECT COUNT(*) as count FROM dapps_list WHERE title LIKE ?`, [`%${key}%`], (error, result) => {
        const totalCount = result[0].count;
        data.totalPages = Math.ceil(totalCount / limit);
        data.totalCount = totalCount;
        data.page = page;
        data.limit = limit;
        data.hasNextPage = page < data.totalPages;

        return resolve(data);
      });
    });
  });
};

const fetchTransactionNotification = async (user_id, wallet_id, page, limit) => {
  return new Promise((resolve, reject) => {
    connection.query(
      `SELECT * FROM transaction_notifications WHERE user_id = ? AND wallet_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [user_id, wallet_id, limit, (page - 1) * limit],
      (err, results) => {
        if (err) {
          return reject(new Error("Error while fetching transaction notifications: " + err.message));
        }
        const data = { transactionNotifications: results };
        connection.query(
          `SELECT COUNT(*) as count FROM transaction_notifications WHERE user_id = ? AND wallet_id = ?`,
          [user_id, wallet_id],
          (error, result) => {
            const totalCount = result[0].count;
            data.totalPages = Math.ceil(totalCount / limit);
            data.totalCount = totalCount;
            data.page = page;
            data.limit = limit;
            data.hasNextPage = page < data.totalPages;

            return resolve(data);
          }
        );
      }
    );
  });
};

// Dimentica i portafogli indicati, e con loro i relativi indirizzi.
//
// Si tocca solo cio' che appartiene al dispositivo che lo chiede: gli
// identificativi arrivano dal client e non provano il possesso. Quelli non
// suoi vengono ignorati, non segnalati.
//
// Il possesso si verificava **solo** sulla riga di `wallet`: se quella non
// c'era si tornava zero e non si toccava nulla. Ma gli indirizzi possono
// esistere senza il portafoglio -- una creazione interrotta a meta' lascia
// la riga locale, e la sincronizzazione degli indirizzi li spinge qui senza
// chiedersi se il portafoglio sia mai arrivato. Quelle righe restavano per
// sempre, e la query che mira le notifiche non guarda il portafoglio:
// bastano gli indirizzi perche' una notifica parta. Osservato sul campo,
// quattro indirizzi di un portafoglio che non esisteva da nessuna parte.
//
// Per quelli il possesso si verifica su `addresses.id_utente`, che descrive
// lo stesso dispositivo di `wallet.device_id`: l'autorizzazione resta
// altrettanto stretta, e lo zero torna a significare "non ho niente di
// tuo".
//
// Restituisce per quanti dei portafogli richiesti il server ha dimenticato
// qualcosa: la riga, i suoi indirizzi, o soltanto gli indirizzi. Zero vuol
// dire "non ho niente di tuo", ed e' quello che il chiamante legge come 404.
const deleteWallets = (wallet_ids = [], device_id) => {
  return new Promise((resolve, reject) => {
    if (!Array.isArray(wallet_ids) || wallet_ids.length === 0) {
      return reject(new Error("wallet_ids must be a non-empty array."));
    }

    const segni = (n) => Array.from({ length: n }, () => "?").join(",");
    const interroga = (sql, params) =>
      new Promise((ris, rif) =>
        connection.query(sql, params, (error, dati) => (error ? rif(error) : ris(dati)))
      );

    (async () => {
      const posseduti = (
        await interroga(
          `SELECT id FROM wallet WHERE id IN (${segni(wallet_ids.length)}) AND device_id = ?`,
          [...wallet_ids, device_id]
        )
      ).map((row) => row.id);

      // Fra i richiesti, quelli che hanno indirizzi di questo dispositivo ma
      // nessuna riga di portafoglio.
      const conIndirizzi = (
        await interroga(
          `SELECT DISTINCT wallet_id FROM addresses WHERE wallet_id IN (${segni(
            wallet_ids.length
          )}) AND id_utente = ?`,
          [...wallet_ids, device_id]
        )
      ).map((row) => row.wallet_id);
      const orfani = conIndirizzi.filter((id) => id && !posseduti.includes(id));

      if (!posseduti.length && !orfani.length) return 0;

      await nellaTransazione(async (esegui) => {
        if (posseduti.length) {
          // Per un portafoglio posseduto si tolgono tutti i suoi indirizzi,
          // senza restringere per dispositivo: il portafoglio e' suo, e una
          // riga scritta con un `id_utente` diverso non va lasciata indietro.
          await esegui(
            `DELETE FROM addresses WHERE wallet_id IN (${segni(posseduti.length)})`,
            posseduti
          );
        }

        if (orfani.length) {
          await esegui(
            `DELETE FROM addresses WHERE wallet_id IN (${segni(
              orfani.length
            )}) AND id_utente = ?`,
            [...orfani, device_id]
          );
        }

        if (posseduti.length) {
          await esegui(
            `DELETE FROM wallet WHERE id IN (${segni(posseduti.length)})`,
            posseduti
          );
        }
      });

      return posseduti.length + orfani.length;
    })()
      .then(resolve)
      .catch((error) => {
        logDbError("dao.deleteWallets", error, { params: [...wallet_ids, device_id] });
        reject(error instanceof Error ? error : new Error("Error while deleting wallets : " + error));
      });
  });
};

// Esegue `lavoro` dentro una transazione, e la disfa se qualcosa va storto.
//
// Serve perche' la cancellazione tocca due tabelle: lasciare gli indirizzi
// senza il portafoglio e' proprio il guasto che si sta correggendo, quindi i
// due passi devono valere o cadere insieme.
const nellaTransazione = (lavoro) => {
  return new Promise((resolve, reject) => {
    connection.getConnection((err, conn) => {
      if (err) return reject(err);

      const esegui = (sql, params) =>
        new Promise((ris, rif) =>
          conn.query(sql, params, (error, dati) => (error ? rif(error) : ris(dati)))
        );

      const disfa = (error) =>
        conn.rollback(() => {
          conn.destroy();
          reject(error);
        });

      conn.beginTransaction((err) => {
        if (err) {
          conn.destroy();
          return reject(err);
        }

        lavoro(esegui)
          .then((esito) =>
            conn.commit((err) => {
              if (err) return disfa(err);
              conn.release();
              resolve(esito);
            })
          )
          .catch(disfa);
      });
    });
  });
};

const updateDeviceLanguage = (deviceId, selected_language) => {
  return new Promise((resolve, reject) => {
    connection.query(`UPDATE device SET selected_language = ? WHERE id = ?`, [selected_language, deviceId], (err, results) => {
      if (err) {
        return reject(err);
      }
      return resolve(results);
    });
  });
};

const udpateDeviceToken = (deviceId, device_token) => {
  return new Promise((resolve, reject) => {
    connection.query(`UPDATE device SET device_token = ? WHERE id = ?`, [device_token, deviceId], (err, results) => {
      if (err) {
        return reject(err);
      }
      return resolve(results);
    });
  });
};

const removeInvalidDeviceToken = (userId) => {
  return new Promise((resolve, reject) => {
    connection.query(`UPDATE device SET device_token = NULL WHERE id = ?`, [userId], (err, results) => {
      if (err) {
        return reject(err);
      }

      return resolve(results);
    });
  });
};

const removeDeviceTokenByToken = (deviceToken) => {
  return new Promise((resolve, reject) => {
    const query = `UPDATE device SET device_token = NULL WHERE device_token = ?`;
    connection.query(query, [deviceToken], (err, results) => {
      if (err) {
        logDbError("dao.removeDeviceTokenByToken", err, { query, params: [deviceToken] });
        return reject(err);
      }

      return resolve(results);
    });
  });
};

// Il disco, dietro cinque verbi. Le prove ne passano un altro, cosi' non
// dipendono da cosa c'e' davvero in public/token ne' lasciano file in giro.
const DISCO = {
  esiste: (percorso) => fs.existsSync(percorso),
  creaCartella: (percorso) => fs.mkdirSync(percorso, { recursive: true }),
  scrivi: (percorso, dati) => fs.writeFileSync(percorso, dati),
  elimina: (percorso) => fs.unlinkSync(percorso),
  elenca: (percorso) => (fs.existsSync(percorso) ? fs.readdirSync(percorso) : []),
  dimensione: (percorso) => {
    try {
      return fs.statSync(percorso).size;
    } catch (errore) {
      return 0;
    }
  },
};

/// Un guasto della rete, distinto da una risposta che dice no.
///
/// La differenza decide se vale la pena insistere con quell'host: un 404 e'
/// una risposta -- quell'immagine non c'e', le altre sullo stesso host si --
/// mentre un nome che non si risolve riguarda tutto l'host.
const erroreDiRete = (errore) => {
  if (!errore) return false;
  if (errore.name === "AbortError" || errore.name === "TimeoutError") return true;
  if (errore.type === "request-timeout" || errore.type === "system") return true;
  return typeof errore.code === "string" && errore.code !== "";
};

/// Un host che non esiste o non si risolve: non esistera' per i prossimi
/// dodicimila token, quindi si spegne al primo tentativo.
const nomeNonRisolto = (errore) =>
  !!errore && (errore.code === "ENOTFOUND" || errore.code === "EAI_AGAIN");

/// L'host di un indirizzo, o null se non e' un indirizzo.
const hostDiUrl = (url) => {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch (errore) {
    return null;
  }
};

/// Quanto aspettare quando l'host chiede di rallentare.
///
/// `Retry-After` arriva in secondi oppure come data. Di qualunque forma sia,
/// qui si legge solo per decidere una pausa: una data illeggibile vale come
/// assente invece di far saltare la richiesta.
const attesaRichiesta = (risposta) => {
  const intestazioni = risposta && risposta.headers;
  if (!intestazioni || typeof intestazioni.get !== "function") return null;
  const valore = intestazioni.get("retry-after");
  if (!valore) return null;

  const secondi = Number.parseInt(String(valore).trim(), 10);
  if (Number.isFinite(secondi) && secondi >= 0) return secondi * 1000;

  const quando = new Date(String(valore));
  if (Number.isNaN(quando.getTime())) return null;
  return Math.max(0, quando.getTime() - Date.now());
};

const attendiDavvero = (ms) => new Promise((risolvi) => setTimeout(risolvi, ms));

/// Il motivo di un fallimento, in una parola, per il registro.
const motivoDi = (errore) => {
  if (!errore) return "ignoto";
  if (Number.isFinite(errore.stato)) return `HTTP ${errore.stato}`;
  if (typeof errore.code === "string" && errore.code !== "") return errore.code;
  if (errore.name === "AbortError" || errore.name === "TimeoutError") return "scaduta";
  return "altro";
};

const sommaValori = (mappa) => {
  let totale = 0;
  for (const valore of mappa.values()) totale += valore;
  return totale;
};

/// Scarica nella cache le icone dei token, per quanto riesce.
///
/// Non solleva mai: un'icona che manca non e' un guasto del catalogo, e il
/// catalogo e' gia' stato scambiato quando questa parte. Restituisce il
/// conto di cio' che ha fatto e lo scrive nel registro.
const cacheTokenImages = async (tokens, opzioni = {}) => {
  const cartella = opzioni.cartella || icone.CARTELLA_ICONE;
  const scarica = opzioni.scarica || fetch;
  const disco = opzioni.disco || DISCO;
  const parallele = Number.isFinite(opzioni.parallele) ? opzioni.parallele : ICONE_IN_PARALLELO;
  const attendi = opzioni.attendi || attendiDavvero;
  const pota = opzioni.pota === true;
  const ripesca = opzioni.ripesca !== false;

  disco.creaCartella(cartella);

  // Quante immagini serve ciascun host. Serve per la soglia: spegnere un host
  // dopo cinque guasti ha senso se ne serve dieci, non se ne serve cinquemila.
  const immaginiPerHost = new Map();
  for (const t of tokens) {
    const host = hostDiUrl(t && t.image);
    if (host) immaginiPerHost.set(host, (immaginiPerHost.get(host) || 0) + 1);
  }

  const sogliaDiHost = (host) => {
    const quante = immaginiPerHost.get(host) || 0;
    return Math.max(
      FALLIMENTI_PER_SPEGNERE_HOST,
      Math.min(FALLIMENTI_MASSIMI_PER_SPEGNERE_HOST, Math.round(quante * QUOTA_PER_SPEGNERE_HOST))
    );
  };

  // Gli host spenti e, per ciascuno, i fallimenti di fila.
  //
  // Quel che conta e' cosa entra in questo contatore. Prima ci entrava
  // qualunque fallimento: un 404 diventava un errore senza `code`, arrivava
  // qui come se fosse stata la rete, e cinque indirizzi morti di fila su un
  // host che ne serve cinquemila bastavano a spegnerlo. E' cio' che e'
  // accaduto -- una corsa ne ha saltate 4992 dopo 58 tentativi.
  //
  // Ora la distinzione e' fra cio' che l'host dice di se' e cio' che dice di
  // un indirizzo: un 404 azzera il contatore, un 429 che resiste a tre
  // tentativi lo incrementa.
  const hostSpenti = new Set();
  const fallimentiDiFila = new Map();

  // Perche' sono fallite, per host. Senza questo, una corsa che salta
  // cinquemila immagini lascia detto soltanto *che* le ha saltate, e il
  // motivo si va a cercare sondando la produzione a mano.
  const motiviPerHost = new Map();

  const nuovoConto = () => ({
    scaricate: 0,
    presenti: 0,
    sostituite: 0,
    senzaUrl: 0,
    nonArchiviabili: 0,
    tipoIgnoto: 0,
    vuote: 0,
    vuoteRiprese: 0,
    fallite: 0,
    rallentate: 0,
    saltatePerHostSpento: 0,
  });

  const annotaMotivo = (host, errore) => {
    if (!host) return;
    if (!motiviPerHost.has(host)) motiviPerHost.set(host, new Map());
    const motivi = motiviPerHost.get(host);
    const motivo = motivoDi(errore);
    motivi.set(motivo, (motivi.get(motivo) || 0) + 1);
  };

  const segnaFallimento = (host, errore, conto) => {
    conto.fallite++;
    if (!host) return;
    annotaMotivo(host, errore);

    const stato = errore && errore.stato;

    if (Number.isFinite(stato)) {
      // Una risposta definitiva -- 404, 403, 410 -- riguarda quell'indirizzo
      // e non l'host: quell'immagine non c'e', le altre cinquemila si.
      // Quindi non solo non conta: azzera anche cio' che si era accumulato
      // prima. E' qui che stava il difetto -- un 404 arrivava come se fosse
      // stata la rete.
      if (!STATI_DA_RIPROVARE.has(stato)) {
        fallimentiDiFila.delete(host);
        return;
      }
      // Uno stato da riprovare, invece, e' arrivato fin qui *dopo* i
      // tentativi: non e' questa immagine che non c'e', e' l'host che
      // continua a dire no. Quello conta, altrimenti un host rotto si
      // riprova tre volte per ciascuna delle sue dodicimila immagini.
    } else {
      // Non ha risposto. Se non e' nemmeno la rete -- un disco pieno, un
      // corpo che non si legge -- non e' colpa dell'host e non lo spegne.
      if (!erroreDiRete(errore)) return;

      if (nomeNonRisolto(errore)) {
        hostSpenti.add(host);
        return;
      }
    }

    const quanti = (fallimentiDiFila.get(host) || 0) + 1;
    fallimentiDiFila.set(host, quanti);
    if (quanti >= sogliaDiHost(host)) hostSpenti.add(host);
  };

  /// Una richiesta, con la pazienza di aspettare chi dice "non ora".
  ///
  /// 429 e 503 non sono un no: sono un no *adesso*. Contarli come fallimenti
  /// vuol dire spegnere l'host proprio quando sta dicendo che basta andare
  /// piu' piano.
  const scaricaConPazienza = async (url, conto) => {
    let attesa = ATTESA_BASE_SE_RALLENTA_MS;

    for (let tentativo = 1; ; tentativo++) {
      const risposta = await scarica(url, { signal: AbortSignal.timeout(TOKEN_IMAGE_TIMEOUT_MS) });
      if (risposta && risposta.ok) return risposta;

      const stato = risposta ? risposta.status : null;
      if (!STATI_DA_RIPROVARE.has(stato) || tentativo >= TENTATIVI_SE_RALLENTA) {
        const errore = new Error(`HTTP ${stato}`);
        errore.stato = stato;
        throw errore;
      }

      const chiesta = attesaRichiesta(risposta);
      const quanto = Math.min(chiesta === null ? attesa : chiesta, ATTESA_MASSIMA_SE_RALLENTA_MS);
      conto.rallentate++;
      await attendi(quanto);
      attesa *= 2;
    }
  };

  const perToken = async (t, conto, rimandati) => {
    const url = t.image;
    if (!url) {
      conto.senzaUrl++;
      return;
    }

    const catena = icone.nomeCatena(t.blockchain);
    const identificatore = icone.identificatore(t.address);
    if (catena === null || identificatore === null) {
      // Un nome che non puo' diventare un pezzo di percorso non diventa un
      // file: prima questi venivano scritti e poi non si potevano servire.
      conto.nonArchiviabili++;
      return;
    }

    const host = hostDiUrl(url);
    if (host === null) {
      conto.nonArchiviabili++;
      return;
    }

    const estensioneAttesa = icone.estensioneDaUrl(url);
    const presente = icone.trovaIcona(identificatore, { catena, cartella, esiste: disco.esiste });

    // Ce l'abbiamo gia', e con l'estensione giusta. Se la sorgente non
    // dichiara l'estensione ci si tiene quella che c'e': non si riscarica
    // ogni notte un'immagine solo perche' il suo indirizzo non finisce con un
    // punto e tre lettere.
    //
    // Questo viene prima dell'host spento, e l'ordine conta per chi legge il
    // registro. Prima era il contrario: appena un host si spegneva, tutte le
    // sue immagini finivano in `saltatePerHostSpento`, comprese quelle che
    // stavano gia' sul disco. Una corsa ha scritto 4992 e il numero sembrava
    // il conto di cio' che mancava, mentre era il conto dei token di
    // quell'host -- due cose che si somigliano e portano a conclusioni
    // diverse. Cosi' invece quel campo dice una cosa sola: le immagini che
    // avremmo scaricato e non abbiamo scaricato.
    // Un file vuoto non vale come icona. Se ne e' trovato uno in archivio:
    // la sorgente aveva risposto 200 con un corpo di zero byte, e quei zero
    // byte erano stati scritti come se fossero un'immagine. Da li' in poi il
    // file esiste, quindi vale come "ce l'abbiamo gia'" e non si riscarica
    // mai piu': un'icona bianca per sempre, che non si ripara da sola.
    const vuoto =
      presente &&
      typeof disco.dimensione === "function" &&
      disco.dimensione(presente.percorso) === 0;

    if (presente && !vuoto && (estensioneAttesa === null || presente.percorso.endsWith(estensioneAttesa))) {
      conto.presenti++;
      return;
    }
    if (vuoto) conto.vuoteRiprese++;

    if (hostSpenti.has(host)) {
      conto.saltatePerHostSpento++;
      if (rimandati) rimandati.push(t);
      return;
    }

    try {
      const risposta = await scaricaConPazienza(url, conto);

      const estensione =
        estensioneAttesa ||
        icone.estensioneDaTipo(risposta.headers && risposta.headers.get ? risposta.headers.get("content-type") : null);

      // L'host ha risposto: qualunque cosa sia quel file, non e' colpa sua.
      fallimentiDiFila.delete(host);

      if (!estensione) {
        // Non sappiamo che cos'e'. Prima si salvava `.png` per tutto, e cio'
        // che non era un'immagine finiva in archivio con un nome che nessuno
        // avrebbe potuto servire.
        conto.tipoIgnoto++;
        return;
      }

      const corpo = Buffer.from(await risposta.arrayBuffer());

      // Zero byte non sono un'immagine. Scriverli vorrebbe dire creare il
      // file bianco che non si ripara da solo.
      if (corpo.length === 0) {
        conto.vuote++;
        return;
      }

      const cartellaCatena = path.join(cartella, catena);
      disco.creaCartella(cartellaCatena);
      disco.scrivi(path.join(cartellaCatena, `${identificatore}${estensione}`), corpo);
      conto.scaricate++;

      // Il doppione con l'altra estensione. La sorgente cambia formato -- lo
      // stesso indirizzo serviva `.png` e poi `.jpg` -- e prima il nuovo si
      // salvava accanto al vecchio: diecimila indirizzi avevano due file, e
      // chi legge prova `.png` per prima, quindi serviva per sempre il
      // vecchio.
      for (const altra of icone.ESTENSIONI) {
        if (altra === estensione) continue;
        const vecchio = path.join(cartellaCatena, `${identificatore}${altra}`);
        if (disco.esiste(vecchio)) {
          disco.elimina(vecchio);
          conto.sostituite++;
        }
      }
    } catch (errore) {
      segnaFallimento(host, errore, conto);
    }
  };

  // Otto per volta. Una per volta voleva dire, alla prima passata su
  // trentamila token, ore -- e ogni fallimento costa i cinque secondi della
  // scadenza.
  const passata = async (lista, conto, quante, rimandati = null) => {
    let prossimo = 0;
    const operaio = async () => {
      for (;;) {
        const indice = prossimo++;
        if (indice >= lista.length) return;
        await perToken(lista[indice], conto, rimandati);
      }
    };
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(quante, lista.length || 1)) }, operaio)
    );
  };

  const conto = nuovoConto();
  const rimandati = [];
  await passata(tokens, conto, parallele, rimandati);

  // La seconda occasione.
  //
  // Un host spento si porta dietro tutte le sue immagini, e mentre corre non
  // c'e' modo di sapere se l'ha spento un guasto vero o un minuto sfortunato.
  // Qui si riprova cio' che e' rimasto fuori, coi contatori azzerati e due
  // operai invece di otto: se l'host aveva solo fretta rientra tutto, se e'
  // morto muore di nuovo in pochi secondi.
  let ripescaConto = null;
  if (ripesca && rimandati.length > 0) {
    const spentiPrima = [...hostSpenti];
    hostSpenti.clear();
    fallimentiDiFila.clear();
    ripescaConto = nuovoConto();
    ripescaConto.provate = rimandati.length;
    ripescaConto.hostSpentiPrima = spentiPrima;
    await passata(rimandati, ripescaConto, PARALLELE_IN_RIPESCA);
  }

  const potatura = pota ? potaIconeOrfane(tokens, { cartella, disco }) : null;

  // I motivi, i piu' numerosi per primi e non tutti: questa riga finisce in
  // una colonna di testo, e quindici host dicono cio' che c'e' da dire.
  const motivi = {};
  for (const [host, conteggi] of [...motiviPerHost.entries()]
    .sort((a, b) => sommaValori(b[1]) - sommaValori(a[1]))
    .slice(0, MOTIVI_PER_REGISTRO)) {
    motivi[host] = Object.fromEntries(
      [...conteggi.entries()].sort((a, b) => b[1] - a[1]).slice(0, MOTIVI_PER_HOST)
    );
  }

  sysLogger.logToDb(
    "SYSTEM_EVENT",
    "dao.cacheTokenImages.completed",
    {
      ...conto,
      hostSpenti: [...hostSpenti],
      ...(Object.keys(motivi).length ? { motivi } : {}),
      ...(ripescaConto ? { ripesca: ripescaConto } : {}),
      ...(potatura ? { potatura } : {}),
    },
    conto.fallite > 0 ? "WARN" : "INFO"
  );

  return ripescaConto ? { ...conto, ripesca: ripescaConto } : conto;
};

/// Toglie dalla cache i file che il catalogo appena scambiato non riferisce.
///
/// Si lancia solo a richiesta (`--prune`) e solo a scambio riuscito: una
/// potatura che partisse dopo una corsa a meta' cancellerebbe le icone dei
/// token che non ha fatto in tempo a rileggere.
const potaIconeOrfane = (tokens, { cartella, disco }) => {
  const attesi = new Map();
  for (const t of tokens) {
    const catena = icone.nomeCatena(t.blockchain);
    const identificatore = icone.identificatore(t.address);
    if (catena === null || identificatore === null) continue;
    if (!attesi.has(catena)) attesi.set(catena, new Set());
    attesi.get(catena).add(identificatore);
  }

  const conto = { orfane: 0, estraneeAlFormato: 0, pianoVecchio: 0, errori: 0 };

  const togli = (percorso, voce) => {
    try {
      disco.elimina(percorso);
      conto[voce]++;
    } catch (errore) {
      conto.errori++;
    }
  };

  for (const [catena, identificatori] of attesi) {
    const cartellaCatena = path.join(cartella, catena);
    for (const nome of disco.elenca(cartellaCatena)) {
      const estensione = path.extname(nome).toLowerCase();
      const base = nome.slice(0, nome.length - estensione.length).toLowerCase();

      if (!icone.ESTENSIONI.includes(estensione)) {
        // Un file con un'estensione che non serviremmo mai: arrivava
        // dall'indirizzo della sorgente, copiato cosi' com'era.
        togli(path.join(cartellaCatena, nome), "estraneeAlFormato");
        continue;
      }
      if (!identificatori.has(base)) {
        togli(path.join(cartellaCatena, nome), "orfane");
      }
    }
  }

  // L'archivio piatto di prima, dove il nome del file era il solo indirizzo.
  // Si toglie un file solo quando la sua icona esiste gia' nella cartella di
  // una catena: finche' non c'e', quel file e' cio' che le versioni
  // dell'applicazione gia' installate stanno leggendo.
  for (const nome of disco.elenca(cartella)) {
    const estensione = path.extname(nome).toLowerCase();
    if (estensione === "") continue; // le cartelle delle catene
    const base = nome.slice(0, nome.length - estensione.length).toLowerCase();

    const sostituito = icone.CATENE.some((catena) =>
      icone.ESTENSIONI.some((e) => disco.esiste(path.join(cartella, catena, `${base}${e}`)))
    );
    if (sostituito) togli(path.join(cartella, nome), "pianoVecchio");
  }

  return conto;
};

const syncTokenMetaDataInDB = async (tokens, opzioni = {}) => {
  if (!tokens || tokens.length === 0) {
    return "No tokens to sync";
  }

  let rows = [];

  // -----------------------------------
  // 1️⃣ FIRST — Prepare rows
  // -----------------------------------
  for (const t of tokens) {
    try {
      // Qui i caratteri oltre il piano base -- le emoji nei simboli e nei
      // nomi, 32 token del catalogo -- venivano tolti prima di scrivere. Era
      // il meno peggio finche' la connessione parlava `utf8` a tre byte: il
      // server avrebbe scritto quattro punti di domanda al posto di ciascuno.
      // Ora la connessione e' `utf8mb4`, come le colonne, e il simbolo arriva
      // come il fornitore l'ha dato. Se qualche colonna restasse indietro, la
      // riga verrebbe rifiutata, saltata e contata, non mescolata in silenzio.
      rows.push([
        t.blockchain || null,
        t.symbol || null,
        t.name || null,
        t.isPopular ? 1 : 0,
        t.chainId || null,
        t.address || null,
        t.decimals ?? null,
        t.image || null,
        t.blockchainImage || null,
        t.usdPrice ?? null,
        JSON.stringify(t.supportedSwappers || []),
      ]);
    } catch (errLoop) {
      sysLogger.logToDb(
        "SYSTEM_ERROR",
        "dao.syncTokenMetaDataInDB.tokenLoopError",
        {
          tokenAddress: t && t.address ? t.address : null,
          chainId: t && t.chainId ? t.chainId : null,
          error: errLoop && errLoop.message ? errLoop.message : String(errLoop),
        },
        "ERROR"
      );
    }
  }

  if (rows.length === 0) return "No valid tokens to insert";

  const run = (sql, params) =>
    new Promise((res, rej) => connection.query(sql, params, (err, result) => (err ? rej(err) : res(result))));

  // Quanti token ha il catalogo in servizio. `null` vuol dire che non si e'
  // potuto sapere -- tabella assente alla prima corsa -- e allora non c'e'
  // niente con cui confrontarsi.
  const quantiAdesso = async () => {
    try {
      const righe = await run(`SELECT COUNT(*) AS n FROM token_metadata`);
      const n = righe && righe[0] ? Number(righe[0].n) : NaN;
      return Number.isFinite(n) ? n : null;
    } catch (errore) {
      return null;
    }
  };

  // Un lotto per volta, e se il database rifiuta il lotto si riprova riga per
  // riga.
  //
  // Un `INSERT` da cinquecento righe cade tutto intero per colpa di una sola:
  // un simbolo piu' lungo della colonna, un prezzo fuori scala, un carattere
  // che la connessione non sa portare. Con `STRICT_TRANS_TABLES` -- e il
  // server ce l'ha -- non c'e' troncamento silenzioso, c'e' il rifiuto. Senza
  // il secondo tentativo una riga malata buttava via l'intera corsa e il
  // catalogo restava quello del giorno prima.
  //
  // Se invece il lotto cade per un motivo che non e' la singola riga -- la
  // connessione che si chiude, il pacchetto troppo grande -- a cadere sono
  // tutte le righe: oltre un decimo del lotto si smette, perche' proseguire
  // vorrebbe dire scambiare un catalogo con cinquecento token in meno senza
  // che nessuno se ne accorga. Il decimo ha un minimo di una riga, altrimenti
  // su un lotto piccolo la regola non direbbe niente.
  const inserisciLotto = async (lotto) => {
    try {
      await run(SQL_INSERIMENTO_STAGING, [lotto]);
      return 0;
    } catch (errore) {
      const tetto = Math.max(1, Math.floor(lotto.length / 10));
      let scartate = 0;
      const motivi = [];

      for (const riga of lotto) {
        try {
          await run(SQL_INSERIMENTO_STAGING, [[riga]]);
        } catch (errorePerRiga) {
          scartate++;
          if (motivi.length < 5) {
            motivi.push({
              blockchain: riga[0],
              symbol: riga[1],
              address: riga[5],
              error: errorePerRiga && errorePerRiga.message ? errorePerRiga.message : String(errorePerRiga),
            });
          }
          if (scartate > tetto) {
            throw new Error(
              `batch rifiutato in blocco (${scartate} righe su ${lotto.length}): ` +
                (errore && errore.message ? errore.message : String(errore))
            );
          }
        }
      }

      sysLogger.logToDb(
        "SYSTEM_ERROR",
        "dao.syncTokenMetaDataInDB.rowRejected",
        {
          scartate,
          nelLotto: lotto.length,
          motivoDelLotto: errore && errore.message ? errore.message : String(errore),
          esempi: motivi,
        },
        "WARN"
      );

      return scartate;
    }
  };

  // -----------------------------------
  // 2️⃣ SECOND — Fill a staging table in batches
  // -----------------------------------
  //
  // Da qui in fondo si lavora con il lucchetto in mano: la tabella di scorta
  // ha un nome fisso, e due corse insieme -- la cron di mezzanotte e un
  // lancio a mano -- si butterebbero giu' la tabella a vicenda.
  const lavoro = async () => {
    try {
      // La guardia sul dimagrimento, prima di toccare qualunque cosa.
      //
      // Fino a ieri l'unico controllo era "almeno un token". Una risposta
      // degradata del fornitore -- una catena che non risponde, un guasto a
      // monte -- sostituiva trentamila righe con poche centinaia, e la ricerca
      // dei token restava mezza vuota fino alla notte dopo. Non e' un caso di
      // scuola: BTC in quel catalogo ha esattamente un token, quindi una
      // risposta con la sola BTC passava il controllo di prima.
      const inServizio = await quantiAdesso();
      const soglia = inServizio === null ? 0 : Math.floor(inServizio * rapportoMinimoCatalogo());

      if (inServizio !== null && rows.length < soglia) {
        if (opzioni.forza !== true) {
          throw new Error(
            `catalogo troppo piccolo: ${rows.length} token contro i ${inServizio} in servizio ` +
              `(minimo ${soglia}). Se il calo e' vero, rilancia con --force.`
          );
        }
        sysLogger.logToDb(
          "SYSTEM_EVENT",
          "dao.syncTokenMetaDataInDB.forced",
          { nuovi: rows.length, inServizio, soglia },
          "WARN"
        );
      }

      await run(`DROP TABLE IF EXISTS token_metadata_staging`);
      await run(`CREATE TABLE token_metadata_staging LIKE token_metadata`);

      let scartate = 0;
      for (let i = 0; i < rows.length; i += TOKEN_METADATA_BATCH_SIZE) {
        scartate += await inserisciLotto(rows.slice(i, i + TOKEN_METADATA_BATCH_SIZE));
      }

      // -----------------------------------
      // 3️⃣ THIRD — Swap it in atomically
      // -----------------------------------
      await run(`DROP TABLE IF EXISTS token_metadata_previous`);
      await run(
        `RENAME TABLE token_metadata TO token_metadata_previous, token_metadata_staging TO token_metadata`
      );
      await run(`DROP TABLE token_metadata_previous`);

      // -----------------------------------
      // 4️⃣ FOURTH — Cache the token images, best effort
      // -----------------------------------
      const esitoIcone = await cacheTokenImages(tokens, { pota: opzioni.pota === true });

      return {
        affectedRows: rows.length - scartate,
        scartate,
        inServizioPrima: inServizio,
        icone: esitoIcone,
      };
    } catch (err) {
      try {
        await run(`DROP TABLE IF EXISTS token_metadata_staging`);
      } catch (cleanupErr) {
        sysLogger.logToDb(
          "SYSTEM_ERROR",
          "dao.syncTokenMetaDataInDB.stagingCleanupFailed",
          { error: cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr) },
          "ERROR"
        );
      }
      throw new Error("Error inserting token metadata: " + err.message);
    }
  };

  try {
    return await conLucchetto(LUCCHETTO_CATALOGO, lavoro);
  } catch (errore) {
    // Lucchetto in mano a un'altra corsa: non e' un guasto, e soprattutto non
    // si pulisce niente -- la tabella di scorta che si vede e' quella che
    // l'altra corsa sta riempiendo.
    if (errore instanceof LucchettoOccupato) {
      sysLogger.logToDb(
        "SYSTEM_EVENT",
        "dao.syncTokenMetaDataInDB.skipped",
        { reason: errore.message },
        "WARN"
      );
      return { saltata: true, motivo: errore.message };
    }
    throw errore;
  }
};

// L'ordine ha bisogno di un criterio di spareggio.
//
// `isPopular` divide il catalogo in due mucchi, e il primo e' minuscolo: 32
// token popolari su 29.689. Dentro il mucchio grande l'ordine lo decideva il
// motore, cioe' poteva cambiare fra una pagina e l'altra: scorrendo l'elenco
// si vedevano righe ripetute e righe mai viste. Simbolo, indirizzo e catena
// insieme sono unici -- lo stesso indirizzo compare su due catene -- e non
// dipendono dagli `id`, che la sincronizzazione rigenera ogni notte.
const fetchTokenMetadata = ({ chains, search, limit, offset }) => {
  return new Promise((resolve, reject) => {
    const params = [];
    let where = "WHERE blockchain IN (?)";
    params.push(chains);

    if (search && search.trim() !== "") {
      where += `
        AND symbol LIKE ?
      `;
      params.push(`%${search}%`);
    }

    const sql = `
      SELECT 
        id,
        blockchain,
        symbol,
        name,
        isPopular,
        chainId,
        address,
        decimals,
        image,
        blockchainImage,
        usdPrice,
        supportedSwappers
      FROM token_metadata
      ${where}
      ORDER BY isPopular DESC, symbol ASC, address ASC, blockchain ASC
      LIMIT ? OFFSET ?
    `;
    params.push(limit, offset);

    const countSql = `SELECT COUNT(*) AS total FROM token_metadata ${where}`;

    connection.query(countSql, params.slice(0, params.length - 2), (err, countRows) => {
      if (err) return reject(err);

      const total = countRows[0]?.total || 0;

      connection.query(sql, params, (err, rows) => {
        if (err) return reject(err);

        // Parse swappers JSON
        rows.forEach((r) => {
          if (r.supportedSwappers) {
            try {
              r.supportedSwappers = JSON.parse(r.supportedSwappers);
            } catch {
              r.supportedSwappers = [];
            }
          }
        });

        resolve({ data: rows, total });
      });
    });
  });
};

module.exports = {

  getUserByVerificationToken,

  getAddressByAddress,
  getAllMatchingAddresses,

  insertTransactionNew,
  insertTransactionNotification,
  getAddressesByUserIdAndCoinType,

  filterTransactions,

  activateUser,

  isAddressOwnedByUser,

  verifyDevice,
  insertUserAddress,

  verifyDeviceDetails,

  updateAddressStatus,
  getAddressByUserIdAndAddressAndChain,
  setUnmatchedAddressesToInactive,
  setAllAddressesToInactive,
  createWallet,
  updateWallet,
  updateWalletDuringSync,
  getWalletById,
  getWalletsByDeviceId,
  isWalletOwnedByDevice,
  getWalletsByUserId,
  filterAddresses,
  findMultipleAddressesByIds,
  updateAddressName,

  fetchRangoBlockchainData,
  bookmarkToken,
  removeBookmarkedToken,
  fetchBookmarkedTokens,
  storeCustomChainUrls,
  fetchCustomChainUrlsByWallet,
  checkExistingCustomChainUrl,
  updateCustomChainUrl,
  deleteCustomChainUrl,

  fetchDappsList,
  fetchTransactionNotification,
  deleteWallets,

  updateAddressTatumStatus,
  getAddressesToRegister,
  setAddressRegistered,

  updateDeviceLanguage,
  udpateDeviceToken,
  removeInvalidDeviceToken,
  removeDeviceTokenByToken,
  syncTokenMetaDataInDB,

  // Esportate per le prove: la cache delle icone si verifica con un disco e
  // una rete finti, senza toccare public/token ne' uscire sulla rete.
  cacheTokenImages,
  potaIconeOrfane,
  fetchTokenMetadata,
};
