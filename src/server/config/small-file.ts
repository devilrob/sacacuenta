/** Author: Roberto Martin — www.getconnection.us */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

/** The text of a regular file of at most `maxBytes`: never a device or pipe (which could block the server) and never a big file. Throws otherwise. */
export function readSmallFile(path: string, maxBytes: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('not a small regular file');
    const buffer = Buffer.alloc(stat.size);
    return buffer.toString('utf8', 0, readSync(fd, buffer, 0, stat.size, 0));
  } finally {
    closeSync(fd);
  }
}
