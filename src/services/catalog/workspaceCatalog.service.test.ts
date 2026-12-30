import { test } from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { parseWorkspaceStructuredCatalog, selectNewCatalogRows, workspaceCatalogImport } from "./workspaceCatalog.service";

test("CSV preview normalizes headers, numeric fields and HTTPS image URL", () => {
  const result = parseWorkspaceStructuredCatalog(Buffer.from(
    "Product Name,Selling Price,Quantity,Category,Description,Image URL\nBottle,699,24,Drinkware,Steel bottle,https://example.com/bottle.jpg\n"
  ), "csv");
  assert.deepEqual(result, { products: [{ name: "Bottle", price: 699, stock: 24, category: "Drinkware", description: "Steel bottle", imageUrl: "https://example.com/bottle.jpg" }], invalid: 0 });
});
test("invalid rows and insecure image links are skipped, oversized or malformed catalogues are rejected", () => {
  const result = parseWorkspaceStructuredCatalog(Buffer.from("name,price,stock,image_url\nGood,10,0,\nBad,-1,0,\nBad stock,10,-2,\nBad link,10,1,http://example.com/a.jpg\n"), "csv");
  assert.equal(result.products.length, 1);
  assert.equal(result.invalid, 3);
  assert.throws(() => parseWorkspaceStructuredCatalog(Buffer.from("name,price\nitem"), "csv"), /Invalid CSV/);
  assert.throws(() => parseWorkspaceStructuredCatalog(Buffer.from("name,price\n" + Array(501).fill("item,10").join("\n")), "csv"), /500/);
});
test("Excel catalogues are parsed across sheets", () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{ name: "Mug", price: 349, stock: 8 }]), "Products");
  const data = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  assert.equal(parseWorkspaceStructuredCatalog(data, "xlsx").products[0].name, "Mug");
});
test("confirmation payload rejects seller override, invalid stock and non-HTTPS image links", () => {
  const row = { name: "Bottle", price: 10, stock: 1 };
  assert.ok(workspaceCatalogImport.safeParse({ products: [row] }).success);
  for (const bad of [{ ...row, sellerId: 2 }, { ...row, stock: -1 }, { ...row, price: "10" }, { ...row, imageUrl: "javascript:alert(1)" }, { ...row, imageUrl: "https://user:pass@example.com" }]) {
    assert.equal(workspaceCatalogImport.safeParse({ products: [bad] }).success, false);
  }
});
test("repeat imports skip same-name/category records without overwriting", () => {
  const row = { name: "Bottle", category: "Drinkware", price: 20, stock: 2 };
  const fresh = selectNewCatalogRows([row, { ...row, name: "  bottle ", price: 99 }, { ...row, category: "Outdoor" }, { name: "Mug", price: 10, stock: 0 }], [{ name: "BOTTLE", category: "drinkware" }]);
  assert.deepEqual(fresh.map(x => [x.name, x.category]), [["Bottle", "Outdoor"], ["Mug", undefined]]);
});

import { parsePdfLayout, matchPdfPhotos } from "./pdfCatalogImages";

test("PDF photo suggestions use spatial proximity rather than AI result order", () => {
  const xml = '<page number="1">' +
    '<image top="145" left="57" width="210" height="210" src="/tmp/catalog-1_1.jpg"/>' +
    '<image top="145" left="328" width="210" height="210" src="/tmp/catalog-1_2.jpg"/>' +
    '<image top="465" left="57" width="210" height="210" src="/tmp/catalog-1_3.jpg"/>' +
    '<image top="465" left="328" width="210" height="210" src="/tmp/catalog-1_4.jpg"/>' +
    '<text top="381" left="48" width="115" height="12"><b>Ocean Steel Bottle</b></text>' +
    '<text top="381" left="319" width="117" height="12">Sand Ceramic Mug</text>' +
    '<text top="701" left="48" width="139" height="12">Everyday Canvas Tote</text>' +
    '<text top="701" left="319" width="136" height="12">Midnight Headphones</text></page>';
  const layout = parsePdfLayout(xml);
  assert.deepEqual(matchPdfPhotos(["Midnight Headphones", "Ocean Steel Bottle", "Sand Ceramic Mug", "Everyday Canvas Tote", "Unknown"], layout),
    ["photo-4", "photo-1", "photo-2", "photo-3", null]);
  assert.deepEqual(matchPdfPhotos(["Ocean Steel Bottle", "Ocean Steel Bottle"], layout), [null, null]);
  assert.deepEqual(matchPdfPhotos(["Ocean Steel Bottle"], { ...layout, photos: [...layout.photos, { ...layout.photos[0], id: "ambiguous" }] }), [null]);
});
