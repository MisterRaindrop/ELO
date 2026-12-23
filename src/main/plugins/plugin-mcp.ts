import { z } from "zod";
import type { PluginToolInputSchema } from "../../shared/plugins/plugin-manifest";

type Property = PluginToolInputSchema["properties"][string];

/**
 * The MCP SDK (1.32) takes a zod shape, not JSON Schema, for a tool's arguments; this turns the
 * manifest's small JSON Schema subset into one. Unknown arguments are dropped by zod's default
 * object parsing; types, enums and bounds are enforced before the worker sees the call.
 */
export function pluginToolShape(schema: PluginToolInputSchema): z.ZodRawShape {
  const required = new Set(schema.required ?? []);
  const shape: Record<string, z.ZodType> = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    const field = describe(propertySchema(property), property.description);
    shape[name] = required.has(name) ? field : field.optional();
  }
  return shape;
}

function propertySchema(property: Property): z.ZodType {
  switch (property.type) {
    case "string": {
      if (property.enum) return z.enum(property.enum as [string, ...string[]]);
      let value = z.string();
      if (property.maxLength !== undefined) value = value.max(property.maxLength);
      return value;
    }
    case "integer":
    case "number": {
      let value = property.type === "integer" ? z.number().int() : z.number();
      if (property.minimum !== undefined) value = value.min(property.minimum);
      if (property.maximum !== undefined) value = value.max(property.maximum);
      return value;
    }
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(z.string()).max(1_000);
  }
}

function describe(schema: z.ZodType, description: string | undefined): z.ZodType {
  return description ? schema.describe(description) : schema;
}
