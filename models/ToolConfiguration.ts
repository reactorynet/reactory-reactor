import mongoose, { Document, Schema } from 'mongoose';

/**
 * A database-backed tool configuration override.
 *
 * One record per tool OR macro. The record carries only the fields an
 * administrator has overridden; anything absent falls back to `~/.reactor/tools.yaml`
 * and then to the definition on the tool itself. Database overrides take
 * precedence over the YAML file.
 *
 * `name` is the tool function name (e.g. `shell`, `readFile`) or the macro name
 * (e.g. `playwright`) — the same key `~/.reactor/tools.yaml` uses. `kind` is part
 * of the identity: the catalog has real collisions (macro `http` and tool `http`,
 * macro `get` and tool `get`, …) and both need their own override. The unique key
 * is therefore the pair `(name, kind)`, never `name` alone.
 */
export interface IToolConfigurationDocument extends Document {
  name: string;
  kind: 'tool' | 'macro';
  environment?: string;
  enabled?: boolean;
  roles?: string[];
  category?: string;
  description?: string;
  icon?: string;
  modes?: string[];
  safeForAutoExecution?: boolean;
  alias?: string;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ToolConfigurationSchema = new Schema<IToolConfigurationDocument>(
  {
    name: { type: String, required: true, index: true },
    kind: { type: String, enum: ['tool', 'macro'], default: 'tool', required: true },
    environment: { type: String },
    enabled: { type: Boolean },
    roles: { type: [String] },
    category: { type: String },
    description: { type: String },
    icon: { type: String },
    modes: { type: [String] },
    safeForAutoExecution: { type: Boolean },
    alias: { type: String },
    updatedBy: { type: String },
  },
  {
    collection: 'reactor_tool_configurations',
    timestamps: true,
  },
);

// One override per (name, kind). A name-only unique index let a macro override
// overwrite a same-named tool override.
ToolConfigurationSchema.index({ name: 1, kind: 1 }, { unique: true });

const ToolConfigurationModel = mongoose.models.ToolConfiguration
  ? (mongoose.models.ToolConfiguration as mongoose.Model<IToolConfigurationDocument>)
  : mongoose.model<IToolConfigurationDocument>('ToolConfiguration', ToolConfigurationSchema);

export default ToolConfigurationModel;
