/**
 * Where the files attached to a session go in a request.
 *
 * They used to follow the latest user message, so they moved every turn: each request differed
 * from the one before it at the previous user message, and a provider could reuse nothing after
 * that point. Attaching a file already stores a user message that names the file's id, so the
 * file now stays with that message.
 */

export interface PlacedFiles {
  /** Files by the index, in the history given, of the user message they belong to. */
  byMessage: Map<number, any[]>;
  /** Files no user message names: the attachment message was archived, or never written. */
  unnamed: any[];
}

const fileId = (file: any): string => {
  const id = file?._id ?? file?.id;
  return id === undefined || id === null ? '' : String(id);
};

const textOf = (content: any): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).join('\n');
  return typeof content?.text === 'string' ? content.text : '';
};

/** A message the user wrote, as opposed to a tool result carried in a user turn. */
const isUserMessage = (message: any): boolean =>
  message?.role === 'user' && !(message.tool_results?.length > 0) && !!message.content;

/** Finds the first user message that names each file. */
export function placeSessionFiles(history: any[] | undefined | null, files: any[] | undefined | null): PlacedFiles {
  const byMessage = new Map<number, any[]>();
  const unnamed: any[] = [];
  const attached = Array.isArray(files) ? files.filter(Boolean) : [];
  if (attached.length === 0) return { byMessage, unnamed };

  const texts = (history || []).map((message) => (isUserMessage(message) ? textOf(message.content) : ''));
  for (const file of attached) {
    const id = fileId(file);
    const index = id ? texts.findIndex((text) => text.includes(id)) : -1;
    if (index < 0) unnamed.push(file);
    else byMessage.set(index, [...(byMessage.get(index) || []), file]);
  }
  return { byMessage, unnamed };
}

/**
 * The same, for providers that send file contents: a file no message names goes to the first
 * user message, which only changes when the transcript is compacted. `unnamed` then holds files
 * only when the history has no user message at all.
 */
export function placeFileContents(history: any[] | undefined | null, files: any[] | undefined | null): PlacedFiles {
  const { byMessage, unnamed } = placeSessionFiles(history, files);
  const first = (history || []).findIndex(isUserMessage);
  if (unnamed.length === 0 || first < 0) return { byMessage, unnamed };
  byMessage.set(first, [...unnamed, ...(byMessage.get(first) || [])]);
  return { byMessage, unnamed: [] };
}

/**
 * The list that tells a model which files it can open with the readChatFile tool, or undefined
 * when there are none. Only files no message names need it: the attachment message carries the
 * same details, and a list in the system prompt changes the start of every later request.
 */
export function unnamedFilesNote(history: any[] | undefined | null, files: any[] | undefined | null): string | undefined {
  const { unnamed } = placeSessionFiles(history, files);
  if (unnamed.length === 0) return undefined;
  const list = unnamed.map((file) =>
    `- id: "${fileId(file)}", filename: "${file.filename}", path: "${file.path || 'N/A'}", type: "${file.mimetype || 'unknown'}", size: ${file.size || 0}`,
  ).join('\n');
  return `The user has the following files attached to this chat session. You can read their contents using the readChatFile tool with the file id.\n\nAttached files:\n${list}`;
}

/**
 * An id for a tool call or result stored without one. A random id changed the request on every
 * send; this one is the same for as long as the message is.
 */
export function fallbackToolId(message: any, index: number, position: number = 0): string {
  const id = String(message?.id ?? message?._id ?? '').replace(/[^A-Za-z0-9_-]/g, '');
  return `call_${(id || `m${index}`).slice(0, 48)}_${position}`;
}
