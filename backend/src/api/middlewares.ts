import multer from "multer"
import sharp from "sharp"
import { defineMiddlewares, type MedusaNextFunction, type MedusaRequest, type MedusaResponse } from "@medusajs/framework/http"
import { qboSettledGuard } from "../lib/qbo-settled-guard"

/* Pre-packed lines (lib/prepack.ts) carry a checked split and a price
 * that includes the packing fee; only /store/mbs/carts/:id/prepack may
 * write metadata.prepack. Medusa's own line-item routes accept any
 * metadata, so a buyer could otherwise send a split with no fee. */
function refuseClientPrepack(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const meta = ((req.body ?? {}) as { metadata?: unknown }).metadata
  if (meta && typeof meta === "object" && "prepack" in (meta as Record<string, unknown>)) {
    return res.status(400).json({ type: "invalid_data", message: "Pre-packed lines are set through the pack builder" })
  }
  return next()
}

/**
 * Compresses inbound image uploads before they reach the route handler.
 *
 * Mutates `req.files[i].buffer` in place with a resized + re-encoded
 * JPEG (max 2000×2000, quality 85, mozjpeg). The downstream Medusa
 * `uploadFilesWorkflow` stores whatever buffer is on req.files, so this
 * runs once at the boundary and the stored file is small forever.
 *
 * Why server-side: client-side compression would require overriding
 * Medusa admin's image-picker UI (significant lift). Doing it here
 * normalises every upload path — admin product pictures, future custom
 * image-upload routes, etc. — without the admin UI noticing.
 *
 * Why JPEG (not WebP / AVIF): JPEG is universally supported in the
 * Medusa admin previews + email clients. WebP would shave another
 * ~25% but the storefront PDP carousel is the only consumer of these
 * URLs and it doesn't currently emit a <picture> fallback.
 *
 * Non-image files (PDFs, etc.) pass through untouched. So do SVGs (brand
 * logos: already small, and sharp would flatten them), and an image with
 * transparency stays a PNG (resized only), because JPEG has no alpha and
 * a transparent logo would come out on a black box (brands, 2026-11-12).
 */
async function compressUploadsMiddleware(
  req: MedusaRequest,
  _res: MedusaResponse,
  next: MedusaNextFunction,
): Promise<void> {
  const files = (req as unknown as { files?: Array<{
    buffer?: Buffer
    mimetype?: string
    originalname?: string
    size?: number
  }> }).files
  if (!Array.isArray(files) || files.length === 0) return next()

  await Promise.all(files.map(async (file) => {
    if (!file?.buffer || !file.mimetype?.startsWith("image/") || file.mimetype === "image/svg+xml") return
    try {
      const original = file.buffer.length
      /* Only real see-through pixels count: screenshots often carry an
       * alpha channel that's fully opaque, and those can be JPEGs. */
      const hasAlpha = (await sharp(file.buffer).metadata()).hasAlpha
        && !(await sharp(file.buffer).stats()).isOpaque
      const resized = sharp(file.buffer)
        /* .rotate() with no args reads EXIF orientation and bakes the
         * rotation into the pixels. Without this, phone photos taken
         * in portrait end up sideways once EXIF is stripped. */
        .rotate()
        .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
      const compressed = hasAlpha
        ? await resized.png({ compressionLevel: 9 }).toBuffer()
        : await resized.jpeg({ quality: 85, mozjpeg: true }).toBuffer()
      /* A see-through PNG that needed no resize can come out bigger
       * (an optimised 2.6MB PNG became 3.7MB, 2026-12-02): keep the
       * original then. */
      if (hasAlpha && file.mimetype === "image/png" && compressed.length >= original) {
        const { width = 0, height = 0 } = await sharp(file.buffer).metadata()
        if (width <= 2000 && height <= 2000) {
          // eslint-disable-next-line no-console
          console.info(`[uploads-compress] ${file.originalname}: ${(original / 1024).toFixed(0)}KB kept (re-encoding made it bigger)`)
          return
        }
      }
      const ext = hasAlpha ? "png" : "jpg"
      file.buffer = compressed
      file.mimetype = hasAlpha ? "image/png" : "image/jpeg"
      file.originalname = (file.originalname ?? "image").replace(/\.[^.]+$/, "") + "." + ext
      file.size = compressed.length
      // eslint-disable-next-line no-console
      console.info(`[uploads-compress] ${file.originalname}: ${(original / 1024).toFixed(0)}KB → ${(compressed.length / 1024).toFixed(0)}KB`)
    } catch (e: any) {
      // eslint-disable-next-line no-console
      console.warn(`[uploads-compress] failed for ${file.originalname}: ${e?.message ?? e}`)
      /* Fall through with the original buffer — better to upload
       * uncompressed than fail the operator's image entirely. */
    }
  }))
  next()
}

/**
 * In-memory multer instance for the wholesale-application endpoint.
 *
 * Files arrive as Buffer in `req.files` (Express-multer style). We then hand
 * each one to Medusa's file service, which uploads to MinIO/Bucket. Memory
 * storage keeps things simple — applications are infrequent and files are
 * small (PDFs / scans, ~few MB each).
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,  // 10 MB per file
    files: 2,                    // EIN doc + Resale Certificate only
  },
})

/**
 * Separate multer instance for supplier-invoice PDFs. Larger limit
 * (15 MB) since multi-page invoices with embedded scans can exceed
 * 10 MB. Single file per upload.
 */
const invoiceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
})

/**
 * COA upload — operator uploads compliance docs (PDFs/images) per
 * receiving line item. Up to 50 files at once for bulk-drop UX,
 * 10 MB each (lab COAs are typically 1-3 MB).
 */
const coaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 50 },
})

/**
 * Customer document upload — buyer re-uploads their EIN doc or Resale
 * Certificate from /account. Single file per request (the route
 * dispatches based on a `kind` form field). Same 10 MB ceiling as the
 * apply flow's individual doc uploads.
 */
const customerDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
})

/* Requests that start a change to an order. Once its QBO invoice is
 * fully paid these are refused (lib/qbo-settled-guard.ts). */
const ORDER_CHANGE_ROUTES = [
  "/admin/order-edits",
  "/admin/returns",
  "/admin/claims",
  "/admin/exchanges",
  "/admin/orders/:id/cancel",
  "/admin/orders/:id/cancel-with-reason",
  "/admin/orders/:id/line-items/:itemId/price",
  "/admin/orders/:id/shipping-charge",
  "/admin/orders/:id/fulfillments/:fulfillment_id/cancel",
]

export default defineMiddlewares({
  routes: [
    ...["/store/carts/:id/line-items", "/store/carts/:id/line-items/:line_id"].map((matcher) => ({
      matcher,
      method: "POST" as const,
      middlewares: [refuseClientPrepack],
    })),
    ...ORDER_CHANGE_ROUTES.map((matcher) => ({
      matcher,
      method: "POST" as const,
      middlewares: [qboSettledGuard],
    })),
    {
      matcher: "/store/mbs/applications",
      method: "POST",
      middlewares: [
        upload.fields([
          { name: "einDoc",     maxCount: 1 },
          { name: "licenseDoc", maxCount: 1 },
        ]),
      ],
    },
    {
      matcher: "/store/mbs/applications/read-certificate",
      method: "POST",
      middlewares: [upload.fields([{ name: "file", maxCount: 1 }])],
    },
    {
      matcher: "/admin/receiving/extract",
      method: "POST",
      middlewares: [
        invoiceUpload.fields([
          { name: "invoice", maxCount: 1 },
        ]),
      ],
    },
    {
      matcher: "/admin/receiving/stock/extract",
      method: "POST",
      middlewares: [invoiceUpload.fields([{ name: "invoice", maxCount: 1 }])],
    },
    {
      matcher: "/admin/receiving/coa-upload",
      method: "POST",
      middlewares: [
        coaUpload.fields([
          { name: "coas", maxCount: 50 },
        ]),
      ],
    },
    {
      matcher: "/store/mbs/customers/me/documents",
      method: "POST",
      middlewares: [
        customerDocUpload.fields([
          { name: "file", maxCount: 1 },
        ]),
      ],
    },
    {
      /* KAJA / Authorize.net webhook signature verification needs the
       * exact bytes that were signed — re-serializing req.body to JSON
       * is unreliable (whitespace + key order can drift), so opt this
       * route into raw body preservation. The handler reads req.rawBody
       * (Buffer) to compute the HMAC-SHA512. */
      matcher: "/hooks/kaja-authnet",
      method: "POST",
      bodyParser: { preserveRawBody: true, sizeLimit: "1mb" },
    },
    {
      /* QBO webhooks are signed over the exact bytes sent — same raw-body
       * requirement as KAJA (lib/qbo-inbound.ts verifyIntuitSignature). */
      matcher: "/hooks/qbo",
      method: "POST",
      bodyParser: { preserveRawBody: true, sizeLimit: "1mb" },
    },
    {
      /* Medusa's default bodyParser sizeLimit is ~1 MB, which truncates
       * any phone-photo product image upload. The ceiling is raised to
       * 15 MB — enough headroom for full-resolution modern phone photos
       * (typically 8-12 MB at native quality) — and the
       * compressUploadsMiddleware normalises each image down to
       * ~150-300 KB JPEG before storage.
       *
       * Must stay in sync with the admin's client-side
       * __MAX_UPLOAD_FILE_SIZE__ in medusa-config.js; if they diverge,
       * the lower number wins and the operator sees a confusing
       * client-side rejection. */
      matcher: "/admin/uploads",
      method: "POST",
      bodyParser: { sizeLimit: "15mb" },
      middlewares: [compressUploadsMiddleware],
    },
  ],
})
