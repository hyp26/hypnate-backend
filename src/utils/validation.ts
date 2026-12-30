import { z } from "zod";

// Match the existing Add/Edit Product forms and the nullable Prisma fields.
// An omitted optional field is left alone on PATCH/PUT; null or blank clears it.
const numberInput = z.union([z.number(), z.string().trim().min(1)]).transform(value => Number(value));
const positivePrice = numberInput.pipe(z.number().finite().positive().max(1e12));
const stock = numberInput.pipe(z.number().int().nonnegative().max(2147483647));
const nullableText = (max: number) => z.string().trim().max(max).nullable().transform(value => value || null).optional();
const imageUrl = z.string().trim().max(2048).nullable().transform(value => value || null)
  .refine(value => {
    if (value === null) return true;
    try {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
    } catch { return false; }
  }, "Use a valid HTTP or HTTPS image URL").optional();

export const productSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: nullableText(1000),
  category: nullableText(150),
  price: positivePrice,
  stock,
  imageUrl,
  mrp: positivePrice.nullable().optional(),
  sizes: z.array(z.string().trim().min(1).max(40)).max(100)
    .transform(values => [...new Set(values)]).optional(),
});
