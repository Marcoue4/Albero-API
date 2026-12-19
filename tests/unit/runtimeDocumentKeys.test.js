require("../helpers/offlineDbEnv");

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

function loadRepositoryWithFakeDb(queries) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "../db") {
      return {
        getPool: async () => {
          throw new Error("no pool in unit tests");
        },
        runQuery: async (query, bind) => {
          queries.push({ query, bind });
          return { recordset: [] };
        },
        sql: { NVarChar: () => "NVarChar", MAX: "MAX" },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const modulePath = require.resolve("../../src/repositories/runtimeDocumentRepository");
  delete require.cache[modulePath];
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  }
}

test("the back-in-stock notification record is an allowed runtime document", async () => {
  const queries = [];
  const { readRuntimeDocument } = loadRepositoryWithFakeDb(queries);

  const result = await readRuntimeDocument("back-in-stock-notifications");

  assert.deepEqual(result, {
    key: "back-in-stock-notifications",
    document: null,
    revision: null,
    updatedAt: null,
  });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].bind[0].value, "back-in-stock-notifications");
});

test("runtime document keys outside the allow-list are refused without a query", async () => {
  const queries = [];
  const { readRuntimeDocument } = loadRepositoryWithFakeDb(queries);

  await assert.rejects(readRuntimeDocument("users"), (error) => {
    assert.equal(error.message, "RUNTIME_DOCUMENT_KEY_NOT_ALLOWED");
    assert.equal(error.statusCode, 404);
    return true;
  });
  assert.equal(queries.length, 0);
});
