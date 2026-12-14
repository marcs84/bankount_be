const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-for-unit-tests";

const auth = require("../src/auth");
const serverErrors = require("../src/server/serverErrors");

// I 401 non sono piu' muti: portano un corpo con il `code` che dice al
// chiamante quale rimedio ha senso. La finta risposta registra tutti e due.
function fakeRes() {
  return {
    statusCode: null,
    corpo: null,
    sendStatus(code) {
      this.statusCode = code;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(corpo) {
      this.corpo = corpo;
      return this;
    },
  };
}

test("issues tokens that expire", () => {
  const decoded = jwt.decode(auth.generateToken({ identifier: "abc" }));

  assert.ok(decoded.exp, "il token deve avere una scadenza");
  assert.ok(decoded.exp > decoded.iat, "la scadenza deve seguire l'emissione");
  assert.equal(decoded.exp - decoded.iat, 3600, "durata attesa di un'ora");
});

test("issues tokens signed with the pinned algorithm", () => {
  const header = JSON.parse(
    Buffer.from(auth.generateToken({ identifier: "abc" }).split(".")[0], "base64").toString()
  );

  assert.equal(header.alg, "HS256");
});

test("rejects a request without a token", () => {
  const res = fakeRes();
  auth.authenticateToken({ headers: {}, path: "/api/wallet" }, res, () => {
    throw new Error("non deve proseguire");
  });

  assert.equal(res.statusCode, 401);
  assert.equal(res.corpo.code, serverErrors.CODICE_TOKEN_ASSENTE);
  assert.equal(res.corpo.result, false);
});

test("rejects an expired token with 401 so the client can re-authenticate", (t, done) => {
  const expired = jwt.sign({ identifier: "abc" }, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: "-1s",
  });
  const res = fakeRes();

  auth.authenticateToken({ headers: { authorization: `Bearer ${expired}` }, path: "/api/wallet" }, res, () => {
    done(new Error("non deve proseguire"));
  });

  setImmediate(() => {
    assert.equal(res.statusCode, 401);
    assert.equal(res.corpo.code, serverErrors.CODICE_TOKEN_NON_VALIDO);
    done();
  });
});

test("rejects a token signed with another algorithm", (t, done) => {
  const none = jwt.sign({ identifier: "abc" }, "", { algorithm: "none" });
  const res = fakeRes();

  auth.authenticateToken({ headers: { authorization: `Bearer ${none}` }, path: "/api/wallet" }, res, () => {
    done(new Error("non deve proseguire"));
  });

  setImmediate(() => {
    assert.equal(res.statusCode, 401);
    assert.equal(res.corpo.code, serverErrors.CODICE_TOKEN_NON_VALIDO);
    done();
  });
});

// Un token assente e uno non valido si distinguono: il primo dice che non e'
// stato mandato niente, il secondo che quello mandato non vale piu'. Entrambi
// si risolvono autenticandosi di nuovo, ma il registro del server e chi legge
// la risposta non devono piu' indovinare quale dei due sia successo.
test("tells a missing token apart from an invalid one", (t, done) => {
  const senza = fakeRes();
  auth.authenticateToken({ headers: {}, path: "/api/wallet" }, senza, () => {
    throw new Error("non deve proseguire");
  });

  const storto = fakeRes();
  auth.authenticateToken(
    { headers: { authorization: "Bearer non-e-un-token" }, path: "/api/wallet" },
    storto,
    () => done(new Error("non deve proseguire"))
  );

  setImmediate(() => {
    assert.equal(senza.statusCode, 401);
    assert.equal(storto.statusCode, 401);
    assert.notEqual(senza.corpo.code, storto.corpo.code, "i due casi devono restare distinguibili");
    done();
  });
});

test("accepts a valid token and exposes its claims", (t, done) => {
  const token = auth.generateToken({ identifier: "abc", device_token: "d1" });
  const req = { headers: { authorization: `Bearer ${token}` }, path: "/api/wallet" };
  const res = fakeRes();

  auth.authenticateToken(req, res, () => {
    assert.equal(req.user.identifier, "abc");
    assert.equal(res.statusCode, null);
    done();
  });
});
