const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const sqlText = readFileSync(path.resolve(__dirname, "../../sql/albero-users.sql"), "utf-8");
// Comments explain; only the statements are checked.
const statements = sqlText.replace(/--.*$/gm, "");

test("the users SQL only ever creates its own table and indexes", () => {
  // The database is shared with the ERP: nothing destructive, nothing that
  // changes an object that already exists.
  for (const keyword of ["DROP", "ALTER", "TRUNCATE", "DELETE", "UPDATE", "INSERT", "MERGE", "EXEC", "GRANT"]) {
    assert.doesNotMatch(statements, new RegExp(`\\b${keyword}\\b`, "i"), `${keyword} is not allowed`);
  }

  const objects = [...statements.matchAll(/\bdbo\.([A-Za-z0-9_]+)/g)].map((match) => match[1]);
  assert.ok(objects.length > 0);
  assert.deepEqual([...new Set(objects)], ["Albero_Users"]);
  assert.doesNotMatch(statements, /\bREFERENCES\b/i);
});

test("every CREATE in the users SQL is guarded, so the installer is repeatable", () => {
  const creates = [...statements.matchAll(/\bCREATE\s+(TABLE|UNIQUE\s+INDEX|INDEX)\s+(\S+)/gi)];
  assert.equal(creates.length, 4);

  assert.match(statements, /IF OBJECT_ID\(N'dbo\.Albero_Users', N'U'\) IS NULL\s+BEGIN\s+CREATE TABLE dbo\.Albero_Users/);
  for (const [, kind, name] of creates) {
    if (/TABLE/i.test(kind)) continue;
    assert.match(
      statements,
      new RegExp(`IF NOT EXISTS \\([^;]*name = N'${name}'[^;]*\\)\\s+BEGIN\\s+CREATE (UNIQUE )?INDEX ${name}\\b`),
      `${name} must be created only when missing`
    );
  }
});

test("the users table enforces what the application relies on", () => {
  assert.match(statements, /CONSTRAINT PK_Albero_Users PRIMARY KEY CLUSTERED \(id\)/);
  assert.match(statements, /email nvarchar\(320\) COLLATE Latin1_General_100_CI_AS NOT NULL/);
  assert.match(statements, /CREATE UNIQUE INDEX UX_Albero_Users_email\s+ON dbo\.Albero_Users\(email\)/);
  assert.match(statements, /CREATE INDEX IX_Albero_Users_verification_token\s+ON dbo\.Albero_Users\(verification_token\)/);
  assert.match(statements, /CREATE INDEX IX_Albero_Users_discount_code\s+ON dbo\.Albero_Users\(discount_code, discount_used\)/);
  assert.match(statements, /CHECK \(ISJSON\(profile_json\) = 1\)/);
});

test("the users repository only ever touches its own table", () => {
  const source = readFileSync(
    path.resolve(__dirname, "../../src/repositories/userRepository.js"),
    "utf-8"
  );
  const objects = [...source.matchAll(/\bdbo\.([A-Za-z0-9_]+)/g)].map((match) => match[1]);
  assert.ok(objects.length > 0);
  assert.deepEqual([...new Set(objects)], ["Albero_Users"]);
});
