/**
 * The image worker's page: decodes a picture it is handed, scales it down
 * and encodes it again. Runs in a hidden, sandboxed window with no network
 * and no access to the app: its bridge has a way to receive a job and a way
 * to answer, nothing else. A picture from a stranger is decoded here and
 * nowhere else, so a decoder fault ends this page, not the app.
 *
 * Can only be exercised in the end-to-end suite (it needs a real browser's
 * createImageBitmap and OffscreenCanvas); the arithmetic is in ./scale.
 */
import { hasTransparency, JPEG_QUALITIES, nextSmallerEdge, scaledSize } from './scale';
import type { ImageJob, ImageJobResult, ImageWorkerBridge } from './scale';

declare global {
  interface Window {
    imageWorker?: ImageWorkerBridge;
  }
}

async function encode(canvas: OffscreenCanvas, type: 'image/png' | 'image/jpeg', quality?: number): Promise<Uint8Array> {
  const blob = await canvas.convertToBlob(quality === undefined ? { type } : { type, quality });
  return new Uint8Array(await blob.arrayBuffer());
}

function draw(bitmap: ImageBitmap, width: number, height: number, opaque: boolean): OffscreenCanvas {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('no canvas');
  if (opaque) {
    // JPEG has no transparency; without a ground a see-through corner would come out black.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
  }
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, width, height);
  return canvas;
}

async function prepare(job: ImageJob): Promise<ImageJobResult> {
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(job.bytes)], { type: job.mediaType }));
  try {
    let edge = job.maxEdge;
    let size = scaledSize(bitmap.width, bitmap.height, edge);
    // Whether it has see-through parts is read from the pixels once, at the first size.
    const probe = draw(bitmap, size.width, size.height, false).getContext('2d');
    const transparent = probe !== null && hasTransparency(probe.getImageData(0, 0, size.width, size.height).data);
    for (;;) {
      if (transparent) {
        const bytes = await encode(draw(bitmap, size.width, size.height, false), 'image/png');
        if (bytes.byteLength <= job.maxBytes) return { id: job.id, ok: true, mediaType: 'image/png', bytes, width: size.width, height: size.height };
      } else {
        const canvas = draw(bitmap, size.width, size.height, true);
        for (const quality of JPEG_QUALITIES) {
          const bytes = await encode(canvas, 'image/jpeg', quality);
          if (bytes.byteLength <= job.maxBytes) return { id: job.id, ok: true, mediaType: 'image/jpeg', bytes, width: size.width, height: size.height };
        }
      }
      const smaller = nextSmallerEdge(Math.max(size.width, size.height));
      if (smaller === null) return { id: job.id, ok: false, reason: 'too-large' };
      edge = smaller;
      size = scaledSize(bitmap.width, bitmap.height, edge);
    }
  } finally {
    bitmap.close();
  }
}

const bridge = window.imageWorker;
if (bridge !== undefined) {
  bridge.onJob((job) => {
    prepare(job).then(
      (result) => {
        bridge.sendResult(result);
      },
      () => {
        // What went wrong inside a decoder is of no use to anyone and is not passed on.
        bridge.sendResult({ id: job.id, ok: false, reason: 'undecodable' });
      },
    );
  });
}
