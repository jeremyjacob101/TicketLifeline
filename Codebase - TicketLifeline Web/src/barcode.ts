import QRCode from "qrcode";
import type { DetectionSource, BarcodeDetectorInstance, BarcodeDetectionResult, CodeType, MatrixMatch } from "./types";
import { normalizeImageFile } from "./utils";

export function matrixToString(data: Uint8Array) {
  let value = "";
  for (const bit of data) {
    value += bit ? "1" : "0";
  }
  return value;
}

function loadImage(file: File | Blob) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not load that image."));
    };
    image.src = url;
  });
}

function scaleImageToCanvas(image: HTMLImageElement, maxLongEdge: number) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  const scale = Math.min(1, maxLongEdge / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Could not prepare image for scanning.");
  }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function rotateCanvas(source: HTMLCanvasElement, degrees: 90 | 180 | 270) {
  const canvas = document.createElement("canvas");
  const quarterTurn = degrees === 90 || degrees === 270;
  canvas.width = quarterTurn ? source.height : source.width;
  canvas.height = quarterTurn ? source.width : source.height;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Could not rotate image for scanning.");
  }
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate((degrees * Math.PI) / 180);
  context.drawImage(source, -source.width / 2, -source.height / 2);
  return canvas;
}

function createDetectionSources(image: HTMLImageElement) {
  const base = scaleImageToCanvas(image, 2200);
  return [base, rotateCanvas(base, 90), rotateCanvas(base, 180), rotateCanvas(base, 270)];
}

function getSourceWidth(source: DetectionSource) {
  return source instanceof HTMLImageElement
    ? source.naturalWidth || source.width
    : source.width;
}

function getSourceHeight(source: DetectionSource) {
  return source instanceof HTMLImageElement
    ? source.naturalHeight || source.height
    : source.height;
}

async function detectAcrossOrientations(
  detector: BarcodeDetectorInstance,
  image: HTMLImageElement,
) {
  const sources = createDetectionSources(image);
  for (const source of sources) {
    const results = await detector.detect(source);
    const result = results[0];
    if (result?.rawValue) {
      return { result, source };
    }
  }

  throw new Error("No QR or barcode was found. Try a clearer image or paste the value.");
}

function lerpPoint(
  start: { x: number; y: number },
  end: { x: number; y: number },
  amount: number,
) {
  return {
    x: start.x + (end.x - start.x) * amount,
    y: start.y + (end.y - start.y) * amount,
  };
}

function interpolateQuad(
  corners: ReturnType<typeof getOrderedQrCorners>,
  u: number,
  v: number,
) {
  const top = lerpPoint(corners.topLeft, corners.topRight, u);
  const bottom = lerpPoint(corners.bottomLeft, corners.bottomRight, u);
  return lerpPoint(top, bottom, v);
}

function readLuminance(imageData: ImageData, x: number, y: number) {
  const safeX = Math.min(imageData.width - 1, Math.max(0, Math.round(x)));
  const safeY = Math.min(imageData.height - 1, Math.max(0, Math.round(y)));
  const index = (safeY * imageData.width + safeX) * 4;
  return (
    imageData.data[index] * 0.299 +
    imageData.data[index + 1] * 0.587 +
    imageData.data[index + 2] * 0.114
  );
}

function otsuThreshold(values: number[]) {
  const histogram = new Array<number>(256).fill(0);
  for (const value of values) {
    histogram[Math.min(255, Math.max(0, Math.round(value)))]++;
  }

  const total = values.length;
  let sum = 0;
  for (let index = 0; index < histogram.length; index++) {
    sum += index * histogram[index];
  }

  let sumBackground = 0;
  let weightBackground = 0;
  let maxVariance = 0;
  let threshold = 128;

  for (let index = 0; index < histogram.length; index++) {
    weightBackground += histogram[index];
    if (weightBackground === 0) continue;
    const weightForeground = total - weightBackground;
    if (weightForeground === 0) break;

    sumBackground += index * histogram[index];
    const meanBackground = sumBackground / weightBackground;
    const meanForeground = (sum - sumBackground) / weightForeground;
    const variance =
      weightBackground *
      weightForeground *
      (meanBackground - meanForeground) *
      (meanBackground - meanForeground);

    if (variance > maxVariance) {
      maxVariance = variance;
      threshold = index;
    }
  }

  return threshold;
}

function percentile(values: number[], ratio: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)))];
}

function getOrderedQrCorners(result: BarcodeDetectionResult) {
  const points =
    result.cornerPoints.length === 4
      ? result.cornerPoints
      : [
          { x: result.boundingBox.x, y: result.boundingBox.y },
          {
            x: result.boundingBox.x + result.boundingBox.width,
            y: result.boundingBox.y,
          },
          {
            x: result.boundingBox.x + result.boundingBox.width,
            y: result.boundingBox.y + result.boundingBox.height,
          },
          {
            x: result.boundingBox.x,
            y: result.boundingBox.y + result.boundingBox.height,
          },
        ];

  const center = {
    x: points.reduce((total, point) => total + point.x, 0) / points.length,
    y: points.reduce((total, point) => total + point.y, 0) / points.length,
  };
  const sorted = [...points].sort(
    (a, b) =>
      Math.atan2(a.y - center.y, a.x - center.x) -
      Math.atan2(b.y - center.y, b.x - center.x),
  );
  const topLeftIndex = sorted.reduce((bestIndex, point, index) => {
    const best = sorted[bestIndex];
    return point.x + point.y < best.x + best.y ? index : bestIndex;
  }, 0);
  const ordered = [...sorted.slice(topLeftIndex), ...sorted.slice(0, topLeftIndex)];

  return {
    topLeft: ordered[0],
    topRight: ordered[1],
    bottomRight: ordered[2],
    bottomLeft: ordered[3],
  };
}

function sourceToImageData(source: DetectionSource) {
  const canvas = document.createElement("canvas");
  canvas.width = getSourceWidth(source);
  canvas.height = getSourceHeight(source);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    throw new Error("Could not read image pixels for QR matching.");
  }
  context.drawImage(source, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

function sampleDetectedQrMatrix(
  imageData: ImageData,
  result: BarcodeDetectionResult,
  size: number,
  sourceQuietModules: number,
) {
  const corners = getOrderedQrCorners(result);
  const luminance: number[] = [];
  const sourceSpan = size + sourceQuietModules * 2;

  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const point = interpolateQuad(
        corners,
        (sourceQuietModules + col + 0.5) / sourceSpan,
        (sourceQuietModules + row + 0.5) / sourceSpan,
      );
      luminance.push(readLuminance(imageData, point.x, point.y));
    }
  }

  const threshold = otsuThreshold(luminance);
  const matrix = luminance.map((value) => (value <= threshold ? "1" : "0")).join("");
  const spread = percentile(luminance, 0.85) - percentile(luminance, 0.15);

  return {
    matrix,
    confidence: Math.min(1, Math.max(0.35, spread / 130)),
  };
}

function qrStructureScore(matrix: string, size: number) {
  if (matrix.length !== size * size || size < 21) return 0;
  let expected = 0;
  let matching = 0;
  const check = (row: number, column: number, value: boolean) => {
    expected++;
    if ((matrix[row * size + column] === "1") === value) matching++;
  };

  for (const [originRow, originColumn] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ]) {
    for (let row = 0; row < 7; row++) {
      for (let column = 0; column < 7; column++) {
        const value =
          row === 0 || row === 6 || column === 0 || column === 6 ||
          (row >= 2 && row <= 4 && column >= 2 && column <= 4);
        check(originRow + row, originColumn + column, value);
      }
    }
  }

  for (let index = 8; index < size - 8; index++) {
    check(6, index, index % 2 === 0);
    check(index, 6, index % 2 === 0);
  }
  return expected ? matching / expected : 0;
}

function rotateQrMatrix(matrix: string, size: number) {
  let rotated = "";
  rotated = Array.from({ length: size * size }, (_, index) => {
    const row = Math.floor(index / size);
    const column = index % size;
    return matrix[(size - 1 - column) * size + row];
  }).join("");
  return rotated;
}

function qrOrientations(matrix: string, size: number) {
  const orientations = [matrix];
  for (let turn = 1; turn < 4; turn++) {
    orientations.push(rotateQrMatrix(orientations[turn - 1], size));
  }
  return orientations;
}

function quadrilateralSideLength(result: BarcodeDetectionResult) {
  const corners = getOrderedQrCorners(result);
  const horizontal = Math.hypot(
    corners.topRight.x - corners.topLeft.x,
    corners.topRight.y - corners.topLeft.y,
  );
  const vertical = Math.hypot(
    corners.bottomLeft.x - corners.topLeft.x,
    corners.bottomLeft.y - corners.topLeft.y,
  );
  return (horizontal + vertical) / 2;
}

function findMatchingQrMatrix(
  source: DetectionSource,
  result: BarcodeDetectionResult,
): MatrixMatch | null {
  const imageData = sourceToImageData(source);
  const sourceSide = quadrilateralSideLength(result);
  let best: MatrixMatch | null = null;

  // A QR version is defined by its module side: 21 + 4 * (version - 1).
  // Sample the photographed grid directly for every version instead of
  // regenerating candidates from rawValue. Regeneration loses byte-mode/ECI
  // details and can never prove that the stored bits came from this symbol.
  for (let version = 1; version <= 40; version++) {
    const size = 17 + version * 4;
    for (let sourceQuietModules = 0; sourceQuietModules <= 8; sourceQuietModules++) {
      const modulePixels = sourceSide / (size + sourceQuietModules * 2);
      if (modulePixels < 1.5) continue;

      const sampled = sampleDetectedQrMatrix(imageData, result, size, sourceQuietModules);
      for (const matrix of qrOrientations(sampled.matrix, size)) {
        const structure = qrStructureScore(matrix, size);
        if (structure < 0.985) continue;

        // Keep the score in the same 0...1 range used by the caller. A strong
        // fixed-pattern match plus clear dark/light module centers is required;
        // a payload round trip below is an additional guard, not a substitute
        // for preserving the photographed matrix.
        const score = structure * sampled.confidence;
        if (!best || score > best.score) {
          best = { matrix, size, score };
        }
      }
    }
  }

  return best;
}

function renderQrMatrix(matrix: string, size: number) {
  const quiet = 4;
  const scale = 10;
  const canvas = document.createElement("canvas");
  canvas.width = (size + quiet * 2) * scale;
  canvas.height = canvas.width;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not verify the preserved QR pattern.");
  context.imageSmoothingEnabled = false;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#000";
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      if (matrix[row * size + column] === "1") {
        context.fillRect((column + quiet) * scale, (row + quiet) * scale, scale, scale);
      }
    }
  }
  return canvas;
}

async function verifyQrMatrix(
  detector: BarcodeDetectorInstance,
  match: MatrixMatch,
  payload: string,
) {
  const results = await detector.detect(renderQrMatrix(match.matrix, match.size));
  return results.some((result) => result.format === "qr_code" && result.rawValue === payload);
}

export async function decodeBarcodeFromImage(file: File): Promise<{
  rawValue: string;
  format: string;
  codeType: CodeType;
  visualMatrix: string;
  visualSize: number | undefined;
}> {
  if (!("BarcodeDetector" in window)) {
    throw new Error("This browser cannot decode images yet. Paste the payload manually.");
  }

  const requestedFormats: BarcodeDetectionResult["format"][] = [
    "qr_code",
    "aztec",
    "code_128",
    "code_39",
    "code_93",
    "codabar",
    "data_matrix",
    "ean_13",
    "ean_8",
    "itf",
    "pdf417",
    "upc_a",
    "upc_e",
  ];
  const runtimeFormats = await window.BarcodeDetector.getSupportedFormats?.();
  const formats = runtimeFormats?.length
    ? requestedFormats.filter((format) => runtimeFormats.includes(format))
    : requestedFormats;
  if (!formats.length) {
    throw new Error("This browser does not expose a supported QR or barcode format.");
  }
  const detector = new window.BarcodeDetector({
    formats,
  });

  const imageFile = await normalizeImageFile(file);
  const image = await loadImage(imageFile);
  const { result, source } = await detectAcrossOrientations(detector, image);
  if (!result?.rawValue) {
    throw new Error("No QR or barcode was found. Try a clearer image or paste the value.");
  }

  const format = result.format.toUpperCase();
  const matrixMatch =
    result.format === "qr_code"
      ? findMatchingQrMatrix(source, result)
      : null;

  const matrixMatchesPhoto = !!matrixMatch && matrixMatch.score >= 0.72;
  const matrixRoundTrips = matrixMatchesPhoto
    ? await verifyQrMatrix(detector, matrixMatch, result.rawValue)
    : false;
  if (!matrixMatch || !matrixMatchesPhoto || !matrixRoundTrips) {
    const debugDetail = import.meta.env.DEV
      ? ` [match=${matrixMatch?.score.toFixed(3) ?? "none"}; roundTrip=${matrixRoundTrips}]`
      : "";
    throw new Error(
      result.format === "qr_code"
        ? `The QR code was read, but its exact pattern could not be verified. Try a clearer image or import it with the iPhone app.${debugDetail}`
        : `The barcode was read, but this browser cannot preserve its exact bars safely. Import it with the iPhone app instead.${debugDetail}`,
    );
  }

  return {
    rawValue: result.rawValue,
    format,
    codeType: result.format === "qr_code" ? "qr" : "barcode",
    visualMatrix: matrixMatch.matrix,
    visualSize: matrixMatch.size,
  };
}

export function generatedQrMatrix(payload: string): MatrixMatch | null {
  try {
    // Manual entry has no source image to preserve. This deterministic symbol
    // is therefore the exact virtual QR that TicketLifeline creates for the
    // supplied UTF-8 payload; imported/scanned symbols never use this path.
    const qr = QRCode.create(payload, { errorCorrectionLevel: "M" });
    return {
      matrix: matrixToString(qr.modules.data),
      size: qr.modules.size,
      score: 1,
    };
  } catch {
    return null;
  }
}
