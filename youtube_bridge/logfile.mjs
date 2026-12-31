import fs from 'node:fs';
import path from 'node:path';

// Append-only bridge log with single-file rotation, so the bridge history
// survives container recreation and can be sent alongside the bot log.
// Writes are synchronous: log volume is low and ordering stays exact.
export function createFileLogger(logFile, maxBytes = 5 * 1024 * 1024) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  let size = 0;
  try {
    size = fs.statSync(logFile).size;
  } catch {}

  return {
    write(line) {
      const text = `${new Date().toISOString()} ${line}\n`;
      const bytes = Buffer.byteLength(text, 'utf8');
      if (size > 0 && size + bytes > maxBytes) {
        try {
          fs.renameSync(logFile, `${logFile}.1`);
        } catch {}
        size = 0;
      }
      fs.appendFileSync(logFile, text, 'utf8');
      size += bytes;
    },
    close() {}
  };
}

// Mirror console output into the log file, keeping stdout/stderr as-is.
export function teeConsoleToFile(logFile) {
  const logger = createFileLogger(logFile);
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      try {
        logger.write(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
      } catch {}
    };
  }
  return logger;
}
