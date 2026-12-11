import { z } from 'zod';

/**
 * zod finds out whether it may compile its checks by trying `new Function('')`.
 * The page's content policy forbids that, rightly, and the attempt logged a
 * policy error in the console on every start, which hid real ones. Told
 * beforehand, zod never tries.
 *
 * A module of its own, imported first by main.tsx: imports are evaluated in
 * order before any statement of the importing file runs, so a call written
 * in main.tsx itself would come after every schema module had been loaded.
 */
z.config({ jitless: true });
