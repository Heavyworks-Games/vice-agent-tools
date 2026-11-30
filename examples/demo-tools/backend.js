// Example module that offers tools to AI agents through the optional "agent-tools" module.
// Everything works without Agent Tools installed: we only register when it is available.
'use strict';
const vice = require('vice');

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the given text back (demo).',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    openUi: true, // the activity card offers an "Open Agent Tools Demo" button (never opens by itself)
  },
  {
    name: 'wait',
    description: 'Wait up to `seconds` seconds, then return (demo of a long call that can be stopped).',
    inputSchema: { type: 'object', properties: { seconds: { type: 'number' } } },
    timeoutMs: 10 * 60_000,
  },
];

// The implementation of tool <name> is the export 'tool:<name>'. args = the agent's arguments,
// meta = { callId, agent, sessionId }.
vice.exports.handle('tool:echo', (_ctx, args) => ({ echoed: String(args.text ?? '') }));

const running = new Map(); // callId -> cancel()
vice.exports.handle('tool:wait', (_ctx, args, meta) => new Promise((resolve) => {
  const ms = Math.min(Number(args.seconds) || 5, 600) * 1000;
  const timer = setTimeout(() => { running.delete(meta.callId); resolve({ waited: ms / 1000 }); }, ms);
  running.set(meta.callId, () => { clearTimeout(timer); running.delete(meta.callId); resolve({ cancelled: true }); });
}));

// Optional: Agent Tools calls this when the user presses Stop on a sequence.
vice.exports.handle('tool:$cancel', (_ctx, { callId }) => {
  const cancel = running.get(callId);
  vice.log(`cancel requested for ${callId}${cancel ? '' : ' (not running)'}`);
  if (cancel) cancel();
  return !!cancel;
});

let lastAvailable = false;
async function syncTools() {
  const available = vice.modules.isAvailable('agent-tools');
  if (available && !lastAvailable) {
    try {
      const res = await vice.modules.call('agent-tools', 'registerTools', [TOOLS]);
      vice.log('registered tools', JSON.stringify(res));
    } catch (err) {
      vice.log('registerTools failed:', err.code || '', err.message);
      return;
    }
  }
  lastAvailable = available;
}
syncTools();
vice.on('modules-change', syncTools);
