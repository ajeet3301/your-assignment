import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getPenGptWorkerSource } from '../lib/pengpt/pengpt-worker-source';
import {
  extractStrokes,
  getPointsBounds,
  pointsToSvgPath,
  PENGPT_INKS,
} from '../lib/pengpt/pengpt-utils';

describe('PenGPT Neural Handwriting Integration', () => {
  it('bundles the 5.8 MB Apache-2.0 hand.npz weights in public/models/pengpt/', () => {
    const modelPath = path.join(process.cwd(), 'public', 'models', 'pengpt', 'hand.npz');
    expect(fs.existsSync(modelPath)).toBe(true);

    const buf = fs.readFileSync(modelPath);
    expect(buf.length).toBeGreaterThan(5_000_000);
    // Standard ZIP / NPZ magic header PK\x03\x04
    expect(buf.slice(0, 4).toString('hex')).toBe('504b0304');

    // Verify required NPZ entries exist in central directory
    const contentStr = buf.toString('latin1');
    expect(contentStr).toContain('meta.npy');
    expect(contentStr).toContain('merges.npy');
    expect(contentStr).toContain('writers.npy');
  });

  it('generates self-contained WebWorker source with WASM SIMD kernel and Pen model', () => {
    const src = getPenGptWorkerSource();
    expect(src).toContain('class Pen');
    expect(src).toContain('MATVEC');
    expect(src).toContain('DecompressionStream');
    expect(src).toContain('async *write(');
  });

  it('extracts pen-down strokes, bounds, and valid SVG paths from stroke Float32Array', () => {
    // Two strokes: (0,0)->(1,1) pen down, then (2,0) pen up, then (3,0)->(4,2) pen down
    const points = new Float32Array([
      0, 0, 1,
      1, 1, 1,
      2, 0, 0,
      3, 0, 1,
      4, 2, 1,
    ]);

    const bounds = getPointsBounds(points);
    expect(bounds.minX).toBe(0);
    expect(bounds.maxX).toBe(4);

    const strokes = extractStrokes(points, 10, 5);
    expect(strokes).toHaveLength(2);
    expect(strokes[0]).toEqual([
      [10, 5],
      [11, 6],
    ]);
    expect(strokes[1]).toEqual([
      [13, 5],
      [14, 7],
    ]);

    const d = pointsToSvgPath(strokes[0]);
    expect(d).toBe('M10.000 5.000 L11.000 6.000');
  });

  it('provides Royal Blue and Jet Black ink presets', () => {
    expect(PENGPT_INKS.some((i) => i.id === 'blue')).toBe(true);
    expect(PENGPT_INKS.some((i) => i.id === 'black')).toBe(true);
  });
});
