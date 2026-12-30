import { NextFunction, Response } from "express";
import prisma from "../prisma/client";
import { AuthRequest } from "../middleware/authMiddleware";
import { CatalogInputError, previewWorkspaceCatalog, selectNewCatalogRows, workspaceCatalogImport } from "../services/catalog/workspaceCatalog.service";

export async function previewCatalog(req: AuthRequest, res: Response, next: NextFunction) {
  if (req.user?.role !== "SELLER" || !req.user.sellerId) return res.status(403).json({ message: "Seller account required" });
  if (!req.file) return res.status(400).json({ message: "Select a catalogue file" });
  try {
    const result = await previewWorkspaceCatalog(req.file);
    if (!result.products.length) return res.status(422).json({ message: "No valid products found. Names, positive prices and non-negative integer stock are required." });
    return res.json(result);
  } catch (error) {
    if (error instanceof CatalogInputError) return res.status(400).json({ message: error.message });
    // Never expose document text, AI provider errors, or secrets.
    if ((error as { status?: number })?.status === 503) return res.status(503).json({ message: "Document extraction is unavailable. Try a CSV or Excel catalogue." });
    if (error instanceof SyntaxError) return res.status(422).json({ message: "Catalogue could not be read. Check the file or try CSV." });
    return res.status(422).json({ message: "Catalogue could not be processed. Check the file or try CSV." });
  }
}

export async function importCatalog(req: AuthRequest, res: Response, next: NextFunction) {
  const sellerId = req.user?.sellerId;
  if (req.user?.role !== "SELLER" || !sellerId) return res.status(403).json({ message: "Seller account required" });
  const parsed = workspaceCatalogImport.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: "Invalid catalogue rows. Check names, prices, stock and image URLs." });
  try {
    const rows = parsed.data.products;
    const counts = await prisma.$transaction(async tx => {
      // Serialize concurrent imports within the same seller; manual Add Product is unchanged.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(12490211, ${sellerId}::int)`;
      const existing = await tx.product.findMany({
        where: { sellerId, OR: rows.map(row => ({ name: { equals: row.name, mode: "insensitive" as const } })) },
        select: { id: true, name: true, category: true, imageUrl: true },
      });
      const fresh = selectNewCatalogRows(rows, existing);
      let updatedImages = 0;
      if (parsed.data.fillMissingImages) {
        const unique = selectNewCatalogRows(rows, []);
        const key = (row: { name: string; category?: string | null }) => JSON.stringify([row.name.trim().toLowerCase(), (row.category ?? "").trim().toLowerCase()]);
        for (const row of unique) {
          if (!row.imageUrl) continue;
          const matches = existing.filter(p => key(p) === key(row));
          if (matches.length !== 1 || matches[0].imageUrl) continue;
          const updated = await tx.product.updateMany({ where: { id: matches[0].id, sellerId, OR: [{ imageUrl: null }, { imageUrl: "" }] }, data: { imageUrl: row.imageUrl } });
          updatedImages += updated.count;
        }
      }
      if (!fresh.length) return { imported: 0, updatedImages };
      const created = await tx.product.createMany({
        data: fresh.map(row => ({
          sellerId, name: row.name, price: row.price, stock: row.stock,
          category: row.category || null, description: row.description || null,
          imageUrl: row.imageUrl || null,
        })),
      });
      return { imported: created.count, updatedImages };
    }, { timeout: 30000 });
    return res.json({ imported: counts.imported, skipped: rows.length - counts.imported - counts.updatedImages, total: rows.length, ...(parsed.data.fillMissingImages ? { updatedImages: counts.updatedImages } : {}) });
  } catch (error) { return next(error); }
}
