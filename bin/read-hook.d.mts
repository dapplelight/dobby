export function decideRead(
  input: { tool_name?: string; tool_input?: { file_path?: string; offset?: number; limit?: number; pages?: string } },
  state?: string,
  log?: string,
): { deny?: string; allow?: boolean }
