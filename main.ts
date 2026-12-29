// Northstar Steady EMA — sandbox entrypoint (Node 22, standard library only).
//
// The make.fun grading sandbox is offline and takes no secrets. All it needs
// from this repository is the bind receipt, so this program does exactly one
// thing: copy PREDICTED.json from the repository root (/bot) into /output.
// The live strategy lives in node/bot.mjs and runs on the entrant's machine.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const receiptName = 'PREDICTED.json';
const sourcePath = join(sourceDir, receiptName);
const outputPath = join(outputDir, receiptName);

if (!existsSync(sourcePath)) {
  console.error(`bind receipt missing: ${sourcePath}`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(sourcePath, outputPath);
console.log(`copied ${receiptName} to ${outputPath}`);
