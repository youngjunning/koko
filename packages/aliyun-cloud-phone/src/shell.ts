export function quoteShellArg(value: string): string {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`;
}
