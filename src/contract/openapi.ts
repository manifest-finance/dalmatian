// Ported from lookout-skills mock/contract.ts. The server checks every response
// against the contract before sending it, and the tests use the same check as
// their harness, so a handler cannot drift from api/openapi.yaml unnoticed.
import { Ajv2020 } from "ajv/dist/2020.js";
import { spec } from "./spec.generated.js";

const ID = "https://lookout.invalid/openapi";
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema({ $id: ID, ...spec });

export { spec };

export function documentedOperations(
  paths: object = spec.paths,
): { method: string; path: string; summary: string; statuses: number[] }[] {
  return Object.entries<any>(paths).flatMap(([path, ops]) =>
    // A path item's `parameters` apply to its operations; it is not an operation itself.
    Object.entries<any>(ops)
      .filter(([key]) => key !== "parameters")
      .map(([method, op]) => ({
        method: method.toUpperCase(),
        path,
        summary: op.summary,
        statuses: Object.keys(op.responses).map(Number),
      })),
  );
}

export function assertMatchesContract(method: string, pathTemplate: string, status: number, body: unknown): void {
  const res = spec.paths?.[pathTemplate]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!res) throw new Error(`contract: ${method} ${pathTemplate} ${status} is not documented`);
  const schema = res.content?.["application/json"]?.schema;
  if (!schema) {
    if (body !== undefined) throw new Error(`contract: ${method} ${pathTemplate} ${status} documents no body`);
    return;
  }
  const validate = ajv.getSchema(ID + schema.$ref) ?? ajv.compile({ $ref: ID + schema.$ref });
  if (!validate(body)) {
    throw new Error(`contract: ${method} ${pathTemplate} ${status} mismatch: ${ajv.errorsText(validate.errors)}`);
  }
}

/** Validates one value against a named component schema, such as "Monitor". */
export function matchesComponent(name: string, value: unknown): { ok: boolean; errors: string } {
  const ref = `${ID}#/components/schemas/${name}`;
  const validate = ajv.getSchema(ref) ?? ajv.compile({ $ref: ref });
  const ok = validate(value) as boolean;
  return { ok, errors: ok ? "" : ajv.errorsText(validate.errors) };
}
