export interface OrderedMcpTool {
  readonly description: string;
  readonly name: string;
  /** Lower values register first; names provide a deterministic tie-breaker. */
  readonly order: number;
  readonly title: string;
}

export interface McpToolRegistry<Tool extends OrderedMcpTool> {
  readonly tools: readonly Readonly<Tool>[];
  get(name: string): Readonly<Tool> | undefined;
  registerWith(registerTool: (tool: Readonly<Tool>) => void): void;
}

export class ToolRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolRegistryError";
  }
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function validateTool(tool: OrderedMcpTool): void {
  if (!/^[a-z][a-z0-9_]{1,63}$/u.test(tool.name)) {
    throw new ToolRegistryError(`Tool name ${JSON.stringify(tool.name)} is not a valid MCP name`);
  }
  if (tool.title.trim().length === 0) {
    throw new ToolRegistryError(`Tool ${tool.name} must have a title`);
  }
  if (tool.description.trim().length === 0) {
    throw new ToolRegistryError(`Tool ${tool.name} must have a description`);
  }
  if (!Number.isSafeInteger(tool.order) || tool.order < 0) {
    throw new ToolRegistryError(`Tool ${tool.name} order must be a non-negative safe integer`);
  }
}

/**
 * Takes an immutable snapshot, rejects duplicate names, and canonicalizes registration order. The
 * result does not depend on module evaluation order or on the input collection's insertion order.
 */
export function createToolRegistry<const Tool extends OrderedMcpTool>(
  definitions: Iterable<Tool>
): Readonly<McpToolRegistry<Tool>> {
  const names = new Set<string>();
  const tools: Readonly<Tool>[] = [];
  for (const definition of definitions) {
    validateTool(definition);
    if (names.has(definition.name)) {
      throw new ToolRegistryError(`Tool name ${definition.name} is registered more than once`);
    }
    names.add(definition.name);
    tools.push(Object.freeze({ ...definition }));
  }
  tools.sort((left, right) => left.order - right.order || compareText(left.name, right.name));
  const frozenTools = Object.freeze([...tools]);
  const byName = new Map(frozenTools.map((tool) => [tool.name, tool] as const));

  return Object.freeze({
    get(name: string): Readonly<Tool> | undefined {
      return byName.get(name);
    },
    registerWith(registerTool: (tool: Readonly<Tool>) => void): void {
      for (const tool of frozenTools) registerTool(tool);
    },
    tools: frozenTools
  });
}
