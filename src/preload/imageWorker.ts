/**
 * Bridge of the image worker: the hidden, sandboxed, network-less page that
 * decodes and scales pictures. It exposes exactly two things to that page:
 * a way to receive a job and a way to answer it. None of the app's channels
 * is reachable from here, and main accepts the answer channel only from the
 * worker's own window.
 */
import { contextBridge, ipcRenderer } from 'electron';

// A sandboxed preload cannot require project modules at run time, so the two
// channel names are repeated here; src/main/images/imageService.ts holds the same pair.
const JOB = 'image-worker:job';
const RESULT = 'image-worker:result';

contextBridge.exposeInMainWorld('imageWorker', {
  onJob(handler: (job: unknown) => void): void {
    ipcRenderer.on(JOB, (_event, job: unknown) => {
      handler(job);
    });
  },
  sendResult(result: unknown): void {
    ipcRenderer.send(RESULT, result);
  },
});
