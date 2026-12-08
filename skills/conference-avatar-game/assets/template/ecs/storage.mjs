import { mkdir, readFile, writeFile, link, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

// A private object contains its MIME header and payload together, so replacement is atomic.
export function diskStorage(root) {
  function file(key) {
    if (!/^(venue-ai|venue-ai-queue|venue-audio)\/[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(key)) throw Error('invalid object key');
    return join(root, key);
  }
  return {
    async upload(key, bytes, { contentType, upsert }) {
      if (!/^(image|audio)\/[a-zA-Z0-9.+-]+$/.test(contentType)) throw Error('invalid object type');
      const target = file(key);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const temp = target + '.' + randomUUID();
      try {
        await writeFile(temp, Buffer.concat([Buffer.from(contentType + '\n'), bytes]), { flag: 'wx', mode: 0o600 });
        if (upsert) await rename(temp, target);
        else await link(temp, target);
      } finally { await rm(temp, { force: true }); }
    },
    async download(key) {
      const data = await readFile(file(key));
      const end = data.indexOf(10);
      if (end < 1 || end > 128) throw Error('invalid stored object');
      return new Response(data.subarray(end + 1), { headers: { 'content-type': data.toString('ascii', 0, end), 'content-length': String(data.length - end - 1) } });
    },
    async remove(key) { await rm(file(key), { force: true }); }
  };
}
