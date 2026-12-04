import type { Box } from './contentStream';
import type { FontFamily } from './plan';
import type { PdfDoc } from '../pdf/pdfjs';
import type { OcrLine } from './ocr';

/**
 * Bloques de texto editables de una página. Las coordenadas "view" están en el
 * espacio de la página tal como se ve (escala 1, origen arriba a la izquierda,
 * con la rotación aplicada), en puntos.
 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TextBlock {
  id: string;
  pageIndex: number;
  text: string;
  view: Rect;
  baselineY: number;
  size: number;
  family: FontFamily;
  bold: boolean;
  italic: boolean;
  /** Caja ajustada en espacio de usuario PDF, para eliminar el texto original; null si no se puede eliminar. */
  pdfBox: Box | null;
  source: 'pdf' | 'ocr';
  /** El PDF no indica qué letra es cada glifo (fuente sin mapa Unicode): el texto extraído es ilegible. */
  garbled?: boolean;
}

/** Texto extraído ilegible: caracteres de control, de uso privado o de sustitución. */
export function looksGarbled(text: string): boolean {
  const chars = [...text.replace(/\s/g, '')];
  if (!chars.length) return false;
  let bad = 0;
  for (const ch of chars) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || (c >= 0x7f && c < 0xa0) || (c >= 0xe000 && c <= 0xf8ff) || c === 0xfffd || c >= 0xf0000) bad++;
  }
  return bad / chars.length > 0.15;
}

export type Viewport = {
  width: number;
  height: number;
  rotation: number;
  convertToViewportPoint(x: number, y: number): number[];
  convertToPdfPoint(x: number, y: number): number[];
};

interface Piece {
  str: string;
  x0: number;
  x1: number;
  baseline: number;
  size: number;
  fontName: string;
  /** Texto horizontal en espacio de usuario (necesario para eliminarlo). */
  userAxisAligned: boolean;
  user: { x0: number; x1: number; y: number; size: number };
}

export function guessFont(name: string, cssFamily = ''): { family: FontFamily; bold: boolean; italic: boolean } {
  const n = name.replace(/^[A-Z]{6}\+/, '').toLowerCase();
  const family: FontFamily = /courier|mono|consol|menlo/.test(n) || cssFamily === 'monospace'
    ? 'Courier'
    : /times|serif|georgia|garamond|roman|cambria|book|minion|palatino/.test(n) && !/sans/.test(n)
      ? 'Times'
      : cssFamily === 'serif' && !/sans|arial|helvet|calibri|verdana/.test(n)
        ? 'Times'
        : 'Helvetica';
  return { family, bold: /bold|black|heavy|semibold|demi/.test(n), italic: /italic|oblique/.test(n) };
}

export async function extractTextBlocks(doc: PdfDoc, pageIndex: number, vp: Viewport): Promise<TextBlock[]> {
  const page = await doc.getPage(pageIndex + 1);
  const tc = await page.getTextContent();
  const pieces: Piece[] = [];
  for (const it of tc.items) {
    if (!('str' in it) || !it.str) continue;
    const [a, b, c, d, e, f] = it.transform as number[];
    const scaleX = Math.hypot(a, b);
    const size = Math.hypot(c, d) || scaleX;
    if (!size || !it.width) continue;
    const dir = [a / scaleX, b / scaleX];
    const [vx0, vy0] = vp.convertToViewportPoint(e, f);
    const [vx1, vy1] = vp.convertToViewportPoint(e + dir[0] * it.width, f + dir[1] * it.width);
    if (Math.abs(vy1 - vy0) > 0.5 || vx1 <= vx0) continue; // solo texto horizontal en pantalla
    pieces.push({
      str: it.str,
      x0: vx0,
      x1: vx1,
      baseline: vy0,
      size,
      fontName: it.fontName,
      userAxisAligned: Math.abs(b) < 1e-3 && Math.abs(c) < 1e-3 && a > 0 && d > 0,
      user: { x0: e, x1: e + it.width, y: f, size },
    });
  }
  pieces.sort((p, q) => p.baseline - q.baseline || p.x0 - q.x0);

  // Agrupar en líneas y, dentro de cada línea, en tramos sin grandes huecos.
  const groups: Piece[][] = [];
  for (const p of pieces) {
    const g = groups.find((grp) => {
      const last = grp[grp.length - 1];
      const gap = p.x0 - last.x1;
      return (
        Math.abs(p.baseline - last.baseline) < 0.3 * Math.max(p.size, last.size) &&
        Math.max(p.size, last.size) / Math.min(p.size, last.size) < 1.35 &&
        gap > -0.5 * p.size &&
        gap < 1.2 * p.size
      );
    });
    if (g) g.push(p);
    else groups.push([p]);
  }

  const fontInfo = (fontName: string) => {
    let real = '';
    try {
      const objs = (page as unknown as { commonObjs: { has(k: string): boolean; get(k: string): { name?: string } } }).commonObjs;
      if (objs.has(fontName)) real = objs.get(fontName)?.name ?? '';
    } catch {
      /* fuente aún no cargada */
    }
    const css = (tc.styles as Record<string, { fontFamily?: string }>)[fontName]?.fontFamily ?? '';
    return guessFont(real || fontName, css);
  };

  const blocks: TextBlock[] = [];
  groups.forEach((g, k) => {
    let text = '';
    g.forEach((p, i) => {
      if (i > 0) {
        const gap = p.x0 - g[i - 1].x1;
        if (gap > 0.2 * p.size && !text.endsWith(' ') && !p.str.startsWith(' ')) text += ' ';
      }
      text += p.str;
    });
    text = text.replace(/\s+$/, '');
    if (!text.trim()) return;
    const size = Math.max(...g.map((p) => p.size));
    const baseline = g[0].baseline;
    const x0 = Math.min(...g.map((p) => p.x0));
    const x1 = Math.max(...g.map((p) => p.x1));
    const removable = g.every((p) => p.userAxisAligned);
    const ux0 = Math.min(...g.map((p) => p.user.x0));
    const ux1 = Math.max(...g.map((p) => p.user.x1));
    const uy = Math.min(...g.map((p) => p.user.y));
    blocks.push({
      id: `p${pageIndex}-b${k}`,
      pageIndex,
      text,
      view: { x: x0, y: baseline - size * 0.92, w: x1 - x0, h: size * 1.18 },
      baselineY: baseline,
      size: Math.round(size * 10) / 10,
      ...fontInfo(g[0].fontName),
      pdfBox: removable ? [ux0, uy - size * 0.3, ux1, uy + size * 0.95] : null,
      source: 'pdf',
      garbled: looksGarbled(text),
    });
  });
  page.cleanup();
  return blocks;
}

/** Convierte líneas de OCR (píxeles a `scale`) en bloques editables. */
export function ocrBlocks(lines: OcrLine[], pageIndex: number, scale: number): TextBlock[] {
  return lines.map((l, k) => {
    const x = l.bbox.x0 / scale;
    const y = l.bbox.y0 / scale;
    const w = (l.bbox.x1 - l.bbox.x0) / scale;
    const h = (l.bbox.y1 - l.bbox.y0) / scale;
    const baselineY = Math.min(l.baselineY / scale, y + h);
    const size = Math.max(4, Math.round((baselineY - y) / 0.72 * 10) / 10);
    return {
      id: `p${pageIndex}-ocr${k}`,
      pageIndex,
      text: l.text,
      view: { x, y, w, h },
      baselineY,
      size,
      family: 'Helvetica' as FontFamily,
      bold: false,
      italic: false,
      pdfBox: null,
      source: 'ocr' as const,
    };
  });
}
