require("../helpers/offlineDbEnv");

const test = require("node:test");
const assert = require("node:assert/strict");
const { createUserRepository } = require("../../src/repositories/userRepository");
const { createFakeUsersDb } = require("../helpers/fakeUsersDb");

const HASH = `${"a".repeat(32)}:${"b".repeat(64)}`;

function makeUser(overrides = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "ada@example.com",
    passwordHash: HASH,
    firstName: "Ada",
    lastName: "Lovelace",
    wishlist: ["SKU-1"],
    newsletterSubscribed: false,
    discountCode: "BENVENUTO-ABCD1234",
    discountUsed: false,
    emailVerified: false,
    verificationToken: "token-ada",
    consents: {
      privacyNotice: { at: "2026-07-20T10:00:00.000Z", policyVersion: "1", source: "registration" },
    },
    consentLog: [],
    createdAt: "2026-07-20T10:00:00.000Z",
    updatedAt: "2026-07-20T10:00:00.000Z",
    ...overrides,
  };
}

function setup(options) {
  const fake = createFakeUsersDb(options);
  const repository = createUserRepository({
    runQuery: fake.runQuery,
    sql: fake.sql,
    now: () => new Date("2026-08-01T12:00:00.000Z"),
  });
  return { fake, repository };
}

test("createUser returns exactly what was stored, plus revision 1", async () => {
  const { fake, repository } = setup();
  const created = await repository.createUser(makeUser());

  assert.deepEqual(created, { ...makeUser(), revision: 1 });
  assert.deepEqual(await repository.getUserById(makeUser().id), created);

  // Columns hold what is looked up or constrained; the rest is the profile.
  const row = fake.rows.get(makeUser().id);
  assert.equal(row.email, "ada@example.com");
  assert.equal(row.password_hash, HASH);
  assert.deepEqual(Object.keys(JSON.parse(row.profile_json)).sort(), [
    "consentLog",
    "consents",
    "wishlist",
  ]);
});

test("fields the site adds later are kept without a schema change", async () => {
  const { repository } = setup();
  const created = await repository.createUser(makeUser({ loyaltyTier: "gold", phone: null }));
  assert.equal(created.loyaltyTier, "gold");
  assert.equal(created.phone, null);

  const updated = await repository.updateUser(created.id, { loyaltyTier: "platinum" });
  assert.equal(updated.loyaltyTier, "platinum");
  assert.deepEqual(updated.wishlist, ["SKU-1"]);
});

test("accounts without consent records keep that absence", async () => {
  const { repository } = setup();
  const legacy = makeUser();
  delete legacy.consents;
  delete legacy.consentLog;

  const created = await repository.createUser(legacy);
  assert.equal("consents" in created, false);
  assert.equal("consentLog" in created, false);
});

test("e-mail is normalized and unique regardless of case", async () => {
  const { repository } = setup();
  const created = await repository.createUser(makeUser({ email: "  Ada@Example.COM " }));
  assert.equal(created.email, "ada@example.com");
  assert.equal((await repository.getUserByEmail("ADA@example.com")).id, created.id);

  await assert.rejects(
    repository.createUser(makeUser({ id: "other-id", email: "ADA@EXAMPLE.COM" })),
    (error) => {
      assert.equal(error.code, "EMAIL_EXISTS");
      assert.equal(error.statusCode, 409);
      // The driver message quotes the duplicate value; ours must not.
      assert.equal(error.message.includes("@"), false);
      return true;
    }
  );
});

test("two registrations racing for one address: exactly one wins", async () => {
  const { fake, repository } = setup();
  const results = await Promise.allSettled([
    repository.createUser(makeUser({ id: "id-1" })),
    repository.createUser(makeUser({ id: "id-2" })),
  ]);

  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(results.find((result) => result.status === "rejected").reason.code, "EMAIL_EXISTS");
  assert.equal(fake.rows.size, 1);
});

test("a duplicate id is reported as such", async () => {
  const { repository } = setup();
  await repository.createUser(makeUser());
  await assert.rejects(
    repository.createUser(makeUser({ email: "other@example.com" })),
    (error) => error.code === "USER_ID_EXISTS" && error.statusCode === 409
  );
});

test("invalid accounts are rejected by field name, never echoing the value", async () => {
  const { fake, repository } = setup();
  const cases = [
    [{ id: "" }, "id"],
    [{ id: "has space" }, "id"],
    [{ email: "not-an-email" }, "email"],
    [{ passwordHash: "" }, "passwordHash"],
    [{ firstName: "x".repeat(201) }, "firstName"],
    [{ emailVerified: "yes" }, "emailVerified"],
    [{ createdAt: "not a date" }, "createdAt"],
    [{ createdAt: "+020260-07-20T10:00:00.000Z" }, "createdAt"],
    [{ revision: 7, migratedAt: "2026-01-01T00:00:00.000Z" }, "migratedAt"],
    [JSON.parse('{"__proto__": {"admin": true}}'), "__proto__"],
  ];

  for (const [overrides, field] of cases) {
    await assert.rejects(repository.createUser({ ...makeUser(), ...overrides }), (error) => {
      assert.equal(error.code, "USER_INVALID");
      assert.equal(error.field, field);
      assert.equal(error.message, "USER_INVALID");
      return true;
    });
  }
  assert.equal(fake.writes().length, 0);
});

test("updateUser changes only the named fields and bumps the revision", async () => {
  const { repository } = setup();
  const created = await repository.createUser(makeUser());

  const updated = await repository.updateUser(created.id, {
    firstName: "Augusta",
    wishlist: ["SKU-1", "SKU-2"],
  });

  assert.deepEqual(updated, {
    ...created,
    firstName: "Augusta",
    wishlist: ["SKU-1", "SKU-2"],
    updatedAt: "2026-08-01T12:00:00.000Z",
    revision: 2,
  });
});

test("updateUser keeps the caller's updatedAt and refuses immutable fields", async () => {
  const { fake, repository } = setup();
  const created = await repository.createUser(makeUser());

  const updated = await repository.updateUser(created.id, {
    discountUsed: true,
    updatedAt: "2026-07-21T08:30:00.000Z",
  });
  assert.equal(updated.discountUsed, true);
  assert.equal(updated.updatedAt, "2026-07-21T08:30:00.000Z");

  const writesBefore = fake.writes().length;
  for (const field of ["id", "email", "createdAt", "revision"]) {
    await assert.rejects(
      repository.updateUser(created.id, { [field]: "2026-01-01T00:00:00.000Z" }),
      (error) => error.code === "USER_FIELD_IMMUTABLE" && error.field === field
    );
  }
  assert.equal(fake.writes().length, writesBefore);
});

test("updateUser returns null for an unknown account and skips empty changes", async () => {
  const { fake, repository } = setup();
  assert.equal(await repository.updateUser("missing", { firstName: "X" }), null);

  const created = await repository.createUser(makeUser());
  const writesBefore = fake.writes().length;
  assert.deepEqual(await repository.updateUser(created.id, {}), created);
  assert.equal(fake.writes().length, writesBefore);
});

test("simultaneous updates to different fields of one account are both kept", async () => {
  const { fake, repository } = setup();
  const created = await repository.createUser(makeUser());
  const consents = {
    ...created.consents,
    backInStock: {
      granted: true,
      at: "2026-08-01T12:00:00.000Z",
      policyVersion: "1",
      source: "account",
    },
  };

  // Both read revision 1; one write lands first, the other must not erase it.
  const [first, second] = await Promise.all([
    repository.updateUser(created.id, { wishlist: ["SKU-1", "SKU-2"] }),
    repository.updateUser(created.id, { consents }),
  ]);

  const stored = await repository.getUserById(created.id);
  assert.deepEqual(stored.wishlist, ["SKU-1", "SKU-2"]);
  assert.deepEqual(stored.consents, consents);
  assert.equal(stored.revision, 3);
  assert.deepEqual([first.revision, second.revision].sort(), [2, 3]);
  // One of the two had to retry its compare-and-swap.
  assert.equal(fake.calls.filter((call) => call.tag === "users:update").length, 3);
});

test("a stale expectedRevision is refused and nothing is overwritten", async () => {
  const { repository } = setup();
  const created = await repository.createUser(makeUser());
  await repository.updateUser(created.id, { wishlist: ["SKU-9"] });

  await assert.rejects(
    repository.updateUser(created.id, { wishlist: [] }, { expectedRevision: 1 }),
    (error) => {
      assert.equal(error.code, "USER_REVISION_CONFLICT");
      assert.equal(error.statusCode, 409);
      assert.equal(error.currentRevision, 2);
      return true;
    }
  );
  assert.deepEqual((await repository.getUserById(created.id)).wishlist, ["SKU-9"]);

  const ok = await repository.updateUser(created.id, { wishlist: [] }, { expectedRevision: 2 });
  assert.equal(ok.revision, 3);
});

test("a write that lands between read and update is detected, not overwritten", async () => {
  const { fake, repository } = setup();
  const created = await repository.createUser(makeUser());

  // Another writer changes the row after it was read and before the UPDATE.
  let interfered = false;
  fake.state.beforeStatement = async (tag) => {
    if (tag !== "users:update" || interfered) return;
    interfered = true;
    const row = fake.rows.get(created.id);
    row.first_name = "Changed elsewhere";
    row.revision += 1;
  };

  await assert.rejects(
    repository.updateUser(created.id, { lastName: "Byron" }, { expectedRevision: 1 }),
    (error) => error.code === "USER_REVISION_CONFLICT" && error.currentRevision === 2
  );

  const stored = await repository.getUserById(created.id);
  assert.equal(stored.firstName, "Changed elsewhere");
  assert.equal(stored.lastName, "Lovelace");
});

test("updateUser gives up with a conflict instead of looping forever", async () => {
  const { fake, repository } = setup();
  const created = await repository.createUser(makeUser());
  fake.state.beforeStatement = async (tag) => {
    if (tag === "users:update") fake.rows.get(created.id).revision += 1;
  };

  await assert.rejects(
    repository.updateUser(created.id, { lastName: "Byron" }),
    (error) => error.code === "USER_REVISION_CONFLICT"
  );
  assert.equal(fake.calls.filter((call) => call.tag === "users:update").length, 5);
});

test("an account deleted during an update is reported as missing", async () => {
  const { fake, repository } = setup();
  const created = await repository.createUser(makeUser());
  fake.state.beforeStatement = async (tag) => {
    if (tag === "users:update") fake.rows.delete(created.id);
  };

  assert.equal(await repository.updateUser(created.id, { lastName: "Byron" }), null);
});

test("a verification token works exactly once, even when used twice at once", async () => {
  const { repository } = setup();
  const created = await repository.createUser(makeUser());

  const results = await Promise.all([
    repository.verifyEmailByToken("token-ada"),
    repository.verifyEmailByToken("token-ada"),
  ]);
  const verified = results.filter(Boolean);

  assert.equal(verified.length, 1);
  assert.equal(verified[0].id, created.id);
  assert.equal(verified[0].emailVerified, true);
  assert.equal(verified[0].verificationToken, null);
  assert.equal(verified[0].revision, 2);
  assert.equal(await repository.verifyEmailByToken("token-ada"), null);
  assert.equal(await repository.verifyEmailByToken(""), null);
  assert.equal(await repository.verifyEmailByToken("unknown"), null);
});

test("welcome codes are found only while unused", async () => {
  const { repository } = setup();
  const created = await repository.createUser(makeUser());

  assert.equal((await repository.getUserByDiscountCode(" BENVENUTO-ABCD1234 ")).id, created.id);
  assert.equal(await repository.getUserByDiscountCode("BENVENUTO-NOPE0000"), null);

  await repository.updateUser(created.id, { discountUsed: true });
  assert.equal(await repository.getUserByDiscountCode("BENVENUTO-ABCD1234"), null);
});

test("listUsers returns newest first and deleteUser removes one row only", async () => {
  const { repository } = setup();
  await repository.createUser(makeUser());
  await repository.createUser(
    makeUser({
      id: "22222222-2222-4222-8222-222222222222",
      email: "grace@example.com",
      verificationToken: "token-grace",
      createdAt: "2026-07-21T10:00:00.000Z",
      updatedAt: "2026-07-21T10:00:00.000Z",
    })
  );

  assert.deepEqual(
    (await repository.listUsers()).map((user) => user.email),
    ["grace@example.com", "ada@example.com"]
  );

  assert.equal(await repository.deleteUser(makeUser().id), true);
  assert.equal(await repository.deleteUser(makeUser().id), false);
  assert.equal(await repository.getUserByEmail("ada@example.com"), null);
  assert.deepEqual(
    (await repository.listUsers()).map((user) => user.email),
    ["grace@example.com"]
  );
});

test("lookups with unusable keys return null without querying", async () => {
  const { fake, repository } = setup();
  assert.equal(await repository.getUserById(""), null);
  assert.equal(await repository.getUserById("a".repeat(81)), null);
  assert.equal(await repository.getUserByEmail("   "), null);
  assert.equal(await repository.getUserByDiscountCode(""), null);
  assert.equal(await repository.deleteUser("has space"), false);
  assert.equal(fake.calls.length, 0);
});

test("health reports counts only, and a missing table without failing", async () => {
  const installed = setup();
  await installed.repository.createUser(makeUser());
  assert.deepEqual(await installed.repository.getUsersHealth(), {
    storage: "sql-server",
    installed: true,
    userCount: 1,
    latestUpdatedAt: "2026-07-20T10:00:00.000Z",
  });

  const missing = setup({ tableInstalled: false });
  assert.deepEqual(await missing.repository.getUsersHealth(), {
    storage: "sql-server",
    installed: false,
    userCount: 0,
    latestUpdatedAt: null,
  });
});
