/**
 * Plan de edición serializable que el editor (hilo principal) envía al Worker.
 * Todas las coordenadas ya están en el espacio de usuario PDF de cada página.
 */
import type { Box } from './contentStream';

export type FontFamily = 'Helvetica' | 'Times' | 'Courier';
export type Align = 'left' | 'center' | 'right';

export interface TextStyle {
  family: FontFamily;
  size: number;
  bold: boolean;
  italic: boolean;
  /** #rrggbb */
  color: string;
  align: Align;
}

/**
 * Marco orientado: (x, y) es la esquina inferior izquierda del objeto tal y como
 * se ve en pantalla, en puntos PDF; angle es la rotación (grados, antihorario)
 * necesaria para que el objeto se vea derecho aunque la página esté girada.
 */
export interface Frame {
  x: number;
  y: number;
  w: number;
  h: number;
  angle: number;
}

export type DrawOp =
  | { kind: 'cover'; frame: Frame; color: string; fallbackFor?: string }
  | { kind: 'text'; id: string; frame: Frame; lines: string[]; style: TextStyle }
  | { kind: 'image'; id: string; frame: Frame; bytes: Uint8Array; mime: 'image/png' | 'image/jpeg'; opacity: number }
  | {
      kind: 'rect';
      id: string;
      frame: Frame;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
      opacity: number;
      multiply?: boolean;
    }
  | { kind: 'ocrText'; id: string; words: Array<{ text: string; frame: Frame }> };

export interface PagePlan {
  pageIndex: number;
  /** Texto original que se debe eliminar del contenido de la página. */
  removals: Array<{ id: string; box: Box }>;
  ops: DrawOp[];
}

export interface EditPlan {
  pages: PagePlan[];
}

export interface EditReport {
  /** Por cada edición de texto: cómo se quitó el texto original. */
  textMethods: Record<string, 'removed' | 'covered'>;
  /** Caracteres que no se pudieron representar con la fuente elegida. */
  replacedChars: string[];
}

/** Coeficiente de línea base: distancia desde la parte superior de la línea hasta la línea base (en em). */
export const BASELINE: Record<FontFamily, number> = { Helvetica: 0.9465, Times: 0.9275, Courier: 0.8665 };
export const LINE_HEIGHT = 1.2;

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const v = m ? parseInt(m[1], 16) : 0;
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}
