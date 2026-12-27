// Calm Carry FX — sandbox entrypoint (Node 22, standard library only).
//
// The grader runs this file twice in a network-isolated container and
// expects byte-identical output, so it does exactly one deterministic
// thing: copy the bind-by-receipt file PREDICTED.json from the repository
// root (/bot) to /output/PREDICTED.json. The live forex strategy itself
// runs on the entrant's own machine from node/bot.mjs; nothing here
// trades, reads secrets, or touches the network.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const repoDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  // Copy verbatim, never re-serialise: the signed receipt inside must
  // reach the scorer byte-for-byte as predicted.gg issued it.
  copyFileSync(join(repoDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`could not copy PREDICTED.json from ${repoDir}: ${(err as Error).message}`);
  process.exit(1);
}
