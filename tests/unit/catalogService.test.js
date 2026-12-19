const test = require("node:test");
const assert = require("node:assert/strict");

const { createCatalogService } = require("../../src/services/catalogService");

function makeRow(overrides = {}) {
  const base = {
    MD_ID: 100,
    VA_ID: 200,
    MD_CODICE: "ABC123",
    VA_CODICE: "BLUE",
    SR_DES: "DONNA",
    GS_DES: "Abbigliamento",
    CG_DES: "MAGLIERIA",
    GR_DES: "Camicia",
    TI_DES: "MONDE",
    ST_SIGLA: "261",
    ST_DES: "Primavera estate 2026",
    CR_DES: "Blu",
    COLORE_VERO: null,
    MD_DES: "",
    DESCRIZIONE_BREVE_IT: "Camicia slim fit",
    DESCRIZIONE_BREVE: "Camicia slim fit",
    DESCRIZIONE_SPECIALE_IT: "CAMICIA SLIM FIT",
    DESCRIZIONE_SPECIALE: "CAMICIA SLIM FIT",
    SIZE_AND_FIT_IT: "&nbsp;<BR/>Camicia in cotone<BR/>Slim fit<BR/>",
    SIZE_AND_FIT: null,
    VA_PREZZO_VEN: 199,
  };

  for (let index = 0; index < 16; index += 1) {
    base[`RIFERIMENTO_${index}`] = null;
  }

  return {
    ...base,
    ...overrides,
  };
}

test("listProducts hides current-season products with zero allowed stock", async () => {
  const service = createCatalogService({
    getActiveCatalogRows: async () => [makeRow()],
    getActiveVariantTotals: async () => new Map(),
    getVariantStockByIds: async () => new Map(),
  });

  const result = await service.listProducts({});

  assert.equal(result.items.length, 0);
  assert.equal(result.pagination.totalItems, 0);
});

test("getProductDetail returns not found for zero-stock products", async () => {
  const service = createCatalogService({
    getActiveCatalogRows: async () => [makeRow()],
    getActiveVariantTotals: async () => new Map(),
    getVariantStockByIds: async () => new Map(),
  });

  await assert.rejects(
    service.getProductDetail("mdl_100"),
    /Product not found: mdl_100/
  );
});

test("listProducts still returns allowed-store products with positive stock", async () => {
  const stockMap = new Map([[200, { totalQty: 2, sizeQty: { M: 2 } }]]);
  const service = createCatalogService({
    getActiveCatalogRows: async () => [makeRow()],
    getActiveVariantTotals: async () => stockMap,
    getVariantStockByIds: async () => stockMap,
  });

  const result = await service.listProducts({});

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].availability, "available");
  assert.equal(result.items[0].totalStock, 2);
});

test("concurrent requests share one catalog load", async () => {
  const stockMap = new Map([[200, { totalQty: 2, sizeQty: { M: 2 } }]]);
  let catalogLoads = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const service = createCatalogService({
    getActiveCatalogRows: async () => {
      catalogLoads += 1;
      await gate;
      return [makeRow()];
    },
    getActiveVariantTotals: async () => stockMap,
    getVariantStockByIds: async () => stockMap,
  });

  const requests = [
    service.listProducts({}),
    service.getProductDetail("mdl_100"),
    service.lookupStock(["ABC123BLUE"]),
    service.getCatalogFacets(),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const [list, detail, stock, facets] = await Promise.all(requests);

  assert.equal(catalogLoads, 1);
  assert.equal(list.items.length, 1);
  assert.equal(detail.id, "mdl_100");
  assert.equal(stock.ABC123BLUE.totalQty, 2);
  assert.equal(facets.availability.available, 1);
});

test("product summaries are rebuilt only when the stock snapshot changes", async () => {
  let stockMap = new Map([[200, { totalQty: 2, sizeQty: { M: 2 } }]]);
  const service = createCatalogService({
    getActiveCatalogRows: async () => [makeRow()],
    getActiveVariantTotals: async () => stockMap,
    getVariantStockByIds: async () => stockMap,
  });

  const first = await service.listProducts({});
  const second = await service.listProducts({});
  assert.equal(first.items[0], second.items[0]);
  assert.equal(second.items[0].totalStock, 2);

  stockMap = new Map([[200, { totalQty: 5, sizeQty: { M: 5 } }]]);
  const third = await service.listProducts({});
  assert.equal(third.items[0].totalStock, 5);

  stockMap = new Map();
  const fourth = await service.listProducts({});
  assert.equal(fourth.items.length, 0);
});

test("clearCache forces the next request to reload the catalog", async () => {
  const stockMap = new Map([[200, { totalQty: 2, sizeQty: { M: 2 } }]]);
  let catalogLoads = 0;
  const service = createCatalogService({
    getActiveCatalogRows: async () => {
      catalogLoads += 1;
      return [makeRow()];
    },
    getActiveVariantTotals: async () => stockMap,
    getVariantStockByIds: async () => stockMap,
  });

  await service.listProducts({});
  await service.listProducts({});
  assert.equal(catalogLoads, 1);

  service.clearCache();
  await service.listProducts({});
  assert.equal(catalogLoads, 2);
});
