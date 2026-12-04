// The Responses function-tool contract. Inspect the JSON that crossed the HTTP boundary,
// including conditional tools and parameter variants assembled for that particular run.
type ObjectSchema = Record<string, unknown>;
const object = (value: unknown): value is ObjectSchema => !!value && typeof value === "object" && !Array.isArray(value);
const types = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

export function strictProblems(schema: unknown, path: string): string[] {
  if (!object(schema)) return [path + ": expected a schema object"];
  const problems: string[] = [];
  const problem = (why: string) => problems.push(path + ": " + why);
  const visit = (child: unknown, key: string) => problems.push(...strictProblems(child, path + "/" + key));
  const alternatives = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
  if (!alternatives.length && !schema.anyOf && schema.enum === undefined && schema.const === undefined && schema.$ref === undefined) problem("missing type");
  if (alternatives.some(type => !types.has(String(type)))) problem("unknown type");
  if (alternatives.length > 1 && alternatives.includes("object")) problem("object in a type union");
  for (const key of ["allOf", "oneOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas"]) {
    if (key in schema) problem("unsupported keyword " + key);
  }
  if ("anyOf" in schema) {
    if (!Array.isArray(schema.anyOf) || !schema.anyOf.length) problem("empty or invalid anyOf");
    else schema.anyOf.forEach((child, i) => visit(child, "anyOf/" + i));
  }
  if (object(schema.$defs)) for (const [name, child] of Object.entries(schema.$defs)) visit(child, "$defs/" + name);
  if (alternatives.includes("object")) {
    if (!object(schema.properties)) problem("missing properties");
    if (schema.additionalProperties !== false) problem("additionalProperties must be false");
    const keys = Object.keys(schema.properties ?? {});
    const required = schema.required;
    if (!Array.isArray(required) || required.length !== keys.length || keys.some(key => !required.includes(key))) problem("every property must be required");
    for (const [name, child] of Object.entries(schema.properties ?? {})) visit(child, "properties/" + name);
  }
  if (alternatives.includes("array")) visit(schema.items, "items");
  return problems;
}

export function toolTableProblems(table: unknown): string[] {
  if (!Array.isArray(table)) return ["expected a tools array"];
  const names = new Set<string>();
  const errors: string[] = [];
  for (const [i, tool] of table.entries()) {
    const name = tool?.name ?? String(i);
    if (tool?.type !== "function" || tool.strict !== true || typeof tool.name !== "string" || names.has(name)) errors.push(name + ": invalid or duplicate function tool");
    names.add(name);
    if (tool?.parameters?.type !== "object" || tool.parameters.anyOf !== undefined) errors.push(name + ": root parameters must be an object");
    errors.push(...strictProblems(tool?.parameters, name));
  }
  return errors;
}
