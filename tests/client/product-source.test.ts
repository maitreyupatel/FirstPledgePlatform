/**
 * Licence attribution (Open Food Facts / Open Beauty Facts, Dec 2026).
 *
 * OFF's re-use terms require naming the licence and linking to Open Food
 * Facts or the product page. The products table has no barcode or source
 * column; shared/productSource.ts derives both from the stored OFF/OBF image
 * URL (all 60 published products have one, backup 2026-12-04).
 */
import { describe, it, expect } from "vitest";
import {
  productSourceFromImageUrl,
  normalizeOffBarcode,
  ODBL_URL,
  DBCL_URL,
  CC_BY_SA_30_URL,
  OPEN_FOOD_FACTS,
  OPEN_BEAUTY_FACTS,
} from "../../shared/productSource";
import { offImagePath, barcodeFromImageUrl } from "../../server/utils/offBarcode";

describe("productSourceFromImageUrl", () => {
  it("an Open Food Facts image links to the product page on world.openfoodfacts.org", () => {
    const s = productSourceFromImageUrl(
      "https://images.openfoodfacts.org/images/products/890/336/300/8763/front_en.3.400.jpg",
    );
    expect(s).not.toBeNull();
    expect(s!.name).toBe("Open Food Facts");
    expect(s!.barcode).toBe("8903363008763");
    expect(s!.productUrl).toBe("https://world.openfoodfacts.org/product/8903363008763");
  });

  it("an Open Beauty Facts image links to world.openbeautyfacts.org", () => {
    const s = productSourceFromImageUrl(
      "https://images.openbeautyfacts.org/images/products/890/409/114/5669/front_en.4.400.jpg",
    );
    expect(s!.id).toBe("open-beauty-facts");
    expect(s!.productUrl).toBe("https://world.openbeautyfacts.org/product/8904091145669");
  });

  it("an image without a barcode still credits the source, linking its home page", () => {
    const s = productSourceFromImageUrl("https://static.openfoodfacts.org/images/logos/off-logo.png");
    expect(s!.barcode).toBeNull();
    expect(s!.productUrl).toBe("https://world.openfoodfacts.org");
  });

  it("anything else gets no OFF attribution", () => {
    expect(productSourceFromImageUrl("https://example.com/x.jpg")).toBeNull();
    expect(
      productSourceFromImageUrl("https://images.openfoodfacts.org.evil.com/images/products/890/336/300/8763/a.jpg"),
    ).toBeNull();
    expect(productSourceFromImageUrl(null)).toBeNull();
    expect(productSourceFromImageUrl("not a url")).toBeNull();
    expect(productSourceFromImageUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("normalizeOffBarcode (OFF barcode normalization rules)", () => {
  it("strips the zero padding of image folders and re-pads the OFF way", () => {
    expect(normalizeOffBarcode("0000089080153")).toBe("89080153"); // EAN-8
    expect(normalizeOffBarcode("034000470693")).toBe("0034000470693"); // UPC-12 -> 13
    expect(normalizeOffBarcode("123")).toBe("00000123"); // 7 or fewer -> 8
    expect(normalizeOffBarcode("8903363008763")).toBe("8903363008763");
    expect(normalizeOffBarcode("")).toBeNull();
    expect(normalizeOffBarcode("000")).toBeNull();
  });

  it("agrees with the server's image-path helpers (server/utils/offBarcode.ts)", () => {
    const barcodes = ["8901764032912", "89080153", "0034000470693", "8904091145669"];
    for (let i = 0; i < barcodes.length; i++) {
      const url = "https://images.openfoodfacts.org/images/products/" + offImagePath(barcodes[i]) + "/front_en.3.400.jpg";
      expect(productSourceFromImageUrl(url)!.barcode).toBe(normalizeOffBarcode(barcodeFromImageUrl(url)));
      expect(productSourceFromImageUrl(url)!.barcode).toBe(normalizeOffBarcode(barcodes[i]));
    }
  });
});

describe("licence links", () => {
  it("point at the canonical licence and terms pages", () => {
    expect(ODBL_URL).toBe("https://opendatacommons.org/licenses/odbl/1-0/");
    expect(DBCL_URL).toBe("https://opendatacommons.org/licenses/dbcl/1-0/");
    expect(CC_BY_SA_30_URL).toBe("https://creativecommons.org/licenses/by-sa/3.0/deed.en");
    expect(OPEN_FOOD_FACTS.termsUrl).toBe("https://world.openfoodfacts.org/terms-of-use");
    expect(OPEN_BEAUTY_FACTS.termsUrl).toBe("https://world.openbeautyfacts.org/terms-of-use");
  });
});
