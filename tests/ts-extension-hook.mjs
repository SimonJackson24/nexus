// Resolve hook so Node's ESM loader can import the project's TypeScript
// sources, which use extensionless relative imports (e.g. './types').
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (
      (error && error.code === 'ERR_MODULE_NOT_FOUND') &&
      specifier.startsWith('.') &&
      !specifier.endsWith('.ts')
    ) {
      return nextResolve(specifier + '.ts', context);
    }
    throw error;
  }
}
