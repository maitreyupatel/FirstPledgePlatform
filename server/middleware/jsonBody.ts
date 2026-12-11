/**
 * Per-route JSON body parsing (GHSA-27r3-jxmh-p828 hardening, 2026-12).
 *
 * There is deliberately NO global express.json(): a global parser runs before
 * routing and before auth, so every anonymous request to any path reached it.
 * Mount these AFTER requireAuth (and after any limiter) on the routes that
 * read req.body: today exactly four (POST/PATCH /api/products,
 * POST /api/vet-ingredients, POST /api/admin/products/:id/reingest).
 *
 * inflate:false: a Content-Encoding body is refused with 415 before any zlib
 * stream exists. No client of this API compresses request bodies.
 */
import express, { type RequestHandler } from "express";

/** vet-ingredients + reingest: ingredientsText is capped at 20,000 chars by zod. */
export const JSON_LIMIT_TEXT = "100kb";
/** product create/update: the largest real product payload is ~37.7 KB (47 ingredients). */
export const JSON_LIMIT_PRODUCT = "256kb";

export function jsonBody(limit: string): RequestHandler {
  return express.json({ limit, inflate: false, strict: true });
}

export const jsonText = jsonBody(JSON_LIMIT_TEXT);
export const jsonProduct = jsonBody(JSON_LIMIT_PRODUCT);
