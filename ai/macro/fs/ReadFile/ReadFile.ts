import os from 'os';
import pathModule from 'path';
import { promises as fs, readFileSync } from 'fs';
import logger from '@reactory/server-core/logging';
import { ChatState, Macro, MacroComponentDefinition } from '@reactory/server-modules/reactory-reactor/ai/openai/types/chat';
import { ReadFileProps, ReadFileResult } from '../types';
import { MacroErrorCode } from '../../errors';

/** Extensions that are always binary, whatever their first bytes look like. */
const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'avif',
  'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'jar', 'war',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'mp4', 'm4a', 'mov', 'avi', 'mkv', 'wav', 'ogg', 'webm', 'flac',
  'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a', 'class', 'wasm', 'pyc',
  'sqlite', 'db', 'parquet', 'xlsx', 'docx', 'pptx',
]);

/**
 * Is this file binary? By extension, or by a NUL byte in its first 8,000 bytes, which is the
 * test git uses. UTF-16 text also has NUL bytes and is treated as binary; it is rare here and
 * decoding it as UTF-8 would not have worked either.
 */
export function isBinaryFile(bytes: Buffer, filePath: string): boolean {
  const extension = pathModule.extname(filePath).slice(1).toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) return true;
  return bytes.subarray(0, 8000).includes(0);
}

export const ReadFile: Macro<ReadFileResult, ReadFileProps> = async (
  props: ReadFileProps,
  state: ChatState): Promise<ReadFileResult> => {
  const { path, id } = props;
  let targetPath = path?.trim();
  
  if (!targetPath) {
    return {
      success: false,
      error: 'No path provided',
      errorCode: MacroErrorCode.VALIDATION_REQUIRED_PARAM,
      tool: 'readFile',
      params: props
    };
  }

  // Security: Normalize path first, then check for traversal
  if (targetPath.startsWith("~")) targetPath = targetPath.replace("~", os.homedir());
  
  const WORKING_FOLDER = process.cwd();
  const HOME_FOLDER = os.homedir();
  
  // Resolve relative paths against the working folder
  if (!pathModule.isAbsolute(targetPath)) {
    targetPath = pathModule.resolve(WORKING_FOLDER, targetPath);
  }
  
  // Normalize to remove any ./ or ../ segments
  targetPath = pathModule.normalize(targetPath);
  
  // Security: Reject path traversal after normalization
  if (targetPath.includes('..')) {
    return {
      success: false,
      error: 'Operation not allowed. Path traversal detected.',
      errorCode: MacroErrorCode.IO_PATH_TRAVERSAL,
      tool: 'readFile',
      params: props
    };
  }
  
  // Resolve symlinks to get the real path, preventing symlink-based traversal
  try {
    targetPath = await fs.realpath(targetPath);
  } catch {
    // A missing file has no real path: continue with the normalized one, and the open below
    // reports it as not found.
  }
  
  if (!targetPath.startsWith(HOME_FOLDER)) {
    return {
      success: false,
      error: 'Operation not allowed. You can only read files in your home directory',
      errorCode: MacroErrorCode.IO_PERMISSION_DENIED,
      tool: 'readFile',
      params: props
    };
  }

  // One descriptor for the checks and the read. Checking the path and then reading it by path
  // again let the file be swapped in between (CodeQL js/file-system-race): the size and type
  // checks would describe one file and the content come from another.
  let handle: fs.FileHandle | undefined;
  try {
    try {
      handle = await fs.open(targetPath, 'r');
    } catch (openError: any) {
      if (openError?.code === 'ENOENT') {
        return {
          success: false,
          error: `File not found: ${targetPath}`,
          errorCode: MacroErrorCode.IO_NOT_FOUND,
          tool: 'readFile',
          params: props
        };
      }
      throw openError;
    }

    // Get file stats for metadata
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return {
        success: false,
        error: `Not a file: ${targetPath}`,
        tool: 'readFile',
        params: props
      };
    }

    const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB limit
    const tooLarge = (size: number) => ({
      success: false,
      error: `File too large. Maximum size is 10MB. File size: ${(size / 1024 / 1024).toFixed(2)}MB`,
      tool: 'readFile',
      params: props
    });
    if (stats.size > MAX_FILE_SIZE) {
      return tooLarge(stats.size);
    }

    // Read file content. A file still being written can grow after the stat.
    const bytes = await handle.readFile();
    if (bytes.length > MAX_FILE_SIZE) {
      return tooLarge(bytes.length);
    }
    const mime = targetPath.split('.').pop() || 'txt';

    // A binary file decoded as UTF-8 is replacement characters and control characters: no use
    // to a model, about one token a character, and its NUL bytes cannot be stored in Postgres.
    // One PNG read this way filled half a 1M-token window and broke the session that read it.
    // Return what the file is and leave its bytes out of the result and out of chat state.
    if (isBinaryFile(bytes, targetPath)) {
      if (!state.vars) {
        state.vars = {};
      }
      state.vars.lastReadFile = {
        path: targetPath,
        size: stats.size,
        mimeType: mime,
        binary: true,
        lastModified: stats.mtime
      };
      logger.info(`ReadFile macro skipped binary content: ${targetPath} by user: ${state.user?.id || 'unknown'}`);
      return {
        success: true,
        data: {
          content: '',
          codeBlock: '',
          metadata: {
            path: targetPath,
            size: stats.size,
            sizeFormatted: `${(stats.size / 1024).toFixed(2)}KB`,
            mimeType: mime,
            lastModified: stats.mtime,
            created: stats.birthtime,
            binary: true
          }
        },
        tool: 'readFile',
        params: props,
        instructions: `${targetPath} is a binary file (${mime}, ${stats.size} bytes), so its contents are not returned as text. Tell the user if they expected to read it, or use a tool that understands this format.`
      };
    }

    const data = bytes.toString('utf-8');
    const idAttribute = id ? ` id="${id}"` : '';
    
    // Create markdown code block
    const codeBlock = `\`\`\`${mime}${idAttribute}\n${data.toString()}\n\`\`\``;

    // Store in chat state for AI reference
    if (!state.vars) {
      state.vars = {};
    }
    state.vars.lastReadFile = {
      path: targetPath,
      content: data,
      size: stats.size,
      mimeType: mime,
      lastModified: stats.mtime
    };

    // Log access for security
    logger.info(`ReadFile macro accessed: ${targetPath} by user: ${state.user?.id || 'unknown'}`);

    return {
      success: true,
      data: {
        content: data,
        codeBlock: codeBlock,
        metadata: {
          path: targetPath,
          size: stats.size,
          sizeFormatted: `${(stats.size / 1024).toFixed(2)}KB`,
          mimeType: mime,
          lastModified: stats.mtime,
          created: stats.birthtime
        }
      },
      tool: 'readFile',
      params: props,
      instructions: ``
    };

  } catch (err) {
    logger.error(`Error reading file at ${targetPath}:`, err);
    return {
      success: false,
      error: `Failed to read file: ${err.message}`,
      tool: 'readFile',
      params: props
    };
  } finally {
    await handle?.close().catch((): void => undefined);
  }
};

export const ReadFileComponentRegister: MacroComponentDefinition<typeof ReadFile> = {
  component: ReadFile,
  name: 'readFile',
  nameSpace: 'reactor-macros',
  version: '1.0.0',
  category: 'File System',
  description: readFileSync(require.resolve('./readme.md'), 'utf-8').toString(),
  features: [],
  roles: ['DEVELOPER', 'ADMIN'],
  stem: 'file',
  tags: ['macro', 'file', 'read'],
  tools: [{
    type: "function",
    safeForAutoExecution: true,
    category: 'File System',
    function: {
      name: "readFile",
      description: "Reads a file and returns its content with metadata in a structured format for AI processing",
      icon: "description",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "The file path to read"
          },
          id: {
            type: "string",
            description: "Optional ID for the code block"
          }
        },
        required: ["path"]
      }
    }
  }]
};
