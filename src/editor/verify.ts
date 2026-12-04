import { fingerprintPage, type OutputVerification } from '../integrity/OutputIntegrityValidator';
import { sha256Hex } from '../integrity/hash';
import type { PdfProbe } from '../integrity/PdfIntegrityValidator';
import { ReportBuilder } from '../integrity/types';
import { loadPdfJs, openPdf, type PdfDoc } from '../pdf/pdfjs';

/**
 * Verificación de un PDF editado. Se comprueba:
 *  - que se abre con pdf.js y con pdf-lib y tiene las mismas páginas,
 *  - que las páginas NO editadas son idénticas a las originales (tamaño y texto),
 *  - que las páginas editadas conservan su tamaño,
 *  - que cada texto nuevo aparece realmente en su página,
 *  - que el texto original reemplazado ya no está donde estaba (si se eliminó),
 *  - que las imágenes añadidas están en la página.
 */

export interface EditExpectations {
  editedPages: number[];
  /** Textos que deben aparecer (por índice de página). */
  mustContain: Record<number, string[]>;
  /** Textos que se eliminaron del contenido: deben aparecer menos veces que en el original. */
  removed: Record<number, string[]>;
  /** Número de imágenes añadidas por página. */
  imagesAdded: Record<number, number>;
}

const norm = (s: string) => s.replace(/\s+/g, '');

function occurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

async function pageText(doc: PdfDoc, n: number): Promise<string> {
  const page = await doc.getPage(n);
  const tc = await page.getTextContent();
  return norm(tc.items.map((it) => ('str' in it ? it.str : '')).join(''));
}

async function imageCount(doc: PdfDoc, n: number): Promise<number> {
  const { OPS } = await loadPdfJs();
  const page = await doc.getPage(n);
  const ol = await page.getOperatorList();
  return ol.fnArray.filter((f) => f === OPS.paintImageXObject || f === OPS.paintInlineImageXObject || f === OPS.paintImageMaskXObject).length;
}

export async function verifyEditedPdf(
  original: Uint8Array,
  edited: Uint8Array,
  exp: EditExpectations,
  probe: PdfProbe,
): Promise<OutputVerification> {
  const r = new ReportBuilder();
  const finish = async (pageCount?: number): Promise<OutputVerification> => {
    const s = r.status();
    const ok = s === 'VALID' || s === 'WARNING';
    return { ok, issues: r.issues, checks: r.checks, pageCount, sha256: ok ? await sha256Hex(edited) : undefined };
  };

  let out: PdfDoc;
  try {
    out = await openPdf(edited);
    r.check('Resultado legible (pdf.js)', true);
  } catch (e) {
    r.check('Resultado legible (pdf.js)', false);
    r.add('OUTPUT_UNREADABLE', 'error', 'El PDF editado no se puede abrir.', String(e));
    r.mark('CORRUPTED');
    return finish();
  }
  const src = await openPdf(original);
  try {
    const same = r.check('Mismo número de páginas', out.numPages === src.numPages);
    if (!same) {
      r.add('OUTPUT_PAGE_COUNT', 'error', `El original tiene ${src.numPages} páginas y el resultado ${out.numPages}.`);
      r.mark('CORRUPTED');
      return finish(out.numPages);
    }
    const probed = await probe(edited);
    r.check('Resultado legible (pdf-lib)', probed.ok && probed.pageCount === src.numPages);
    if (!probed.ok) {
      r.add('OUTPUT_UNREADABLE', 'error', 'El PDF editado no supera la relectura estructural.');
      r.mark('CORRUPTED');
      return finish(out.numPages);
    }

    const editedSet = new Set(exp.editedPages);
    const untouchedBad: number[] = [];
    const missing: string[] = [];
    const notRemoved: string[] = [];
    const sizeBad: number[] = [];
    const imagesBad: number[] = [];
    for (let i = 0; i < src.numPages; i++) {
      const n = i + 1;
      const [a, b] = await Promise.all([fingerprintPage(src, n), fingerprintPage(out, n)]);
      const sizeOk = Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1;
      if (!editedSet.has(i)) {
        if (!sizeOk || a.text !== b.text) untouchedBad.push(n);
        continue;
      }
      if (!sizeOk) sizeBad.push(n);
      const after = await pageText(out, n);
      for (const t of exp.mustContain[i] ?? []) if (norm(t) && !after.includes(norm(t))) missing.push(t);
      if (exp.removed[i]?.length) {
        const before = await pageText(src, n);
        for (const t of exp.removed[i]) {
          if (occurrences(after, norm(t)) >= occurrences(before, norm(t)) && occurrences(before, norm(t)) > 0) notRemoved.push(t);
        }
      }
      if (exp.imagesAdded[i]) {
        const [ib, ia] = await Promise.all([imageCount(src, n), imageCount(out, n)]);
        if (ia < ib + exp.imagesAdded[i]) imagesBad.push(n);
      }
    }

    r.check('Páginas no editadas idénticas al original', untouchedBad.length === 0);
    r.check('Tamaño de las páginas editadas', sizeBad.length === 0);
    r.check('Textos nuevos presentes', missing.length === 0);
    r.check('Texto reemplazado eliminado', notRemoved.length === 0);
    r.check('Imágenes añadidas presentes', imagesBad.length === 0);
    if (untouchedBad.length) {
      r.add('OUTPUT_PAGE_COUNT', 'error', `Las páginas ${untouchedBad.join(', ')} cambiaron sin haberlas editado.`);
      r.mark('CORRUPTED');
    }
    if (sizeBad.length) {
      r.add('OUTPUT_PAGE_COUNT', 'error', `Las páginas ${sizeBad.join(', ')} cambiaron de tamaño.`);
      r.mark('CORRUPTED');
    }
    if (missing.length) {
      r.add('OUTPUT_UNREADABLE', 'error', `No se encontró en el resultado: «${missing.slice(0, 3).join('», «')}».`);
      r.mark('CORRUPTED');
    }
    if (notRemoved.length) {
      r.add('OUTPUT_UNREADABLE', 'error', `El texto original sigue presente: «${notRemoved.slice(0, 3).join('», «')}».`);
      r.mark('CORRUPTED');
    }
    if (imagesBad.length) {
      r.add('OUTPUT_UNREADABLE', 'error', `Faltan imágenes en la página ${imagesBad.join(', ')}.`);
      r.mark('CORRUPTED');
    }
    return finish(out.numPages);
  } finally {
    await Promise.all([out.destroy(), src.destroy()]);
  }
}
