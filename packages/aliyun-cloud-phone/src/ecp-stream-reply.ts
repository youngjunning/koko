/** Decode the official lync_adb_shell JSON reply. Never guess an uncorrelated result. */
export function parseEcpStreamReply(raw: string): { id: string; output: string; code?: number } {
  const value = JSON.parse(raw);
  if (!value || !['string', 'number'].includes(typeof value.id)) throw new Error('命令回包缺少请求ID');
  const output = value.stdout ?? value.str ?? value.data;
  if (typeof output !== 'string') throw new Error('命令回包缺少文本输出');
  const code = value.code ?? value.value;
  if (code !== undefined && (typeof code !== 'number' || !Number.isFinite(code))) throw new Error('命令回包退出码无效');
  return { id: String(value.id), output, code };
}
