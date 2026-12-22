import { useEffect, useState } from 'react';

export function McpSetup() {
  const [config, setConfig] = useState<{ command: string; args: string[] }>();
  const [message, setMessage] = useState('');
  useEffect(() => {
    window.electronAPI.capture.mcp().then(setConfig).catch(() => setMessage('Could not load connection details.'));
  }, []);

  async function copy(format: 'Codex' | 'JSON') {
    if (!config) return;
    const quote = (arg: string) => "'" + arg.replace(/'/g, "'\\''") + "'";
    const value = format === 'Codex'
      ? 'codex mcp add open-memo -- ' + [config.command, ...config.args].map(quote).join(' ')
      : JSON.stringify({ mcpServers: { 'open-memo': config } }, null, 2);
    try {
      await navigator.clipboard.writeText(value);
      setMessage(format === 'Codex' ? 'Copied. Run in Terminal, then start a new Codex session.' :
        'Copied. Add open-memo to your client’s MCP configuration and restart the client.');
    } catch {
      setMessage('Could not copy the configuration.');
    }
  }

  return <section className="settings-group" aria-label="MCP">
    <h2>Connect to chat (MCP)</h2>
    <div className="settings-tile">
      <h3>Search dictation and Capture</h3>
      <p className="settings-help">Connect a local MCP client to find ideas or summarize meetings by time and keyword.
        Clients can read saved transcripts and may share them with their model provider. Audio stays private.</p>
      <div className="settings-actions">
        <button className="settings-button" disabled={!config} onClick={() => copy('Codex')}>Copy Codex command</button>
        <button className="settings-button" disabled={!config} onClick={() => copy('JSON')}>Copy JSON</button>
      </div>
      {message && <p role="status" className="settings-help">{message}</p>}
      {config && <details className="capture-controls">
        <summary>Connection details</summary>
        <p className="settings-help">Local stdio · Read only</p>
        <code style={{ userSelect: 'text', fontSize: 12 }}>{config.command}<br />{config.args.join(' ')}</code>
      </details>}
    </div>
  </section>;
}
