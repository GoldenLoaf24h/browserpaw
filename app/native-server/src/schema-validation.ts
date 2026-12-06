import Ajv, { type ValidateFunction } from 'ajv';

// No JSON Schema "format" keywords are used in packages/shared/src/tools.ts, so
// ajv-formats is dead weight in both bundles. Keep Ajv's built-in behaviour.
const ajv = new Ajv({ strict: false, validateSchema: false, allErrors: true });
const defaultingAjv = new Ajv({
  strict: false,
  validateSchema: false,
  allErrors: true,
  useDefaults: true,
});
const compiledValidators = new WeakMap<object, ValidateFunction>();
const compiledDefaultingValidators = new WeakMap<object, ValidateFunction>();

function compileCached(
  instance: Ajv,
  cache: WeakMap<object, ValidateFunction>,
  schema: object,
): ValidateFunction {
  let validate = cache.get(schema);
  if (!validate) {
    validate = instance.compile(schema);
    cache.set(schema, validate);
  }
  return validate;
}

export const validator = {
  getValidator(schema: object) {
    const validate = compileCached(ajv, compiledValidators, schema);
    return (value: unknown) => ({
      valid: validate(value),
      errorMessage: ajv.errorsText(validate.errors),
    });
  },
  getDefaultingValidator(schema: object) {
    const validate = compileCached(defaultingAjv, compiledDefaultingValidators, schema);
    return (value: unknown) => ({
      valid: validate(value),
      errorMessage: defaultingAjv.errorsText(validate.errors),
    });
  },
};
