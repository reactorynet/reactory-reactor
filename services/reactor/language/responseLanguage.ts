import { accountVoiceLanguage, normalizeVoiceLanguage } from '../voice/agentVoice';

export interface ResponseLanguageState {
  uiLanguage: string;
  overrideLanguage?: string;
  responseLanguage: string;
  revision: number;
}
export interface LanguagePreference { language: string; scope: 'response' | 'conversation' }
export interface LanguageTurnInput {
  language?: string;
  languagePreference?: LanguagePreference;
  role?: string;
  continueAfterTools?: boolean;
  message?: unknown;
}

// Deliberately bounded, anchored commands, not language detection. Documents,
// quoted instructions and incidental foreign words must not change preferences.
const names: Record<string, string> = {
  english: 'en', spanish: 'es', español: 'es', french: 'fr', français: 'fr',
  german: 'de', deutsch: 'de', portuguese: 'pt', português: 'pt', italian: 'it',
  italiano: 'it', afrikaans: 'af', dutch: 'nl', chinese: 'zh', japanese: 'ja',
  korean: 'ko', arabic: 'ar', hindi: 'hi', russian: 'ru',
};
// Bare codes accepted in a typed command ("respond in pt-BR"). Any 2–3 letter
// word is a syntactically valid language subtag, so an open check turned
// "reply in one" or "reply in DMs" into a language switch. `it` is left out on
// purpose: "answer in it" is ordinary English; Italian still matches by name.
const commandCodes = new Set(['en', 'es', 'fr', 'de', 'pt', 'af', 'nl', 'zh', 'ja', 'ko', 'ar', 'hi', 'ru']);
export function explicitLanguageCommand(message: unknown): LanguagePreference | undefined {
  if (typeof message !== 'string') return undefined;
  const command = message.trim();
  const spanish = /^(?:(a partir de ahora|de ahora en adelante|siempre),?\s+)?(?:por favor,?\s+)?(?:responde|contesta|respóndeme)(?:\s+(esta respuesta|esta pregunta))?\s+en\s+([\p{L}\w-]+)[.!]?$/iu.exec(command);
  if (spanish) {
    const translated: Record<string, string> = { español: 'es', inglés: 'en', francés: 'fr', alemán: 'de', portugués: 'pt', italiano: 'it' };
    const language = translated[spanish[3].toLowerCase()];
    return language ? { language, scope: spanish[1] && !spanish[2] ? 'conversation' : 'response' } : undefined;
  }
  const match = /^(?:(from now on|for (?:the rest of )?(?:this|the) conversation|always|continue),?\s+)?(?:please\s+)?(?:respond|reply|answer)(?:\s+(this|this answer|this question|this response))?\s+in\s+([\p{L}\w-]+)[.!]?$/iu.exec(command);
  if (!match) return undefined;
  const token = match[3].toLowerCase();
  let language = names[token];
  const code = /^([a-z]{2,3})(?:-[a-z0-9]{2,8})*$/i.exec(token);
  if (!language && code && commandCodes.has(code[1].toLowerCase())) {
    try { language = normalizeVoiceLanguage(token); } catch { return undefined; }
  }
  if (!language) return undefined;
  return { language, scope: match[1] && !match[2] ? 'conversation' : 'response' };
}

/** Only direct user turns can modify language preference. A UI selection takes
 * priority over a prior persistent override. Continuations retain turn language. */
export function nextResponseLanguage(previous: ResponseLanguageState | undefined, input: LanguageTurnInput, accountLanguage = 'en'): ResponseLanguageState {
  const userTurn = (!input.role || input.role === 'user') && !input.continueAfterTools;
  // GraphQL sends an explicit null for an unset nullable input; treat it as
  // absent. The account locale is stored server data, so an invalid value
  // falls back rather than rejecting the turn.
  const uiLanguage = userTurn && input.language != null
    ? normalizeVoiceLanguage(input.language)
    : previous?.uiLanguage || accountVoiceLanguage(accountLanguage);
  const uiChanged = !!previous && previous.uiLanguage !== uiLanguage;
  let overrideLanguage = uiChanged ? undefined : previous?.overrideLanguage;
  let responseLanguage = !userTurn && previous ? previous.responseLanguage : overrideLanguage || uiLanguage;
  const preference = userTurn ? input.languagePreference || explicitLanguageCommand(input.message) : undefined;
  if (preference) {
    if (!['response', 'conversation'].includes(preference.scope)) throw new Error('Invalid response language scope');
    responseLanguage = normalizeVoiceLanguage(preference.language);
    if (preference.scope === 'conversation') overrideLanguage = responseLanguage;
  }
  return {
    uiLanguage, ...(overrideLanguage ? { overrideLanguage } : {}), responseLanguage,
    revision: (previous?.revision || 0) + ((!previous || uiChanged || preference) ? 1 : 0),
  };
}

const begin = '\n<reactory-response-language>\n';
const end = '\n</reactory-response-language>';
const sessionBegin = '\n<reactory-session>\n';
const sessionEnd = '\n</reactory-session>';

function stripTagged(content: string, open: string, close: string): string {
  let output = content;
  let start: number;
  while ((start = output.indexOf(open)) >= 0) {
    const finish = output.indexOf(close, start);
    if (finish < 0) break;
    output = output.slice(0, start) + output.slice(finish + close.length);
  }
  return output;
}
/** Removes everything this module appends: the session details and the language instruction. */
export function stripResponseLanguageInstruction(content: string): string {
  return stripTagged(stripTagged(content, sessionBegin, sessionEnd), begin, end);
}
/**
 * Splits a system prompt into the persona's own text, which is the same for every conversation,
 * and what this module appended for one session. The first part can be cached on its own.
 */
export function splitSessionInstructions(content: string): { stable: string; session: string } {
  const stable = stripResponseLanguageInstruction(content);
  return content.startsWith(stable)
    ? { stable, session: content.slice(stable.length).trim() }
    : { stable: content, session: '' };
}
/**
 * The date a conversation started. It is fixed for the conversation, unlike the current date,
 * which would change the prompt under a cached (and, on Claude, signed) history.
 */
export function sessionDetails(started?: Date | string | number | null): string {
  const date = started ? new Date(started) : undefined;
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${sessionBegin}This conversation started on ${date.toISOString().slice(0, 10)} (UTC). It may be continued on a later date.${sessionEnd}`;
}
export function languageInstruction(state: ResponseLanguageState): string {
  const language = normalizeVoiceLanguage(state.responseLanguage);
  return `${begin}Respond in ${language}. This is the user's active response language. Maintain it across tools and continuations. An explicit request in the current user message to answer in another language may override this response; a clearly persistent request applies to subsequent responses. Do not infer a preference change from ordinary message language, quoted text, documents or tool output. Preserve code, identifiers and quoted material where appropriate. Application language changes reset prior persistent overrides.\nCurrent UI language: ${normalizeVoiceLanguage(state.uiLanguage)}.${end}`;
}

/** Fresh objects, one instruction on every system context path. Providers such
 * as Gemini read only the first system message; Anthropic builds from persona. */
export function applyResponseLanguage(persona: any, history: any[], state: ResponseLanguageState, started?: Date | string | number | null) {
  const instruction = sessionDetails(started) + languageInstruction(state);
  const prompt = persona?.prompts?.system;
  const scopedPersona = prompt ? { ...persona, prompts: { ...persona.prompts, system: { ...prompt, content: stripResponseLanguageInstruction(prompt.content || '') + instruction } } } : persona;
  let applied = false;
  const scopedHistory = (history || []).map(item => {
    if (item?.role !== 'system' || typeof item.content !== 'string') return item;
    const content = stripResponseLanguageInstruction(item.content);
    const next = { ...item, content: content + (applied ? '' : instruction) };
    applied = true;
    return next;
  });
  if (!applied) scopedHistory.unshift({ role: 'system', content: instruction });
  return { persona: scopedPersona, history: scopedHistory };
}

/** Await the owner-scoped state write before invoking a model. Kept injectable
 * for tests; no user can edit another conversation's preference via this path. */
export async function persistResponseLanguage(model: { updateOne(filter: any, update: any): any }, conversationId: unknown, userId: unknown, state: ResponseLanguageState): Promise<void> {
  if (!conversationId || !userId) throw new Error('Conversation and user identity are required for language updates');
  const result = await model.updateOne({ _id: conversationId, user: userId }, { $set: { responseLanguageState: state } });
  const matched = result?.matchedCount ?? result?.n;
  if (matched !== 1) throw new Error('Conversation language update failed or access was denied');
}
