/*
 * Copies storefront customer accounts from the legacy Vercel Blob file
 * (users/index.json) into dbo.Albero_Users.
 *
 *   npm run migrate-users                     dry run: prints counts, writes nothing
 *   npm run migrate-users -- --write          insert the accounts missing from SQL
 *   npm run migrate-users -- --write --update-newer
 *                                             also refresh accounts whose Blob copy
 *                                             changed after they were migrated
 *   npm run migrate-users -- --write --force  overwrite every matching account
 *
 * Other flags:
 *   --file=<path>   read a local JSON file instead of the Blob (or USERS_JSON_PATH)
 *
 * The Blob file is located from BLOB_PUBLIC_READ_WRITE_TOKEN (the site's
 * token; BLOB_READ_WRITE_TOKEN is used only when that one is not set).
 *   --no-db         dry run without any database connection (plans against an
 *                   empty table; not allowed with --write)
 *   --show-ids      also list the ids (never e-mails) of the records reported
 *
 * Guarantees:
 *   - the Blob is only ever read (one GET); it is never written or deleted;
 *   - without --write the database is only read (SELECT on dbo.Albero_Users);
 *   - output is counts, plus ids with --show-ids: never e-mails, names,
 *     password hashes or tokens;
 *   - ids, password hashes, verification state and tokens, welcome codes,
 *     wishlists, consents and dates are copied as they are;
 *   - safe to run again: accounts already in SQL are skipped.
 */
const { existsSync, readFileSync } = require("node:fs");
const path = require("node:path");
const { planUserMigration } = require("../src/lib/userMigrationPlan");

const USERS_BLOB_PATH = "users/index.json";
const BLOB_READ_TIMEOUT_MS = 30000;
const KNOWN_FLAGS = new Set(["--write", "--force", "--update-newer", "--show-ids", "--no-db"]);

function parseArgs(argv) {
  const options = {
    write: false,
    force: false,
    updateNewer: false,
    showIds: false,
    noDb: false,
    file: null,
  };

  for (const arg of argv) {
    if (arg.startsWith("--file=")) {
      options.file = arg.slice("--file=".length);
    } else if (KNOWN_FLAGS.has(arg)) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
      options[key] = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.write && options.noDb) {
    throw new Error("--no-db cannot be combined with --write.");
  }

  return options;
}

// JSON.parse errors quote a piece of the text, which here is account data.
function parseUsersJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The users source is not valid JSON: refusing to continue.");
  }
}

function readUsersFromFile(filePath) {
  const resolved = path.resolve(filePath);
  if (!existsSync(resolved)) throw new Error(`Users file not found: ${resolved}`);
  return parseUsersJson(readFileSync(resolved, "utf-8"));
}

/** One read-only GET of the legacy file. Any failure throws: never "no users". */
async function readUsersFromBlob(readWriteToken) {
  const match = String(readWriteToken || "").match(/^vercel_blob_rw_([^_]+)_/);
  if (!match) {
    throw new Error(
      "Blob token missing or not recognised: set BLOB_PUBLIC_READ_WRITE_TOKEN (or BLOB_READ_WRITE_TOKEN), or use --file=<path>."
    );
  }

  const url = `https://${match[1]}.public.blob.vercel-storage.com/${USERS_BLOB_PATH}`;
  const response = await fetch(`${url}?t=${Date.now()}`, {
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(BLOB_READ_TIMEOUT_MS),
  });

  if (response.status === 404) {
    throw new Error(
      `${USERS_BLOB_PATH} was not found in the Blob store of the configured token. ` +
        "Check that BLOB_PUBLIC_READ_WRITE_TOKEN is the site's token (not the image-sync one), " +
        "or use --file=<path>. Nothing was read or written."
    );
  }
  if (!response.ok) {
    throw new Error(`Blob read failed for ${USERS_BLOB_PATH}: HTTP ${response.status}`);
  }

  return parseUsersJson(await response.text());
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof parseArgs>} deps.options
 * @param {() => Promise<unknown>} deps.readSource
 * @param {object|null} deps.repository  null with --no-db
 * @param {Date} [deps.now]
 */
async function runUserMigration({ options, readSource, repository, now = new Date() }) {
  const source = await readSource();
  if (!Array.isArray(source)) {
    throw new Error("The users source is not a JSON array: refusing to continue.");
  }

  let tableInstalled = null;
  let existingKeys = [];
  if (repository) {
    tableInstalled = await repository.isUsersTableInstalled();
    if (tableInstalled) existingKeys = await repository.listUserKeys();
  }

  if (options.write && !tableInstalled) {
    throw new Error("dbo.Albero_Users is not installed: run `npm run install-users` first.");
  }

  const { actions, report, details } = planUserMigration(source, existingKeys, {
    force: options.force,
    updateNewer: options.updateNewer,
    now,
  });

  const summary = {
    mode: options.write ? "write" : "dry-run",
    source: options.file ? "file" : "blob",
    database: {
      checked: Boolean(repository),
      tableInstalled,
      existingUsers: existingKeys.length,
    },
    ...report,
  };

  if (options.showIds) summary.ids = details;

  if (!options.write) {
    summary.note = "Dry run: nothing was written. Add --write to apply the plan.";
    return summary;
  }

  const result = { inserted: 0, updated: 0, failed: { total: 0, byCode: {} } };
  const failedIds = [];

  for (const action of actions) {
    try {
      if (action.type === "insert") {
        await repository.createUser(action.user, { migratedAt: now });
        result.inserted += 1;
      } else {
        const saved = await repository.replaceUserFromMigration(action.user, { migratedAt: now });
        if (!saved) throw Object.assign(new Error("USER_NOT_FOUND"), { code: "USER_NOT_FOUND" });
        result.updated += 1;
      }
    } catch (error) {
      // Coded errors are about one record (duplicate e-mail, invalid field):
      // count them and go on. Anything else is the database itself: stop,
      // because every remaining record would fail the same way. Re-running
      // later is safe.
      const isRecordError = typeof error?.code === "string" && /^(USER_|EMAIL_)/.test(error.code);
      if (!isRecordError) {
        const failure = new Error(
          `Database error after ${result.inserted} inserted and ${result.updated} updated ` +
            `(${error?.name || "Error"} ${error?.code || ""} ${error?.number || ""}). ` +
            "Nothing else was written; it is safe to run the migration again."
        );
        failure.summary = { ...summary, result };
        throw failure;
      }

      result.failed.total += 1;
      const code = error.field ? `${error.code}:${error.field}` : error.code;
      result.failed.byCode[code] = (result.failed.byCode[code] || 0) + 1;
      failedIds.push({ index: action.index, id: action.user.id, code });
    }
  }

  summary.result = result;
  if (options.showIds) summary.ids.failed = failedIds;
  return summary;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const filePath = options.file || process.env.USERS_JSON_PATH || null;
  if (filePath) options.file = filePath;

  // Required here so a bad argument fails before any configuration is loaded.
  const config = require("../src/config");
  const repository = options.noDb ? null : require("../src/repositories/userRepository");

  try {
    const summary = await runUserMigration({
      options,
      repository,
      readSource: () =>
        filePath
          ? Promise.resolve(readUsersFromFile(filePath))
          : // The accounts are in the site's store, which the site reaches with
            // BLOB_PUBLIC_READ_WRITE_TOKEN; prefer it over the image-sync token.
            readUsersFromBlob(
              process.env.BLOB_PUBLIC_READ_WRITE_TOKEN || config.blob.readWriteToken
            ),
    });

    console.log(JSON.stringify(summary, null, 2));
    if (summary.result?.failed.total) process.exitCode = 1;
  } finally {
    if (!options.noDb) await require("../src/db").closePool();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Users migration failed.");
    console.error(error.message);
    if (error.summary) console.error(JSON.stringify(error.summary, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  readUsersFromBlob,
  runUserMigration,
};
