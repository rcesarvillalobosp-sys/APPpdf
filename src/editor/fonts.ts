import { Encodings, Font as StdFont, FontNames } from '@pdf-lib/standard-fonts';
import { PDFArray, PDFDict, PDFName, PDFNumber, type PDFContext } from 'pdf-lib';
import type { FontMetrics, FontResolver } from './contentStream';

/**
 * Métricas de anchos de las fuentes de una página, leídas del propio PDF:
 *  - Fuentes simples (Type1, TrueType): /Widths + /FirstChar (+ /MissingWidth).
 *  - Fuentes estándar sin /Widths: métricas AFM de las 14 fuentes base.
 *  - Fuentes compuestas (Type0) con codificación Identity-H: /W y /DW.
 * Cualquier otro caso devuelve null: no se adivina nunca un ancho.
 */

function lookupDict(ctx: PDFContext, v: unknown): PDFDict | undefined {
  const r = ctx.lookup(v as never);
  return r instanceof PDFDict ? r : undefined;
}
function lookupArray(ctx: PDFContext, v: unknown): PDFArray | undefined {
  const r = ctx.lookup(v as never);
  return r instanceof PDFArray ? r : undefined;
}
function numberOf(ctx: PDFContext, v: unknown): number | undefined {
  const r = ctx.lookup(v as never);
  return r instanceof PDFNumber ? r.asNumber() : undefined;
}
function nameOf(ctx: PDFContext, v: unknown): string | undefined {
  const r = ctx.lookup(v as never);
  return r instanceof PDFName ? r.decodeText() : undefined;
}

function standardFontFor(baseFont: string): FontNames | null {
  const n = baseFont.replace(/^[A-Z]{6}\+/, '').toLowerCase();
  const bold = /bold|black|heavy/.test(n);
  const italic = /italic|oblique/.test(n);
  if (n.includes('symbol')) return FontNames.Symbol;
  if (n.includes('zapf') || n.includes('dingbat')) return FontNames.ZapfDingbats;
  if (n.includes('courier')) {
    return bold ? (italic ? FontNames.CourierBoldOblique : FontNames.CourierBold) : italic ? FontNames.CourierOblique : FontNames.Courier;
  }
  if (n.includes('times')) {
    return bold
      ? italic
        ? FontNames.TimesRomanBoldItalic
        : FontNames.TimesRomanBold
      : italic
        ? FontNames.TimesRomanItalic
        : FontNames.TimesRoman;
  }
  if (n.includes('helvetica') || n.includes('arial')) {
    return bold
      ? italic
        ? FontNames.HelveticaBoldOblique
        : FontNames.HelveticaBold
      : italic
        ? FontNames.HelveticaOblique
        : FontNames.Helvetica;
  }
  return null;
}

let winAnsiNames: Map<number, string> | null = null;
function winAnsiCodeToName(): Map<number, string> {
  if (winAnsiNames) return winAnsiNames;
  winAnsiNames = new Map();
  for (const cp of Encodings.WinAnsi.supportedCodePoints) {
    const { code, name } = Encodings.WinAnsi.encodeUnicodeCodePoint(cp);
    if (!winAnsiNames.has(code)) winAnsiNames.set(code, name);
  }
  return winAnsiNames;
}

function simpleFont(ctx: PDFContext, font: PDFDict): FontMetrics | null {
  const widths = lookupArray(ctx, font.get(PDFName.of('Widths')));
  const firstChar = numberOf(ctx, font.get(PDFName.of('FirstChar'))) ?? 0;
  const desc = lookupDict(ctx, font.get(PDFName.of('FontDescriptor')));
  const missing = desc ? numberOf(ctx, desc.get(PDFName.of('MissingWidth'))) ?? 0 : 0;

  if (widths) {
    const arr: number[] = [];
    for (let k = 0; k < widths.size(); k++) arr.push(numberOf(ctx, widths.get(k)) ?? missing);
    return {
      bytesPerCode: 1,
      width: (code) => {
        const k = code - firstChar;
        return k >= 0 && k < arr.length ? arr[k] : missing;
      },
    };
  }

  // Sin /Widths: solo es válido para las 14 fuentes estándar.
  const base = nameOf(ctx, font.get(PDFName.of('BaseFont'))) ?? '';
  const std = standardFontFor(base);
  if (!std) return null;
  const metrics = StdFont.load(std);
  const names = new Map(
    std === FontNames.Symbol || std === FontNames.ZapfDingbats
      ? metrics.CharMetrics.filter((c) => (c as unknown as { C?: number }).C !== undefined).map((c) => [
          (c as unknown as { C: number }).C,
          c.N,
        ])
      : winAnsiCodeToName(),
  );
  // /Differences de la codificación.
  const encDict = lookupDict(ctx, font.get(PDFName.of('Encoding')));
  const diffs = encDict ? lookupArray(ctx, encDict.get(PDFName.of('Differences'))) : undefined;
  if (diffs) {
    let code = 0;
    for (let k = 0; k < diffs.size(); k++) {
      const v = ctx.lookup(diffs.get(k));
      if (v instanceof PDFNumber) code = v.asNumber();
      else if (v instanceof PDFName) names.set(code++, v.decodeText());
    }
  }
  return {
    bytesPerCode: 1,
    width: (code) => {
      const n = names.get(code);
      const w = n ? metrics.getWidthOfGlyph(n) : undefined;
      return typeof w === 'number' ? w : null;
    },
  };
}

function type0Font(ctx: PDFContext, font: PDFDict): FontMetrics | null {
  const enc = nameOf(ctx, font.get(PDFName.of('Encoding')));
  if (enc !== 'Identity-H') return null; // otras CMaps: no se adivina
  const descendants = lookupArray(ctx, font.get(PDFName.of('DescendantFonts')));
  const cid = descendants ? lookupDict(ctx, descendants.get(0)) : undefined;
  if (!cid) return null;
  const dw = numberOf(ctx, cid.get(PDFName.of('DW'))) ?? 1000;
  const map = new Map<number, number>();
  const w = lookupArray(ctx, cid.get(PDFName.of('W')));
  if (w) {
    let k = 0;
    while (k < w.size()) {
      const first = numberOf(ctx, w.get(k));
      const second = ctx.lookup(w.get(k + 1));
      if (first === undefined) break;
      if (second instanceof PDFArray) {
        for (let j = 0; j < second.size(); j++) map.set(first + j, numberOf(ctx, second.get(j)) ?? dw);
        k += 2;
      } else {
        const last = numberOf(ctx, second);
        const width = numberOf(ctx, w.get(k + 2));
        if (last === undefined || width === undefined) break;
        for (let c = first; c <= last && c - first < 65536; c++) map.set(c, width);
        k += 3;
      }
    }
  }
  return { bytesPerCode: 2, width: (code) => map.get(code) ?? dw };
}

/** Crea el resolutor de fuentes para un diccionario /Resources. */
export function fontResolverFor(ctx: PDFContext, resources: PDFDict | undefined): FontResolver {
  const fonts = resources ? lookupDict(ctx, resources.get(PDFName.of('Font'))) : undefined;
  return (resName) => {
    const f = fonts ? lookupDict(ctx, fonts.get(PDFName.of(resName))) : undefined;
    if (!f) return null;
    const subtype = nameOf(ctx, f.get(PDFName.of('Subtype')));
    try {
      if (subtype === 'Type0') return type0Font(ctx, f);
      if (subtype === 'Type1' || subtype === 'TrueType' || subtype === 'MMType1') return simpleFont(ctx, f);
    } catch {
      return null;
    }
    return null; // Type3 y otras: anchos no fiables
  };
}
