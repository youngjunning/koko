/**
 * ECP 不同 SDK/服务端版本的 shell 返回字段不完全一致：
 * 新版使用 output，部分测试替身和旧版使用 stdout。
 */
export function getCommandOutput(result: any): string {
  const value = result?.output ?? result?.stdout;
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return value === undefined || value === null ? '' : String(value);
}
