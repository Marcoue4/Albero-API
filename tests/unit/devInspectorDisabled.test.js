process.env.ALBERO_API_RUNTIME_SECRET = "test-runtime-secret";
process.env.ENABLE_DEV_INSPECTOR = "false";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../../src/app");
const { createHttpTestServer } = require("../helpers/httpTestServer");

test("the development inspector stays closed when disabled, even with the secret", async () => {
  const server = await createHttpTestServer(createApp({ catalogService: {} }));

  try {
    const response = await fetch(`${server.baseUrl}/api/meta/tables`, {
      headers: { "x-albero-runtime-secret": "test-runtime-secret" },
    });
    assert.equal(response.status, 403);
  } finally {
    await server.close();
  }
});
