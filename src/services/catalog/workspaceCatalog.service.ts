import Papa from "papaparse";
import * as XLSX from "xlsx";
import { z } from "zod";
import { extractTextFromFile } from "./extractText";
import { extractProductsWithAI } from "./aiExtractProducts";
import { extractPdfCataloguePhotos } from "./pdfCatalogImages";

export const MAX_CATALOG_PRODUCTS = 500;
const normalizeHeader = (value: unknown) => String(value ?? "").trim().toLowerCase().replace(/\s+/g, "_");
const httpsUrl = z.string().trim().max(2048).url().refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}, "Image URL must be HTTPS");

export const workspaceCatalogRow = z.object({
  name: z.string().trim().min(1).max(200),
  price: z.number().finite().positive().max(1e12),
  category: z.string().trim().max(150).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  stock: z.number().int().min(0).max(2147483647),
  imageUrl: httpsUrl.nullable().optional(),
}).strict();

export type WorkspaceCatalogRow = z.infer<typeof workspaceCatalogRow>;
export const workspaceCatalogImport = z.object({
  products: z.array(workspaceCatalogRow).min(1).max(MAX_CATALOG_PRODUCTS),
  fillMissingImages: z.boolean().optional(),
}).strict();
export class CatalogInputError extends Error {}

function textOrNull(value: unknown): string | null {
  return value == null ? null : String(value).trim() || null;
}
function numeric(value: unknown, defaultValue?: number): number {
  if (value == null || String(value).trim() === "") return defaultValue ?? NaN;
  const cleaned = String(value).trim().replace(/[,₹$]/g, "");
  return /^\d+(?:\.\d+)?$/.test(cleaned) ? Number(cleaned) : NaN;
}

function validateRows(input: unknown[]): { products: WorkspaceCatalogRow[]; invalid: number } {
  if (input.length > MAX_CATALOG_PRODUCTS) throw new CatalogInputError("Catalogue must contain 500 products or fewer");
  const products: WorkspaceCatalogRow[] = [];
  let invalid = 0;
  for (const raw of input) {
    if (!raw || typeof raw !== "object") { invalid++; continue; }
    const row: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) row[normalizeHeader(key)] = value;
    const parsed = workspaceCatalogRow.safeParse({
      name: textOrNull(row.name ?? row.product_name ?? row.product) ?? "",
      price: numeric(row.price ?? row.selling_price ?? row.sale_price ?? row.amount),
      category: textOrNull(row.category),
      description: textOrNull(row.description),
      stock: numeric(row.stock ?? row.quantity ?? row.inventory, 0),
      imageUrl: textOrNull(row.image_url ?? row.imageurl ?? row.image),
    });
    if (parsed.success) products.push(parsed.data);
    else invalid++;
  }
  return { products, invalid };
}

export function parseWorkspaceStructuredCatalog(buffer: Buffer, extension: string) {
  let rows: Record<string, unknown>[] = [];
  if (extension === "csv") {
    const parsed = Papa.parse<Record<string, unknown>>(buffer.toString("utf8"), {
      header: true, skipEmptyLines: "greedy", transformHeader: normalizeHeader,
    });
    if (parsed.errors.length) throw new CatalogInputError("Invalid CSV format. Check the headers and row lengths.");
    rows = parsed.data;
  } else if (extension === "xls" || extension === "xlsx") {
    const workbook = XLSX.read(buffer, { type: "buffer", raw: false, cellDates: false, sheetRows: MAX_CATALOG_PRODUCTS + 2 });
    for (const sheetName of workbook.SheetNames) {
      rows.push(...XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets[sheetName], {
        defval: "", raw: false, blankrows: false,
      }));
      if (rows.length > MAX_CATALOG_PRODUCTS) throw new CatalogInputError("Catalogue must contain 500 products or fewer");
    }
  } else throw new CatalogInputError("Unsupported spreadsheet format");
  return validateRows(rows);
}

export async function previewWorkspaceCatalog(file: Express.Multer.File) {
  const extension = (file.originalname.split(".").pop() || "").toLowerCase();
  if (["csv", "xls", "xlsx"].includes(extension)) return parseWorkspaceStructuredCatalog(file.buffer, extension);
  if (!["pdf", "doc", "docx", "txt"].includes(extension)) throw new CatalogInputError("Unsupported file format");
  const text = await extractTextFromFile(file.buffer, file.mimetype);
  if (!text.trim()) throw new CatalogInputError("No readable text found. Scanned documents require a text-based catalogue.");
  const result = validateRows(await extractProductsWithAI(text));
  if (extension === "pdf" && result.products.length) {
    return { ...result, ...await extractPdfCataloguePhotos(file.buffer, result.products.map(p => p.name)) };
  }
  return result;
}

const identity = (row: { name: string; category?: string | null }) =>
  JSON.stringify([row.name.trim().toLowerCase(), (row.category ?? "").trim().toLowerCase()]);

// Import is append-only. Repeated same-name/category entries are skipped.
export function selectNewCatalogRows(rows: WorkspaceCatalogRow[], existing: { name: string; category?: string | null }[]) {
  const seen = new Set(existing.map(identity));
  return rows.filter(row => {
    const key = identity(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
