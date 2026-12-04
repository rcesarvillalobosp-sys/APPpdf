// Copia a public/ los recursos que la app carga en tiempo de ejecución, para
// servirlos desde el mismo origen (sin CDNs externos ni envío de documentos):
//  - pdf.js: CMaps, fuentes estándar y wasm            → public/pdfjs
//  - Tesseract (OCR): worker, núcleo wasm e idiomas     → public/tesseract
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');

const pdfDest = join(root, 'public', 'pdfjs');
mkdirSync(pdfDest, { recursive: true });
for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  const from = join(nm, 'pdfjs-dist', dir);
  if (existsSync(from)) cpSync(from, join(pdfDest, dir), { recursive: true });
}

const ocr = join(root, 'public', 'tesseract');
mkdirSync(join(ocr, 'core'), { recursive: true });
mkdirSync(join(ocr, 'lang'), { recursive: true });
const copy = (from, to) => existsSync(from) && cpSync(from, to);
copy(join(nm, 'tesseract.js', 'dist', 'worker.min.js'), join(ocr, 'worker.min.js'));
// Solo el motor LSTM (el que usamos), en sus tres variantes según la CPU.
for (const v of ['tesseract-core-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-relaxedsimd-lstm.wasm.js']) {
  copy(join(nm, 'tesseract.js-core', v), join(ocr, 'core', v));
}
for (const lang of ['spa', 'eng']) {
  copy(join(nm, '@tesseract.js-data', lang, '4.0.0_best_int', `${lang}.traineddata.gz`), join(ocr, 'lang', `${lang}.traineddata.gz`));
}
console.log('Recursos de pdf.js y Tesseract copiados a public/');
