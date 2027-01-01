import { promises as fs } from 'fs';
import { MakeDirectoryProps } from '../types';
import { ChatState, Macro, MacroComponentDefinition } from '@reactory/server-modules/reactory-reactor/ai/openai/types/chat';
import logger from '@reactory/server-core/logging';
import { guardWritePath } from '../workflowTreeGuard';

export const MakeDirectory: Macro<string, MakeDirectoryProps> = async (
  props: MakeDirectoryProps,
  state: ChatState
) => {    
  let response = '';
  const { paths } = props;
  for(const path of paths) {
    try {
      // Created exactly at the resolved path that was judged: no folder on the way.
      const guarded = guardWritePath(typeof path === 'string' ? path.trim() : path, 'create the directory');
      if (guarded.ok === false) {
        response += `❗ ${path}: ${guarded.reason}\n`;
        continue;
      }
      await fs.mkdir(guarded.path, { recursive: true });
      response += `✅ ${path}\n`;
    } catch (err) {
      logger.error(`Error creating directory ${path}:`, err);
      response += `❗ ${path}\n`;
    }
  }
  return response;  
};

export const MakeDirectoryComponentRegister: MacroComponentDefinition<typeof MakeDirectory> = { 
  component: MakeDirectory,
  name: 'mkdir',
  nameSpace: 'reactor-macros',
  version: '1.0.0',
  description: '', // Should import readme if needed
  features: [],
  stem: 'mkdir',
  roles: ['DEVELOPER', 'ADMIN'],
  tags: ['macro', 'file', 'create', 'make', 'dir', 'folder'],
  tools: [{
    type: "function",
    function: {
      name: "mkdir",
      description: "Creates directories at the specified paths",
      icon: "create_new_folder",
      parameters: {
        type: "object",
        properties: {
          paths: {
            type: "array",
            description: "Array of directory paths to create",
            items: {
              type: "string"
            }
          }
        },
        required: ["paths"]
      }
    }
  }]
};
