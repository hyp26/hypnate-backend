import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { AuthRequest } from "../middleware/authMiddleware";
import { catalogUpload } from "../middleware/upload.middleware";
import { previewCatalog, importCatalog } from "../controllers/workspaceCatalog.controller";
import {
  createProduct,
  getAllProducts,
  getProductById,
  updateProduct,
  deleteProduct,
  updateStock,
  getLowStockProducts,
} from "../controllers/product.controller";
import { verifyToken } from "../middleware/authMiddleware";
import { requirePlanFeature } from "../middleware/plan.middleware";

const router = Router();

// protect all product routes
router.use(verifyToken, requirePlanFeature("commerceWorkspace"));

router.get("/low-stock", getLowStockProducts);

const catalogueLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, limit: 10,
  keyGenerator: req => "catalogue:" + ((req as AuthRequest).user?.sellerId ?? "unknown"),
  standardHeaders: true, legacyHeaders: false,
  message: { message: "Too many catalogue requests. Try again in a few minutes." },
});
router.post("/catalog/preview", catalogueLimiter, catalogUpload.single("file"), previewCatalog);
router.post("/catalog/import", importCatalog);

// Product creation is JSON-only (image already uploaded separately)
router.post("/", createProduct);

router.get("/", getAllProducts);
router.get("/:id", getProductById);

// Update product via JSON patch (imageUrl optional)
router.put("/:id", updateProduct);

router.patch("/:id/stock", updateStock);
router.delete("/:id", deleteProduct);

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof multer.MulterError) {
    return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ message: "Invalid catalogue upload or file too large" });
  }
  if (error instanceof Error && error.message.startsWith("Unsupported file type.")) {
    return res.status(400).json({ message: error.message });
  }
  return next(error);
});

export default router;
