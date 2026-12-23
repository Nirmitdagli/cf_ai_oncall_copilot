import { z } from "zod";
import { MODEL } from "./shared";

/** JSON Schema for Workers AI response_format (without the $schema marker). */
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

/**
 * Call Llama 3.3 on Workers AI in JSON mode and validate with zod.
 * Throws on unparseable or invalid output, so callers can retry instead of saving junk.
 */
export async function askJson<S extends z.ZodType>(
  ai: Ai,
  system: string,
  user: string,
  schema: S,
  maxTokens = 900
): Promise<z.infer<S>> {
  const res = await ai.run(MODEL, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user }
    ],
    response_format: { type: "json_schema", json_schema: jsonSchemaOf(schema) },
    max_tokens: maxTokens,
    temperature: 0.2
  });
  const raw: unknown = (res as { response?: unknown }).response;
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  return schema.parse(value);
}
