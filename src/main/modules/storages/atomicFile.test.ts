import { spawn } from 'child_process';
import * as fsPromises from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic } from './atomicFile';

const { mkdtemp, readdir, readFile, rm, writeFile } = fsPromises;

vi.mock('fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs/promises')>();
  return { ...original, rename: vi.fn(original.rename) };
});
const rename = vi.mocked(fsPromises.rename);
const failure = (code: string) => Object.assign(new Error(code), { code });

describe('writeFileAtomic', () => {
  let dir: string;
  let path: string;
  const read = () => readFile(path, 'utf-8');

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hbrc-atomic-'));
    path = join(dir, 'data.json');
    rename.mockClear();
  });

  afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  it('creates the file, then replaces it, and leaves nothing else', async () => {
    await writeFileAtomic(path, 'a longer first content');
    expect(await read()).toBe('a longer first content');
    await writeFileAtomic(path, 'second');
    expect(await read()).toBe('second');
    expect(await readdir(dir)).toEqual(['data.json']);
  });

  it('keeps the last of the writes made at the same time', async () => {
    const contents = Array.from({ length: 20 }, (_, i) => `${i}`.repeat(100_000 - i * 4000));
    await Promise.all(contents.map((content) => writeFileAtomic(path, content)));
    expect(await read()).toBe(contents[contents.length - 1]);
    expect(await readdir(dir)).toEqual(['data.json']);
  });

  it('keeps the old content when the write fails, and can write again', async () => {
    await writeFileAtomic(path, 'old');
    rename.mockRejectedValueOnce(failure('EIO'));
    const failed = writeFileAtomic(path, 'lost');
    const next = writeFileAtomic(path, 'next');
    await expect(failed).rejects.toThrow('EIO');
    await next;
    expect(await read()).toBe('next');

    rename.mockRejectedValueOnce(failure('EIO'));
    await expect(writeFileAtomic(path, 'lost')).rejects.toThrow('EIO');
    expect(await read()).toBe('next');
    expect(await readdir(dir)).toEqual(['data.json']);
  });

  it('tries again while another program has the file open', async () => {
    await writeFileAtomic(path, 'old');
    rename.mockRejectedValueOnce(failure('EPERM')).mockRejectedValueOnce(failure('EBUSY'));
    await writeFileAtomic(path, 'new');
    expect(await read()).toBe('new');
  });

  it('gives up when the file stays open', async () => {
    await writeFileAtomic(path, 'old');
    rename.mockClear();
    for (let i = 0; i < 10; i++) rename.mockRejectedValueOnce(failure('EPERM'));
    await expect(writeFileAtomic(path, 'new')).rejects.toThrow('EPERM');
    expect(rename).toHaveBeenCalledTimes(10);
    expect(await read()).toBe('old');
  });

  it('is not disturbed by what a killed app left behind', async () => {
    await writeFile(`${path}.tmp`, 'x'.repeat(1000));
    await writeFileAtomic(path, 'new');
    expect(await read()).toBe('new');
    expect(await readdir(dir)).toEqual(['data.json']);
  });

  it('never leaves a file cut short when the process is killed while writing', async () => {
    // A real process that writes 8 MB again and again, killed at a different moment each time
    const script = `
      import { writeFileAtomic } from ${JSON.stringify(pathToFileURL(join(__dirname, 'atomicFile.ts')).href)};
      for (let i = 0; ; i++) {
        await writeFileAtomic(process.env.TARGET, JSON.stringify({ i, data: 'x'.repeat(8_000_000) }));
        if (i === 0) console.log('ready');
      }`;
    for (let round = 0; round < 10; round++) {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, TARGET: path },
      });
      let errors = '';
      child.stderr.on('data', (data) => (errors += data));
      const exited = new Promise((resolve) => child.on('exit', resolve));
      const isReady = await Promise.race([
        new Promise((resolve) => child.stdout.once('data', () => resolve(true))),
        exited.then(() => false),
      ]);
      expect(isReady, errors).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, round * 7));
      child.kill('SIGKILL');
      await exited;
      expect(JSON.parse(await read()).data).toHaveLength(8_000_000);
    }
  }, 60_000);
});
