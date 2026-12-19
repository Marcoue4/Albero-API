require("../helpers/offlineDbEnv");
process.env.ALBERO_API_RUNTIME_SECRET = "test-runtime-secret";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../../src/app");
const { createUserRepository } = require("../../src/repositories/userRepository");
const { createFakeUsersDb } = require("../helpers/fakeUsersDb");
const { createHttpTestServer } = require("../helpers/httpTestServer");

const BASE = "/api/runtime/users";
const HASH = `${"a".repeat(32)}:${"b".repeat(64)}`;

function makeUser(overrides = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "ada@example.com",
    passwordHash: HASH,
    firstName: "Ada",
    lastName: "Lovelace",
    wishlist: [],
    newsletterSubscribed: false,
    discountCode: "BENVENUTO-ABCD1234",
    discountUsed: false,
    emailVerified: false,
    verificationToken: "token-ada",
    consents: {},
    consentLog: [],
    createdAt: "2026-07-20T10:00:00.000Z",
    updatedAt: "2026-07-20T10:00:00.000Z",
    ...overrides,
  };
}

async function withServer(userRepository, run) {
  const server = await createHttpTestServer(createApp({ userRepository }));
  const call = async (method, pathname, body, headers = {}) => {
    const response = await fetch(`${server.baseUrl}${pathname}`, {
      method,
      headers: {
        "x-albero-runtime-secret": "test-runtime-secret",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { response, payload: await response.json() };
  };

  try {
    await run(call, server);
  } finally {
    await server.close();
  }
}

function fakeBackedRepository() {
  const fake = createFakeUsersDb();
  return { fake, repository: createUserRepository({ runQuery: fake.runQuery, sql: fake.sql }) };
}

async function captureConsoleError(run) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.map((arg) => JSON.stringify(arg)).join(" "));
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

test("every user route requires the runtime secret and is never cacheable", async () => {
  const { fake, repository } = fakeBackedRepository();
  await withServer(repository, async (call) => {
    const routes = [
      ["GET", BASE],
      ["GET", `${BASE}/health`],
      ["POST", BASE, { user: makeUser() }],
      ["POST", `${BASE}/lookup`, { email: "ada@example.com" }],
      ["POST", `${BASE}/verify-email`, { token: "token-ada" }],
      ["PATCH", `${BASE}/some-id`, { changes: { firstName: "X" } }],
      ["DELETE", `${BASE}/some-id`],
    ];

    for (const [method, pathname, body] of routes) {
      for (const secret of ["", "wrong-secret"]) {
        const { response } = await call(method, pathname, body, {
          "x-albero-runtime-secret": secret,
        });
        assert.equal(response.status, 401, `${method} ${pathname}`);
        assert.equal(response.headers.get("cache-control"), "no-store");
      }
    }
    assert.equal(fake.calls.length, 0);
  });
});

test("create, look up, update, verify and delete an account over HTTP", async () => {
  const { repository } = fakeBackedRepository();
  await withServer(repository, async (call) => {
    const created = await call("POST", BASE, { user: makeUser() });
    assert.equal(created.response.status, 201);
    assert.equal(created.response.headers.get("cache-control"), "no-store");
    assert.deepEqual(created.payload.user, { ...makeUser(), revision: 1 });

    for (const body of [
      { id: makeUser().id },
      { email: "ADA@example.com" },
      { discountCode: "BENVENUTO-ABCD1234" },
    ]) {
      const found = await call("POST", `${BASE}/lookup`, body);
      assert.equal(found.response.status, 200);
      assert.equal(found.response.headers.get("cache-control"), "no-store");
      assert.equal(found.payload.user.id, makeUser().id);
    }

    const patched = await call("PATCH", `${BASE}/${makeUser().id}`, {
      changes: { wishlist: ["SKU-1"] },
      expectedRevision: 1,
    });
    assert.equal(patched.response.status, 200);
    assert.deepEqual(patched.payload.user.wishlist, ["SKU-1"]);
    assert.equal(patched.payload.user.revision, 2);

    const verified = await call("POST", `${BASE}/verify-email`, { token: "token-ada" });
    assert.equal(verified.payload.user.emailVerified, true);
    assert.equal(verified.payload.user.verificationToken, null);
    const again = await call("POST", `${BASE}/verify-email`, { token: "token-ada" });
    assert.equal(again.response.status, 200);
    assert.equal(again.payload.user, null);

    const list = await call("GET", BASE);
    assert.equal(list.response.headers.get("cache-control"), "no-store");
    assert.equal(list.payload.users.length, 1);

    const health = await call("GET", `${BASE}/health`);
    assert.equal(health.payload.installed, true);
    assert.equal(health.payload.userCount, 1);
    assert.equal(JSON.stringify(health.payload).includes("ada@example.com"), false);

    const deleted = await call("DELETE", `${BASE}/${makeUser().id}`);
    assert.deepEqual(deleted.payload, { deleted: true });
    const deletedAgain = await call("DELETE", `${BASE}/${makeUser().id}`);
    assert.equal(deletedAgain.response.status, 404);
    assert.equal(deletedAgain.payload.code, "USER_NOT_FOUND");
  });
});

test("an unknown account is `user: null` on lookup, so 404 only ever means a missing route", async () => {
  const { repository } = fakeBackedRepository();
  await withServer(repository, async (call) => {
    for (const body of [{ id: "missing" }, { email: "nobody@example.com" }, { discountCode: "NOPE" }]) {
      const { response, payload } = await call("POST", `${BASE}/lookup`, body);
      assert.equal(response.status, 200);
      assert.deepEqual(payload, { user: null });
    }

    const patched = await call("PATCH", `${BASE}/missing`, { changes: { firstName: "X" } });
    assert.equal(patched.response.status, 404);
    assert.equal(patched.payload.code, "USER_NOT_FOUND");
  });
});

test("lookup needs exactly one key", async () => {
  const { fake, repository } = fakeBackedRepository();
  await withServer(repository, async (call) => {
    for (const body of [{}, { id: "a", email: "a@example.com" }, { email: 42 }, { email: "  " }]) {
      const { response, payload } = await call("POST", `${BASE}/lookup`, body);
      assert.equal(response.status, 400);
      assert.equal(payload.code, "USER_LOOKUP_INVALID");
    }
    assert.equal(fake.calls.length, 0);
  });
});

test("a duplicate e-mail is a 409 that does not repeat the address", async () => {
  const { repository } = fakeBackedRepository();
  await withServer(repository, async (call) => {
    await call("POST", BASE, { user: makeUser() });
    const logged = await captureConsoleError(async () => {
      const { response, payload } = await call("POST", BASE, {
        user: makeUser({ id: "another-id", email: "Ada@Example.com" }),
      });
      assert.equal(response.status, 409);
      assert.equal(payload.code, "EMAIL_EXISTS");
      assert.equal(JSON.stringify(payload).toLowerCase().includes("ada@example.com"), false);
    });
    assert.equal(logged, "");
  });
});

test("invalid bodies are 400 with the field name only", async () => {
  const { fake, repository } = fakeBackedRepository();
  await withServer(repository, async (call) => {
    const missing = await call("POST", BASE, {});
    assert.equal(missing.response.status, 400);

    const bad = await call("POST", BASE, { user: makeUser({ email: "not-an-email" }) });
    assert.equal(bad.response.status, 400);
    assert.deepEqual(
      { code: bad.payload.code, field: bad.payload.field },
      { code: "USER_INVALID", field: "email" }
    );
    assert.equal(JSON.stringify(bad.payload).includes("not-an-email"), false);

    const noChanges = await call("PATCH", `${BASE}/some-id`, { firstName: "X" });
    assert.equal(noChanges.response.status, 400);

    const noToken = await call("POST", `${BASE}/verify-email`, {});
    assert.equal(noToken.response.status, 400);

    assert.equal(fake.writes().length, 0);
  });
});

test("PATCH reports a revision conflict with the current revision", async () => {
  const { repository } = fakeBackedRepository();
  await withServer(repository, async (call) => {
    await call("POST", BASE, { user: makeUser() });
    await call("PATCH", `${BASE}/${makeUser().id}`, { changes: { wishlist: ["SKU-1"] } });

    const stale = await call("PATCH", `${BASE}/${makeUser().id}`, {
      changes: { wishlist: [] },
      expectedRevision: 1,
    });
    assert.equal(stale.response.status, 409);
    assert.deepEqual(
      { code: stale.payload.code, currentRevision: stale.payload.currentRevision },
      { code: "USER_REVISION_CONFLICT", currentRevision: 2 }
    );

    const immutable = await call("PATCH", `${BASE}/${makeUser().id}`, {
      changes: { email: "new@example.com" },
    });
    assert.equal(immutable.response.status, 400);
    assert.equal(immutable.payload.code, "USER_FIELD_IMMUTABLE");

    const badRevision = await call("PATCH", `${BASE}/${makeUser().id}`, {
      changes: { wishlist: [] },
      expectedRevision: "2",
    });
    assert.equal(badRevision.response.status, 400);
  });
});

test("unexpected storage errors are answered and logged without their message", async () => {
  const failing = {
    async getUserByEmail() {
      const error = new Error("Conversion failed for value 'ada@example.com' secret-hash-value");
      error.name = "RequestError";
      error.code = "EREQUEST";
      error.number = 245;
      throw error;
    },
  };

  await withServer(failing, async (call) => {
    let result;
    const logged = await captureConsoleError(async () => {
      result = await call("POST", `${BASE}/lookup`, { email: "ada@example.com" });
    });

    assert.equal(result.response.status, 500);
    assert.equal(result.response.headers.get("cache-control"), "no-store");
    assert.deepEqual(result.payload, { error: "User storage error.", code: "USER_STORAGE_ERROR" });
    assert.match(logged, /\[users\] lookup failed/);
    assert.match(logged, /EREQUEST/);
    assert.equal(logged.includes("ada@example.com"), false);
    assert.equal(logged.includes("secret-hash-value"), false);
  });
});

test("a missing table is a 503 that says what to install", async () => {
  const fake = createFakeUsersDb({ tableInstalled: false });
  const repository = createUserRepository({ runQuery: fake.runQuery, sql: fake.sql });

  await withServer(repository, async (call) => {
    let result;
    const logged = await captureConsoleError(async () => {
      result = await call("GET", BASE);
    });
    assert.equal(result.response.status, 503);
    assert.equal(result.payload.code, "USER_STORAGE_NOT_INSTALLED");
    assert.match(logged, /install-users/);

    const health = await call("GET", `${BASE}/health`);
    assert.equal(health.response.status, 200);
    assert.equal(health.payload.installed, false);
  });
});

test("the users routes do not shadow the other runtime routes", async () => {
  const { repository } = fakeBackedRepository();
  const orderRepository = { async listOrders() { return []; } };
  const server = await createHttpTestServer(createApp({ userRepository: repository, orderRepository }));
  try {
    const response = await fetch(`${server.baseUrl}/api/runtime/orders`, {
      headers: { "x-albero-runtime-secret": "test-runtime-secret" },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { orders: [] });
  } finally {
    await server.close();
  }
});
