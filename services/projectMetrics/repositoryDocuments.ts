/**
 * The documents a project keeps in its repository: text files at the top level
 * and in `docs/`. Other formats are listed without their content.
 */
import fs from 'fs';
import path from 'path';

export interface RepositoryDocument {
  id: number;
  title: string;
  path: string;
  url: string;
  format: string;
  content: string;
  created: Date;
  updated: Date;
  createdBy: null;
}

export interface RepositoryDocumentOptions {
  webUrl?: string | null;
  /** Absolute paths to leave out. */
  exclude?: string[];
  id: (filePath: string) => number;
}

const MAX_DOCUMENTS = 50;
const MAX_CONTENT_BYTES = 512 * 1024;

const FORMATS: Record<string, { format: string; readable: boolean }> = {
  '.md': { format: 'markdown', readable: true },
  '.txt': { format: 'text', readable: true },
  '.pdf': { format: 'pdf', readable: false },
  '.docx': { format: 'docx', readable: false },
  '.xlsx': { format: 'xlsx', readable: false },
  '.pptx': { format: 'pptx', readable: false },
};

/** A name replaced by a link fails to open, and a pipe doesn't block. Windows has neither flag. */
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * Reads a file's details and text through one handle, so both come from the
 * same file even if the name is replaced meanwhile. Null when it can't be
 * opened or isn't a regular file.
 */
async function readDocument(file: string, readable: boolean): Promise<{ stat: fs.Stats; content: string } | null> {
  const handle = await fs.promises.open(file, OPEN_FLAGS).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const content = readable && stat.size <= MAX_CONTENT_BYTES ? await handle.readFile('utf8').catch(() => '') : '';
    return { stat, content };
  } catch {
    return null;
  } finally {
    await handle.close().catch((): void => undefined);
  }
}

/** The folder's real path, or null when it is missing or is a link to somewhere else. */
async function realFolder(repoPath: string, folder: string): Promise<string | null> {
  try {
    const root = await fs.promises.realpath(repoPath);
    const real = await fs.promises.realpath(path.join(repoPath, folder));
    return real.toLowerCase() === path.join(root, folder).toLowerCase() ? real : null;
  } catch {
    return null;
  }
}

export async function repositoryDocuments(
  repoPath: string | null | undefined,
  { webUrl, exclude = [], id }: RepositoryDocumentOptions,
): Promise<RepositoryDocument[]> {
  if (!repoPath || !path.isAbsolute(repoPath)) return [];
  // Compared without case: macOS opens `README.md` for a file named `readme.md`.
  const excluded = new Set(exclude.map((file) => path.resolve(file).toLowerCase()));
  const documents: RepositoryDocument[] = [];

  for (const folder of ['', 'docs']) {
    const directory = await realFolder(repoPath, folder);
    if (!directory) continue;
    const entries = await fs.promises.readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (documents.length >= MAX_DOCUMENTS) return documents;
      const kind = FORMATS[path.extname(entry.name).toLowerCase()];
      const file = path.join(repoPath, folder, entry.name);
      // Links are skipped: one could point outside the repository.
      if (!kind || !entry.isFile() || excluded.has(path.resolve(file).toLowerCase())) continue;
      const document = await readDocument(path.join(directory, entry.name), kind.readable);
      if (!document) continue;
      const relative = [folder, entry.name].filter(Boolean).join('/');
      documents.push({
        id: id(file),
        title: relative,
        path: file,
        url: webUrl ? `${webUrl.replace(/\.git$/, '')}/blob/HEAD/${relative.split('/').map(encodeURIComponent).join('/')}` : '',
        format: kind.format,
        content: document.content,
        created: document.stat.birthtime,
        updated: document.stat.mtime,
        createdBy: null,
      });
    }
  }
  return documents;
}
