import { BUILTIN_TOOL_NAMES } from '../../../../shared/tools';
import type { BuiltinToolName } from '../../../../shared/tools';
import { TOOL_COPY } from '../bots/botCopy';

/** A tool's name as the owner knows it from the Bots page. A connector's tool keeps its own name. */
export function toolLabel(name: string): string {
  return (BUILTIN_TOOL_NAMES as readonly string[]).includes(name) ? TOOL_COPY[name as BuiltinToolName].label : name;
}
