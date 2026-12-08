import { PDFDocument } from 'pdf-lib';

export type PenGptPaperStyle = 'plain' | 'ruled' | 'margin';

export interface PenGptInkPreset {
  id: string;
  label: string;
  hex: string;
}

export const PENGPT_INKS: PenGptInkPreset[] = [
  { id: 'blue', label: 'Royal Blue Ink', hex: '#1A3673' },
  { id: 'black', label: 'Jet Black Ink', hex: '#111827' },
  { id: 'red', label: 'Crimson Red', hex: '#9B1D20' },
  { id: 'green', label: 'Emerald Green', hex: '#1E5E3A' },
];

/**
 * Cleans rich editor markdown / color syntax ([text]{#hex}, **bold**, ![img](...))
 * into plain natural text suitable for PenGPT neural handwriting.
 */
export function cleanTextForPenGpt(raw: string): string {
  return raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // Remove image attachments
    .replace(/\[([^\]]+)\]\{#[0-9a-fA-F]{3,8}\}/g, '$1') // Unwrap [text]{#hex}
    .replace(/\*\*([^*]+)\*\*/g, '$1') // Unwrap **bold**
    .replace(/^\s{0,3}#{1,6}\s+/gm, '') // Remove markdown heading #
    .replace(/^\s*---+\s*$/gm, '') // Remove horizontal rules
    .replace(/```[\s\S]*?```/g, '[Code Block]') // Summarize fenced code
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface PlacedStroke {
  points: [number, number][];
}

/**
 * Extracts pen-down spans from a flat Float32Array [x, y, penDown, ...]
 * shifted by (dx, dy).
 */
export function extractStrokes(
  p: Float32Array,
  dx = 0,
  dy = 0
): [number, number][][] {
  const spans: [number, number][] = [];
  const n = p.length / 3;
  let a = -1;

  for (let i = 0; i <= n; i++) {
    const down = i < n && p[3 * i + 2] === 1;
    if (down && a < 0) a = i;
    if (!down && a >= 0) {
      spans.push([a, i]);
      a = -1;
    }
  }

  return spans.map(([start, end]) => {
    const pts: [number, number][] = [];
    for (let i = start; i < end; i++) {
      pts.push([p[3 * i] + dx, p[3 * i + 1] + dy]);
    }
    return pts;
  });
}

/**
 * Computes horizontal bounds [minX, maxX] of a stroke buffer.
 */
export function getPointsBounds(p: Float32Array): { minX: number; maxX: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] < minX) minX = p[i];
    if (p[i] > maxX) maxX = p[i];
  }
  return { minX, maxX };
}

/**
 * Converts a stroke polyline into an SVG path `d` string.
 */
export function pointsToSvgPath(points: [number, number][]): string {
  if (points.length === 0) return '';
  const body = points.map(([u, v]) => `${u.toFixed(3)} ${v.toFixed(3)}`).join(' L');
  return 'M' + body + (points.length === 1 ? ' l0.001 0' : '');
}

/**
 * Exports an SVG element to a standalone downloadable SVG string.
 */
export function buildStandaloneSvg(
  svgElement: SVGSVGElement,
  inkHex: string,
  paperStyle: PenGptPaperStyle
): string {
  const viewBox = svgElement.getAttribute('viewBox') || '-0.25 -0.42 8.5 3.0';
  const [, , w, h] = viewBox.split(' ').map(Number);
  const bg = paperStyle === 'plain' ? '#FFFFFF' : '#FAF7F0';
  const css =
    `svg{background:${bg}}` +
    `line.rule{stroke:#bccadb;stroke-width:0.008}` +
    `line.margin{stroke:rgba(215,60,60,0.45);stroke-width:0.012}` +
    `path{fill:none;stroke-width:0.0135;stroke-linecap:round;stroke-linejoin:round}` +
    `path:not([stroke]){stroke:${inkHex}}`;

  return svgElement.outerHTML.replace(
    '>',
    ` width="${Math.round((w || 8) * 160)}" height="${Math.round((h || 4) * 160)}"><style>${css}</style>`
  );
}

/**
 * Renders the SVG element onto an offscreen canvas and returns a PNG Blob.
 */
export async function exportSvgToPngBlob(
  svgElement: SVGSVGElement,
  inkHex: string,
  paperStyle: PenGptPaperStyle
): Promise<Blob> {
  const svgString = buildStandaloneSvg(svgElement, inkHex, paperStyle);
  const viewBox = svgElement.getAttribute('viewBox') || '-0.25 -0.42 8.5 3.0';
  const [, , w, h] = viewBox.split(' ').map(Number);
  const pixelWidth = Math.max(1200, Math.round((w || 8) * 180));
  const pixelHeight = Math.max(400, Math.round((h || 4) * 180));

  const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);

  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = (e) => reject(e);
      img.src = url;
    });

    const canvas = document.createElement('canvas');
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');

    ctx.fillStyle = paperStyle === 'plain' ? '#FFFFFF' : '#FAF7F0';
    ctx.fillRect(0, 0, pixelWidth, pixelHeight);
    ctx.drawImage(img, 0, 0, pixelWidth, pixelHeight);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode PNG'));
      }, 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Exports the rendered handwriting sheet as an A4 PDF using pdf-lib.
 */
export async function exportSvgToA4PdfBytes(
  svgElement: SVGSVGElement,
  inkHex: string,
  paperStyle: PenGptPaperStyle,
  title = 'Neural Handwriting (PenGPT)'
): Promise<Uint8Array> {
  const pngBlob = await exportSvgToPngBlob(svgElement, inkHex, paperStyle);
  const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());

  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(title);

  // A4 dimensions in PDF points
  const A4_W = 595.28;
  const A4_H = 841.89;
  const MARGIN = 24;
  const page = pdfDoc.addPage([A4_W, A4_H]);

  const embedded = await pdfDoc.embedPng(pngBytes);
  const maxW = A4_W - MARGIN * 2;
  const maxH = A4_H - MARGIN * 2;
  const scale = Math.min(maxW / embedded.width, maxH / embedded.height);
  const drawW = embedded.width * scale;
  const drawH = embedded.height * scale;

  page.drawImage(embedded, {
    x: MARGIN,
    y: A4_H - MARGIN - drawH,
    width: drawW,
    height: drawH,
  });

  return pdfDoc.save();
}
