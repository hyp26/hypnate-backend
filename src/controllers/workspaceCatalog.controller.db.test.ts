import { test } from "node:test";
import assert from "node:assert/strict";
import prisma from "../prisma/client";
import { importCatalog } from "./workspaceCatalog.controller";

function isolatedDatabase() {
  try {
    const url = new URL(process.env.TEST_DATABASE_URL ?? "");
    return process.env.NODE_ENV === "test" &&
      process.env.TEST_DATABASE_URL === process.env.DATABASE_URL &&
      ["postgres", "localhost", "127.0.0.1"].includes(url.hostname) &&
      url.pathname === "/hypnate_ci" && url.username === "hypnate_ci";
  } catch { return false; }
}
async function call(sellerId: number, products: unknown[], role = "SELLER", fillMissingImages = false) {
  const response: { status: number; body?: any } = { status: 200 };
  const req: any = { user: { role, sellerId }, body: { products, fillMissingImages } };
  const res: any = {
    status(code: number) { response.status = code; return this; },
    json(body: unknown) { response.body = body; return this; },
  };
  await importCatalog(req, res, error => { if (error) throw error; });
  return response;
}
test("workspace import is tenant scoped, append-only and safe against concurrent duplicate imports", { skip: !isolatedDatabase() }, async () => {
  const ids: number[] = [];
  try {
    const a = await prisma.seller.create({ data: { businessName: "catalogue-a-" + Date.now() } });
    ids.push(a.id);
    const b = await prisma.seller.create({ data: { businessName: "catalogue-b-" + Date.now() } });
    ids.push(b.id);
    const row = { name: "Sample", price: 299, stock: 2, category: "Test" };
    await prisma.product.create({ data: { ...row, price: 50, sellerId: b.id } });
    assert.equal((await call(a.id, [{ ...row, sellerId: b.id }])).status, 400);
    assert.equal((await call(a.id, [row], "ADMIN")).status, 403);
    const results = await Promise.all([call(a.id, [row]), call(a.id, [row])]);
    assert.deepEqual(results.map(r => r.body.imported).sort(), [0, 1]);
    const duplicate = await call(a.id, [{ ...row, price: 900 }]);
    assert.equal(duplicate.body.skipped, 1);
    const imageUrl = "https://media.hypnate.in/products/test.jpg";
    const repair = await call(a.id, [{ ...row, price: 900, stock: 99, imageUrl }], "SELLER", true);
    assert.equal(repair.body.updatedImages, 1);
    const second = await call(a.id, [{ ...row, imageUrl: "https://media.hypnate.in/products/other.jpg" }], "SELLER", true);
    assert.equal(second.body.updatedImages, 0);
    const products = await prisma.product.findMany({ where: { sellerId: { in: ids } }, orderBy: { sellerId: "asc" } });
    assert.equal(products.length, 2);
    assert.equal(products.find(p => p.sellerId === a.id)?.price, 299);
    assert.equal(products.find(p => p.sellerId === b.id)?.price, 50);
    assert.equal(products.find(p => p.sellerId === a.id)?.stock, 2);
    assert.equal(products.find(p => p.sellerId === a.id)?.imageUrl, imageUrl);
    assert.equal(products.find(p => p.sellerId === b.id)?.imageUrl, null);
  } finally {
    await prisma.product.deleteMany({ where: { sellerId: { in: ids } } });
    await prisma.seller.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});
