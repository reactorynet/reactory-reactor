import fs from 'fs';
import path from 'path';
import { parse } from 'graphql';
import ts from 'typescript';
const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
const calls = (file: string, name: string) => {
  const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast).endsWith(name)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return { ast, found };
};
describe('language pipeline integration wiring', () => {
  it('passes a generation snapshot to all four provider initializers', () => {
    const { ast, found } = calls('services/reactor/ReactorConversationService.ts', '.initialize');
    const providerCalls = found.filter(call => /this\.(openaiService|googleAIService|anthropicService|ollamaService)\.initialize/.test(call.expression.getText(ast)));
    for (const provider of ['openaiService', 'googleAIService', 'anthropicService', 'ollamaService']) {
      expect(providerCalls.some(call => call.expression.getText(ast).includes(provider) && call.arguments[2]?.getText(ast) === 'chatArgs.responseLanguageState')).toBe(true);
    }
  });
  it('writes language state at session creation and before provider invocation', () => {
    const source = read('services/reactor/ReactorConversationService.ts');
    const { found } = calls('services/reactor/ReactorConversationService.ts', 'persistResponseLanguage');
    expect(found).toHaveLength(2);
    const send = source.slice(source.indexOf('private async sendMessageUnlocked'), source.indexOf('private async processAIResponse'));
    expect(send.indexOf('await persistResponseLanguage')).toBeLessThan(send.indexOf('let response = await this.executeProviderChat'));
    expect(send).toContain('previousLanguageState?.responseLanguage');
  });
  it('exposes additive language contracts in parseable GraphQL schemas', () => {
    for (const file of ['graphql/schema/ReactorChat.graphql', 'graphql/schema/ReactorPersona.graphql']) expect(() => parse(read(file))).not.toThrow();
    const chat = parse(read('graphql/schema/ReactorChat.graphql'));
    const send: any = chat.definitions.find((definition: any) => definition.name?.value === 'ReactorSendMessageInput');
    expect(send.fields.map((field: any) => field.name.value)).toEqual(expect.arrayContaining(['language', 'languagePreference']));
  });
  it('stamps provider SSE completion frames, and the response stored with the turn', () => {
    for (const provider of ['OpenAIService', 'GoogleAIService', 'OllamaAIService', 'AnthropicService']) {
      expect(read(`services/reactor/providers/${provider}.ts`)).toContain('(completionEvent.data as any).responseLanguage = this.responseLanguageState?.responseLanguage');
    }
    // The providers return a turn and the conversation service saves it. The behaviour is tested
    // in ReactorConversationService.toolIterationTruncation.test.ts.
    const source = read('services/reactor/ReactorConversationService.ts');
    const save = source.slice(source.indexOf('private async processAIResponse'));
    const stamp = save.indexOf('response.responseLanguage = responseLanguage');
    expect(stamp).toBeGreaterThan(-1);
    expect(stamp).toBeLessThan(save.indexOf('$push: { history: assistantHistoryItem }'));
  });
  it('uses response language for speech and exposes historical language from stored provider responses', () => {
    expect(read('graphql/resolvers/ReactorChat.ts')).toContain('language: chatResponse?.responseLanguage || args.input.language');
    expect(read('services/reactor/ReactorConversationMessageService.ts')).toContain('responseLanguage: (row.providerResponse as any)?.responseLanguage');
  });
});
