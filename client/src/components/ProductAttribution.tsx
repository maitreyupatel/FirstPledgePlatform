import { CC_BY_SA_30_URL, ODBL_URL, productSourceFromImageUrl } from "@shared/productSource";

/**
 * Per-product credit required by the Open Food Facts re-use terms: name the
 * licence and link to the product page (which also credits the photo's
 * contributors, as OFF's contributor terms ask). Renders nothing for a product
 * whose photo is not an OFF/OBF image (e.g. one an admin entered by hand).
 */
const external = { target: "_blank", rel: "noopener noreferrer" } as const;
const linkClass = "underline underline-offset-2 hover:text-foreground";

export default function ProductAttribution({ imageUrl }: { imageUrl: string | null | undefined }) {
  const source = productSourceFromImageUrl(imageUrl);
  if (!source) return null;
  return (
    <p className="text-xs text-muted-foreground leading-relaxed" data-testid="product-attribution">
      Product name, brand, ingredient list and photo from{" "}
      <a href={source.productUrl} {...external} className={linkClass} data-testid="link-product-source">
        {source.barcode ? `this product's ${source.name} page` : source.name}
      </a>
      , by its contributors. Data under the{" "}
      <a href={ODBL_URL} {...external} className={linkClass}>
        ODbL
      </a>
      ; photo under{" "}
      <a href={CC_BY_SA_30_URL} {...external} className={linkClass}>
        CC BY-SA 3.0
      </a>
      . The safety ratings are FirstPledge's own automated analysis, mostly AI-generated, not part of {source.name}, and not
      endorsed by it.
    </p>
  );
}
