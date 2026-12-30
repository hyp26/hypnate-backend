import { test } from "node:test";
import assert from "node:assert/strict";
import prisma from "../prisma/client";
import { createProduct, updateProduct } from "./product.controller";
import { productSchema } from "../utils/validation";

function isolatedDatabase() {
  try {
    const url = new URL(process.env.TEST_DATABASE_URL ?? "");
    return process.env.NODE_ENV === "test" &&
      process.env.TEST_DATABASE_URL === process.env.DATABASE_URL &&
      ["postgres", "localhost", "127.0.0.1"].includes(url.hostname) &&
      url.pathname === "/hypnate_ci" && url.username === "hypnate_ci";
  } catch { return false; }
}
function call(handler: typeof createProduct, sellerId: number, body: unknown, id?: number) {
  const response: { status: number; body?: any } = { status: 200 };
  const req: any = { user: { id: 1, role: "SELLER", sellerId }, body, params: { id: String(id ?? "") } };
  const res: any = {
    status(code: number) { response.status = code; return this; },
    json(value: unknown) { response.body = value; return this; },
  };
  return handler(req, res, err => { if (err) throw err; }).then(() => response);
}
const sample = { name: "Spotnami", category: "Clothing", description: null, price: 299,
  mrp: 499, stock: 50, imageUrl: "https://media.hypnate.in/products/test.jpg",
  sizes: ["XS", "S", "M", "L", "XL", "XXL", "3XL"] };

test("existing Add Product payload validates even with omitted optional fields", () => {
  const parsed = productSchema.safeParse(sample);
  assert.ok(parsed.success);
  const blank = productSchema.safeParse({ ...sample, category: null, imageUrl: null, mrp: null });
  assert.ok(blank.success);
  assert.equal(productSchema.safeParse({ ...sample, stock: null }).success, false);
  assert.equal(productSchema.safeParse({ ...sample, price: -1 }).success, false);
  assert.equal(productSchema.safeParse({ ...sample, imageUrl: "javascript:alert(1)" }).success, false);
  assert.deepEqual(productSchema.partial().parse({ imageUrl: "", description: null, sizes: [] }),
    { imageUrl: null, description: null, sizes: [] });
});
test("create and edit preserve MRP/sizes, handle null fields and return 400 on invalid products", { skip: !isolatedDatabase() }, async () => {
  const ids: number[] = [];
  try {
    const a = await prisma.seller.create({ data: { businessName: "product-form-a-" + Date.now() } }); ids.push(a.id);
    const b = await prisma.seller.create({ data: { businessName: "product-form-b-" + Date.now() } }); ids.push(b.id);
    const response = await call(createProduct, a.id, sample);
    assert.equal(response.status, 201);
    const created = response.body;
    assert.equal(created.description, null);
    assert.equal(created.mrp, 499);
    assert.deepEqual(created.sizes, sample.sizes);
    assert.equal(created.imageUrl, sample.imageUrl);
    const invalid = await call(createProduct, a.id, { ...sample, price: -1 });
    assert.equal(invalid.status, 400);
    const unowned = await call(updateProduct, b.id, { price: 999 }, created.id);
    assert.equal(unowned.status, 404);
    const updated = await call(updateProduct, a.id, { description: "New details", imageUrl: "", mrp: null, sizes: ["M"] }, created.id);
    assert.equal(updated.status, 200);
    assert.equal(updated.body.imageUrl, null);
    assert.equal(updated.body.mrp, null);
    assert.deepEqual(updated.body.sizes, ["M"]);
    assert.equal(updated.body.price, 299);
    const noImage = await call(createProduct, a.id, { name: "Plain", price: 20, stock: 0, imageUrl: null, category: null });
    assert.equal(noImage.status, 201);
    assert.equal(noImage.body.imageUrl, null);
    assert.deepEqual(noImage.body.sizes, []);
  } finally {
    await prisma.product.deleteMany({ where: { sellerId: { in: ids } } });
    await prisma.seller.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});
