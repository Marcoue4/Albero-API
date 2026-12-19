/*
 * Creates dbo.Albero_Users (storefront customer accounts) when it is missing.
 *
 *   npm run install-users -- --print   show the SQL and exit, no connection
 *   npm run install-users              create the table and indexes if missing
 *
 * Additive and idempotent: see sql/albero-users.sql. Set
 * RUNTIME_DATA_GRANT_USER=<api_db_user> when the installer runs with a
 * different SQL login than the API.
 */
const { readFileSync } = require("node:fs");
const path = require("node:path");

const SQL_PATH = path.resolve(__dirname, "../sql/albero-users.sql");

function readBatches() {
  return readFileSync(SQL_PATH, "utf-8")
    .split(/^\s*GO\s*$/gim)
    .map((batch) => batch.trim())
    .filter(Boolean);
}

function quoteIdentifier(identifier) {
  return `[${String(identifier).replace(/]/g, "]]")}]`;
}

async function main() {
  const batches = readBatches();

  if (process.argv.includes("--print")) {
    console.log(`-- ${SQL_PATH}`);
    console.log(batches.join("\nGO\n"));
    console.log("\n-- Nothing was executed (--print).");
    return;
  }

  // Required here, not at the top, so --print never opens a connection.
  const { closePool, runQuery, sql } = require("../src/db");

  async function tableExists() {
    const result = await runQuery(
      "SELECT OBJECT_ID(N'dbo.Albero_Users', N'U') AS object_id"
    );
    return result.recordset[0]?.object_id != null;
  }

  async function grantApiPermissions(userName) {
    if (!userName) return;

    const result = await runQuery(
      "SELECT COUNT(*) AS count FROM sys.database_principals WHERE name = @userName",
      [{ name: "userName", type: sql.NVarChar, value: userName }]
    );
    if (!Number(result.recordset[0]?.count || 0)) {
      throw new Error(`Database principal not found for RUNTIME_DATA_GRANT_USER=${userName}`);
    }

    await runQuery(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.Albero_Users TO ${quoteIdentifier(userName)}`
    );
    console.log(`Granted API permissions on dbo.Albero_Users to ${userName}.`);
  }

  try {
    const existedBefore = await tableExists();
    for (const batch of batches) await runQuery(batch);
    await grantApiPermissions(process.env.RUNTIME_DATA_GRANT_USER);

    console.log(
      existedBefore
        ? "dbo.Albero_Users already existed: table left as it was, missing indexes (if any) created."
        : "Created dbo.Albero_Users and its indexes."
    );
  } finally {
    await closePool();
  }
}

main().catch((error) => {
  console.error("Failed to install the Albero users table.");
  console.error(error);
  process.exitCode = 1;
});
