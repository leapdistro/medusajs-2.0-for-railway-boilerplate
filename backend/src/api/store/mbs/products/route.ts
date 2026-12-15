import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules, QueryContext } from "@medusajs/framework/utils"
import { loadCategoryTree, productPath } from "../../../../lib/category-tree"
import { storeBrand } from "../../../../lib/brand"
import { cachedCatalog, catalogBodyWithStock, catalogFingerprint } from "../../../../lib/catalog-cache"
import { gzip } from "zlib"
import { promisify } from "util"

const gzipAsync = promisify(gzip)

/**
 * Custom Store route that returns products with the linked `product_attributes`
 * joined in. Medusa's native /store/products endpoint can't expand custom
 * module links via the `fields` query param (returns 500), so the storefront
 * adapter calls THIS endpoint instead.
 *
 * Optional query params:
 *   - handle: string  → return only product(s) matching this handle.
 *                       Accepts a single value ("blue-dream") or a
 *                       comma-separated list ("blue-dream,og-kush")
 *                       for batch existence/availability lookups
 *                       (used by /account/orders/[id] to determine
 *                       which line items still link to a live PDP).
 *   - status: string  → defaults to "published"; pass "all" to include drafts
 *   - view=index      → the light catalog index: categories, path, brand
 *                       and stock only (no prices, photos, options or
 *                       attributes). The same for every buyer, so the
 *                       storefront caches it and picks products from it
 *                       (product page cross-sells), then fetches the few
 *                       it shows by handle with the buyer's prices.
 *
 * Each product carries `top_category` { id, handle, name }: the
 * top-level category above its assignments, read from the full tree, so
 * the storefront needs no list of parent categories. It also carries
 * `category_path`: its deepest category's levels from the top down
 * (inactive levels included), each with its behaviour metadata, so
 * product behaviour comes from category settings, and `custom_fields`:
 * its values for the extra fields those categories define. A third-party
 * product carries `brand` (its Medusa collection, with display settings
 * and colour shades; see lib/brand.ts), null for our own products.
 *
 * The full list and the index view are served from lib/catalog-cache.ts
 * (rebuilt only when catalog data changes, stock read fresh on every
 * response); handle lookups always run the query. Responses are gzipped
 * when the caller accepts it (the full catalog is ~1.8 MB of JSON).
 *
 * Customer-group pricing (Distro, Owner Stores) — when called with a
 * customer Bearer token, the route resolves the customer's group
 * memberships and passes them as pricing context to query.graph. Medusa
 * then evaluates any PriceList rules (e.g. `customer.groups.id`) and
 * returns `variants.calculated_price.calculated_amount` reflecting the
 * group-specific price. Public/anonymous callers see default prices.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)

  const handleParam = req.query.handle as string | undefined
  const statusParam = (req.query.status as string | undefined) ?? "published"

  const filters: Record<string, unknown> = {}
  if (handleParam) {
    if (handleParam.includes(",")) {
      const handles = handleParam.split(",").map((s) => s.trim()).filter(Boolean)
      filters.handle = handles
    } else {
      filters.handle = handleParam
    }
  }
  if (statusParam !== "all") filters.status = statusParam

  /* Hide products whose only category assignments are deactivated.
   * query.graph doesn't mirror /store/products' automatic is_active
   * filter — without this, deactivating (e.g.) `flower-thc-p` in
   * admin leaves the linked products still `status: "published"` and
   * they keep appearing in the storefront /products listing + search.
   *
   * Semantics: `categories: { is_active: true }` is a semi-join —
   * returns products that have AT LEAST ONE active category, and
   * scopes the joined `categories` array in the response to only
   * active rows. A product in both an active and a deactivated
   * category stays visible but its deactivated category is stripped
   * from the payload, so the storefront adapter's derived category /
   * handles reflect only the live assignments. Batch handle lookups
   * (used by /account/orders for line-item availability) are
   * exempted so archived-product PDPs and order history still
   * resolve — availability logic downstream handles the "gone" case. */
  if (!handleParam) {
    filters.categories = { is_active: true }
  }

  /* Resolve the authenticated customer (when present) so we can attach
   * a pricing context that Medusa's PriceList rules can evaluate. The
   * shape MUST be nested (not the flat `customer.groups.id` form) —
   * Medusa's own `setPricingContext` middleware writes it as
   *   { currency_code, customer: { groups: [{ id }] } }
   * and the calculate_price evaluator walks that nested shape. The
   * dotted form is the rule ATTRIBUTE on the PriceList, not the
   * context shape. Took two ships of slice 4 to learn this. */
  const indexView = req.query.view === "index"
  const customerId = (req as unknown as { auth_context?: { actor_id?: string } }).auth_context?.actor_id
  const pricingContext: Record<string, any> = { currency_code: "usd" }
  let groupIds: string[] = []
  let approved = false
  if (customerId && !indexView) {
    try {
      const customerService: any = req.scope.resolve(Modules.CUSTOMER)
      const [customer] = await customerService.listCustomers(
        { id: [customerId] },
        { take: 1, relations: ["groups"] },
      )
      groupIds = ((customer?.groups ?? []) as Array<{ id?: string }>)
        .map((g) => g?.id)
        .filter((id): id is string => Boolean(id))
      approved = ((customer?.groups ?? []) as Array<{ name?: string | null }>).some((g) => g?.name === "approved")
      if (groupIds.length > 0) {
        pricingContext.customer = { groups: groupIds.map((id) => ({ id })) }
      }
    } catch {
      /* Soft-fail: if customer lookup blows up, fall through to
       * default pricing rather than 500ing the catalog. */
    }
  }

  /* No group (signed out, pending, or the lookup failed): Medusa treats a
   * price list's `customer.groups.id` rule as met when the context has no
   * customer at all, and picks the cheapest, so visitors were sent Owner
   * Stores prices (found 2026-12-02: flower QP $240 for $350, gummies $31
   * for $40). A group id no list names makes every rule fail: Default. */
  if (!pricingContext.customer) pricingContext.customer = { groups: [{ id: "cusgroup_none" }] }

  const build = async (): Promise<any[]> => {
    const [{ data: products }, tree] = await Promise.all([query.graph(indexView ? {
      entity: "product",
      fields: [
        /* thumbnail: product-page rails put products with a photo first. */
        "id", "title", "handle", "status", "created_at", "thumbnail",
        "variants.id", "variants.manage_inventory",
        "variants.inventory_items.required_quantity", "variants.inventory_items.inventory_item_id",
        "variants.inventory_items.inventory.location_levels.stocked_quantity",
        "variants.inventory_items.inventory.location_levels.reserved_quantity",
        "categories.id", "categories.name", "categories.handle", "categories.parent_category_id", "categories.metadata",
        "categories.parent_category.name", "categories.parent_category.handle",
        "categories.parent_category.parent_category.name", "categories.parent_category.parent_category.handle",
        "collection.handle", "collection.title", "collection.metadata",
      ],
      filters,
    } : {
      entity: "product",
      fields: [
        "id", "title", "handle", "thumbnail", "status", "created_at", "description",
        /* Read for custom_fields only — stripped before the response. */
        "metadata",
        "images.*",
        "options.*", "options.values.*",
        "variants.id", "variants.title", "variants.sku", "variants.weight",
        "variants.metadata",
        "variants.barcode",
        /* Photos of one flavour / colour (Receive stock, admin Product
         * Photos); the product page shows them when it's picked. */
        "variants.thumbnail", "variants.images.url",
        "variants.manage_inventory",
        "variants.options.*", "variants.options.option.title",
        "variants.price_set.prices.amount", "variants.price_set.prices.currency_code",
        /* calculated_price reflects the customer-group-scoped PriceList
         * (Distro / Owner Stores) when a customer context is provided.
         * For anonymous callers it falls back to the default price. */
        "variants.calculated_price.calculated_amount",
        "variants.calculated_price.original_amount",
        "variants.calculated_price.currency_code",
        /* Pull inventory data so the storefront can render
         * per-variant "X available" labels without a second
         * round-trip. For pool products (Flower QP/½/LB sharing
         * one inventory item via required_quantity), each variant's
         * available is floor(stock / required_quantity). */
        "variants.inventory_items.required_quantity", "variants.inventory_items.inventory_item_id",
        "variants.inventory_items.inventory.id",
        "variants.inventory_items.inventory.location_levels.stocked_quantity",
        "variants.inventory_items.inventory.location_levels.reserved_quantity",
        "categories.id", "categories.name", "categories.handle", "categories.parent_category_id", "categories.metadata",
        /* Parent + grandparent names let the storefront resolve the
         * top-level category from the real tree. Subcategory names are
         * not unique across branches — "CBD" exists under Flower AND
         * under Pre-Rolls — so a name-only guess misfiles products. */
        "categories.parent_category.name", "categories.parent_category.handle",
        "categories.parent_category.parent_category.name", "categories.parent_category.parent_category.handle",
        "product_attributes.*",
        /* Brand = the product's collection (lib/brand.ts). */
        "collection.handle", "collection.title", "collection.metadata",
      ],
      filters,
      context: {
        variants: {
          calculated_price: QueryContext(pricingContext),
        },
      },
    }), loadCategoryTree(query)])

    for (const p of products as any[]) {
      const top = (p.categories ?? []).map((c: any) => tree.rootOf(c.id)).find(Boolean) ?? null
      p.top_category = top ? { id: top.id, handle: top.handle, name: top.name } : null
      p.category_path = productPath(tree, (p.categories ?? []).map((c: any) => c.id))
      /* Values of the category-defined product fields (admin "Category
       * fields"); the rest of product metadata stays private. */
      p.custom_fields = p.metadata?.custom_fields ?? {}
      /* Declared actives per serving (admin "Product details" → Formula). */
      p.formula = Array.isArray(p.metadata?.formula)
        ? (p.metadata.formula as any[])
          .filter((r) => r && typeof r.name === "string" && r.name.trim())
          .map((r) => ({ name: String(r.name), amount: r.amount == null ? "" : String(r.amount), unit: r.unit == null ? "" : String(r.unit) }))
        : []
      /* Photo of the retail display box (admin "Product details" → Display
       * box photo, owner 2026-12-03); replaces the size drawing. */
      p.size_photo = typeof p.metadata?.size_photo === "string" && p.metadata.size_photo.trim()
        ? p.metadata.size_photo.trim()
        : null
      /* Where the box's corners sit in that photo (the storefront checks the shape). */
      p.size_photo_marks = p.size_photo && p.metadata?.size_photo_marks && typeof p.metadata.size_photo_marks === "object"
        ? p.metadata.size_photo_marks
        : null
      delete p.metadata
      p.brand = storeBrand(p.collection)
      delete p.collection
      /* Prices only for approved buyers (owner, 2026-12-02: "if users are
       * not signed in, they should see blurred prices"). The storefront
       * already shows "Apply for Pricing" to everyone else; now the
       * figures don't reach their page data either. The cache key follows
       * the group set, and approval is a group, so a stripped list is only
       * ever served to callers who aren't approved. */
      if (!approved) {
        for (const v of (p.variants ?? []) as any[]) {
          delete v.calculated_price
          delete v.price_set
        }
      }
    }
    return products as any[]
  }

  let body: string | null = null
  if (!handleParam && statusParam === "published") {
    try {
      const key = indexView ? "index" : `full:${[...groupIds].sort().join(",") || "default"}`
      const products = await cachedCatalog(key, await catalogFingerprint(req.scope), build, req.scope)
      body = await catalogBodyWithStock(req.scope, products)
    } catch (e: any) {
      console.warn(`[catalog-cache] serving uncached: ${e?.message ?? e}`)
    }
  }
  if (body === null) {
    const products = await build()
    body = JSON.stringify({ products, count: products.length })
  }
  await send(req, res, body)
}

async function send(req: MedusaRequest, res: MedusaResponse, body: string) {
  res.setHeader("Content-Type", "application/json; charset=utf-8")
  res.setHeader("Vary", "Accept-Encoding")
  if (body.length > 1024 && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
    res.setHeader("Content-Encoding", "gzip")
    res.status(200).send(await gzipAsync(body, { level: 4 }))
    return
  }
  res.status(200).send(body)
}
