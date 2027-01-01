import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentConfig, AgentSkill } from '@jlc-acp/protocol';

export function family(config: AgentConfig) {
  const cli = [config.command, ...config.args].join(' ');
  return /antigravity|\bagy\b/i.test(cli) ? 'Antigravity' : /gemini/i.test(cli) ? 'Gemini'
    : /codex/i.test(cli) ? 'Codex' : /claude/i.test(cli) ? 'Claude'
    : /opencode/i.test(cli) ? 'OpenCode' : path.basename(config.command);
}

export function metadata(text: string) {
  const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  const field = (key: string) => {
    const raw = front?.match(new RegExp('^' + key + ':[ \\t]*(.*(?:\\r?\\n(?:[ \\t]+.*|(?=\\r?$)))*)', 'm'))?.[1] || '';
    const value = raw.replace(/^[>|][+-]?[ \t]*(?:#.*)?\r?\n/, '').trim().replace(/\s+/g, ' ');
    if (value.startsWith('"')) {
      try { return String(JSON.parse(value)); } catch { return value.slice(1).replace(/"$/, ''); }
    }
    return value.startsWith("'") ? value.slice(1).replace(/'$/, '').replace(/''/g, "'") : value.replace(/\s+#.*$/, '');
  };
  return { name: field('name'), description: field('description') };
}

const scans = new Map<string, { expires: number; result: Promise<AgentSkill[]> }>();

export function discoverSkills(config: AgentConfig, home = homedir(), force = false) {
  const agent = family(config);
  const cwd = path.resolve(config.cwd || process.cwd());
  const key = JSON.stringify([agent, home, cwd]);
  const cached = scans.get(key);
  if (!force && cached && cached.expires > Date.now()) return cached.result;
  if (!cached && scans.size >= 16) scans.delete(scans.keys().next().value!);
  const result = scanSkills(agent, home, cwd);
  scans.set(key, { expires: Date.now() + 30000, result });
  result.catch(() => {
    if (scans.get(key)?.result === result) scans.delete(key);
  });
  return result;
}

async function scanSkills(agent: string, home: string, cwd: string) {
  const roots: [string, string, string][] = [[home, '.agents', 'shared']];
  if (agent === 'Claude') roots.push([home, '.claude', agent]);
  if (agent === 'Codex') roots.push([home, '.codex', agent]);
  if (agent === 'Gemini' || agent === 'Antigravity')
    roots.push([home, '.gemini', agent], [home, '.gemini/config', agent]);
  if (agent !== 'Claude') roots.push([cwd, '.agents', 'project']);
  if (agent === 'Claude' || agent === 'Codex') roots.push([cwd, '.' + agent.toLowerCase(), 'project']);

  const found = new Map<string, AgentSkill>();
  for (const [base, folder, source] of roots) {
    const dir = path.resolve(base, folder, 'skills');
    const entries = (await readdir(dir).catch(() => [])).sort();
    for (let i = 0; i < entries.length; i += 12) {
      const batch = await Promise.all(entries.slice(i, i + 12).map(async entry => {
        const file = path.join(dir, entry, 'SKILL.md');
        try {
          const handle = await open(file, 'r');
          try {
            const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536));
            const { name, description } = metadata(buffer.toString('utf8', 0, bytesRead));
            if (name && description) return { name, description, source, path: file, kind: 'skill' as const };
          } finally { await handle.close(); }
        } catch { /* Optional or unreadable skill. */ }
      }));
      for (const item of batch) if (item) found.set(item.name.toLowerCase(), item);
    }
  }
  return [...found.values()].sort((a,b) => a.name.localeCompare(b.name));
}
