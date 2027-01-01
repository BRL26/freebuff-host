// Console log store: ring buffer for the UI, live events, and a log file in the data folder.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const MAX_FILE_BYTES = 2 * 1024 * 1024;

export class LogBus extends EventEmitter {
  constructor({ file = null, maxEntries = 2000 } = {}) {
    super();
    this.entries = [];
    this.maxEntries = maxEntries;
    this.nextId = 1;
    this.stream = null;
    this.file = null;
    if (file) this.setFile(file);
  }

  setFile(file) {
    this.closeFile();
    this.file = file;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (fs.statSync(file).size > MAX_FILE_BYTES) fs.renameSync(file, `${file}.1`);
      } catch {
        // File does not exist yet: create it now so it exists even before the first write.
        try {
          fs.closeSync(fs.openSync(file, 'a'));
        } catch {
          // Ignore; the write stream below reports errors.
        }
      }
      this.stream = fs.createWriteStream(file, { flags: 'a' });
      this.stream.on('error', () => {
        this.stream = null;
      });
    } catch {
      this.stream = null;
    }
  }

  closeFile() {
    if (this.stream) {
      try {
        this.stream.end();
      } catch {
        // Ignore close errors.
      }
      this.stream = null;
    }
  }

  // Add one log message. Newlines in `text` become separate console lines.
  log(source, text, extra = {}) {
    const raw = text == null ? '' : String(text);
    const lines = raw.split(/\r\n|\n|\r/);
    const added = [];
    for (const line of lines) {
      const entry = {
        id: this.nextId++,
        ts: Date.now(),
        source,
        text: line,
        ...extra
      };
      this.entries.push(entry);
      if (this.entries.length > this.maxEntries) {
        this.entries.splice(0, this.entries.length - this.maxEntries);
      }
      if (this.stream) {
        try {
          this.stream.write(`[${new Date(entry.ts).toISOString()}] [${source}] ${line}\n`);
        } catch {
          // Ignore write errors (disk full, closed stream).
        }
      }
      this.emit('entry', entry);
      added.push(entry);
    }
    return added;
  }

  recent(n = 400) {
    return this.entries.slice(-n);
  }

  close() {
    this.closeFile();
    this.removeAllListeners();
  }
}
