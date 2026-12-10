import { useCallback, useEffect, useRef, useState } from "react";
import {
  Ban,
  BoxSelect,
  Brush,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleDot,
  Droplet,
  Eraser,
  Eye,
  EyeOff,
  Grid2x2,
  Grid3x3,
  Hash,
  Image,
  ImagePlus,
  LayoutTemplate,
  Layers,
  Layers2,
  PaintBucket,
  Palette,
  Plus,
  RectangleHorizontal,
  Redo2,
  Slash,
  SlidersHorizontal,
  Spline,
  Square,
  SquarePlus,
  SwatchBook,
  Trash2,
  Triangle,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
  Pipette,
} from "lucide-react";
import ColorTriangle from "./ColorTriangle";

type CanvasSettings = {
  name: string;
  width: number;
  height: number;
  background: string;
  showGrid: boolean;
};

type CanvasCategory = "standard" | "pixel-art";
type ActiveTool = "brush" | "eyedropper" | "eraser" | "select" | "bucket" | "line" | "rectangle" | "curve";
type CurveStage = "idle" | "dragging-end" | "bending";
type ColorPickerMode = "triangle" | "rgb" | "palette";
type Layer = { id: string; name: string; visible: boolean; opacity: number };
type PixelColor = [number, number, number, number];
type PixelChange = { x: number; y: number; before: PixelColor; after?: PixelColor };
type Point = { x: number; y: number };
type WeightedPoint = { x: number; y: number; coverage: number };
type Rect = { x: number; y: number; width: number; height: number };
type HistoryAction =
  | { type: "stroke"; layerId: string; pixels: PixelChange[] }
  | { type: "clear"; layerId: string; before: string }
  | { type: "layers"; before: Layer[]; after: Layer[]; activeBefore: string; activeAfter: string };

const pixelArtPresets = [
  { label: "Ícone", width: 32, height: 32 },
  { label: "Sprite", width: 64, height: 64 },
  { label: "Paisagem", width: 160, height: 90 },
  { label: "Quadrado", width: 128, height: 128 },
];

const standardPresets = [
  { label: "Full HD", width: 1920, height: 1080 },
  { label: "HD", width: 1280, height: 720 },
  { label: "Quadrado", width: 1080, height: 1080 },
  { label: "Retrato", width: 1080, height: 1350 },
];

const swatches = ["#f3f4f6", "#15171c", "#e76f51", "#e9c46a", "#78a882", "#6c8ee8"];
const paletteColors = [
  "#000000", "#222034", "#45283c", "#663931", "#8f563b", "#df7126", "#d9a066", "#eec39a",
  "#fbf236", "#99e550", "#6abe30", "#37946e", "#4b692f", "#524b24", "#323c39", "#3f3f74",
  "#306082", "#5b6ee1", "#639bff", "#5fcde4", "#cbdbfc", "#ffffff", "#9badb7", "#847e87",
  "#696a6a", "#595652", "#76428a", "#ac3232", "#d95763", "#d77bba", "#8f974a", "#8a6f30",
  "#ffcccc", "#ff9999", "#ff6666", "#ff3333", "#cc0000", "#990000", "#660000", "#330000",
  "#ccffff", "#99ffff", "#66ffff", "#33ffff", "#00cccc", "#009999", "#006666", "#003333",
];

const toolShortcuts: Record<string, ActiveTool> = {
  b: "brush",
  v: "select",
  j: "eyedropper",
  e: "eraser",
  g: "bucket",
  l: "line",
  r: "rectangle",
  c: "curve",
};

// tools whose click draws/paints something, where holding Alt temporarily switches to the
// eyedropper (released back to the original tool on keyup), mirroring the brush's existing
// Alt-to-sample shortcut.
const altEyedropperTools = new Set<ActiveTool>(["brush", "line", "curve", "rectangle", "bucket"]);

const toolHints: Record<ActiveTool, string> = {
  brush: "Pincel ativo · clique e arraste para desenhar",
  eraser: "Borracha ativa · clique e arraste para apagar",
  eyedropper: "Conta-gotas ativo · clique em um pixel para capturar a cor",
  select: "Seleção ativa · arraste para selecionar, Delete para limpar",
  bucket: "Balde ativo · clique para preencher a área",
  line: "Linha ativa · clique e arraste, solte para desenhar",
  rectangle: "Retângulo ativo · arraste para desenhar, Shift inverte o preenchimento",
  curve: "Curva ativa · arraste a linha base, mova o cursor para curvar e clique para confirmar (Esc cancela)",
};

const MAX_TOOL_SIZE = 4096;
const MAX_HISTORY = 50;
// antialiasing quality: how many sub-pixel samples per axis a boundary pixel is split into
// (so 100% intensity = 8x8 = 64 samples, giving a finer coverage gradient at the edge).
const SMOOTHING_MIN_SAMPLES = 2;
const SMOOTHING_MAX_SAMPLES = 8;
const smoothingSampleGrid = (intensity: number) =>
  Math.round(SMOOTHING_MIN_SAMPLES + (intensity / 100) * (SMOOTHING_MAX_SAMPLES - SMOOTHING_MIN_SAMPLES));
// a pixel's center-to-corner distance: a convex distance field can change by at most the
// distance moved, so if the field's value at the pixel's center is farther than this from
// zero, the whole pixel is on the same side of the boundary and sampling it is pointless.
const PIXEL_HALF_DIAGONAL = Math.SQRT2 / 2;

// supersamples a sampleGrid x sampleGrid set of sub-pixel points inside the pixel centered
// at (centerX, centerY) and returns the fraction that fall inside the shape (distanceAt <= 0).
// This is true multisample antialiasing (coverage = how much of the pixel's area the shape
// actually occupies), not an opacity fade spread across several pixels.
const supersampledCoverage = (
  centerX: number,
  centerY: number,
  sampleGrid: number,
  distanceAt: (px: number, py: number) => number,
): number => {
  let inside = 0;
  const step = 1 / sampleGrid;
  for (let sy = 0; sy < sampleGrid; sy += 1) {
    const py = centerY - 0.5 + (sy + 0.5) * step;
    for (let sx = 0; sx < sampleGrid; sx += 1) {
      const px = centerX - 0.5 + (sx + 0.5) * step;
      if (distanceAt(px, py) <= 0) inside += 1;
    }
  }
  return inside / (sampleGrid * sampleGrid);
};

const hexToRgb = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

const getLinePoints = (x0: number, y0: number, x1: number, y1: number): Point[] => {
  const points: Point[] = [];
  let currentX = x0;
  let currentY = y0;
  const deltaX = Math.abs(x1 - x0);
  const deltaY = -Math.abs(y1 - y0);
  const stepX = x0 < x1 ? 1 : -1;
  const stepY = y0 < y1 ? 1 : -1;
  let error = deltaX + deltaY;

  for (;;) {
    points.push({ x: currentX, y: currentY });
    if (currentX === x1 && currentY === y1) break;
    const doubledError = error * 2;
    if (doubledError >= deltaY) {
      error += deltaY;
      currentX += stepX;
    }
    if (doubledError <= deltaX) {
      error += deltaX;
      currentY += stepY;
    }
  }

  return points;
};

// signed distance from a shape tip of half-size `halfSize` centered at the origin;
// negative/zero means inside. "round" gives a circle, "square" a Chebyshev (axis-aligned) box.
const shapeDistance = (dx: number, dy: number, halfSize: number, shape: "round" | "square") =>
  shape === "round" ? Math.sqrt(dx * dx + dy * dy) - halfSize : Math.max(Math.abs(dx), Math.abs(dy)) - halfSize;

// closest point on segment a-b to point p (clamped to the segment, not the infinite line)
const projectOntoSegment = (px: number, py: number, ax: number, ay: number, bx: number, by: number): Point => {
  const segDX = bx - ax;
  const segDY = by - ay;
  const lenSq = segDX * segDX + segDY * segDY;
  const t = lenSq > 0 ? Math.max(0, Math.min(1, ((px - ax) * segDX + (py - ay) * segDY) / lenSq)) : 0;
  return { x: ax + t * segDX, y: ay + t * segDY };
};

// exact signed distance from (px,py) to a shape tip of half-size `halfSize` swept along
// segment a-b. For "round" this is the usual capsule formula (distance to the segment's
// closest point, via Euclidean projection, minus the radius) — correct, since minimizing
// Euclidean distance is exactly what that projection does. For "square" the Euclidean-
// nearest point is the WRONG point to use: the Chebyshev (square) distance from (px,py) to
// the sweep is minimized at a different t in general, and using the Euclidean-optimal t
// instead under-covers the true swept square, producing a jagged/stair-stepped boundary on
// diagonal strokes no amount of antialiasing can smooth out (the edge itself is wrong, not
// just unsampled). The function t -> max(|u(t)|, |v(t)|) is convex and piecewise linear, so
// its true minimum over t in [0,1] is found exactly by checking the handful of t's where it
// can kink: the segment's endpoints, where u or v crosses zero, and where |u| meets |v|.
const segmentDistance = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  halfSize: number,
  shape: "round" | "square",
): number => {
  if (shape === "round") {
    const near = projectOntoSegment(px, py, ax, ay, bx, by);
    return shapeDistance(px - near.x, py - near.y, halfSize, "round");
  }
  const dx = bx - ax;
  const dy = by - ay;
  const u0 = px - ax;
  const v0 = py - ay;
  const candidates = [0, 1];
  if (dx !== 0) candidates.push(u0 / dx);
  if (dy !== 0) candidates.push(v0 / dy);
  if (dx !== dy) candidates.push((u0 - v0) / (dx - dy));
  if (dx !== -dy) candidates.push((u0 + v0) / (dx + dy));
  let best = Infinity;
  for (const tRaw of candidates) {
    const t = Math.max(0, Math.min(1, tRaw));
    const value = Math.max(Math.abs(u0 - t * dx), Math.abs(v0 - t * dy));
    if (value < best) best = value;
  }
  return best - halfSize;
};

// antialiased line as a capsule (round-capped) swept along the segment: marches the
// dominant axis like a Bresenham line but, instead of a fixed 1-2px split, supersamples the
// exact distance to the segment for every candidate row/column near it, so thickness and
// the antialiasing combine correctly and the ends come out rounded. Marching keeps the
// cost proportional to the segment's length, not the area of its bounding box (which for a
// long diagonal line would be almost the whole canvas).
const getSmoothedLinePoints = (
  ax: number,
  ay: number,
  bx: number,
  by: number,
  halfThickness: number,
  sampleGrid: number,
  maxX: number,
  maxY: number,
): WeightedPoint[] => {
  const steep = Math.abs(by - ay) > Math.abs(bx - ax);
  let startX = steep ? ay : ax;
  let startY = steep ? ax : ay;
  let endX = steep ? by : bx;
  let endY = steep ? bx : by;
  if (startX > endX) {
    [startX, endX] = [endX, startX];
    [startY, endY] = [endY, startY];
  }
  const dx = endX - startX;
  const gradient = dx === 0 ? 0 : (endY - startY) / dx;
  const marginPerp = Math.ceil(halfThickness) + 1;
  const distanceAt = (px: number, py: number) => {
    const near = projectOntoSegment(px, py, ax, ay, bx, by);
    return shapeDistance(px - near.x, py - near.y, halfThickness, "round");
  };
  const points: WeightedPoint[] = [];

  let y = startY;
  for (let x = startX; x <= endX; x += 1) {
    const rowStart = Math.floor(y - marginPerp);
    const rowEnd = Math.ceil(y + marginPerp);
    for (let row = rowStart; row <= rowEnd; row += 1) {
      const pixelX = steep ? row : x;
      const pixelY = steep ? x : row;
      if (pixelX < 0 || pixelX > maxX || pixelY < 0 || pixelY > maxY) continue;
      const centerDistance = distanceAt(pixelX, pixelY);
      let coverage: number;
      if (centerDistance <= -PIXEL_HALF_DIAGONAL) {
        coverage = 1;
      } else if (centerDistance >= PIXEL_HALF_DIAGONAL) {
        continue;
      } else {
        coverage = supersampledCoverage(pixelX, pixelY, sampleGrid, distanceAt);
        if (coverage <= 0) continue;
      }
      points.push({ x: pixelX, y: pixelY, coverage });
    }
    y += gradient;
  }
  return points;
};

const getRectPoints = (x0: number, y0: number, x1: number, y1: number, filled: boolean): Point[] => {
  const left = Math.min(x0, x1);
  const right = Math.max(x0, x1);
  const top = Math.min(y0, y1);
  const bottom = Math.max(y0, y1);
  const points: Point[] = [];

  if (filled) {
    for (let y = top; y <= bottom; y += 1) {
      for (let x = left; x <= right; x += 1) points.push({ x, y });
    }
    return points;
  }

  for (let x = left; x <= right; x += 1) points.push({ x, y: top });
  if (bottom > top) {
    for (let y = top + 1; y <= bottom; y += 1) points.push({ x: right, y });
    for (let x = right - 1; x >= left; x -= 1) points.push({ x, y: bottom });
    for (let y = bottom - 1; y > top; y -= 1) points.push({ x: left, y });
  }
  return points;
};

// points must be a spatially contiguous path (each step moves at most 1px on each axis):
// the stride below skips samples and relies on neighboring stamped blocks to overlap.
const thickenPoints = (points: Point[], thickness: number, maxX: number, maxY: number): Point[] => {
  if (thickness <= 1) return points;
  const before = Math.floor((thickness - 1) / 2);
  const after = thickness - 1 - before;
  const stride = Math.max(1, Math.floor(thickness / 2));
  const thickened: Point[] = [];
  const stamp = (x: number, y: number) => {
    for (let dy = -before; dy <= after; dy += 1) {
      const ny = y + dy;
      if (ny < 0 || ny > maxY) continue;
      for (let dx = -before; dx <= after; dx += 1) {
        const nx = x + dx;
        if (nx < 0 || nx > maxX) continue;
        thickened.push({ x: nx, y: ny });
      }
    }
  };
  const lastIndex = points.length - 1;
  for (let i = 0; i <= lastIndex; i += stride) stamp(points[i].x, points[i].y);
  if (lastIndex % stride !== 0) stamp(points[lastIndex].x, points[lastIndex].y);
  return thickened;
};

// samples of the quadratic Bezier through start/control/end, dense enough that consecutive
// samples land at most ~1px apart: the hard-mode path below needs that to stay spatially
// contiguous for thickenPoints, and the smoothed mode treats each pair as a tiny straight
// capsule, so a denser sampling traces the curve more faithfully.
const tessellateQuadraticBezier = (start: Point, control: Point, end: Point): Point[] => {
  const controlPolygonLength =
    Math.hypot(control.x - start.x, control.y - start.y) + Math.hypot(end.x - control.x, end.y - control.y);
  const steps = Math.max(8, Math.min(4096, Math.ceil(controlPolygonLength * 2)));
  const points: Point[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const oneMinusT = 1 - t;
    const x = oneMinusT * oneMinusT * start.x + 2 * oneMinusT * t * control.x + t * t * end.x;
    const y = oneMinusT * oneMinusT * start.y + 2 * oneMinusT * t * control.y + t * t * end.y;
    points.push({ x: Math.round(x), y: Math.round(y) });
  }
  return points;
};

// strokes a quadratic Bezier by tessellating it into a polyline and reusing the straight-line
// renderers on each tiny sub-segment: hard mode concatenates Bresenham points between every
// consecutive sample pair into one contiguous path and thickens it like a straight line; smooth
// mode stamps a smoothed capsule per sub-segment and merges them (max coverage wins), the same
// way overlapping brush strokes are merged, so the bends don't double-darken.
const computeCurvePoints = (
  start: Point,
  control: Point,
  end: Point,
  thickness: number,
  smoothing: boolean,
  smoothingIntensity: number,
  maxX: number,
  maxY: number,
): WeightedPoint[] => {
  const samples = tessellateQuadraticBezier(start, control, end);
  if (smoothing) {
    const halfThickness = Math.max(0.5, thickness / 2);
    const sampleGrid = smoothingSampleGrid(smoothingIntensity);
    let all: WeightedPoint[] = [];
    for (let i = 0; i < samples.length - 1; i += 1) {
      const a = samples[i];
      const b = samples[i + 1];
      if (a.x === b.x && a.y === b.y) continue;
      all = all.concat(getSmoothedLinePoints(a.x, a.y, b.x, b.y, halfThickness, sampleGrid, maxX, maxY));
    }
    return all;
  }
  let path: Point[] = [];
  for (let i = 0; i < samples.length - 1; i += 1) {
    const a = samples[i];
    const b = samples[i + 1];
    const segment = getLinePoints(a.x, a.y, b.x, b.y);
    path = path.concat(i === 0 ? segment : segment.slice(1));
  }
  if (path.length === 0) path = [start];
  const thickened = thickenPoints(path, thickness, maxX, maxY);
  return thickened.map((point) => ({ ...point, coverage: 1 }));
};

function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasAreaRef = useRef<HTMLDivElement>(null);
  const layerCanvasRefs = useRef(new Map<string, HTMLCanvasElement>());
  const initialLayerColors = useRef(new Map<string, string>());
  const pendingLayerImages = useRef(new Map<string, HTMLImageElement>());
  const history = useRef<HistoryAction[]>([]);
  const redoHistory = useRef<HistoryAction[]>([]);
  const strokePixels = useRef(new Map<string, PixelChange>());
  const strokeLayerId = useRef("");
  const lastPaintPoint = useRef<Point | null>(null);
  const shapeStart = useRef<Point | null>(null);
  const shapeSnapshot = useRef<ImageData | null>(null);
  const curveStart = useRef<Point | null>(null);
  const curveEnd = useRef<Point | null>(null);
  const curveSnapshot = useRef<ImageData | null>(null);
  const curveStage = useRef<CurveStage>("idle");
  const selectionStart = useRef<Point | null>(null);
  const layerControlStart = useRef<Layer[] | null>(null);
  const layerNameStart = useRef<Layer[] | null>(null);
  const [settings, setSettings] = useState<CanvasSettings>({
    name: "Minha imagem",
    width: 1920,
    height: 1080,
    background: "#ffffff",
    showGrid: false,
  });
  const [category, setCategory] = useState<CanvasCategory>("standard");
  const [created, setCreated] = useState(false);
  const [creationOpen, setCreationOpen] = useState(true);
  const [canvasRevision, setCanvasRevision] = useState(0);
  const [statusMessage, setStatusMessage] = useState("");
  const [selectedTool, setSelectedTool] = useState<ActiveTool>("brush");
  const [altEyedropper, setAltEyedropper] = useState(false);
  const activeTool = altEyedropper ? "eyedropper" : selectedTool;
  const [color, setColor] = useState("#15171c");
  const [hexInput, setHexInput] = useState("#15171C");
  const [colorPickerMode, setColorPickerMode] = useState<ColorPickerMode>("triangle");
  const [hue, setHue] = useState(0);
  const [brushSize, setBrushSize] = useState(1);
  const [brushShape, setBrushShape] = useState<"round" | "square">("square");
  const [brushOpacity, setBrushOpacity] = useState(100);
  const [brushSmoothing, setBrushSmoothing] = useState(false);
  const [brushSmoothingIntensity, setBrushSmoothingIntensity] = useState(50);
  const [eraserMode, setEraserMode] = useState<"transparent" | "background">("transparent");
  const [eraserColor, setEraserColor] = useState("#ffffff");
  const [bucketTolerance, setBucketTolerance] = useState(0);
  const [bucketMode, setBucketMode] = useState<"contiguous" | "global">("contiguous");
  const [shapeThickness, setShapeThickness] = useState(1);
  const [rectangleFilled, setRectangleFilled] = useState(false);
  const [lineSmoothing, setLineSmoothing] = useState(false);
  const [lineSmoothingIntensity, setLineSmoothingIntensity] = useState(50);
  const [curveSmoothing, setCurveSmoothing] = useState(false);
  const [curveSmoothingIntensity, setCurveSmoothingIntensity] = useState(50);
  const [eyedropperSource, setEyedropperSource] = useState<"composite" | "layer">("composite");
  const [layers, setLayers] = useState<Layer[]>([]);
  const layersRef = useRef<Layer[]>([]);
  const [activeLayerId, setActiveLayerId] = useState("");
  const [historyVersion, setHistoryVersion] = useState(0);
  const [selection, setSelection] = useState<Rect | null>(null);
  const [dragSelection, setDragSelection] = useState<Rect | null>(null);
  const [zoom, setZoom] = useState(8);
  const canvasHeight = settings.height * zoom;
  const [drawing, setDrawing] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [toolCursor, setToolCursor] = useState({ visible: false, x: 0, y: 0 });
  const toolCursorPosRef = useRef({ x: 0, y: 0 });
  const [toolOptionsPinned, setToolOptionsPinned] = useState(false);
  const toolOptionsPinnedRef = useRef(false);
  const [pinnedOptionsPos, setPinnedOptionsPos] = useState({ x: 0, y: 0 });
  const presets = category === "pixel-art" ? pixelArtPresets : standardPresets;
  useEffect(() => setHexInput(color.toUpperCase()), [color]);
  const maxZoomForArea = (currentZoom: number) => {
    const canvasArea = canvasAreaRef.current;
    const canvas = canvasRef.current;
    if (!canvasArea || !canvas) return currentZoom;

    const currentPixelSize = canvas.getBoundingClientRect().height / settings.height;
    return currentZoom * (canvasArea.clientHeight / (currentPixelSize * 10));
  };
  const fitCanvasZoom = () => {
    const area = canvasAreaRef.current;
    if (!area) return 1;
    return Math.max(
      0.1,
      Math.min((area.clientWidth - 56) / settings.width, (area.clientHeight - 80) / settings.height),
    );
  };
  const adjustZoom = (amount: number) => {
    setZoom((current) => {
      const nextZoom = Math.max(0.1, current + amount);
      return amount > 0 ? Math.min(nextZoom, maxZoomForArea(current)) : nextZoom;
    });
  };
  const centerCanvas = () => {
    setZoom(fitCanvasZoom());
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const area = canvasAreaRef.current;
        if (!area) return;
        area.scrollLeft = (area.scrollWidth - area.clientWidth) / 2;
        area.scrollTop = (area.scrollHeight - area.clientHeight) / 2;
      });
    });
  };
  useEffect(() => {
    if (!created) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = settings.width;
    canvas.height = settings.height;
    setZoom(fitCanvasZoom());
  }, [created, canvasRevision]);

  useEffect(() => {
    const canvasArea = canvasAreaRef.current;
    if (!canvasArea || !created) return;

    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;

      event.preventDefault();
      const canvas = canvasRef.current;
      const rectBefore = canvas?.getBoundingClientRect();
      const pointerClientX = event.clientX;
      const pointerClientY = event.clientY;
      // where the cursor sits as a 0..1 fraction across the canvas, measured before the
      // zoom changes, so we can keep that same spot under the cursor after it does.
      const fractionX = rectBefore && rectBefore.width > 0 ? (pointerClientX - rectBefore.left) / rectBefore.width : null;
      const fractionY = rectBefore && rectBefore.height > 0 ? (pointerClientY - rectBefore.top) / rectBefore.height : null;

      const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
      setZoom((current) => {
        const nextZoom = Math.max(0.1, current * factor);
        const clamped = event.deltaY < 0 ? Math.min(nextZoom, maxZoomForArea(current)) : nextZoom;
        if (fractionX !== null && fractionY !== null) {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const area = canvasAreaRef.current;
              const rectAfter = canvasRef.current?.getBoundingClientRect();
              if (!area || !rectAfter) return;
              const targetScreenX = rectAfter.left + fractionX * rectAfter.width;
              const targetScreenY = rectAfter.top + fractionY * rectAfter.height;
              area.scrollLeft += targetScreenX - pointerClientX;
              area.scrollTop += targetScreenY - pointerClientY;
            });
          });
        }
        return clamped;
      });
    };

    canvasArea.addEventListener("wheel", handleWheel, { passive: false });
    return () => canvasArea.removeEventListener("wheel", handleWheel);
  }, [created, settings.height]);

  const changeSetting = <Key extends keyof CanvasSettings>(
    key: Key,
    value: CanvasSettings[Key],
  ) => setSettings((current) => ({ ...current, [key]: value }));

  const changeDimension = (key: "width" | "height", rawValue: string) => {
    const parsed = Number(rawValue);
    if (Number.isNaN(parsed)) return;
    changeSetting(key, Math.min(4096, Math.max(1, Math.round(parsed))));
  };

  const setLayerStack = (nextLayers: Layer[]) => {
    layersRef.current = nextLayers;
    setLayers(nextLayers);
  };

  const recordHistory = (action: HistoryAction) => {
    history.current.push(action);
    if (history.current.length > MAX_HISTORY) history.current.shift();
    redoHistory.current = [];
    setHistoryVersion((version) => version + 1);
  };

  const recordLayerChange = (before: Layer[], after: Layer[], activeBefore = activeLayerId, activeAfter = activeLayerId) => {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    recordHistory({ type: "layers", before, after, activeBefore, activeAfter });
  };

  const eventToPixel = (event: React.PointerEvent<HTMLCanvasElement>): Point => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = Math.min(settings.width - 1, Math.max(0, Math.floor(((event.clientX - bounds.left) / bounds.width) * settings.width)));
    const y = Math.min(settings.height - 1, Math.max(0, Math.floor(((event.clientY - bounds.top) / bounds.height) * settings.height)));
    return { x, y };
  };

  // paints the brush tip swept from (ax,ay) to (bx,by) as a single shape (a dot when both
  // ends match) instead of stamping discrete dabs along the path: this is what keeps a fast
  // stroke gap-free and avoids the overlap/double-blend bumps repeated dab stamps cause.
  const paintStroke = (
    context: CanvasRenderingContext2D,
    ax: number,
    ay: number,
    bx: number,
    by: number,
    size: number,
    fillRgba: PixelColor | null,
    shape: "round" | "square",
    strength: number,
    smoothing: boolean,
    smoothingIntensity: number,
  ) => {
    const halfSize = size / 2;
    const sampleGrid = smoothing ? smoothingSampleGrid(smoothingIntensity) : 1;
    const margin = Math.ceil(halfSize) + (smoothing ? 1 : 0);
    const x0 = Math.max(0, Math.min(ax, bx) - margin);
    const y0 = Math.max(0, Math.min(ay, by) - margin);
    const x1 = Math.min(settings.width - 1, Math.max(ax, bx) + margin);
    const y1 = Math.min(settings.height - 1, Math.max(ay, by) + margin);
    const blockWidth = x1 - x0 + 1;
    const blockHeight = y1 - y0 + 1;
    if (blockWidth <= 0 || blockHeight <= 0) return;

    const distanceAt = (px: number, py: number) => segmentDistance(px, py, ax, ay, bx, by, halfSize, shape);

    const block = context.getImageData(x0, y0, blockWidth, blockHeight);
    for (let row = 0; row < blockHeight; row += 1) {
      for (let col = 0; col < blockWidth; col += 1) {
        const globalX = x0 + col;
        const globalY = y0 + row;
        const centerDistance = distanceAt(globalX, globalY);

        let coverage = 1;
        if (smoothing) {
          if (centerDistance <= -PIXEL_HALF_DIAGONAL) {
            coverage = 1;
          } else if (centerDistance >= PIXEL_HALF_DIAGONAL) {
            continue;
          } else {
            coverage = supersampledCoverage(globalX, globalY, sampleGrid, distanceAt);
            if (coverage <= 0) continue;
          }
        } else if (centerDistance > 0) {
          continue;
        }

        const effectiveStrength = strength * coverage;
        const key = `${globalX},${globalY}`;
        const index = (row * blockWidth + col) * 4;
        if (!strokePixels.current.has(key)) {
          strokePixels.current.set(key, {
            x: globalX,
            y: globalY,
            before: [block.data[index], block.data[index + 1], block.data[index + 2], block.data[index + 3]],
          });
        }
        if (fillRgba) {
          block.data[index] = Math.round(block.data[index] + (fillRgba[0] - block.data[index]) * effectiveStrength);
          block.data[index + 1] = Math.round(block.data[index + 1] + (fillRgba[1] - block.data[index + 1]) * effectiveStrength);
          block.data[index + 2] = Math.round(block.data[index + 2] + (fillRgba[2] - block.data[index + 2]) * effectiveStrength);
          block.data[index + 3] = Math.round(block.data[index + 3] + (fillRgba[3] - block.data[index + 3]) * effectiveStrength);
        } else {
          block.data[index + 3] = Math.round(block.data[index + 3] * (1 - effectiveStrength));
        }
      }
    }
    context.putImageData(block, x0, y0);
  };

  const paintAtEvent = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!created) return;
    const layerId = strokeLayerId.current || activeLayerId;
    const canvas = layerCanvasRefs.current.get(layerId);
    const context = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !context) return;

    const { x, y } = eventToPixel(event);
    const strength = brushOpacity / 100;
    const transparentErase = activeTool === "eraser" && eraserMode === "transparent";
    const fillRgba: PixelColor | null = transparentErase
      ? null
      : [...hexToRgb(activeTool === "eraser" ? eraserColor : color), 255];

    const last = lastPaintPoint.current ?? { x, y };
    paintStroke(context, last.x, last.y, x, y, brushSize, fillRgba, brushShape, strength, brushSmoothing, brushSmoothingIntensity);
    lastPaintPoint.current = { x, y };
  };

  const finishStroke = () => {
    if (strokePixels.current.size > 0) {
      const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
      const context = canvas?.getContext("2d");
      if (context) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        strokePixels.current.forEach((pixel) => {
          minX = Math.min(minX, pixel.x);
          minY = Math.min(minY, pixel.y);
          maxX = Math.max(maxX, pixel.x);
          maxY = Math.max(maxY, pixel.y);
        });
        const regionWidth = maxX - minX + 1;
        const regionHeight = maxY - minY + 1;
        const region = context.getImageData(minX, minY, regionWidth, regionHeight);
        strokePixels.current.forEach((pixel) => {
          const index = ((pixel.y - minY) * regionWidth + (pixel.x - minX)) * 4;
          pixel.after = [region.data[index], region.data[index + 1], region.data[index + 2], region.data[index + 3]];
        });
      }
      recordHistory({
        type: "stroke",
        layerId: strokeLayerId.current,
        pixels: Array.from(strokePixels.current.values()),
      });
    }
    strokePixels.current.clear();
    strokeLayerId.current = "";
    lastPaintPoint.current = null;
    setDrawing(false);
  };

  const runFloodFill = (startX: number, startY: number) => {
    const canvas = layerCanvasRefs.current.get(activeLayerId);
    const context = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !context) return;

    const width = settings.width;
    const height = settings.height;
    const image = context.getImageData(0, 0, width, height);
    const data = image.data;
    const startIndex = (startY * width + startX) * 4;
    const targetColor: PixelColor = [data[startIndex], data[startIndex + 1], data[startIndex + 2], data[startIndex + 3]];
    const [fillR, fillG, fillB] = hexToRgb(color);
    const fillColor: PixelColor = [fillR, fillG, fillB, 255];
    if (bucketTolerance === 0 && targetColor.every((value, index) => value === fillColor[index])) return;

    const threshold = Math.round((bucketTolerance / 100) * 255);
    const matches = (index: number) =>
      Math.abs(data[index] - targetColor[0]) <= threshold &&
      Math.abs(data[index + 1] - targetColor[1]) <= threshold &&
      Math.abs(data[index + 2] - targetColor[2]) <= threshold &&
      Math.abs(data[index + 3] - targetColor[3]) <= threshold;

    const pixels: PixelChange[] = [];
    const paintMatch = (pos: number) => {
      const index = pos * 4;
      pixels.push({
        x: pos % width,
        y: Math.floor(pos / width),
        before: [data[index], data[index + 1], data[index + 2], data[index + 3]],
        after: fillColor,
      });
      data[index] = fillColor[0];
      data[index + 1] = fillColor[1];
      data[index + 2] = fillColor[2];
      data[index + 3] = fillColor[3];
    };

    if (bucketMode === "global") {
      for (let pos = 0; pos < width * height; pos += 1) {
        if (matches(pos * 4)) paintMatch(pos);
      }
    } else {
      const visited = new Uint8Array(width * height);
      const stack: number[] = [startY * width + startX];
      visited[startY * width + startX] = 1;

      while (stack.length > 0) {
        const pos = stack.pop();
        if (pos === undefined) break;
        const pixelX = pos % width;
        const pixelY = Math.floor(pos / width);
        paintMatch(pos);

        if (pixelX > 0 && !visited[pos - 1] && matches((pos - 1) * 4)) { visited[pos - 1] = 1; stack.push(pos - 1); }
        if (pixelX < width - 1 && !visited[pos + 1] && matches((pos + 1) * 4)) { visited[pos + 1] = 1; stack.push(pos + 1); }
        if (pixelY > 0 && !visited[pos - width] && matches((pos - width) * 4)) { visited[pos - width] = 1; stack.push(pos - width); }
        if (pixelY < height - 1 && !visited[pos + width] && matches((pos + width) * 4)) { visited[pos + width] = 1; stack.push(pos + width); }
      }
    }

    if (pixels.length === 0) return;
    context.putImageData(image, 0, 0);
    recordHistory({ type: "stroke", layerId: activeLayerId, pixels });
  };

  const computeShapePoints = (start: Point, end: Point, shiftKey: boolean): WeightedPoint[] => {
    const maxX = settings.width - 1;
    const maxY = settings.height - 1;
    if (activeTool === "line") {
      if (lineSmoothing) {
        const halfThickness = Math.max(0.5, shapeThickness / 2);
        return getSmoothedLinePoints(start.x, start.y, end.x, end.y, halfThickness, smoothingSampleGrid(lineSmoothingIntensity), maxX, maxY);
      }
      const thickened = thickenPoints(getLinePoints(start.x, start.y, end.x, end.y), shapeThickness, maxX, maxY);
      return thickened.map((point) => ({ ...point, coverage: 1 }));
    }
    const filled = rectangleFilled !== shiftKey;
    const raw = getRectPoints(start.x, start.y, end.x, end.y, filled);
    const points = filled ? raw : thickenPoints(raw, shapeThickness, maxX, maxY);
    return points.map((point) => ({ ...point, coverage: 1 }));
  };

  // merges duplicate coordinates (possible from thickening or AA splats) keeping the strongest coverage
  const mergeWeightedPoints = (points: WeightedPoint[], maxX: number, maxY: number) => {
    const coverageMap = new Map<string, WeightedPoint>();
    points.forEach((point) => {
      if (point.x < 0 || point.x > maxX || point.y < 0 || point.y > maxY) return;
      const key = `${point.x},${point.y}`;
      const existing = coverageMap.get(key);
      if (!existing || point.coverage > existing.coverage) coverageMap.set(key, point);
    });
    return Array.from(coverageMap.values());
  };

  const updateShapePreview = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const start = shapeStart.current;
    const snapshot = shapeSnapshot.current;
    const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
    const context = canvas?.getContext("2d", { willReadFrequently: true });
    if (!start || !snapshot || !canvas || !context) return;

    const { x, y } = eventToPixel(event);
    const points = mergeWeightedPoints(
      computeShapePoints(start, { x, y }, event.shiftKey),
      snapshot.width - 1,
      snapshot.height - 1,
    );
    const clone = new ImageData(new Uint8ClampedArray(snapshot.data), snapshot.width, snapshot.height);
    const [red, green, blue] = hexToRgb(color);
    points.forEach(({ x: pointX, y: pointY, coverage }) => {
      const index = (pointY * clone.width + pointX) * 4;
      clone.data[index] = Math.round(clone.data[index] + (red - clone.data[index]) * coverage);
      clone.data[index + 1] = Math.round(clone.data[index + 1] + (green - clone.data[index + 1]) * coverage);
      clone.data[index + 2] = Math.round(clone.data[index + 2] + (blue - clone.data[index + 2]) * coverage);
      clone.data[index + 3] = Math.round(clone.data[index + 3] + (255 - clone.data[index + 3]) * coverage);
    });
    context.putImageData(clone, 0, 0);
  };

  const commitShape = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const start = shapeStart.current;
    const snapshot = shapeSnapshot.current;
    const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
    const context = canvas?.getContext("2d", { willReadFrequently: true });

    if (start && snapshot && context) {
      const { x, y } = eventToPixel(event);
      const points = mergeWeightedPoints(
        computeShapePoints(start, { x, y }, event.shiftKey),
        snapshot.width - 1,
        snapshot.height - 1,
      );
      const [red, green, blue] = hexToRgb(color);
      const clone = new ImageData(new Uint8ClampedArray(snapshot.data), snapshot.width, snapshot.height);
      const pixels: PixelChange[] = [];

      points.forEach(({ x: pointX, y: pointY, coverage }) => {
        const index = (pointY * clone.width + pointX) * 4;
        const before: PixelColor = [
          snapshot.data[index],
          snapshot.data[index + 1],
          snapshot.data[index + 2],
          snapshot.data[index + 3],
        ];
        clone.data[index] = Math.round(before[0] + (red - before[0]) * coverage);
        clone.data[index + 1] = Math.round(before[1] + (green - before[1]) * coverage);
        clone.data[index + 2] = Math.round(before[2] + (blue - before[2]) * coverage);
        clone.data[index + 3] = Math.round(before[3] + (255 - before[3]) * coverage);
        const after: PixelColor = [clone.data[index], clone.data[index + 1], clone.data[index + 2], clone.data[index + 3]];
        pixels.push({ x: pointX, y: pointY, before, after });
      });

      context.putImageData(clone, 0, 0);
      if (pixels.length > 0) recordHistory({ type: "stroke", layerId: strokeLayerId.current, pixels });
    }

    shapeStart.current = null;
    shapeSnapshot.current = null;
    strokeLayerId.current = "";
    setDrawing(false);
  };

  // draws the quadratic Bezier through (start, control, end) onto a fresh copy of the
  // pre-curve snapshot and commits that copy to the active layer, without touching history:
  // used for both drag phases' live preview, redrawn from the untouched snapshot each time so
  // moving the control point never accumulates on top of the previous preview.
  const renderCurvePreview = (start: Point, control: Point, end: Point) => {
    const snapshot = curveSnapshot.current;
    const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
    const context = canvas?.getContext("2d", { willReadFrequently: true });
    if (!snapshot || !canvas || !context) return;

    const maxX = snapshot.width - 1;
    const maxY = snapshot.height - 1;
    const points = mergeWeightedPoints(
      computeCurvePoints(start, control, end, shapeThickness, curveSmoothing, curveSmoothingIntensity, maxX, maxY),
      maxX,
      maxY,
    );
    const clone = new ImageData(new Uint8ClampedArray(snapshot.data), snapshot.width, snapshot.height);
    const [red, green, blue] = hexToRgb(color);
    points.forEach(({ x: pointX, y: pointY, coverage }) => {
      const index = (pointY * clone.width + pointX) * 4;
      clone.data[index] = Math.round(clone.data[index] + (red - clone.data[index]) * coverage);
      clone.data[index + 1] = Math.round(clone.data[index + 1] + (green - clone.data[index + 1]) * coverage);
      clone.data[index + 2] = Math.round(clone.data[index + 2] + (blue - clone.data[index + 2]) * coverage);
      clone.data[index + 3] = Math.round(clone.data[index + 3] + (255 - clone.data[index + 3]) * coverage);
    });
    context.putImageData(clone, 0, 0);
  };

  const commitCurveFinal = (start: Point, control: Point, end: Point) => {
    const snapshot = curveSnapshot.current;
    const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
    const context = canvas?.getContext("2d", { willReadFrequently: true });

    if (snapshot && canvas && context) {
      const maxX = snapshot.width - 1;
      const maxY = snapshot.height - 1;
      const points = mergeWeightedPoints(
        computeCurvePoints(start, control, end, shapeThickness, curveSmoothing, curveSmoothingIntensity, maxX, maxY),
        maxX,
        maxY,
      );
      const [red, green, blue] = hexToRgb(color);
      const clone = new ImageData(new Uint8ClampedArray(snapshot.data), snapshot.width, snapshot.height);
      const pixels: PixelChange[] = [];

      points.forEach(({ x: pointX, y: pointY, coverage }) => {
        const index = (pointY * clone.width + pointX) * 4;
        const before: PixelColor = [
          snapshot.data[index],
          snapshot.data[index + 1],
          snapshot.data[index + 2],
          snapshot.data[index + 3],
        ];
        clone.data[index] = Math.round(before[0] + (red - before[0]) * coverage);
        clone.data[index + 1] = Math.round(before[1] + (green - before[1]) * coverage);
        clone.data[index + 2] = Math.round(before[2] + (blue - before[2]) * coverage);
        clone.data[index + 3] = Math.round(before[3] + (255 - before[3]) * coverage);
        const after: PixelColor = [clone.data[index], clone.data[index + 1], clone.data[index + 2], clone.data[index + 3]];
        pixels.push({ x: pointX, y: pointY, before, after });
      });

      context.putImageData(clone, 0, 0);
      if (pixels.length > 0) recordHistory({ type: "stroke", layerId: strokeLayerId.current, pixels });
    }

    curveStart.current = null;
    curveEnd.current = null;
    curveSnapshot.current = null;
    curveStage.current = "idle";
    strokeLayerId.current = "";
    setDrawing(false);
  };

  const cancelInteraction = () => {
    if ((activeTool === "line" || activeTool === "rectangle") && shapeSnapshot.current) {
      const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
      const context = canvas?.getContext("2d");
      if (context) context.putImageData(shapeSnapshot.current, 0, 0);
    }
    if (curveStage.current !== "idle" && curveSnapshot.current) {
      const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
      const context = canvas?.getContext("2d");
      if (context) context.putImageData(curveSnapshot.current, 0, 0);
    }
    shapeStart.current = null;
    shapeSnapshot.current = null;
    curveStart.current = null;
    curveEnd.current = null;
    curveSnapshot.current = null;
    curveStage.current = "idle";
    setDragSelection(null);
    selectionStart.current = null;
    finishStroke();
  };

  const getCompositeCanvas = () => {
    const composite = document.createElement("canvas");
    composite.width = settings.width;
    composite.height = settings.height;
    const context = composite.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Não foi possível compor as camadas.");

    layersRef.current.forEach((layer) => {
      if (!layer.visible) return;
      const layerCanvas = layerCanvasRefs.current.get(layer.id);
      if (!layerCanvas) throw new Error(`A camada "${layer.name}" não está disponível.`);
      context.globalAlpha = layer.opacity / 100;
      context.drawImage(layerCanvas, 0, 0);
    });
    context.globalAlpha = 1;
    return composite;
  };

  const sampleColor = (event: React.PointerEvent<HTMLCanvasElement>) => {
    try {
      const { x, y } = eventToPixel(event);
      const context = eyedropperSource === "layer"
        ? layerCanvasRefs.current.get(activeLayerId)?.getContext("2d")
        : getCompositeCanvas().getContext("2d");
      if (!context) throw new Error("Não foi possível ler a cor do canvas.");
      const [red, green, blue, alpha] = context.getImageData(x, y, 1, 1).data;
      if (alpha === 0) return;
      const sampled = `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
      setColor(sampled);
    } catch (error) {
      console.error("Não foi possível capturar a cor.", error);
      setStatusMessage("Não foi possível capturar a cor do pixel.");
    }
  };

  const panCanvasArea = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!spaceHeld) return;

    const canvasArea = canvasAreaRef.current;
    if (!canvasArea) return;

    canvasArea.scrollLeft -= event.movementX;
    canvasArea.scrollTop -= event.movementY;
  };

  const createCanvas = () => {
    const baseLayer: Layer = { id: crypto.randomUUID(), name: "Plano de fundo", visible: true, opacity: 100 };
    layerCanvasRefs.current.clear();
    initialLayerColors.current.clear();
    pendingLayerImages.current.clear();
    initialLayerColors.current.set(baseLayer.id, settings.background);
    history.current = [];
    redoHistory.current = [];
    setLayerStack([baseLayer]);
    setActiveLayerId(baseLayer.id);
    setEraserColor(settings.background);
    setSelection(null);
    setDragSelection(null);
    setHistoryVersion((version) => version + 1);
    setCreated(true);
    setCanvasRevision((revision) => revision + 1);
    setCreationOpen(false);
    setStatusMessage("");
  };

  const startNewCanvas = () => {
    if (created && !window.confirm("Criar um novo canvas? O canvas atual será descartado quando o novo for criado.")) {
      return;
    }

    setCreationOpen(true);
    setStatusMessage("");
  };

  const saveImage = async () => {
    if (!created) return;

    try {
      const result = await window.pixelStudio.saveImage(getCompositeCanvas().toDataURL("image/png"), settings.name);
      setStatusMessage(result.saved ? "Imagem salva em PNG." : "");
    } catch (error) {
      console.error("Não foi possível salvar a imagem.", error);
      setStatusMessage("Não foi possível salvar a imagem. Tente novamente.");
    }
  };

  const importImage = async () => {
    if (!created || !window.pixelStudio) return;

    try {
      const result = await window.pixelStudio.openImage();
      if (result.canceled || !result.dataUrl) return;

      const image = document.createElement("img");
      image.src = result.dataUrl;
      await image.decode();

      const layer: Layer = { id: crypto.randomUUID(), name: result.name || "Imagem importada", visible: true, opacity: 100 };
      pendingLayerImages.current.set(layer.id, image);
      const before = layersRef.current;
      const next = [...before, layer];
      setLayerStack(next);
      recordLayerChange(before, next, activeLayerId, layer.id);
      setActiveLayerId(layer.id);
      setStatusMessage("Imagem importada como nova camada.");
    } catch (error) {
      console.error("Não foi possível importar a imagem.", error);
      setStatusMessage("Não foi possível importar a imagem selecionada.");
    }
  };

  useEffect(() => {
    if (!window.pixelStudio) return;
    return window.pixelStudio.onMenuAction((action) => {
      if (action === "new-canvas") startNewCanvas();
      if (action === "save-image") void saveImage();
      if (action === "import-image") void importImage();
    });
  }, [created, settings.name, activeLayerId]);

  const clearCanvas = () => {
    const canvas = layerCanvasRefs.current.get(activeLayerId);
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const before = canvas.toDataURL("image/png");
    context.clearRect(0, 0, settings.width, settings.height);
    recordHistory({ type: "clear", layerId: activeLayerId, before });
  };

  const clearSelection = useCallback(() => {
    if (!selection) return;
    const canvas = layerCanvasRefs.current.get(activeLayerId);
    const context = canvas?.getContext("2d", { willReadFrequently: true });
    if (!canvas || !context) return;

    const { x, y, width, height } = selection;
    const region = context.getImageData(x, y, width, height);
    const pixels: PixelChange[] = [];
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1) {
        const index = (row * width + col) * 4;
        if (region.data[index + 3] === 0) continue;
        pixels.push({
          x: x + col,
          y: y + row,
          before: [region.data[index], region.data[index + 1], region.data[index + 2], region.data[index + 3]],
          after: [0, 0, 0, 0],
        });
      }
    }
    if (pixels.length === 0) return;
    context.clearRect(x, y, width, height);
    recordHistory({ type: "stroke", layerId: activeLayerId, pixels });
  }, [activeLayerId, selection]);

  const undo = useCallback(async () => {
    const action = history.current[history.current.length - 1];
    if (!action) return;
    let restoredImage: HTMLImageElement | undefined;
    if (action.type === "clear") {
      try {
        const image = document.createElement("img");
        image.src = action.before;
        await image.decode();
        restoredImage = image;
      } catch (error) {
        console.error("Não foi possível restaurar a camada.", error);
        setStatusMessage("Não foi possível desfazer a limpeza da camada.");
        return;
      }
    }
    history.current.pop();
    if (action.type === "layers") {
      setLayerStack(action.before);
      setActiveLayerId(action.activeBefore);
    } else {
      const context = layerCanvasRefs.current.get(action.layerId)?.getContext("2d");
      if (!context) return;
      if (action.type === "clear") {
        if (restoredImage) context.drawImage(restoredImage, 0, 0);
      } else {
        action.pixels.forEach(({ x, y, before }) => {
          const pixel = context.createImageData(1, 1);
          pixel.data.set(before);
          context.putImageData(pixel, x, y);
        });
      }
    }
    redoHistory.current.push(action);
    setHistoryVersion((version) => version + 1);
  }, []);

  const redo = useCallback(() => {
    const action = redoHistory.current.pop();
    if (!action) return;
    if (action.type === "layers") {
      setLayerStack(action.after);
      setActiveLayerId(action.activeAfter);
    } else {
      const context = layerCanvasRefs.current.get(action.layerId)?.getContext("2d");
      if (!context) return;
      if (action.type === "clear") context.clearRect(0, 0, context.canvas.width, context.canvas.height);
      if (action.type === "stroke") {
        action.pixels.forEach((pixel) => {
          if (pixel.after) {
            const image = context.createImageData(1, 1);
            image.data.set(pixel.after);
            context.putImageData(image, pixel.x, pixel.y);
          }
        });
      }
    }
    history.current.push(action);
    setHistoryVersion((version) => version + 1);
  }, []);

  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Alt" && !isEditableTarget(event.target) && altEyedropperTools.has(selectedTool)) {
        event.preventDefault();
        setAltEyedropper(true);
        return;
      }
      if (isEditableTarget(event.target)) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else void undo();
      } else if (event.code === "Space") {
        event.preventDefault();
        setSpaceHeld(true);
      } else if (event.key === "Escape") {
        if (selection) setSelection(null);
        if (curveStage.current !== "idle") {
          if (curveSnapshot.current) {
            const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
            const context = canvas?.getContext("2d");
            if (context) context.putImageData(curveSnapshot.current, 0, 0);
          }
          curveStart.current = null;
          curveEnd.current = null;
          curveSnapshot.current = null;
          curveStage.current = "idle";
          strokeLayerId.current = "";
          setDrawing(false);
        }
      } else if (event.key === "Tab") {
        event.preventDefault();
        if (!toolOptionsPinnedRef.current) {
          toolOptionsPinnedRef.current = true;
          setPinnedOptionsPos(toolCursorPosRef.current);
          setToolOptionsPinned(true);
        }
      } else if ((event.key === "Delete" || event.key === "Backspace") && selectedTool === "select") {
        event.preventDefault();
        clearSelection();
      } else if (event.key === "[") {
        event.preventDefault();
        setBrushSize((size) => Math.max(1, size - 1));
      } else if (event.key === "]") {
        event.preventDefault();
        setBrushSize((size) => Math.min(MAX_TOOL_SIZE, size + 1));
      } else if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        const tool = toolShortcuts[event.key.toLowerCase()];
        if (tool) {
          event.preventDefault();
          setAltEyedropper(false);
          setSelectedTool(tool);
        }
      }
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpaceHeld(false);
      if (event.key === "Alt") setAltEyedropper(false);
      if (event.key === "Tab") {
        toolOptionsPinnedRef.current = false;
        setToolOptionsPinned(false);
      }
    };
    const handleWindowBlur = () => {
      setSpaceHeld(false);
      setAltEyedropper(false);
      toolOptionsPinnedRef.current = false;
      setToolOptionsPinned(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [clearSelection, redo, selectedTool, selection, undo]);

  useEffect(() => {
    if (selectedTool !== "select") setSelection(null);
  }, [selectedTool]);

  // leaving the curve tool mid-bend would otherwise strand the live preview baked into the
  // layer's pixels with no history entry (the bending phase has no pointer held down to
  // release and cancel it, unlike a brief line/rectangle drag), so revert it on tool switch.
  useEffect(() => {
    if (selectedTool === "curve" || curveStage.current === "idle") return;
    if (curveSnapshot.current) {
      const canvas = layerCanvasRefs.current.get(strokeLayerId.current);
      const context = canvas?.getContext("2d");
      if (context) context.putImageData(curveSnapshot.current, 0, 0);
    }
    curveStart.current = null;
    curveEnd.current = null;
    curveSnapshot.current = null;
    curveStage.current = "idle";
    strokeLayerId.current = "";
    setDrawing(false);
  }, [selectedTool]);

  const commitLayerStack = (next: Layer[], nextActiveLayerId = activeLayerId) => {
    const before = layersRef.current;
    setLayerStack(next);
    recordLayerChange(before, next, activeLayerId, nextActiveLayerId);
    if (nextActiveLayerId !== activeLayerId) setActiveLayerId(nextActiveLayerId);
  };

  const addLayer = () => {
    const layer = { id: crypto.randomUUID(), name: `Camada ${layersRef.current.length}`, visible: true, opacity: 100 };
    commitLayerStack([...layersRef.current, layer]);
    setActiveLayerId(layer.id);
  };

  const deleteLayer = (id: string) => {
    if (layersRef.current.length <= 1) return;
    const before = layersRef.current;
    const index = before.findIndex((layer) => layer.id === id);
    const next = before.filter((layer) => layer.id !== id);
    const nextActiveLayerId = activeLayerId === id ? next[Math.max(0, index - 1)].id : activeLayerId;
    commitLayerStack(next, nextActiveLayerId);
  };

  const moveLayer = (id: string, direction: -1 | 1) => {
    const before = layersRef.current;
    const index = before.findIndex((layer) => layer.id === id);
    const target = index + direction;
    if (target < 0 || target >= before.length) return;
    const next = [...before];
    [next[index], next[target]] = [next[target], next[index]];
    commitLayerStack(next);
  };

  const selectPreset = (width: number, height: number) => {
    changeSetting("width", width);
    changeSetting("height", height);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (spaceHeld) return;
    if (activeTool === "eyedropper") {
      sampleColor(event);
      return;
    }

    event.currentTarget.setPointerCapture(event.pointerId);
    const { x, y } = eventToPixel(event);

    if (activeTool === "select") {
      setSelection(null);
      selectionStart.current = { x, y };
      setDragSelection({ x, y, width: 1, height: 1 });
      setDrawing(true);
      return;
    }

    if (activeTool === "bucket") {
      runFloodFill(x, y);
      return;
    }

    if (activeTool === "line" || activeTool === "rectangle") {
      const canvas = layerCanvasRefs.current.get(activeLayerId);
      const context = canvas?.getContext("2d", { willReadFrequently: true });
      if (!canvas || !context) return;
      shapeStart.current = { x, y };
      shapeSnapshot.current = context.getImageData(0, 0, settings.width, settings.height);
      strokeLayerId.current = activeLayerId;
      setDrawing(true);
      return;
    }

    if (activeTool === "curve") {
      if (curveStage.current === "bending") {
        const start = curveStart.current;
        const end = curveEnd.current;
        if (start && end) commitCurveFinal(start, { x, y }, end);
        return;
      }
      const canvas = layerCanvasRefs.current.get(activeLayerId);
      const context = canvas?.getContext("2d", { willReadFrequently: true });
      if (!canvas || !context) return;
      curveStart.current = { x, y };
      curveEnd.current = null;
      curveSnapshot.current = context.getImageData(0, 0, settings.width, settings.height);
      curveStage.current = "dragging-end";
      strokeLayerId.current = activeLayerId;
      setDrawing(true);
      return;
    }

    strokePixels.current.clear();
    strokeLayerId.current = activeLayerId;
    setDrawing(true);
    paintAtEvent(event);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing) return;

    if (activeTool === "select") {
      const start = selectionStart.current;
      if (!start) return;
      const { x, y } = eventToPixel(event);
      setDragSelection({
        x: Math.min(start.x, x),
        y: Math.min(start.y, y),
        width: Math.abs(x - start.x) + 1,
        height: Math.abs(y - start.y) + 1,
      });
      return;
    }

    if (activeTool === "line" || activeTool === "rectangle") {
      updateShapePreview(event);
      return;
    }

    if (activeTool === "curve") {
      const start = curveStart.current;
      if (!start) return;
      const { x, y } = eventToPixel(event);
      if (curveStage.current === "dragging-end") {
        renderCurvePreview(start, { x: (start.x + x) / 2, y: (start.y + y) / 2 }, { x, y });
      } else if (curveStage.current === "bending") {
        const end = curveEnd.current;
        if (end) renderCurvePreview(start, { x, y }, end);
      }
      return;
    }

    paintAtEvent(event);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (activeTool === "select") {
      setSelection(dragSelection);
      setDragSelection(null);
      selectionStart.current = null;
      setDrawing(false);
      return;
    }

    if (activeTool === "line" || activeTool === "rectangle") {
      commitShape(event);
      return;
    }

    if (activeTool === "curve") {
      if (curveStage.current === "dragging-end") {
        const { x, y } = eventToPixel(event);
        curveEnd.current = { x, y };
        curveStage.current = "bending";
      }
      return;
    }

    finishStroke();
  };

  const canvasScale = zoom;
  const canvasWidth = settings.width * canvasScale;
  // "pixelated" (nearest-neighbor) keeps pixel edges crisp while zoomed in, which is what
  // pixel-art editing wants; but applied while zoomed out (canvas shown smaller than its
  // real pixel size) it forces nearest-neighbor downscaling, which samples antialiased
  // edges unevenly and makes them look speckled/noisy instead of smooth. Below 100% zoom,
  // fall back to the browser's normal (smooth) scaling.
  const canvasImageRendering: React.CSSProperties["imageRendering"] = zoom >= 1 ? "pixelated" : "auto";
  const toolHint = toolHints[activeTool];
  const canUndo = history.current.length > 0;
  const canRedo = redoHistory.current.length > 0;
  const marqueeRect = dragSelection ?? selection;
  const showBrushOptions = activeTool === "brush" || activeTool === "eraser";
  // shared between the sidebar's properties panel and the floating Tab-pinned popup, so both
  // render the exact same inputs bound to the exact same state (no separate "apply" step needed).
  const toolOptionsPanel = (
    <>
      {showBrushOptions && (
        <div className="tool-options">
          <span className="field-label">Opções do {activeTool === "eraser" ? "borracha" : "pincel"}</span>
          <label className="option-slider-row">
            <span>Tamanho</span>
            <input
              type="number"
              min="1"
              max={MAX_TOOL_SIZE}
              value={brushSize}
              aria-label="Tamanho do pincel"
              onChange={(event) => setBrushSize(Math.max(1, Math.min(MAX_TOOL_SIZE, Number(event.target.value) || 1)))}
            />
            <span>px</span>
          </label>
          <label className="option-slider-row">
            <span>Opacidade</span>
            <input
              type="range"
              min="1"
              max="100"
              value={brushOpacity}
              aria-label="Opacidade do pincel"
              onChange={(event) => setBrushOpacity(Number(event.target.value))}
            />
            <span>{brushOpacity}%</span>
          </label>
          <div className="option-toggle-group">
            <button className={brushShape === "round" ? "active" : ""} onClick={() => setBrushShape("round")}><Circle size={12} /> Redondo</button>
            <button className={brushShape === "square" ? "active" : ""} onClick={() => setBrushShape("square")}><Square size={12} /> Quadrado</button>
          </div>
          <div className="option-switch-row">
            <span>Suavização</span>
            <button
              className={`toggle ${brushSmoothing ? "on" : ""}`}
              role="switch"
              aria-checked={brushSmoothing}
              aria-label="Suavização do pincel"
              onClick={() => setBrushSmoothing((value) => !value)}
            >
              <span />
            </button>
          </div>
          {brushSmoothing && (
            <label className="option-slider-row">
              <span>Intensidade</span>
              <input
                type="range"
                min="0"
                max="100"
                value={brushSmoothingIntensity}
                aria-label="Intensidade da suavização do pincel"
                onChange={(event) => setBrushSmoothingIntensity(Number(event.target.value))}
              />
              <span>{brushSmoothingIntensity}%</span>
            </label>
          )}
          {activeTool === "eraser" && (
            <>
              <span className="field-label">Modo da borracha</span>
              <div className="option-toggle-group">
                <button className={eraserMode === "transparent" ? "active" : ""} onClick={() => setEraserMode("transparent")}><Ban size={12} /> Transparente</button>
                <button className={eraserMode === "background" ? "active" : ""} onClick={() => setEraserMode("background")}><Droplet size={12} /> Cor fixa</button>
              </div>
              {eraserMode === "background" && (
                <label className="eraser-color-row">
                  <input type="color" value={eraserColor} onChange={(event) => setEraserColor(event.target.value)} aria-label="Cor fixa da borracha" />
                  <span>Cor fixa</span>
                  <button onClick={() => setEraserColor(settings.background)}>Usar fundo</button>
                </label>
              )}
            </>
          )}
        </div>
      )}
      {activeTool === "bucket" && (
        <div className="tool-options">
          <span className="field-label">Opções do balde</span>
          <label className="option-slider-row">
            <span>Tolerância</span>
            <input
              type="range"
              min="0"
              max="100"
              value={bucketTolerance}
              aria-label="Tolerância de cor"
              onChange={(event) => setBucketTolerance(Number(event.target.value))}
            />
            <span>{bucketTolerance}%</span>
          </label>
          <div className="option-toggle-group">
            <button className={bucketMode === "contiguous" ? "active" : ""} onClick={() => setBucketMode("contiguous")}><CircleDot size={12} /> Contíguo</button>
            <button className={bucketMode === "global" ? "active" : ""} onClick={() => setBucketMode("global")}><Grid2x2 size={12} /> Global</button>
          </div>
        </div>
      )}
      {(activeTool === "line" || activeTool === "rectangle") && (
        <div className="tool-options">
          <span className="field-label">Opções da forma</span>
          <label className="option-slider-row">
            <span>Espessura</span>
            <input
              type="number"
              min="1"
              max={MAX_TOOL_SIZE}
              value={shapeThickness}
              aria-label="Espessura do traço"
              onChange={(event) => setShapeThickness(Math.max(1, Math.min(MAX_TOOL_SIZE, Number(event.target.value) || 1)))}
            />
            <span>px</span>
          </label>
          {activeTool === "rectangle" && (
            <div className="option-toggle-group">
              <button className={!rectangleFilled ? "active" : ""} onClick={() => setRectangleFilled(false)}>Contorno</button>
              <button className={rectangleFilled ? "active" : ""} onClick={() => setRectangleFilled(true)}>Preenchido</button>
            </div>
          )}
          {activeTool === "line" && (
            <>
              <div className="option-switch-row">
                <span>Suavização</span>
                <button
                  className={`toggle ${lineSmoothing ? "on" : ""}`}
                  role="switch"
                  aria-checked={lineSmoothing}
                  aria-label="Suavização da linha"
                  onClick={() => setLineSmoothing((value) => !value)}
                >
                  <span />
                </button>
              </div>
              {lineSmoothing && (
                <label className="option-slider-row">
                  <span>Intensidade</span>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    value={lineSmoothingIntensity}
                    aria-label="Intensidade da suavização da linha"
                    onChange={(event) => setLineSmoothingIntensity(Number(event.target.value))}
                  />
                  <span>{lineSmoothingIntensity}%</span>
                </label>
              )}
            </>
          )}
        </div>
      )}
      {activeTool === "curve" && (
        <div className="tool-options">
          <span className="field-label">Opções da curva</span>
          <label className="option-slider-row">
            <span>Espessura</span>
            <input
              type="number"
              min="1"
              max={MAX_TOOL_SIZE}
              value={shapeThickness}
              aria-label="Espessura da curva"
              onChange={(event) => setShapeThickness(Math.max(1, Math.min(MAX_TOOL_SIZE, Number(event.target.value) || 1)))}
            />
            <span>px</span>
          </label>
          <div className="option-switch-row">
            <span>Suavização</span>
            <button
              className={`toggle ${curveSmoothing ? "on" : ""}`}
              role="switch"
              aria-checked={curveSmoothing}
              aria-label="Suavização da curva"
              onClick={() => setCurveSmoothing((value) => !value)}
            >
              <span />
            </button>
          </div>
          {curveSmoothing && (
            <label className="option-slider-row">
              <span>Intensidade</span>
              <input
                type="range"
                min="0"
                max="100"
                value={curveSmoothingIntensity}
                aria-label="Intensidade da suavização da curva"
                onChange={(event) => setCurveSmoothingIntensity(Number(event.target.value))}
              />
              <span>{curveSmoothingIntensity}%</span>
            </label>
          )}
        </div>
      )}
      {activeTool === "eyedropper" && (
        <div className="tool-options">
          <span className="field-label">Amostrar de</span>
          <div className="option-toggle-group">
            <button className={eyedropperSource === "layer" ? "active" : ""} onClick={() => setEyedropperSource("layer")}><Layers2 size={12} /> Camada atual</button>
            <button className={eyedropperSource === "composite" ? "active" : ""} onClick={() => setEyedropperSource("composite")}><Layers size={12} /> Todas as camadas</button>
          </div>
        </div>
      )}
    </>
  );

  return (
    <main className="app-shell">
      <div className="workspace">
        <aside className="tool-rail" aria-label="Ferramentas">
          <div className="rail-group">
            <button
              className={`tool-button ${activeTool === "select" ? "selected" : ""}`}
              onClick={() => { setAltEyedropper(false); setSelectedTool("select"); }}
              title="Selecionar (V)"
              aria-label="Selecionar"
            ><BoxSelect size={19} /></button>
            <button
              className={`tool-button ${activeTool === "brush" ? "selected" : ""}`}
              onClick={() => { setAltEyedropper(false); setSelectedTool("brush"); }}
              title="Pincel (B)"
              aria-label="Pincel"
            ><Brush size={19} /></button>
            <button
              className={`tool-button ${activeTool === "eraser" ? "selected" : ""}`}
              onClick={() => { setAltEyedropper(false); setSelectedTool("eraser"); }}
              title="Borracha (E)"
              aria-label="Borracha"
            ><Eraser size={18} /></button>
            <button
              className={`tool-button ${activeTool === "bucket" ? "selected" : ""}`}
              onClick={() => { setAltEyedropper(false); setSelectedTool("bucket"); }}
              title="Balde de tinta (G)"
              aria-label="Balde de tinta"
            ><PaintBucket size={18} /></button>
            <button
              className={`tool-button ${activeTool === "line" ? "selected" : ""}`}
              onClick={() => { setAltEyedropper(false); setSelectedTool("line"); }}
              title="Linha (L)"
              aria-label="Linha"
            ><Slash size={19} /></button>
            <button
              className={`tool-button ${activeTool === "curve" ? "selected" : ""}`}
              onClick={() => { setAltEyedropper(false); setSelectedTool("curve"); }}
              title="Curva (C)"
              aria-label="Curva"
            ><Spline size={19} /></button>
            <button
              className={`tool-button ${activeTool === "rectangle" ? "selected" : ""}`}
              onClick={() => { setAltEyedropper(false); setSelectedTool("rectangle"); }}
              title="Retângulo — Shift inverte o preenchimento (R)"
              aria-label="Retângulo"
            ><RectangleHorizontal size={19} /></button>
            <button
              className={`tool-button ${activeTool === "eyedropper" ? "selected" : ""}`}
              onClick={() => { setAltEyedropper(false); setSelectedTool("eyedropper"); }}
              title="Conta-gotas (J)"
              aria-label="Conta-gotas"
            ><Pipette size={18} /></button>
          </div>
          <div className="rail-separator" />
          <button className="tool-button danger" title="Limpar camada" aria-label="Limpar camada" onClick={clearCanvas}><Trash2 size={17} /></button>
          <div className="rail-bottom">
            <label className="current-color" style={{ backgroundColor: color }} title={`Cor do pincel: ${color}`}>
              <input type="color" value={color} onChange={(event) => setColor(event.target.value)} aria-label="Escolher cor do pincel" />
            </label>
          </div>
        </aside>

        <section className="editor">
          <div className="editor-toolbar" data-history-version={historyVersion}>
            <div className="toolbar-left">
              <button className="icon-button subtle" onClick={() => void undo()} disabled={!canUndo} title="Desfazer (Ctrl+Z)" aria-label="Desfazer"><Undo2 size={15} /></button>
              <button className="icon-button subtle" onClick={redo} disabled={!canRedo} title="Refazer (Ctrl+Shift+Z)" aria-label="Refazer"><Redo2 size={15} /></button>
            </div>
            <div className="toolbar-right">
              <button className="icon-button subtle" onClick={() => adjustZoom(zoom < 1 ? -0.1 : -1)} aria-label="Diminuir zoom"><ZoomOut size={15} /></button>
              <button className="zoom-label" onClick={centerCanvas} title="Centralizar e ajustar canvas à tela">{Math.round(zoom * 100)}%</button>
              <button className="icon-button subtle" onClick={() => adjustZoom(zoom < 1 ? 0.1 : 1)} aria-label="Aumentar zoom"><ZoomIn size={15} /></button>
            </div>
          </div>

          <div
            ref={canvasAreaRef}
            className={`canvas-area ${created ? "has-canvas" : ""}${spaceHeld ? " space-pan" : ""}`}
            onPointerEnter={(event) => {
              toolCursorPosRef.current = { x: event.clientX, y: event.clientY };
              setToolCursor({ visible: true, x: event.clientX, y: event.clientY });
            }}
            onPointerMove={(event) => {
              toolCursorPosRef.current = { x: event.clientX, y: event.clientY };
              setToolCursor({ visible: true, x: event.clientX, y: event.clientY });
              panCanvasArea(event);
            }}
            onPointerLeave={() => setToolCursor((cursor) => ({ ...cursor, visible: false }))}
          >
            {created ? (
              <div className="canvas-stage">
                <div
                  className={`canvas-surface ${settings.showGrid && settings.width <= 128 && settings.height <= 128 ? "pixel-grid" : ""}`}
                  style={{
                    width: canvasWidth,
                    height: canvasHeight,
                    backgroundColor: settings.background,
                    backgroundSize: `${zoom}px ${zoom}px`,
                  }}
                >
                  {layers.map((layer) => (
                    <canvas
                      key={layer.id}
                      ref={(element) => {
                        if (!element) return;
                        const previousCanvas = layerCanvasRefs.current.get(layer.id);
                        if (previousCanvas && previousCanvas !== element) {
                          element.width = settings.width;
                          element.height = settings.height;
                          const context = element.getContext("2d", { willReadFrequently: true });
                          if (!context) throw new Error("Não foi possível restaurar a camada.");
                          context.drawImage(previousCanvas, 0, 0);
                        }
                        layerCanvasRefs.current.set(layer.id, element);
                        if (element.width !== settings.width || element.height !== settings.height || initialLayerColors.current.has(layer.id) || pendingLayerImages.current.has(layer.id)) {
                          element.width = settings.width;
                          element.height = settings.height;
                          const fill = initialLayerColors.current.get(layer.id);
                          const pendingImage = pendingLayerImages.current.get(layer.id);
                          if (fill) {
                            const context = element.getContext("2d", { willReadFrequently: true });
                            if (!context) throw new Error("Não foi possível inicializar a camada.");
                            context.fillStyle = fill;
                            context.fillRect(0, 0, settings.width, settings.height);
                            initialLayerColors.current.delete(layer.id);
                          } else if (pendingImage) {
                            const context = element.getContext("2d", { willReadFrequently: true });
                            if (!context) throw new Error("Não foi possível inicializar a camada.");
                            const scale = Math.min(settings.width / pendingImage.width, settings.height / pendingImage.height, 1);
                            const drawWidth = pendingImage.width * scale;
                            const drawHeight = pendingImage.height * scale;
                            const offsetX = (settings.width - drawWidth) / 2;
                            const offsetY = (settings.height - drawHeight) / 2;
                            context.drawImage(pendingImage, offsetX, offsetY, drawWidth, drawHeight);
                            pendingLayerImages.current.delete(layer.id);
                          }
                        }
                      }}
                      className="layer-canvas"
                      style={{ opacity: layer.visible ? layer.opacity / 100 : 0, imageRendering: canvasImageRendering }}
                      aria-hidden="true"
                    />
                  ))}
                  <canvas
                    ref={canvasRef}
                    className={`art-canvas tool-${activeTool}`}
                    aria-label={`${settings.name}, ${settings.width} por ${settings.height} pixels`}
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={cancelInteraction}
                    style={{ imageRendering: canvasImageRendering }}
                  />
                  {marqueeRect && (
                    <div
                      className="selection-marquee"
                      style={{
                        left: marqueeRect.x * canvasScale,
                        top: marqueeRect.y * canvasScale,
                        width: marqueeRect.width * canvasScale,
                        height: marqueeRect.height * canvasScale,
                      }}
                    />
                  )}
                </div>
                <div className="canvas-caption">
                  <span>{settings.name}</span>
                  <span>{settings.width} × {settings.height} px</span>
                </div>
              </div>
            ) : (
              <div className="empty-workspace">
                <Image size={22} />
                <span>Crie um canvas para começar</span>
              </div>
            )}
            {toolCursor.visible && !spaceHeld && (
              <span
                className="floating-tool-cursor"
                style={{
                  left: Math.min(toolCursor.x + 14, window.innerWidth - 32),
                  top: Math.max(0, toolCursor.y - 22),
                }}
                aria-hidden="true"
              >
                {activeTool === "brush" && <Brush size={16} />}
                {activeTool === "eraser" && <Eraser size={16} />}
                {activeTool === "eyedropper" && <Pipette size={16} />}
                {activeTool === "select" && <BoxSelect size={16} />}
                {activeTool === "bucket" && <PaintBucket size={16} />}
                {activeTool === "line" && <Slash size={16} />}
                {activeTool === "rectangle" && <RectangleHorizontal size={16} />}
                {activeTool === "curve" && <Spline size={16} />}
              </span>
            )}
            {toolOptionsPinned && (
              <div
                className="floating-tool-options"
                style={{
                  left: Math.min(pinnedOptionsPos.x + 18, window.innerWidth - 268),
                  top: Math.min(Math.max(pinnedOptionsPos.y - 20, 12), window.innerHeight - 24),
                }}
              >
                {toolOptionsPanel}
              </div>
            )}
          </div>

          <footer className="statusbar">
            <span className="status-hint">{statusMessage || (created ? toolHint : "Pronto para criar")}</span>
            <span>{created ? `${settings.width} × ${settings.height} px` : "Desenhe e edite imagens com simplicidade."}</span>
          </footer>
        </section>

        <aside className="properties-panel" aria-label="Cor e camadas">
          <section className="properties-section color-section">
            <div className="properties-heading">
              <div className="heading-title">
                <span className="heading-icon"><Palette size={14} /></span>
                <div>
                  <span className="panel-kicker">COR</span>
                  <h2>Cor do pincel</h2>
                </div>
              </div>
              <label className="current-color-panel" style={{ backgroundColor: color }} title={`Cor atual: ${color}`}>
                <input type="color" value={color} onChange={(event) => setColor(event.target.value)} aria-label="Escolher cor do pincel" />
              </label>
            </div>
            <div className="color-picker-tabs" role="tablist" aria-label="Modo de seleção de cor">
              <button className={colorPickerMode === "triangle" ? "active" : ""} role="tab" aria-selected={colorPickerMode === "triangle"} onClick={() => setColorPickerMode("triangle")}><Triangle size={13} /> Triângulo</button>
              <button className={colorPickerMode === "rgb" ? "active" : ""} role="tab" aria-selected={colorPickerMode === "rgb"} onClick={() => setColorPickerMode("rgb")}><SlidersHorizontal size={13} /> RGB</button>
              <button className={colorPickerMode === "palette" ? "active" : ""} role="tab" aria-selected={colorPickerMode === "palette"} onClick={() => setColorPickerMode("palette")}><SwatchBook size={13} /> Paleta</button>
            </div>
            {colorPickerMode === "triangle" && (
              <>
                <ColorTriangle color={color} hue={hue} onColorChange={setColor} onHueChange={setHue} />
                <div className="swatch-row">
                  {swatches.map((swatch) => (
                    <button key={swatch} className={`color-swatch ${color === swatch ? "active" : ""}`} style={{ backgroundColor: swatch }} onClick={() => setColor(swatch)} aria-label={`Selecionar cor ${swatch}`} />
                  ))}
                </div>
              </>
            )}
            {colorPickerMode === "rgb" && (
              <div className="rgb-picker">
                {[
                  { label: "R", index: 1, value: parseInt(color.slice(1, 3), 16) },
                  { label: "G", index: 2, value: parseInt(color.slice(3, 5), 16) },
                  { label: "B", index: 3, value: parseInt(color.slice(5, 7), 16) },
                ].map((channel) => (
                  <label className={`rgb-channel rgb-${channel.label.toLowerCase()}`} key={channel.label}>
                    <span>{channel.label}</span>
                    <input
                      type="range"
                      min="0"
                      max="255"
                      value={channel.value}
                      aria-label={`Canal ${channel.label}`}
                      onChange={(event) => {
                        const channels = [1, 3, 5].map((start) => parseInt(color.slice(start, start + 2), 16));
                        channels[channel.index - 1] = Number(event.target.value);
                        setColor(`#${channels.map((value) => value.toString(16).padStart(2, "0")).join("")}`);
                      }}
                    />
                    <input
                      type="number"
                      min="0"
                      max="255"
                      value={channel.value}
                      aria-label={`Valor ${channel.label}`}
                      onChange={(event) => {
                        const channels = [1, 3, 5].map((start) => parseInt(color.slice(start, start + 2), 16));
                        channels[channel.index - 1] = Math.max(0, Math.min(255, Number(event.target.value) || 0));
                        setColor(`#${channels.map((value) => value.toString(16).padStart(2, "0")).join("")}`);
                      }}
                    />
                  </label>
                ))}
                <label className="hex-color-input">
                  <span>HEX</span>
                  <input
                    value={hexInput}
                    aria-label="Código hexadecimal da cor"
                    maxLength={7}
                    onChange={(event) => {
                      const input = event.target.value;
                      setHexInput(input);
                      const value = input.startsWith("#") ? input : `#${input}`;
                      if (/^#[0-9a-fA-F]{6}$/.test(value)) setColor(value.toLowerCase());
                    }}
                    onBlur={() => {
                      if (!/^#[0-9a-fA-F]{6}$/.test(hexInput)) setHexInput(color.toUpperCase());
                    }}
                  />
                </label>
              </div>
            )}
            {colorPickerMode === "palette" && (
              <div className="color-palette" aria-label="Paleta de cores">
                {paletteColors.map((swatch) => (
                  <button
                    key={swatch}
                    className={`palette-color ${color === swatch ? "active" : ""}`}
                    style={{ backgroundColor: swatch }}
                    onClick={() => setColor(swatch)}
                    title={swatch.toUpperCase()}
                    aria-label={`Selecionar cor ${swatch}`}
                  />
                ))}
              </div>
            )}
            {toolOptionsPanel}
          </section>
          <section className="properties-section layers-section">
            <div className="properties-heading layers-heading">
              <div className="heading-title">
                <span className="heading-icon"><Layers size={14} /></span>
                <div>
                  <span className="panel-kicker">DOCUMENTO</span>
                  <h2>Camadas <span>{layers.length}</span></h2>
                </div>
              </div>
              <div className="layers-heading-actions">
                <button className="icon-button subtle" onClick={() => void importImage()} disabled={!created} title="Importar imagem como camada" aria-label="Importar imagem"><ImagePlus size={16} /></button>
                <button className="icon-button subtle" onClick={addLayer} disabled={!created} title="Adicionar camada" aria-label="Adicionar camada"><SquarePlus size={16} /></button>
              </div>
            </div>
            {!created ? (
              <p className="layers-empty">Crie um canvas para começar a usar camadas.</p>
            ) : (
              <div className="layer-list">
                {[...layers].reverse().map((layer) => {
                  const index = layers.findIndex((item) => item.id === layer.id);
                  return (
                    <div className={`layer-item ${activeLayerId === layer.id ? "active" : ""}`} key={layer.id} onClick={() => setActiveLayerId(layer.id)}>
                      <button
                        className="layer-visibility"
                        aria-label={layer.visible ? "Ocultar camada" : "Mostrar camada"}
                        title={layer.visible ? "Ocultar camada" : "Mostrar camada"}
                        onClick={(event) => {
                          event.stopPropagation();
                          const next = layers.map((item) => item.id === layer.id ? { ...item, visible: !item.visible } : item);
                          commitLayerStack(next);
                        }}
                      >{layer.visible ? <Eye size={14} /> : <EyeOff size={14} />}</button>
                      <div className="layer-info">
                        <input
                          className="layer-name"
                          aria-label="Nome da camada"
                          value={layer.name}
                          onClick={(event) => event.stopPropagation()}
                          onFocus={() => { layerNameStart.current = layersRef.current; }}
                          onChange={(event) => {
                            const next = layers.map((item) => item.id === layer.id ? { ...item, name: event.target.value } : item);
                            setLayerStack(next);
                          }}
                          onBlur={() => {
                            if (layerNameStart.current) recordLayerChange(layerNameStart.current, layersRef.current);
                            layerNameStart.current = null;
                          }}
                        />
                        <label className="layer-opacity" onClick={(event) => event.stopPropagation()}>
                          <span>Opacidade</span>
                          <input
                            type="range"
                            min="0"
                            max="100"
                            value={layer.opacity}
                            aria-label={`Opacidade de ${layer.name}`}
                            onPointerDown={() => { layerControlStart.current = layersRef.current; }}
                            onChange={(event) => setLayerStack(layersRef.current.map((item) => item.id === layer.id ? { ...item, opacity: Number(event.target.value) } : item))}
                            onPointerUp={() => {
                              if (layerControlStart.current) recordLayerChange(layerControlStart.current, layersRef.current);
                              layerControlStart.current = null;
                            }}
                            onBlur={() => {
                              if (layerControlStart.current) recordLayerChange(layerControlStart.current, layersRef.current);
                              layerControlStart.current = null;
                            }}
                          />
                          <span>{layer.opacity}%</span>
                        </label>
                      </div>
                      <div className="layer-actions">
                        <button aria-label="Mover camada para cima" title="Mover para cima" disabled={index === layers.length - 1} onClick={(event) => { event.stopPropagation(); moveLayer(layer.id, 1); }}><ChevronUp size={13} /></button>
                        <button aria-label="Mover camada para baixo" title="Mover para baixo" disabled={index === 0} onClick={(event) => { event.stopPropagation(); moveLayer(layer.id, -1); }}><ChevronDown size={13} /></button>
                        <button aria-label="Excluir camada" title="Excluir camada" disabled={layers.length <= 1} onClick={(event) => { event.stopPropagation(); deleteLayer(layer.id); }}><Trash2 size={13} /></button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </aside>
      </div>

      {creationOpen && (
        <div className="creation-backdrop">
          <section className="creation-dialog" role="dialog" aria-modal="true" aria-labelledby="creation-title">
            <header className="creation-dialog-header">
              <div className="creation-title-group">
                <div className="creation-icon"><LayoutTemplate size={18} /></div>
                <div>
                  <div className="panel-kicker">NOVO PROJETO</div>
                  <h2 id="creation-title">Criar canvas</h2>
                </div>
              </div>
              {created && (
                <button className="icon-button subtle" aria-label="Fechar" onClick={() => setCreationOpen(false)}><X size={17} /></button>
              )}
            </header>
            <p className="creation-description">Escolha o tipo e as dimensões da sua área de trabalho.</p>

            <div className="category-tabs" role="tablist" aria-label="Categoria do canvas">
              <button
                className={`category-tab ${category === "standard" ? "active" : ""}`}
                role="tab"
                aria-selected={category === "standard"}
                onClick={() => {
                  setCategory("standard");
                  setSettings((current) => ({ ...current, width: 1920, height: 1080, showGrid: false }));
                }}
              ><Image size={14} /> Padrão</button>
              <button
                className={`category-tab ${category === "pixel-art" ? "active" : ""}`}
                role="tab"
                aria-selected={category === "pixel-art"}
                onClick={() => {
                  setCategory("pixel-art");
                  setSettings((current) => ({ ...current, width: 32, height: 32, showGrid: true }));
                }}
              ><Grid3x3 size={14} /> Pixel art</button>
            </div>

            <div className="dialog-fields">
              <div className="panel-section">
                <label className="field-label" htmlFor="canvas-name">Nome do arquivo</label>
                <input id="canvas-name" className="text-input" value={settings.name} onChange={(event) => changeSetting("name", event.target.value)} />
              </div>

              <div className="panel-section">
                <div className="section-title-row">
                  <span className="field-label">Tamanho do canvas</span>
                  <span className="unit-label">px</span>
                </div>
                <div className="dimensions">
                  <label className="dimension-field">
                    <span>LARGURA</span>
                    <input type="number" min="1" max="4096" value={settings.width} onChange={(event) => changeDimension("width", event.target.value)} />
                  </label>
                  <span className="dimension-x">×</span>
                  <label className="dimension-field">
                    <span>ALTURA</span>
                    <input type="number" min="1" max="4096" value={settings.height} onChange={(event) => changeDimension("height", event.target.value)} />
                  </label>
                </div>
                <div className="presets">
                  {presets.map((preset) => (
                    <button
                      key={preset.label}
                      className={`preset-chip ${settings.width === preset.width && settings.height === preset.height ? "active" : ""}`}
                      onClick={() => selectPreset(preset.width, preset.height)}
                    >{preset.label}</button>
                  ))}
                </div>
              </div>

              <div className="dialog-options-row">
                <div className="dialog-background">
                  <div className="section-title-row">
                    <span className="field-label">Cor de fundo</span>
                    <span className="color-value">{settings.background.toUpperCase()}</span>
                  </div>
                  <div className="color-options">
                    {swatches.map((swatch) => (
                      <button key={swatch} className={`color-swatch ${settings.background === swatch ? "active" : ""}`} style={{ backgroundColor: swatch }} onClick={() => changeSetting("background", swatch)} aria-label={`Fundo ${swatch}`} />
                    ))}
                    <label className="custom-color" title="Escolher outra cor">
                      <Plus size={15} />
                      <input type="color" value={settings.background} onChange={(event) => changeSetting("background", event.target.value)} aria-label="Escolher cor de fundo" />
                    </label>
                  </div>
                </div>
                <div className="dialog-grid-option">
                  <div>
                    <span className="option-title">Grade de pixels</span>
                    <span className="option-caption">Sobrepor grade</span>
                  </div>
                  <button className={`toggle ${settings.showGrid ? "on" : ""}`} role="switch" aria-checked={settings.showGrid} aria-label="Grade de pixels" onClick={() => changeSetting("showGrid", !settings.showGrid)}><span /></button>
                </div>
              </div>
            </div>

            <div className="dialog-footer">
              <div className="resolution-note"><Hash size={14} /> {(settings.width * settings.height).toLocaleString("pt-BR")} pixels</div>
              <div className="dialog-actions">
                {created && <button className="secondary-button" onClick={() => setCreationOpen(false)}>Cancelar</button>}
                <button className="primary-button create-button" onClick={createCanvas}><Plus size={16} /> Criar canvas <span>↵</span></button>
              </div>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}

export default App;
