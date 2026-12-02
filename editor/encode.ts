/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Doc } from "./model";
import { drawDoc } from "./render";

export type SaveFormat = "png" | "webp" | "match";
export type PreferredFormat = "png" | "webp" | "jpeg";

export interface EncodeResult { blob: Blob; format: "png" | "webp" | "jpeg"; quality: number; scale: number; bytes: number; }

export function flatten(doc: Doc): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = doc.base.width; c.height = doc.base.height;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  drawDoc(ctx, { ...doc, selectedId: null });
  return c;
}

function toBlob(canvas: HTMLCanvasElement, type: string, q?: number): Promise<Blob> {
  return new Promise((res, rej) => canvas.toBlob(b => b ? res(b) : rej(new Error("toBlob failed for " + type)), type, q));
}

function firstAttempt(preferred: PreferredFormat): { type: string; quality: number | undefined; } {
  if (preferred === "png") return { type: "image/png", quality: undefined };
  return { type: `image/${preferred}`, quality: 0.92 };
}

const QUALITY_WALK = [0.92, 0.85, 0.8, 0.7, 0.6, 0.5];

export async function encodeToFit(doc: Doc, preferred: PreferredFormat, maxBytes: number): Promise<EncodeResult> {
  const flat = flatten(doc);
  const limit = maxBytes && maxBytes > 0 ? maxBytes : Infinity;

  const { type, quality } = firstAttempt(preferred);
  const first = await toBlob(flat, type, quality);
  let smallest: EncodeResult = { blob: first, format: preferred, quality: quality ?? 1, scale: 1, bytes: first.size };
  if (first.size <= limit) return smallest;

  const tryResult = (r: EncodeResult) => {
    if (r.bytes <= limit) return r;
    if (r.bytes < smallest.bytes) smallest = r;
    return null;
  };

  for (const q of QUALITY_WALK) {
    const b = await toBlob(flat, "image/webp", q);
    const fit = tryResult({ blob: b, format: "webp", quality: q, scale: 1, bytes: b.size });
    if (fit) return fit;
  }

  let scale = 1;
  for (let i = 0; i < 6; i++) {
    scale *= 0.8;
    const sc = document.createElement("canvas");
    sc.width = Math.max(1, Math.round(flat.width * scale));
    sc.height = Math.max(1, Math.round(flat.height * scale));
    const sctx = sc.getContext("2d")!; sctx.imageSmoothingQuality = "high";
    sctx.drawImage(flat, 0, 0, sc.width, sc.height);
    const b = await toBlob(sc, "image/webp", 0.7);
    const fit = tryResult({ blob: b, format: "webp", quality: 0.7, scale, bytes: b.size });
    if (fit) return fit;
  }

  return smallest;
}

export const extFor = (format: PreferredFormat) => (format === "jpeg" ? "jpg" : format);

export function stripExtension(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "");
}

const MAX_BASE_CHARS = 100;
const IMAGE_EXT = /\.(?:png|apng|jpe?g|jfif|webp|gif|bmp|avif|heic|tiff?)$/i;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const trimDotsAndSpaces = (s: string) => s.replace(/^[\s.]+|[\s.]+$/g, "");

export function sanitizeFileName(name: string, ext: string): string {
  let base = name
    .replace(/[\\/]/g, "")
    .replace(/[<>:"|?*\p{Cc}]/gu, "_");
  base = trimDotsAndSpaces(trimDotsAndSpaces(base).replace(IMAGE_EXT, ""));
  base = trimDotsAndSpaces(Array.from(base).slice(0, MAX_BASE_CHARS).join(""));
  if (!base) base = "image";
  if (RESERVED.test(base)) base += "_";
  return `${base}.${ext}`;
}

export async function estimateSize(doc: Doc, preferred: PreferredFormat): Promise<number> {
  const flat = flatten(doc);
  const { type, quality } = firstAttempt(preferred);
  const b = await toBlob(flat, type, quality);
  return b.size;
}
