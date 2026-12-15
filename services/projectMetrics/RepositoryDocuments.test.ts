import fs from 'fs';
import os from 'os';
import path from 'path';
import { repositoryDocuments } from './repositoryDocuments';

describe('repositoryDocuments', () => {
  let base: string;
  let repo: string;
  let outside: string;
  const list = () => repositoryDocuments(repo, { id: () => 1 });

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'repository-documents-'));
    repo = path.join(base, 'repo');
    outside = path.join(base, 'outside');
    fs.mkdirSync(repo);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    (fs as any).rmSync(base, { recursive: true, force: true });
  });

  it('lists text with its content and other formats without it', async () => {
    fs.mkdirSync(path.join(repo, 'docs'));
    fs.writeFileSync(path.join(repo, 'guide.md'), '# Guide');
    fs.writeFileSync(path.join(repo, 'docs', 'spec.pdf'), 'binary');
    fs.writeFileSync(path.join(repo, 'large.txt'), 'x'.repeat(512 * 1024 + 1));

    const documents = await list();

    expect(documents.map(({ title, content }) => [title, content])).toEqual([
      ['guide.md', '# Guide'],
      ['large.txt', ''],
      ['docs/spec.pdf', ''],
    ]);
    expect(documents[0].path).toBe(path.join(repo, 'guide.md'));
    expect(documents[0].updated.getTime()).toBe(fs.statSync(path.join(repo, 'guide.md')).mtime.getTime());
  });

  it('skips a linked file and a linked docs folder', async () => {
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(repo, 'linked.md'));
    fs.symlinkSync(outside, path.join(repo, 'docs'));

    expect(await list()).toEqual([]);
  });

  it('does not follow a file replaced by a link after the folder was listed', async () => {
    const file = path.join(repo, 'guide.md');
    fs.writeFileSync(file, '# Guide');
    const readdir = fs.promises.readdir.bind(fs.promises) as any;
    jest.spyOn(fs.promises, 'readdir').mockImplementationOnce(async (...args: any[]) => {
      const entries = await readdir(...args);
      fs.unlinkSync(file);
      fs.symlinkSync(path.join(outside, 'secret.md'), file);
      return entries;
    });

    expect(await list()).toEqual([]);
  });
});
