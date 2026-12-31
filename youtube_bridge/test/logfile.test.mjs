import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createFileLogger } from '../logfile.mjs';

test('appends timestamped lines and rotates past the size cap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-log-'));
  const logFile = path.join(dir, 'logs', 'youtube-bridge.log');
  const logger = createFileLogger(logFile, 200);
  logger.write('first line');
  for (let i = 0; i < 20; i++) logger.write(`filler line number ${i}`);
  logger.write('last line');
  logger.close();
  await new Promise((resolve) => setTimeout(resolve, 50));

  const current = fs.readFileSync(logFile, 'utf8');
  assert.ok(current.includes('last line'));
  assert.ok(fs.existsSync(`${logFile}.1`));
  assert.match(current.split('\n')[0], /^\d{4}-\d{2}-\d{2}T/);
});
