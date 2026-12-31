import { promises as fs, existsSync } from 'fs';
import pathModule from 'path';
import { CreateModuleStructureProps } from '../types';
import { ChatState, Macro, MacroComponentDefinition } from '@reactory/server-modules/reactory-reactor/ai/openai/types/chat';
import logger from '@reactory/server-core/logging';
import { guardWritePath } from '../workflowTreeGuard';

/**
 * The services `createModuleStructure` may ask for file content, by id. A
 * generator is called as `generate(path)` with the caller's context, so only
 * services built for that are listed; any other id is refused, as the `svc`
 * macro refuses methods outside its allow-list. No shipped service is a file
 * content generator yet, so the list is empty.
 */
export const CONTENT_GENERATOR_ALLOW_LIST: readonly string[] = [];

interface ContentGeneratorMap {
  pattern: RegExp;
  generatorId: string;
}

export const CreateModuleStructure: Macro<string, CreateModuleStructureProps> = async (
  props: CreateModuleStructureProps,
  state: ChatState
): Promise<string> => {
  const { fileStructure, contentGenerators = [] } = props;
  if (!Array.isArray(fileStructure)) {
    return 'First argument must be an array of file paths';
  }
  let generatorMaps: ContentGeneratorMap[] = [];
  if (contentGenerators) {
    try {
      if (typeof contentGenerators === 'string') {
        generatorMaps = JSON.parse(contentGenerators);
      } else if (Array.isArray(contentGenerators)) {
        generatorMaps = contentGenerators.map(gen => ({
          pattern: new RegExp(gen.pattern),
          generatorId: gen.generatorId
        }));
      }
    } catch (err) {
      logger.error('Error parsing content generators:', err);
      return 'Error parsing content generators';
    }
  }
  const results: string[] = [];
  for (const requested of fileStructure) {
    try {
      // Created exactly at the resolved path that was judged.
      const guarded = guardWritePath(requested, 'create');
      if (guarded.ok === false) {
        results.push(`❌ ${guarded.reason}`);
        continue;
      }
      const path = guarded.path;
      const dirPath = pathModule.dirname(path);
      if (!existsSync(dirPath)) {
        await fs.mkdir(dirPath, { recursive: true });
        results.push(`✅ Created directory: ${dirPath}`);
      }
      let content = '';
      let contentGenerated = false;
      for (const generator of generatorMaps) {
        if (generator.pattern.test(path)) {
          if (!CONTENT_GENERATOR_ALLOW_LIST.includes(generator.generatorId)) {
            results.push(`❌ ${generator.generatorId} is not a content generator this tool may call; ${path} was created empty.`);
            continue;
          }
          try {
            const generatorFunc = state.context.getService<any>(generator.generatorId);
            if (generatorFunc && typeof generatorFunc.generate === 'function') {
              content = await generatorFunc.generate(path);
              contentGenerated = true;
              break;
            }
          } catch (err) {
            logger.error(`Error calling content generator for ${path}:`, err);
            results.push(`❌ Error generating content for ${path}: ${err.message}`);
          }
        }
      }
      await fs.writeFile(path, content, 'utf-8');
      results.push(`✅ Created file: ${path}${contentGenerated ? ' with generated content' : ''}`);
    } catch (err) {
      logger.error(`Error creating file/directory at ${requested}:`, err);
      results.push(`❌ Error: ${err.message}`);
    }
  }
  return results.join('\n');
};

export const CreateModuleStructureComponentRegister: MacroComponentDefinition<typeof CreateModuleStructure> = {
  component: CreateModuleStructure,
  name: 'createModuleStructure',  
  nameSpace: 'reactor-macros',
  version: '1.0.0',
  description: '', // Should import readme if needed
  features: [],
  stem: 'module',
  roles: ['DEVELOPER', 'ADMIN'],
  tags: ['macro', 'module', 'structure', 'create', 'generator'],
  tools: [{
    type: "function",
    function: {
      name: "createModuleStructure",
      description: "Creates a new module file structure with optional content generation",
      icon: "architecture",
      parameters: {
        type: "object",
        properties: {
          fileStructure: {
            type: "array",
            description: "Array of file paths to create",
            items: {
              type: "string"
            }
          },
          contentGenerators: {
            type: "array",
            description: "Optional array of objects mapping regex patterns to generator function IDs",
            items: {
              type: "object",
              properties: {
                pattern: {
                  type: "string",
                  description: "Regex pattern to match file paths"
                },
                generatorId: {
                  type: "string", 
                  description: "Generator function ID"
                }
              }
            }
          }
        },
        required: ["fileStructure"]
      }
    }
  }]
};
