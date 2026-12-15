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

export async function repositoryDocuments(
  repoPath: string | null | undefined,
  { webUrl, exclude = [], id }: RepositoryDocumentOptions,
): Promise<RepositoryDocument[]> {
  if (!repoPath || !path.isAbsolute(repoPath)) return [];
  // Compared without case: macOS opens `README.md` for a file named `readme.md`.
  const excluded = new Set(exclude.map((file) => path.resolve(file).toLowerCase()));
  const documents: RepositoryDocument[] = [];

  for (const folder of ['', 'docs']) {
    const entries = await fs.promises.readdir(path.join(repoPath, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (documents.length >= MAX_DOCUMENTS) return documents;
      const kind = FORMATS[path.extname(entry.name).toLowerCase()];
      const file = path.join(repoPath, folder, entry.name);
      // Links are skipped: one could point outside the repository.
      if (!kind || !entry.isFile() || excluded.has(path.resolve(file).toLowerCase())) continue;
      const stat = await fs.promises.stat(file).catch(() => null);
      if (!stat) continue;
      const readable = kind.readable && stat.size <= MAX_CONTENT_BYTES;
      const relative = [folder, entry.name].filter(Boolean).join('/');
      documents.push({
        id: id(file),
        title: relative,
        path: file,
        url: webUrl ? `${webUrl.replace(/\.git$/, '')}/blob/HEAD/${relative.split('/').map(encodeURIComponent).join('/')}` : '',
        format: kind.format,
        content: readable ? await fs.promises.readFile(file, 'utf8').catch(() => '') : '',
        created: stat.birthtime,
        updated: stat.mtime,
        createdBy: null,
      });
    }
  }
  return documents;
}
