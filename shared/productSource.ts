/**
 * Where a product's data and photo come from, for licence attribution.
 *
 * Open Food Facts / Open Beauty Facts reuse terms: database under ODbL 1.0,
 * individual contents under DbCL 1.0, product photos under CC BY-SA 3.0, and
 * re-users "have to mention the licence and to attribute the authorship to
 * Open Food Facts with a link to https://openfoodfacts.org ... or the product
 * page" (world.openfoodfacts.org/terms-of-use).
 *
 * The products table has no source or barcode column, but every OFF/OBF
 * product stores its image URL, which encodes the barcode
 * (server/utils/offBarcode.ts). All 60 published products (backup
 * 2026-12-04) have such a URL: 52 images.openfoodfacts.org, 8
 * images.openbeautyfacts.org.
 *
 * tsc target is below ES2015: no sticky regex literals, no for-of over iterators.
 */

export const ODBL_URL = "https://opendatacommons.org/licenses/odbl/1-0/";
export const DBCL_URL = "https://opendatacommons.org/licenses/dbcl/1-0/";
export const CC_BY_SA_30_URL = "https://creativecommons.org/licenses/by-sa/3.0/deed.en";

export interface OpenDataSource {
  id: "open-food-facts" | "open-beauty-facts";
  name: string;
  homeUrl: string;
  termsUrl: string;
}

export const OPEN_FOOD_FACTS: OpenDataSource = {
  id: "open-food-facts",
  name: "Open Food Facts",
  homeUrl: "https://world.openfoodfacts.org",
  termsUrl: "https://world.openfoodfacts.org/terms-of-use",
};

export const OPEN_BEAUTY_FACTS: OpenDataSource = {
  id: "open-beauty-facts",
  name: "Open Beauty Facts",
  homeUrl: "https://world.openbeautyfacts.org",
  termsUrl: "https://world.openbeautyfacts.org/terms-of-use",
};

export interface ProductSource extends OpenDataSource {
  /** OFF-normalized barcode, or null when the URL carries none. */
  barcode: string | null;
  /** The product's page on the source site; the site's home page when the barcode is unknown. */
  productUrl: string;
}

/**
 * OFF barcode normalization (openfoodfacts.github.io ... ref-barcode-normalization):
 * strip leading zeros; 7 digits or fewer -> pad to 8; 9-12 digits -> pad to 13.
 * Image folders are always padded to 13 digits, so "0000089080153" -> "89080153".
 */
export function normalizeOffBarcode(raw: string | null | undefined): string | null {
  const digits = String(raw == null ? "" : raw).replace(new RegExp("\\D", "g"), "");
  const stripped = digits.replace(new RegExp("^0+"), "");
  if (!stripped) return null;
  if (stripped.length <= 7) return padZeros(stripped, 8);
  if (stripped.length === 8) return stripped;
  if (stripped.length <= 12) return padZeros(stripped, 13);
  return stripped;
}

function padZeros(s: string, width: number): string {
  let out = s;
  while (out.length < width) out = "0" + out;
  return out;
}

const FOOD_HOST = new RegExp("(^|\\.)openfoodfacts\\.org$");
const BEAUTY_HOST = new RegExp("(^|\\.)openbeautyfacts\\.org$");
const IMAGE_PATH = new RegExp("/images/products/([\\d/]+)/");

export function productSourceFromImageUrl(imageUrl: string | null | undefined): ProductSource | null {
  let url: URL;
  try {
    url = new URL(String(imageUrl == null ? "" : imageUrl).trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const source = FOOD_HOST.test(host) ? OPEN_FOOD_FACTS : BEAUTY_HOST.test(host) ? OPEN_BEAUTY_FACTS : null;
  if (!source) return null;
  const m = url.pathname.match(IMAGE_PATH);
  const barcode = m ? normalizeOffBarcode(m[1].replace(new RegExp("/", "g"), "")) : null;
  return {
    id: source.id,
    name: source.name,
    homeUrl: source.homeUrl,
    termsUrl: source.termsUrl,
    barcode,
    productUrl: barcode ? source.homeUrl + "/product/" + barcode : source.homeUrl,
  };
}
