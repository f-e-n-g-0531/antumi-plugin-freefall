import { spawn } from 'node:child_process'
import type { JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation'
import { z } from 'zod'

// Both entry points load this before the SDK constructs its first object schema.
z.config({ jitless: true })

// The SDK stdio client only launches the verified absolute Python executable.
// Node's native spawn supports this directly, without shell or shim resolution.
export default spawn

// The bundled SDK imports its default validator even when a custom provider
// is passed. Supply the SDK interface using the plugin's local Zod schemas.
export class ZodValidator implements jsonSchemaValidator {
  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    const validator = z.fromJSONSchema(schema as z.core.JSONSchema.JSONSchema)
    return (input) => {
      const result = validator.safeParse(input)
      return result.success
        ? { valid: true, data: input as T, errorMessage: undefined }
        : { valid: false, data: undefined, errorMessage: result.error.message }
    }
  }
}

export { ZodValidator as AjvJsonSchemaValidator }
