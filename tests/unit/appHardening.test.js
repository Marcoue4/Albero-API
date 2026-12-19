process.env.ALBERO_API_RUNTIME_SECRET = "test-runtime-secret";
process.env.ENABLE_DEV_INSPECTOR = "true";

const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const http = require("node:http");
const { createApp } = require("../../src/app");
const { acceptsGzip } = require("../../src/lib/jsonCompression");
const { createHttpTestServer } = require("../helpers/httpTestServer");

const SECRET_HEADER = { "x-albero-runtime-secret": "test-runtime-secret" };

function makeCatalogService(itemCount = 60) {
  const items = Array.from({ length: itemCount }, (_, index) => ({
    id: `mdl_${index}`,
    name: `Prodotto di prova numero ${index} — città`,
    brand: "MONDE",
    price: 100 + index,
  }));

  return {
    async listProducts() {
      return {
        items,
        pagination: { page: 1, pageSize: itemCount, totalItems: itemCount, totalPages: 1 },
      };
    },
    async getProductDetail(id) {
      return { id };
    },
    async lookupStock() {
      return {};
    },
    async getCatalogFacets() {
      return {};
    },
    clearCache() {},
  };
}

// fetch() transparently decompresses, so raw requests are used to look at
// what actually goes over the wire.
function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
        );
      })
      .on("error", reject);
  });
}

test("acceptsGzip follows the Accept-Encoding header", () => {
  assert.equal(acceptsGzip("gzip, deflate, br"), true);
  assert.equal(acceptsGzip("br;q=1.0, gzip;q=0.8"), true);
  assert.equal(acceptsGzip("*"), true);
  assert.equal(acceptsGzip("gzip;q=0"), false);
  assert.equal(acceptsGzip("gzip;q=0, *"), false);
  assert.equal(acceptsGzip("identity"), false);
  assert.equal(acceptsGzip(undefined), false);
});

test("large JSON responses are gzipped when the client asks for it", async () => {
  const server = await createHttpTestServer(
    createApp({ catalogService: makeCatalogService() })
  );

  try {
    const plain = await rawGet(`${server.baseUrl}/api/products`, {
      "accept-encoding": "identity",
    });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers["content-encoding"], undefined);

    const gzipped = await rawGet(`${server.baseUrl}/api/products`, {
      "accept-encoding": "gzip, deflate, br",
    });
    assert.equal(gzipped.status, 200);
    assert.equal(gzipped.headers["content-encoding"], "gzip");
    assert.match(gzipped.headers["content-type"], /^application\/json/);
    assert.match(String(gzipped.headers.vary), /Accept-Encoding/i);
    assert.equal(Number(gzipped.headers["content-length"]), gzipped.body.length);
    assert.ok(gzipped.body.length < plain.body.length / 2);
    assert.deepEqual(
      JSON.parse(zlib.gunzipSync(gzipped.body).toString("utf8")),
      JSON.parse(plain.body.toString("utf8"))
    );
  } finally {
    await server.close();
  }
});

test("small responses and error status codes are left as they are", async () => {
  const server = await createHttpTestServer(
    createApp({ catalogService: makeCatalogService() })
  );

  try {
    const small = await rawGet(`${server.baseUrl}/health`, {
      "accept-encoding": "gzip",
    });
    assert.equal(small.status, 200);
    assert.equal(small.headers["content-encoding"], undefined);
    assert.equal(JSON.parse(small.body.toString("utf8")).status, "ok");

    const unauthorized = await rawGet(`${server.baseUrl}/api/runtime/orders`, {
      "accept-encoding": "gzip",
    });
    assert.equal(unauthorized.status, 401);
  } finally {
    await server.close();
  }
});

test("health does not reveal database coordinates without the runtime secret", async () => {
  const server = await createHttpTestServer(
    createApp({ catalogService: makeCatalogService() })
  );

  try {
    const anonymous = await fetch(`${server.baseUrl}/health`);
    const anonymousBody = await anonymous.json();
    assert.equal(anonymousBody.status, "ok");
    assert.equal(anonymousBody.database, undefined);
    assert.equal(anonymous.headers.get("x-powered-by"), null);

    const authorized = await fetch(`${server.baseUrl}/health`, {
      headers: SECRET_HEADER,
    });
    const authorizedBody = await authorized.json();
    assert.equal(typeof authorizedBody.database.name, "string");
  } finally {
    await server.close();
  }
});

test("the development inspector needs the runtime secret even when enabled", async () => {
  const server = await createHttpTestServer(
    createApp({ catalogService: makeCatalogService() })
  );

  try {
    for (const path of [
      "/api/meta/tables",
      "/api/meta/tables/dbo/Anything/columns",
      "/api/meta/tables/dbo/Anything/rows",
    ]) {
      const anonymous = await fetch(`${server.baseUrl}${path}`);
      assert.equal(anonymous.status, 401, path);

      const wrongSecret = await fetch(`${server.baseUrl}${path}`, {
        headers: { "x-albero-runtime-secret": "test-runtime-secreT" },
      });
      assert.equal(wrongSecret.status, 401, path);
    }
  } finally {
    await server.close();
  }
});
