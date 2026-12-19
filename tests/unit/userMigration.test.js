require("../helpers/offlineDbEnv");

const test = require("node:test");
const assert = require("node:assert/strict");
const { planUserMigration } = require("../../src/lib/userMigrationPlan");
const { createUserRepository } = require("../../src/repositories/userRepository");
const { parseArgs, runUserMigration } = require("../../scripts/migrate-users-from-blob");
const { createFakeUsersDb } = require("../helpers/fakeUsersDb");

const NOW = new Date("2026-08-01T12:00:00.000Z");
const HASH = `${"a".repeat(32)}:${"b".repeat(64)}`;

function makeUser(index, overrides = {}) {
  return {
    id: `00000000-0000-4000-8000-00000000000${index}`,
    email: `user${index}@example.com`,
    passwordHash: `${HASH}${index}`,
    firstName: `Nome${index}`,
    lastName: `Cognome${index}`,
    wishlist: [`SKU-${index}`],
    newsletterSubscribed: index % 2 === 0,
    discountCode: `BENVENUTO-0000000${index}`,
    discountUsed: false,
    emailVerified: index % 2 === 1,
    verificationToken: index % 2 === 1 ? null : `token-${index}`,
    consents: {
      privacyNotice: { at: "2026-07-20T10:00:00.000Z", policyVersion: "1", source: "registration" },
    },
    consentLog: [],
    createdAt: `2026-07-2${index}T10:00:00.000Z`,
    updatedAt: `2026-07-2${index}T11:00:00.000Z`,
    ...overrides,
  };
}

function setup(options) {
  const fake = createFakeUsersDb(options);
  const repository = createUserRepository({ runQuery: fake.runQuery, sql: fake.sql, now: () => NOW });
  return { fake, repository };
}

function migrate(repository, source, args = []) {
  return runUserMigration({
    options: parseArgs(args),
    repository,
    readSource: async () => source,
    now: NOW,
  });
}

function assertNoPersonalData(summary, source) {
  const text = JSON.stringify(summary);
  for (const user of source) {
    if (!user || typeof user !== "object") continue;
    for (const field of ["email", "passwordHash", "firstName", "lastName", "verificationToken", "discountCode"]) {
      const value = user[field];
      if (typeof value === "string" && value.trim()) {
        assert.equal(text.includes(value.trim()), false, `summary leaks ${field}`);
      }
    }
  }
}

test("arguments: dry run unless --write, unknown flags are refused", () => {
  assert.deepEqual(parseArgs([]), {
    write: false,
    force: false,
    updateNewer: false,
    showIds: false,
    noDb: false,
    file: null,
  });
  assert.equal(parseArgs(["--write", "--update-newer"]).updateNewer, true);
  assert.equal(parseArgs(["--file=users.json"]).file, "users.json");
  assert.throws(() => parseArgs(["--wirte"]), /Unknown argument/);
  assert.throws(() => parseArgs(["--write", "--no-db"]), /--no-db/);
});

test("the default run is a dry run: it reports counts and writes nothing", async () => {
  const { fake, repository } = setup();
  const source = [makeUser(1), makeUser(2), makeUser(3)];

  const summary = await migrate(repository, source);

  assert.equal(summary.mode, "dry-run");
  assert.equal(summary.found, 3);
  assert.equal(summary.valid, 3);
  assert.equal(summary.plan.insert, 3);
  assert.equal(summary.result, undefined);
  assert.equal(fake.writes().length, 0);
  assert.equal(fake.rows.size, 0);
  assertNoPersonalData(summary, source);
});

test("--no-db plans without touching the database at all", async () => {
  const summary = await migrate(null, [makeUser(1)], ["--no-db"]);
  assert.deepEqual(summary.database, { checked: false, tableInstalled: null, existingUsers: 0 });
  assert.equal(summary.plan.insert, 1);
});

test("--write copies every field exactly and a second run changes nothing", async () => {
  const { fake, repository } = setup();
  const legacy = makeUser(4);
  delete legacy.consents;
  delete legacy.consentLog;
  const source = [makeUser(1), makeUser(2), legacy];

  const first = await migrate(repository, source, ["--write"]);
  assert.deepEqual(first.result, { inserted: 3, updated: 0, failed: { total: 0, byCode: {} } });
  assertNoPersonalData(first, source);

  for (const user of source) {
    assert.deepEqual(await repository.getUserById(user.id), { ...user, revision: 1 });
  }
  // The legacy account still has no consent records at all.
  assert.equal("consents" in (await repository.getUserById(legacy.id)), false);

  const writesAfterFirst = fake.writes().length;
  const second = await migrate(repository, source, ["--write"]);
  assert.equal(second.plan.insert, 0);
  assert.equal(second.plan.skipExisting, 3);
  assert.deepEqual(second.result, { inserted: 0, updated: 0, failed: { total: 0, byCode: {} } });
  assert.equal(fake.writes().length, writesAfterFirst);
});

test("the re-run at cutover picks up accounts created in between", async () => {
  const { repository } = setup();
  await migrate(repository, [makeUser(1)], ["--write"]);

  const summary = await migrate(repository, [makeUser(2), makeUser(1)], ["--write"]);
  assert.equal(summary.plan.insert, 1);
  assert.equal(summary.plan.skipExisting, 1);
  assert.equal(summary.result.inserted, 1);
  assert.equal((await repository.listUsers()).length, 2);
});

test("accounts changed in the Blob after migration are reported, and refreshed only with --update-newer", async () => {
  const { fake, repository } = setup();
  await migrate(repository, [makeUser(1), makeUser(2)], ["--write"]);

  const changed = makeUser(2, {
    emailVerified: true,
    verificationToken: null,
    wishlist: ["SKU-2", "SKU-9"],
    updatedAt: "2026-07-25T09:00:00.000Z",
  });
  const source = [makeUser(1), changed];

  const writesBefore = fake.writes().length;
  const plain = await migrate(repository, source, ["--write"]);
  assert.equal(plain.plan.skipExistingButSourceNewer, 1);
  assert.equal(plain.plan.update, 0);
  assert.equal(fake.writes().length, writesBefore);
  assert.equal((await repository.getUserById(changed.id)).emailVerified, false);

  const refreshed = await migrate(repository, source, ["--write", "--update-newer"]);
  assert.equal(refreshed.plan.update, 1);
  assert.equal(refreshed.plan.skipExisting, 1);
  assert.equal(refreshed.result.updated, 1);
  assert.deepEqual(await repository.getUserById(changed.id), { ...changed, revision: 2 });
});

test("--update-newer never overwrites an account changed in SQL after cutover", async () => {
  const { repository } = setup();
  const user = makeUser(1);
  await migrate(repository, [user], ["--write"]);

  // After cutover the site writes to SQL; the Blob copy is now the stale one.
  await repository.updateUser(user.id, { wishlist: ["SKU-NEW"] });

  const summary = await migrate(repository, [user], ["--write", "--update-newer"]);
  assert.equal(summary.plan.update, 0);
  assert.equal(summary.plan.skipExisting, 1);
  assert.deepEqual((await repository.getUserById(user.id)).wishlist, ["SKU-NEW"]);
});

test("--force overwrites matching accounts and keeps their ids", async () => {
  const { repository } = setup();
  const user = makeUser(1);
  await migrate(repository, [user], ["--write"]);
  await repository.updateUser(user.id, { wishlist: ["SKU-NEW"] });

  const dryRun = await migrate(repository, [user], ["--force"]);
  assert.equal(dryRun.mode, "dry-run");
  assert.equal(dryRun.plan.overwrite, 1);
  assert.deepEqual((await repository.getUserById(user.id)).wishlist, ["SKU-NEW"]);

  const forced = await migrate(repository, [user], ["--write", "--force"]);
  assert.equal(forced.result.updated, 1);
  assert.deepEqual(await repository.getUserById(user.id), { ...user, revision: 3 });
});

test("malformed and duplicate records are counted and skipped, never a crash", async () => {
  const { repository } = setup();
  const good = makeUser(1);
  const source = [
    good,
    null,
    "not a record",
    makeUser(2, { id: "" }),
    makeUser(3, { email: "not-an-email" }),
    makeUser(4, { passwordHash: "" }),
    makeUser(5, { "bad key": true }),
    makeUser(1, { email: "duplicate-id@example.com" }),
    makeUser(6, { email: "USER1@example.com" }),
  ];

  const summary = await migrate(repository, source, ["--write", "--show-ids"]);

  assert.equal(summary.found, 9);
  assert.equal(summary.valid, 1);
  assert.deepEqual(summary.malformed, {
    total: 6,
    byReason: {
      not_an_object: 2,
      invalid_id: 1,
      invalid_email: 1,
      invalid_password_hash: 1,
      invalid_profile_field: 1,
    },
  });
  assert.deepEqual(summary.duplicates, { byId: 1, byEmail: 1 });
  assert.deepEqual(summary.result, { inserted: 1, updated: 0, failed: { total: 0, byCode: {} } });
  assert.deepEqual(await repository.getUserById(good.id), { ...good, revision: 1 });
  assert.equal((await repository.listUsers()).length, 1);

  // --show-ids lists positions and ids only.
  assert.deepEqual(summary.ids.duplicateIds, [{ index: 7, id: good.id }]);
  assert.deepEqual(summary.ids.duplicateEmails, [{ index: 8, id: makeUser(6).id }]);
  assertNoPersonalData(summary, source);
});

test("among duplicate addresses the record that can log in today is kept", () => {
  const stale = makeUser(1, { email: "Mario@Example.com" });
  const working = makeUser(2, { email: "mario@example.com" });

  const { actions, report } = planUserMigration([stale, working], [], { now: NOW });
  assert.equal(report.duplicates.byEmail, 1);
  assert.deepEqual(actions.map((action) => action.user.id), [working.id]);
});

test("repairs keep the account and are counted", async () => {
  const { repository } = setup();
  const source = [
    makeUser(1, {
      email: " User1@Example.com ",
      firstName: "x".repeat(250),
      lastName: undefined,
      emailVerified: 1,
      verificationToken: "",
      discountCode: 12345,
      // A date SQL Server cannot store must not stop the whole migration.
      createdAt: "+020260-07-20T10:00:00.000Z",
      updatedAt: undefined,
      revision: 99,
    }),
  ];

  const summary = await migrate(repository, source, ["--write"]);
  assert.deepEqual(summary.repaired, {
    emailNormalized: 1,
    nameTruncated: 1,
    nameDefaulted: 1,
    flagCoerced: 1,
    verificationTokenCleared: 1,
    discountCodeCleared: 1,
    createdAtDefaulted: 1,
    updatedAtDefaulted: 1,
  });

  const stored = await repository.getUserById(source[0].id);
  assert.equal(stored.email, "user1@example.com");
  assert.equal(stored.passwordHash, source[0].passwordHash);
  assert.equal(stored.firstName.length, 200);
  assert.equal(stored.lastName, "");
  assert.equal(stored.emailVerified, true);
  assert.equal(stored.verificationToken, null);
  assert.equal(stored.discountCode, null);
  assert.equal(stored.createdAt, NOW.toISOString());
  assert.equal(stored.revision, 1);
  assertNoPersonalData(summary, source);
});

test("an address already registered in SQL under another id is left alone", async () => {
  const { repository } = setup();
  const registeredAfterCutover = makeUser(9, { email: "user1@example.com" });
  await repository.createUser(registeredAfterCutover);

  const summary = await migrate(repository, [makeUser(1)], ["--write", "--force", "--show-ids"]);
  assert.equal(summary.plan.skipEmailConflict, 1);
  assert.equal(summary.plan.insert, 0);
  assert.deepEqual(summary.ids.emailConflicts, [{ index: 0, id: makeUser(1).id }]);
  assert.equal((await repository.getUserByEmail("user1@example.com")).id, registeredAfterCutover.id);
  assert.equal((await repository.listUsers()).length, 1);
});

test("accounts deleted from the Blob after being migrated are reported, not deleted", async () => {
  const { repository } = setup();
  await migrate(repository, [makeUser(1), makeUser(2)], ["--write"]);
  // Registered straight into SQL after cutover: not a "removed" account.
  await repository.createUser(makeUser(3));

  const summary = await migrate(repository, [makeUser(1)], ["--write", "--show-ids"]);
  assert.equal(summary.removedFromSource, 1);
  assert.deepEqual(summary.ids.removedFromSource, [{ id: makeUser(2).id }]);
  assert.equal((await repository.listUsers()).length, 3);
});

test("a record the database refuses is counted and the rest still goes in", async () => {
  const { fake, repository } = setup();
  // Someone registers the same address while the migration is running.
  let raced = false;
  fake.state.beforeStatement = async (tag, params) => {
    if (tag !== "users:insert" || raced || params.id !== makeUser(1).id) return;
    raced = true;
    fake.rows.set("racer", {
      id: "racer",
      email: "user1@example.com",
      password_hash: HASH,
      first_name: "",
      last_name: "",
      email_verified: false,
      verification_token: null,
      discount_code: null,
      discount_used: false,
      newsletter_subscribed: false,
      profile_json: "{}",
      revision: 1,
      created_at: NOW,
      updated_at: NOW,
      migrated_at: null,
    });
  };

  const summary = await migrate(repository, [makeUser(1), makeUser(2)], ["--write", "--show-ids"]);
  assert.deepEqual(summary.result, {
    inserted: 1,
    updated: 0,
    failed: { total: 1, byCode: { EMAIL_EXISTS: 1 } },
  });
  assert.deepEqual(summary.ids.failed, [{ index: 0, id: makeUser(1).id, code: "EMAIL_EXISTS" }]);
  assertNoPersonalData(summary, [makeUser(1), makeUser(2)]);
});

test("a database failure stops the run with a message that carries no account data", async () => {
  const { fake, repository } = setup();
  fake.state.beforeStatement = async (tag, params) => {
    if (tag === "users:insert" && params.id === makeUser(2).id) {
      const error = new Error("Connection lost while writing user2@example.com");
      error.name = "ConnectionError";
      error.code = "ESOCKET";
      throw error;
    }
  };

  await assert.rejects(
    migrate(repository, [makeUser(1), makeUser(2), makeUser(3)], ["--write"]),
    (error) => {
      assert.match(error.message, /Database error after 1 inserted/);
      assert.match(error.message, /safe to run the migration again/);
      assert.equal(error.message.includes("user2@example.com"), false);
      assert.equal(error.summary.result.inserted, 1);
      return true;
    }
  );
  assert.equal(fake.rows.size, 1);
});

test("--write refuses to start when the table is missing or the source is unusable", async () => {
  const missing = setup({ tableInstalled: false });
  await assert.rejects(migrate(missing.repository, [makeUser(1)], ["--write"]), /install-users/);
  assert.equal(missing.fake.writes().length, 0);

  const dryRun = await migrate(missing.repository, [makeUser(1)]);
  assert.equal(dryRun.database.tableInstalled, false);
  assert.equal(dryRun.plan.insert, 1);

  const { fake, repository } = setup();
  for (const source of [null, {}, "[]", { users: [] }]) {
    await assert.rejects(migrate(repository, source, ["--write"]), /not a JSON array/);
  }
  await assert.rejects(
    runUserMigration({
      options: parseArgs(["--write"]),
      repository,
      readSource: async () => {
        throw new Error("Blob read failed for users/index.json: HTTP 503");
      },
    }),
    /Blob read failed/
  );
  assert.equal(fake.calls.length, 0);
});

test("an empty source is a no-op, not a reason to touch existing rows", async () => {
  const { fake, repository } = setup();
  await migrate(repository, [makeUser(1)], ["--write"]);
  const writesBefore = fake.writes().length;

  const summary = await migrate(repository, [], ["--write", "--force", "--update-newer"]);
  assert.equal(summary.found, 0);
  assert.equal(summary.removedFromSource, 1);
  assert.equal(fake.writes().length, writesBefore);
  assert.equal((await repository.listUsers()).length, 1);
});
