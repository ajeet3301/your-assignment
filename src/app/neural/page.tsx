'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { TopBar } from '@/components/navigation/TopBar';
import { useEditorStore } from '@/lib/store/editor-store';
import { createPenGptWorker } from '@/lib/pengpt/pengpt-worker-source';
import {
  PENGPT_INKS,
  PenGptPaperStyle,
  extractStrokes,
  getPointsBounds,
  pointsToSvgPath,
  buildStandaloneSvg,
  exportSvgToPngBlob,
  exportSvgToA4PdfBytes,
  cleanTextForPenGpt,
} from '@/lib/pengpt/pengpt-utils';
import {
  Sparkles,
  Shuffle,
  Play,
  Pause,
  RotateCcw,
  Download,
  FileText,
  Loader2,
  Search,
  Cpu,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';

const DEFAULT_SAMPLE_TEXT =
  'Q1. Explain the instruction cycle with fetch, decode, and execute phases.\n' +
  'Ans: The processor fetches each instruction from memory using the Program Counter, decodes the opcode in the Control Unit, and executes the operation inside the ALU.';

const PAD = 0.25;
const TOP = 0.42;
const LINE_H = 0.55;
const SPACE_W = 0.16;

interface StrokeAnimItem {
  pathEl: SVGPathElement;
  points: [number, number][];
  drawn: number;
}

export default function NeuralPenPage() {
  const { content: editorContent, loadFromStorage } = useEditorStore();

  const [text, setText] = useState(DEFAULT_SAMPLE_TEXT);
  const [writers, setWriters] = useState<string[]>(['sam']);
  const [selectedWriter, setSelectedWriter] = useState('sam');
  const [writerFilter, setWriterFilter] = useState('');
  const [temperature, setTemperature] = useState(0.15);
  const [inkId, setInkId] = useState('blue');
  const [dualInkMode, setDualInkMode] = useState(true);
  const [paperStyle, setPaperStyle] = useState<PenGptPaperStyle>('plain');

  const [isModelLoading, setIsModelLoading] = useState(true);
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isSimdFast, setIsSimdFast] = useState(false);
  const [isWriting, setIsWriting] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [statusText, setStatusText] = useState('Initializing PenGPT 6 MB neural model...');
  const [seed, setSeed] = useState(0);
  const [isExporting, setIsExporting] = useState(false);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const runIdRef = useRef(0);
  const animQueueRef = useRef<StrokeAnimItem[]>([]);
  const cursorRef = useRef({ x: 0, ln: 0, width: 7.4, wordCount: 0 });
  const pausedRef = useRef(false);
  const isReadyRef = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialTextRef = useRef<string>(DEFAULT_SAMPLE_TEXT);
  const paperStyleRef = useRef<PenGptPaperStyle>('plain');
  const dualInkRef = useRef<boolean>(true);
  const activeInkHexRef = useRef<string>('#1A3673');
  const wordColorsRef = useRef<string[]>([]);

  const activeInk = PENGPT_INKS.find((i) => i.id === inkId) || PENGPT_INKS[0];
  paperStyleRef.current = paperStyle;
  dualInkRef.current = dualInkMode;
  activeInkHexRef.current = activeInk.hex;

  useEffect(() => {
    loadFromStorage();
    if (typeof window !== 'undefined') {
      const handoff = localStorage.getItem('ya_pengpt_handoff');
      if (handoff && handoff.trim()) {
        localStorage.removeItem('ya_pengpt_handoff');
        const trimmed = cleanTextForPenGpt(handoff).slice(0, 1200);
        if (trimmed) {
          initialTextRef.current = trimmed;
          setText(trimmed);
        }
      }
    }
  }, [loadFromStorage]);

  // Draw paper lines onto the SVG
  const ensureLineRuled = useCallback(
    (svg: SVGSVGElement, ln: number, sheetWidth: number, style: PenGptPaperStyle) => {
      const NS = 'http://www.w3.org/2000/svg';
      const totalLines = Math.max(ln, 4);
      const vbHeight = TOP + totalLines * LINE_H + 0.35;
      svg.setAttribute(
        'viewBox',
        `${-PAD} ${-TOP} ${sheetWidth + 2 * PAD} ${vbHeight}`
      );

      if (style === 'ruled' || style === 'margin') {
        for (let k = 0; k <= totalLines; k++) {
          const yAttr = (k * LINE_H).toFixed(3);
          if (!svg.querySelector(`line.rule[y1="${yAttr}"]`)) {
            const line = document.createElementNS(NS, 'line');
            line.setAttribute('class', 'rule');
            line.setAttribute('x1', String(-PAD));
            line.setAttribute('x2', String(sheetWidth + PAD));
            line.setAttribute('y1', yAttr);
            line.setAttribute('y2', yAttr);
            line.setAttribute('stroke', '#bccadb');
            line.setAttribute('stroke-width', '0.008');
            svg.insertBefore(line, svg.firstChild);
          }
        }
      }

      if (style === 'margin') {
        let marginLine = svg.querySelector('line.margin') as SVGLineElement | null;
        if (!marginLine) {
          marginLine = document.createElementNS(NS, 'line');
          marginLine.setAttribute('class', 'margin');
          marginLine.setAttribute('x1', '0.02');
          marginLine.setAttribute('x2', '0.02');
          marginLine.setAttribute('y1', String(-TOP));
          marginLine.setAttribute('stroke', 'rgba(215, 60, 60, 0.45)');
          marginLine.setAttribute('stroke-width', '0.012');
          svg.insertBefore(marginLine, svg.firstChild);
        }
        marginLine.setAttribute('y2', String(vbHeight - TOP));
      }
    },
    []
  );

  // Start a fresh handwriting generation job
  const startWriting = useCallback(
    (
      targetText: string,
      writer: string,
      temp: number,
      currentSeed: number,
      style: PenGptPaperStyle
    ) => {
      if (!workerRef.current || !isReadyRef.current || !svgRef.current) return;
      const trimmed = targetText.trim();
      if (!trimmed) return;

      const svg = svgRef.current;
      svg.replaceChildren();
      animQueueRef.current = [];
      pausedRef.current = false;
      setIsPaused(false);
      workerRef.current.postMessage({ pause: false });

      const clientW = svg.parentElement?.clientWidth || 800;
      const sheetWidth = Math.max(4.5, Math.min(8.2, clientW / 112));
      cursorRef.current = { x: style === 'margin' ? 0.2 : 0, ln: 0, width: sheetWidth, wordCount: 0 };

      ensureLineRuled(svg, 4, sheetWidth, style);

      const nextRunId = ++runIdRef.current;
      setIsWriting(true);
      setStatusText(`Writing in "${writer}" style...`);

      // Compute per-word ink colors if Dual-Ink (Q: Black / Ans: Blue) is enabled
      const computedColors: string[] = [];
      const lines = trimmed.split(/\r?\n/);
      let isQuestionBlock = false;
      for (const line of lines) {
        const clean = line.trim();
        if (!clean) continue;
        if (/^(?:Q\.?\s*\d+|Question\s*\d+|#+\s*Q)/i.test(clean)) {
          isQuestionBlock = true;
        } else if (/^(?:Ans|Answer|Explanation|Notes|Solution)\s*[:\-]/i.test(clean)) {
          isQuestionBlock = false;
        }
        const lineColor = dualInkRef.current
          ? (isQuestionBlock ? '#111827' : activeInkHexRef.current)
          : activeInkHexRef.current;
        const wordsInLine = clean.split(/\s+/).filter(Boolean);
        for (let i = 0; i < wordsInLine.length; i++) {
          computedColors.push(lineColor);
        }
      }
      wordColorsRef.current = computedColors;

      const modelUrl =
        typeof window !== 'undefined'
          ? new URL('/models/pengpt/hand.npz', window.location.origin).href
          : '/models/pengpt/hand.npz';

      workerRef.current.postMessage({
        id: nextRunId,
        file: modelUrl,
        text: trimmed,
        writer,
        temperature: temp,
        seed: currentSeed,
      });
    },
    [ensureLineRuled]
  );

  // Initialize PenGPT WebWorker & animation loop
  useEffect(() => {
    const worker = createPenGptWorker();
    workerRef.current = worker;

    let rafId = 0;
    let lastTime = performance.now();

    const animateFrame = (now: number) => {
      const queue = animQueueRef.current;
      const waiting = queue.reduce((n, item) => n + item.points.length - item.drawn, 0);
      const ms = Math.min(now - lastTime, 100);
      lastTime = now;

      let budget = pausedRef.current ? 0 : Math.ceil(ms * Math.max(0.22, waiting / 1200));
      while (budget > 0 && queue.length > 0) {
        const item = queue[0];
        const take = Math.min(budget, item.points.length - item.drawn);
        item.drawn += take;
        budget -= take;
        item.pathEl.setAttribute('d', pointsToSvgPath(item.points.slice(0, item.drawn)));
        if (item.drawn >= item.points.length) {
          queue.shift();
        }
      }
      rafId = requestAnimationFrame(animateFrame);
    };

    rafId = requestAnimationFrame(animateFrame);

    worker.onmessage = ({ data: m }) => {
      if (m.progress) {
        const pct = m.total > 0 ? Math.min(99, Math.round((m.got / m.total) * 100)) : 0;
        setLoadProgress(pct);
        setStatusText(`Loading neural handwriting weights (${pct}%)...`);
        return;
      }

      if (m.error) {
        setIsModelLoading(false);
        setIsWriting(false);
        setLoadError(m.error);
        setStatusText(`Error: ${m.error}`);
        return;
      }

      if (m.ready) {
        isReadyRef.current = true;
        setIsModelLoading(false);
        setLoadProgress(100);
        setIsSimdFast(Boolean(m.fast));
        const list: string[] = ['sam', ...(m.writers || []).filter((w: string) => w !== 'sam')];
        setWriters(list);
        setStatusText(`Ready · ${list.length.toLocaleString()} handwriting styles`);
        startWriting(initialTextRef.current, 'sam', 0.15, 0, paperStyleRef.current);
        return;
      }

      if (m.id !== runIdRef.current) return;

      const curPaperStyle = paperStyleRef.current;

      if (m.newline) {
        const cur = cursorRef.current;
        cur.x = curPaperStyle === 'margin' ? 0.2 : 0;
        cur.ln += 1;
        if (svgRef.current) {
          ensureLineRuled(svgRef.current, cur.ln + 1, cur.width, curPaperStyle);
        }
        return;
      }

      if (m.points) {
        const p = m.points as Float32Array;
        const svg = svgRef.current;
        if (!svg || !p.length) return;

        const cur = cursorRef.current;
        const { minX, maxX } = getPointsBounds(p);
        const wordWidth = maxX - minX;

        if (cur.x > (curPaperStyle === 'margin' ? 0.25 : 0) && cur.x + wordWidth > cur.width) {
          cur.x = curPaperStyle === 'margin' ? 0.2 : 0;
          cur.ln += 1;
        }

        ensureLineRuled(svg, cur.ln + 1, cur.width, curPaperStyle);

        const NS = 'http://www.w3.org/2000/svg';
        const wordColor = wordColorsRef.current[cur.wordCount] || activeInkHexRef.current;
        const wordStrokes = extractStrokes(p, cur.x - minX, cur.ln * LINE_H);
        for (const pts of wordStrokes) {
          const pathEl = document.createElementNS(NS, 'path');
          pathEl.setAttribute('fill', 'none');
          pathEl.setAttribute('stroke', wordColor);
          pathEl.setAttribute('stroke-linecap', 'round');
          pathEl.setAttribute('stroke-linejoin', 'round');
          pathEl.setAttribute('stroke-width', '0.0135');
          svg.appendChild(pathEl);
          animQueueRef.current.push({ pathEl, points: pts, drawn: 0 });
        }

        cur.x += wordWidth + SPACE_W;
        cur.wordCount += 1;
        return;
      }

      if (m.done) {
        setIsWriting(false);
        const sec = (m.ms / 1000).toFixed(2);
        const wc = cursorRef.current.wordCount;
        setStatusText(
          `${wc} word${wc === 1 ? '' : 's'} written in ${sec}s · ${isSimdFast ? 'WebAssembly SIMD' : 'JavaScript'} (100% local)`
        );
      }
    };

    worker.onerror = (err) => {
      setIsModelLoading(false);
      setIsWriting(false);
      setLoadError(err.message || 'WebWorker failed');
    };

    // Kick off model load using full absolute URL (Blob workers cannot resolve relative paths)
    const modelUrl = new URL('/models/pengpt/hand.npz', window.location.origin).href;
    worker.postMessage({ id: 'init', file: modelUrl });

    return () => {
      cancelAnimationFrame(rafId);
      worker.terminate();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-run writing when controls change (debounced for text)
  const triggerRewrite = useCallback(
    (nextText = text, nextWriter = selectedWriter, nextTemp = temperature, nextSeed = seed, nextPaper = paperStyle) => {
      if (!isReadyRef.current) return;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        startWriting(nextText, nextWriter, nextTemp, nextSeed, nextPaper);
      }, 280);
    },
    [text, selectedWriter, temperature, seed, paperStyle, startWriting]
  );

  const handleTogglePause = () => {
    const next = !isPaused;
    pausedRef.current = next;
    setIsPaused(next);
    workerRef.current?.postMessage({ pause: next });
  };

  const handleRandomHand = () => {
    if (writers.length === 0) return;
    const randomWriter = writers[Math.floor(Math.random() * writers.length)];
    setSelectedWriter(randomWriter);
    startWriting(text, randomWriter, temperature, seed, paperStyle);
  };

  const handleImportFromEditor = () => {
    if (editorContent && editorContent.trim()) {
      const clean = cleanTextForPenGpt(editorContent).slice(0, 1200);
      if (clean) {
        setText(clean);
        startWriting(clean, selectedWriter, temperature, seed, paperStyle);
      }
    }
  };

  const handleExportSvg = () => {
    if (!svgRef.current) return;
    const svgString = buildStandaloneSvg(svgRef.current, activeInk.hex, paperStyle);
    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pengpt-${selectedWriter}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportPng = async () => {
    if (!svgRef.current) return;
    setIsExporting(true);
    try {
      const blob = await exportSvgToPngBlob(svgRef.current, activeInk.hex, paperStyle);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pengpt-${selectedWriter}.png`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setIsExporting(false);
    }
  };

  const handleExportPdf = async () => {
    if (!svgRef.current) return;
    setIsExporting(true);
    try {
      const pdfBytes = await exportSvgToA4PdfBytes(
        svgRef.current,
        activeInk.hex,
        paperStyle,
        `PenGPT Handwriting - ${selectedWriter}`
      );
      const blob = new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pengpt-${selectedWriter}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setIsExporting(false);
    }
  };

  const filteredWriters = writerFilter.trim()
    ? writers.filter((w) => w.toLowerCase().includes(writerFilter.toLowerCase())).slice(0, 150)
    : writers.slice(0, 150);

  return (
    <div className="min-h-screen flex flex-col bg-[#FBF7EE] text-[#14213D]">
      <TopBar />

      {/* Sub-header */}
      <div className="bg-[#FAF8F5] border-b border-[#E2D8C3] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#1F3A8A] to-indigo-600 text-white flex items-center justify-center shadow-xs">
            <Sparkles className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-bold text-[#14213D]">PenGPT Neural Handwriting Studio</h1>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 border border-indigo-200">
                1,192 Real Hands · WASM SIMD
              </span>
            </div>
            <p className="text-[11px] text-[#6B7280]">
              Token-by-token neural pen strokes powered by greydanus/pengpt (runs 100% locally in your browser)
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <button
            onClick={handleImportFromEditor}
            disabled={!editorContent?.trim() || isModelLoading}
            className="px-3 py-1.5 rounded-lg border border-[#E2D8C3] bg-white hover:bg-[#F4EEDC] text-[#14213D] font-semibold flex items-center gap-1.5 disabled:opacity-40 transition-colors"
            title="Import text from the Handwriting Editor"
          >
            <FileText className="w-3.5 h-3.5 text-[#1F3A8A]" />
            <span>Import from Editor</span>
          </button>

          <button
            onClick={handleExportSvg}
            disabled={isModelLoading}
            className="px-3 py-1.5 rounded-lg border border-[#E2D8C3] bg-white hover:bg-[#F4EEDC] text-[#14213D] font-semibold flex items-center gap-1.5 disabled:opacity-40 transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            <span>SVG</span>
          </button>

          <button
            onClick={handleExportPng}
            disabled={isModelLoading || isExporting}
            className="px-3 py-1.5 rounded-lg border border-[#E2D8C3] bg-white hover:bg-[#F4EEDC] text-[#14213D] font-semibold flex items-center gap-1.5 disabled:opacity-40 transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            <span>PNG</span>
          </button>

          <button
            onClick={handleExportPdf}
            disabled={isModelLoading || isExporting}
            className="px-3.5 py-1.5 rounded-lg bg-[#1F3A8A] hover:bg-[#1A3175] text-white font-bold flex items-center gap-1.5 shadow-xs disabled:opacity-40 transition-colors"
          >
            {isExporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            <span>Download A4 PDF</span>
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 max-w-7xl w-full mx-auto p-4 md:p-6 grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Controls */}
        <div className="lg:col-span-4 space-y-4">
          {/* Text Input */}
          <div className="bg-white rounded-2xl border border-[#E2D8C3] p-4 shadow-xs space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold text-[#14213D] uppercase tracking-wide">
                Text to Write
              </label>
              <span className="text-[11px] text-[#6B7280]">{text.length} / 1200</span>
            </div>
            <textarea
              value={text}
              onChange={(e) => {
                const val = e.target.value.slice(0, 1200);
                setText(val);
                triggerRewrite(val);
              }}
              rows={6}
              placeholder="Type or paste assignment text here..."
              className="w-full p-3 text-sm text-[#14213D] bg-[#FAF8F5] border border-[#E2D8C3] rounded-xl outline-none focus:ring-2 focus:ring-[#1F3A8A]/20 focus:border-[#1F3A8A] resize-none"
            />
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  const nextSeed = seed + 1;
                  setSeed(nextSeed);
                  startWriting(text, selectedWriter, temperature, nextSeed, paperStyle);
                }}
                disabled={isModelLoading}
                className="flex-1 py-2 px-3 rounded-xl bg-[#1F3A8A] hover:bg-[#1A3175] text-white text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-40 transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Rewrite</span>
              </button>

              <button
                onClick={handleTogglePause}
                disabled={isModelLoading || !isWriting}
                className="py-2 px-3 rounded-xl border border-[#E2D8C3] bg-white hover:bg-[#F4EEDC] text-[#14213D] text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40 transition-colors"
              >
                {isPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                <span>{isPaused ? 'Resume' : 'Pause'}</span>
              </button>
            </div>
          </div>

          {/* Writer Style & Naturalness */}
          <div className="bg-white rounded-2xl border border-[#E2D8C3] p-4 shadow-xs space-y-3.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold text-[#14213D] uppercase tracking-wide">
                Handwriting Style ({writers.length.toLocaleString()})
              </label>
              <button
                onClick={handleRandomHand}
                disabled={isModelLoading}
                className="text-xs font-bold text-[#1F3A8A] hover:underline flex items-center gap-1 disabled:opacity-40"
              >
                <Shuffle className="w-3 h-3" />
                <span>Random Hand</span>
              </button>
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#6B7280] absolute left-3 top-2.5" />
              <input
                type="text"
                value={writerFilter}
                onChange={(e) => setWriterFilter(e.target.value)}
                placeholder="Search style name (e.g. sam)..."
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-[#FAF8F5] border border-[#E2D8C3] rounded-lg outline-none focus:border-[#1F3A8A]"
              />
            </div>

            <select
              value={selectedWriter}
              onChange={(e) => {
                setSelectedWriter(e.target.value);
                startWriting(text, e.target.value, temperature, seed, paperStyle);
              }}
              disabled={isModelLoading}
              className="w-full p-2 text-xs font-mono bg-[#FAF8F5] border border-[#E2D8C3] rounded-lg outline-none focus:border-[#1F3A8A]"
            >
              {filteredWriters.map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </select>

            {/* Neat <-> Loose Slider */}
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-[#14213D]">Variation (Neat ↔ Loose)</span>
                <span className="font-mono text-[11px] text-[#1F3A8A] font-bold">
                  {temperature.toFixed(2)}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={0.7}
                step={0.05}
                value={temperature}
                onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  setTemperature(val);
                  triggerRewrite(text, selectedWriter, val, seed, paperStyle);
                }}
                className="w-full accent-[#1F3A8A]"
              />
            </div>

            {/* Ink Color */}
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[#14213D]">Ink Color</span>
                <button
                  type="button"
                  onClick={() => {
                    const next = !dualInkMode;
                    setDualInkMode(next);
                    dualInkRef.current = next;
                    startWriting(text, selectedWriter, temperature, seed, paperStyle);
                  }}
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-full border transition-colors ${
                    dualInkMode
                      ? 'bg-[#111827] text-white border-[#111827]'
                      : 'bg-white text-[#6B7280] border-[#E2D8C3]'
                  }`}
                  title="Automatically write Questions (Q1, Q2...) in Black ink and Answers in Blue/Selected ink"
                >
                  {dualInkMode ? '✓ Q: Black / Ans: Color' : 'Single Ink'}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {PENGPT_INKS.map((ink) => (
                  <button
                    key={ink.id}
                    onClick={() => {
                      setInkId(ink.id);
                      activeInkHexRef.current = ink.hex;
                      startWriting(text, selectedWriter, temperature, seed, paperStyle);
                    }}
                    className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold flex items-center gap-2 transition-all ${
                      inkId === ink.id
                        ? 'border-[#1F3A8A] bg-[#EEF2FF] text-[#1F3A8A]'
                        : 'border-[#E2D8C3] bg-white text-[#6B7280] hover:bg-[#FAF8F5]'
                    }`}
                  >
                    <span
                      className="w-3 h-3 rounded-full shrink-0 border border-black/10"
                      style={{ backgroundColor: ink.hex }}
                    />
                    <span className="truncate">{ink.label}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* Paper Style */}
            <div className="space-y-1.5 pt-1">
              <span className="text-xs font-semibold text-[#14213D] block">Paper Style</span>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'plain', label: 'Blank' },
                    { id: 'ruled', label: 'Ruled' },
                    { id: 'margin', label: 'Margin' },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.id}
                    onClick={() => {
                      setPaperStyle(p.id);
                      startWriting(text, selectedWriter, temperature, seed, p.id);
                    }}
                    className={`py-1.5 px-2 rounded-lg border text-xs font-semibold transition-all ${
                      paperStyle === p.id
                        ? 'border-[#1F3A8A] bg-[#EEF2FF] text-[#1F3A8A]'
                        : 'border-[#E2D8C3] bg-white text-[#6B7280] hover:bg-[#FAF8F5]'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Right Live Neural Paper Sheet */}
        <div className="lg:col-span-8 flex flex-col gap-3">
          {/* Status Bar */}
          <div className="bg-white rounded-xl border border-[#E2D8C3] px-4 py-2.5 flex items-center justify-between text-xs shadow-xs">
            <div className="flex items-center gap-2">
              {isModelLoading || isWriting ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#1F3A8A]" />
              ) : loadError ? (
                <AlertCircle className="w-4 h-4 text-red-600" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              )}
              <span className="font-medium text-[#14213D]">{statusText}</span>
            </div>

            <div className="hidden sm:flex items-center gap-1.5 text-[11px] text-[#6B7280]">
              <Cpu className="w-3.5 h-3.5" />
              <span>Apache-2.0 · greydanus/pengpt</span>
            </div>
          </div>

          {/* Paper Viewport */}
          <div
            className={`relative rounded-2xl border border-[#D5C9B0] shadow-md overflow-hidden transition-colors min-h-[460px] p-4 md:p-6 ${
              paperStyle === 'plain' ? 'bg-white' : 'bg-[#FAF7F0]'
            }`}
          >
            {isModelLoading && (
              <div className="absolute inset-0 bg-white/85 backdrop-blur-xs z-20 flex flex-col items-center justify-center gap-3 p-6">
                <Loader2 className="w-8 h-8 animate-spin text-[#1F3A8A]" />
                <p className="text-sm font-bold text-[#14213D]">
                  Loading PenGPT 6 MB Handwriting Model ({loadProgress}%)
                </p>
                <div className="w-64 h-2 bg-[#E2D8C3] rounded-full overflow-hidden">
                  <div
                    className="h-full bg-[#1F3A8A] transition-all duration-200"
                    style={{ width: `${loadProgress}%` }}
                  />
                </div>
                <p className="text-[11px] text-[#6B7280]">
                  Cached locally in your browser after first load
                </p>
              </div>
            )}

            <svg
              ref={svgRef}
              xmlns="http://www.w3.org/2000/svg"
              role="img"
              aria-label="PenGPT neural handwriting output"
              className="w-full h-auto block"
              style={{ stroke: activeInk.hex }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
