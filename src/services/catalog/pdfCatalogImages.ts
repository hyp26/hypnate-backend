import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";

const run = promisify(execFile);
const PAGE_LIMIT = 10;
const IMAGE_LIMIT = 40;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;
type Box = { left: number; top: number; width: number; height: number };
type Photo = Box & { id: string; page: number; file: string };
type Label = Box & { page: number; text: string };
export type EmbeddedPhoto = { id: string; page: number; mimeType: string; base64: string };
type Layout = { photos: Photo[]; labels: Label[] };
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const decode = (s: string) => s.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, entity => {
  const named: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
  if (named[entity]) return named[entity];
  const n = entity.startsWith("&#x") ? parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
});
function attrs(s: string) {
  return Object.fromEntries([...s.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1], decode(m[2])]));
}
function box(a: Record<string, string>): Box | undefined {
  const b = { left: Number(a.left), top: Number(a.top), width: Number(a.width), height: Number(a.height) };
  return Object.values(b).every(Number.isFinite) && b.width > 0 && b.height > 0 ? b : undefined;
}
// Parse only the limited, generated Poppler XML layout; never resolve XML entities or DTDs.
export function parsePdfLayout(xml: string): Layout {
  const photos: Photo[] = [], labels: Label[] = [];
  for (const page of xml.matchAll(/<page\b([^>]*)>([\s\S]*?)<\/page>/g)) {
    const number = Number(attrs(page[1]).number);
    if (!Number.isInteger(number) || number < 1 || number > PAGE_LIMIT) continue;
    for (const img of page[2].matchAll(/<image\b([^>]*?)\/>/g)) {
      const a = attrs(img[1]), b = box(a);
      const file = basename(a.src || "");
      if (!b || b.width < 40 || b.height < 40 || !/^catalog-\d+_\d+\.(?:jpg|jpeg|png)$/i.test(file)) continue;
      photos.push({ ...b, page: number, file, id: "photo-" + (photos.length + 1) });
    }
    for (const item of page[2].matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
      const b = box(attrs(item[1]));
      if (b) labels.push({ ...b, page: number, text: normalize(decode(item[2].replace(/<[^>]+>/g, ""))) });
    }
  }
  return { photos, labels };
}
export function matchPdfPhotos(names: string[], layout: Layout): (string | null)[] {
  const result = names.map(name => {
    const labels = layout.labels.filter(label => label.text === normalize(name));
    if (labels.length !== 1) return null;
    const l = labels[0];
    const candidates = layout.photos.filter(p => p.page === l.page).flatMap(p => {
      const overlap = Math.max(0, Math.min(l.left + l.width, p.left + p.width) - Math.max(l.left, p.left));
      const gap = Math.max(0, l.top - (p.top + p.height), p.top - (l.top + l.height));
      // Require the product title to align horizontally with a nearby photo.
      if (overlap < Math.min(l.width, p.width) * 0.6 || gap > 100) return [];
      return [{ id: p.id, score: gap }];
    }).sort((a, b) => a.score - b.score);
    if (!candidates.length || (candidates[1] && candidates[1].score - candidates[0].score < 20)) return null;
    return candidates[0].id;
  });
  return result.map(id => id && result.filter(x => x === id).length === 1 ? id : null);
}

let extracting = false;
export async function extractPdfCataloguePhotos(buffer: Buffer, names: string[]) {
  const empty = (warning: string) => ({ photos: [] as EmbeddedPhoto[], imageMatches: names.map(() => null), imageWarning: warning });
  if (extracting) return empty("PDF photo extraction is busy. Try previewing again or attach photos manually.");
  extracting = true;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "hypnate-pdf-"));
    const input = join(dir, "input.pdf"), output = join(dir, "catalog");
    await writeFile(input, buffer, { mode: 0o600 });
    // Bound the native parser's CPU, memory, individual output files and wall time.
    // Only the first ten pages are examined; text import remains independent.
    await run("prlimit", ["--as=536870912", "--fsize=5242880", "--cpu=12", "--",
      "pdftohtml", "-xml", "-zoom", "1", "-hidden", "-nomerge", "-q",
      "-f", "1", "-l", String(PAGE_LIMIT), input, output], { timeout: 15000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 });
    const xml = await readFile(output + ".xml", "utf8");
    const layout = parsePdfLayout(xml);
    const photos: EmbeddedPhoto[] = [];
    let total = 0;
    for (const photo of layout.photos.slice(0, IMAGE_LIMIT)) {
      const path = join(dir, photo.file);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || info.size > MAX_IMAGE_BYTES || total + info.size > MAX_TOTAL_BYTES) continue;
      const bytes = await readFile(path);
      const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      if (!jpeg && !png) continue;
      total += bytes.length;
      photos.push({ id: photo.id, page: photo.page, mimeType: jpeg ? "image/jpeg" : "image/png", base64: bytes.toString("base64") });
    }
    const available = new Set(photos.map(p => p.id));
    const imageMatches = matchPdfPhotos(names, layout).map(id => id && available.has(id) ? id : null);
    return { photos, imageMatches, imageWarning: "PDF photos are extracted from the first 10 pages (up to 40 images, 6 MB total). Review suggested matches; unassigned photos can be selected manually." };
  } catch {
    return empty("Embedded photos could not be extracted. Text products are still available; attach photos manually.");
  } finally {
    try { if (dir) await rm(dir, { recursive: true, force: true }); }
    finally { extracting = false; }
  }
}
