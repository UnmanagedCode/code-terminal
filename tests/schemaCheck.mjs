// The errors of `value` against a manifest `outputSchema`, for the vocabulary the manifest uses.
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

export function schemaErrors(schema, value, at = '$') {
  const known = ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description'];
  for (const k of Object.keys(schema)) if (!known.includes(k)) return [`${at}: keyword ${k} is not checked here`];
  const types = [schema.type].flat();
  const type = typeOf(value);
  if (!types.includes(type)) return [`${at}: expected ${types.join('|')}, got ${type}`];
  const errors = [];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} is not in the enum`);
  if ('const' in schema && schema.const !== value) errors.push(`${at}: not ${JSON.stringify(schema.const)}`);
  if (type === 'array') value.forEach((v, i) => errors.push(...schemaErrors(schema.items, v, `${at}[${i}]`)));
  if (type === 'object') {
    if (schema.additionalProperties !== false) errors.push(`${at}: the schema must state additionalProperties: false`);
    for (const k of schema.required ?? []) if (!Object.hasOwn(value, k)) errors.push(`${at}: missing ${k}`);
    for (const [k, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, k)) errors.push(`${at}: unexpected ${k}`);
      else errors.push(...schemaErrors(schema.properties[k], v, `${at}.${k}`));
    }
  }
  return errors;
}
