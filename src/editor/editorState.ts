import type { Rect, TextBlock } from './textBlocks';
import { LINE_HEIGHT, type TextStyle } from './plan';

/** Objetos del editor, en coordenadas de vista (escala 1, puntos, origen arriba-izquierda). */
interface Base extends Rect {
  id: string;
  page: number;
}

export interface TextEditObj extends Base {
  kind: 'textEdit';
  block: TextBlock;
  /** Color del fondo bajo el texto original (para taparlo si hace falta). */
  coverColor: string;
  text: string;
  style: TextStyle;
  /** Estado inicial, para saber si el usuario cambió algo. */
  initial: { text: string; style: TextStyle; x: number; y: number };
}
export interface TextObj extends Base {
  kind: 'text';
  text: string;
  style: TextStyle;
}
export interface ImageObj extends Base {
  kind: 'image';
  url: string;
  bytes: Uint8Array;
  mime: 'image/png' | 'image/jpeg';
  opacity: number;
  label: string;
}
export interface ShapeObj extends Base {
  kind: 'shape';
  shape: 'highlight' | 'whiteout' | 'box';
  color: string;
  opacity: number;
}
export interface OcrLayerObj extends Base {
  kind: 'ocrLayer';
  words: Array<{ text: string } & Rect>;
}

export type EditObj = TextEditObj | TextObj | ImageObj | ShapeObj | OcrLayerObj;

export interface EditorModel {
  objects: EditObj[];
  past: EditObj[][];
  future: EditObj[][];
  selected: string | null;
  editing: string | null;
}

export const emptyModel: EditorModel = { objects: [], past: [], future: [], selected: null, editing: null };

export type EditorAction =
  | { type: 'add'; obj: EditObj; edit?: boolean }
  | { type: 'update'; id: string; patch: Partial<EditObj>; checkpoint?: boolean }
  | { type: 'checkpoint' }
  | { type: 'remove'; id: string }
  | { type: 'select'; id: string | null; edit?: boolean }
  | { type: 'stopEditing' }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset' };

const snapshot = (m: EditorModel) => ({ past: [...m.past.slice(-80), m.objects], future: [] });

export function editorReducer(m: EditorModel, a: EditorAction): EditorModel {
  switch (a.type) {
    case 'add':
      return { ...m, ...snapshot(m), objects: [...m.objects, a.obj], selected: a.obj.id, editing: a.edit ? a.obj.id : null };
    case 'checkpoint':
      return { ...m, ...snapshot(m) };
    case 'update':
      return {
        ...m,
        ...(a.checkpoint ? snapshot(m) : {}),
        objects: m.objects.map((o) => (o.id === a.id ? ({ ...o, ...a.patch } as EditObj) : o)),
      };
    case 'remove':
      return {
        ...m,
        ...snapshot(m),
        objects: m.objects.filter((o) => o.id !== a.id),
        selected: m.selected === a.id ? null : m.selected,
        editing: m.editing === a.id ? null : m.editing,
      };
    case 'select':
      return { ...m, selected: a.id, editing: a.edit ? a.id : m.editing === a.id ? m.editing : null };
    case 'stopEditing':
      return { ...m, editing: null };
    case 'undo': {
      const prev = m.past[m.past.length - 1];
      if (!prev) return m;
      return { ...m, objects: prev, past: m.past.slice(0, -1), future: [m.objects, ...m.future], editing: null };
    }
    case 'redo': {
      const next = m.future[0];
      if (!next) return m;
      return { ...m, objects: next, past: [...m.past, m.objects], future: m.future.slice(1), editing: null };
    }
    case 'reset':
      return emptyModel;
  }
}

// ── Medición de texto (igual en pantalla y en el PDF: fuentes métricamente compatibles) ──

export const CSS_FAMILY: Record<TextStyle['family'], string> = {
  Helvetica: 'Arial, Helvetica, "Liberation Sans", sans-serif',
  Times: '"Times New Roman", Times, "Liberation Serif", serif',
  Courier: '"Courier New", Courier, "Liberation Mono", monospace',
};

export function cssFont(s: TextStyle, scale = 1): string {
  return `${s.italic ? 'italic ' : ''}${s.bold ? 'bold ' : ''}${s.size * scale}px ${CSS_FAMILY[s.family]}`;
}

let measureCtx: CanvasRenderingContext2D | null = null;
export function measureText(text: string, style: TextStyle): { w: number; h: number } {
  measureCtx ??= document.createElement('canvas').getContext('2d');
  const lines = text.split('\n');
  let w = 0;
  if (measureCtx) {
    measureCtx.font = cssFont(style);
    for (const l of lines) w = Math.max(w, measureCtx.measureText(l).width);
  } else w = Math.max(...lines.map((l) => l.length)) * style.size * 0.55;
  return { w: Math.max(w, style.size * 0.6), h: lines.length * LINE_HEIGHT * style.size };
}

/** Posición del cursor (índice en el texto) para un clic en (x, y) relativo a la esquina del texto. */
export function caretIndex(text: string, style: TextStyle, x: number, y: number): number {
  const lines = text.split('\n');
  const li = Math.max(0, Math.min(lines.length - 1, Math.floor(y / (LINE_HEIGHT * style.size))));
  let offset = 0;
  for (let i = 0; i < li; i++) offset += lines[i].length + 1;
  const line = lines[li];
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i <= line.length; i++) {
    const w = i === 0 ? 0 : measureText(line.slice(0, i), style).w;
    const d = Math.abs(w - x);
    if (d < bestD) (bestD = d), (best = i);
    if (w > x + style.size) break;
  }
  return offset + best;
}

let seq = 0;
export const newId = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;
