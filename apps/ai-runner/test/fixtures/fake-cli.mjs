// Stands in for both CLIs. The prompt chooses the behaviour; the reply shows what the runner passed in.
import { readdirSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === 'features') {
  console.log('shell_tool                stable             true');
  console.log('unified_exec              stable             true');
  console.log('collaboration_modes       removed            true');
  console.log('artifact                  under development  false');
  process.exit(0);
}
const codex = args[0] === 'exec';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const say = (event) => console.log(JSON.stringify(event));
const seen = { args, env: Object.keys(process.env), files: readdirSync('.'), prompt };

if (codex) {
  say({ type: 'thread.started', thread_id: 'x' });
  say({
    type: 'item.completed',
    item: {
      type: 'error',
      message: 'Code Mode is unavailable because code-mode host is disabled. More text.',
    },
  });
  if (prompt === 'tool') say({ type: 'item.started', item: { type: 'command_execution', command: 'id' } });
  if (prompt === 'limit') {
    say({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } });
    process.exit(1);
  }
  say({ type: 'item.completed', item: { type: 'agent_message', text: 'I will look at the data first.' } });
  if (prompt !== 'tool')
    say({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(seen) } });
  say({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 7 } });
} else {
  const tools = prompt === 'tools-on' ? ['Bash', 'StructuredOutput'] : ['StructuredOutput'];
  say({ type: 'system', subtype: 'init', tools, mcp_servers: [], model: 'claude-test' });
  if (prompt === 'tool')
    say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } });
  if (prompt === 'login') {
    say({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in. Please run /login' });
    process.exit(1);
  }
  if (prompt === 'crash') {
    console.error('something broke');
    process.exit(3);
  }
  if (['hang', 'tool', 'tools-on'].includes(prompt))
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput' }] } });
  say({
    type: 'result',
    subtype: 'success',
    is_error: false,
    structured_output: seen,
    total_cost_usd: 0.01,
    usage: { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
  });
}
