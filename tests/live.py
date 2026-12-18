"""Run with python3 tests/live.py and Pi on PATH. No external provider required."""
import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class Catalog(BaseHTTPRequestHandler):
    def do_GET(self):
        ok = self.headers.get('Authorization') == 'Bearer test-new'
        self.send_response(200 if ok else 401)
        self.end_headers()
        self.wfile.write(b'{"data":[{"id":"two","input_token_limit":96000,"max_output_tokens":12000},{"id":"three"},{"id":"four"}]}')

    def log_message(self, *args):
        pass


with tempfile.TemporaryDirectory() as directory, HTTPServer(('127.0.0.1', 0), Catalog) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    agent = Path(directory)
    models = [{'id': name, 'contextWindow': 128000} for name in ('one', 'two')]
    provider = dict(api='openai-completions', baseUrl=f'http://127.0.0.1:{server.server_port}/v1',
                    apiKey='test-old', models=models,
                    modelOverrides={'one': {'contextWindow': 192000, 'maxTokens': 48000, 'cost': {'input': 3}}})
    (agent / 'models.json').write_text(json.dumps({'providers': {'local-test': provider}}))
    (agent / 'settings.json').write_text(json.dumps({'enabledModels': ['local-test/*']}))
    probe = agent / 'probe.ts'
    probe.write_text('import {editProvider} from ' + json.dumps(str(ROOT / 'src/actions.ts')) + ''';
export default function(pi) {
  pi.registerCommand('rotate-fixture', { handler: async (_, ctx) => {
    await editProvider(ctx, pi, 'local-test', {apiKey:'test-new'});
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
    if (!auth.ok || auth.apiKey !== 'test-new') throw new Error('Old request credential');
    ctx.ui.notify('rotated');
  }});
}''')
    env = {k: v for k, v in os.environ.items() if not k.startswith('PI_')}
    command = ['pi', '--mode', 'rpc', '--no-session', '--offline', '--agent-dir', directory,
               '--provider', 'local-test', '--model', 'one', '-e', str(ROOT / 'src/index.ts'), '-e', str(probe)]
    proc = subprocess.Popen(command, cwd=directory, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    def rpc(kind, **args):
        proc.stdin.write(json.dumps(dict(type=kind, id='test', **args)) + '\n')
        proc.stdin.flush()
        messages = []
        for line in proc.stdout:
            event = json.loads(line)
            if event.get('method') == 'notify':
                messages.append(event['message'])
            if event.get('type') == 'response' and event.get('id') == 'test':
                assert event['success'], event
                return event.get('data'), ' '.join(messages)
        raise RuntimeError('Pi exited before replying')

    try:
        assert 'Context updated' in rpc('prompt', message='/set-model context 200k 16k')[1]
        usage = rpc('get_session_stats')[0]['contextUsage']
        assert usage['contextWindow'] == 200000
        assert rpc('get_state')[0]['model']['maxTokens'] == 16000
        override = json.loads((agent / 'models.json').read_text())['providers']['local-test']['modelOverrides']['one']
        assert (override['contextWindow'], override['maxTokens']) == (200000, 16000)
        assert override['cost'] == {'input': 3}
        paths = [agent / 'models.json', agent / 'settings.json']
        before = [p.read_bytes() for p in paths]
        report = rpc('prompt', message='/set-model context show')[1]
        assert 'Active model: local-test/one' in report
        assert 'Session context window: 200000 tokens' in report
        assert 'Max output: 16000 tokens' in report
        assert f"Estimated remaining: {200000 - usage['tokens']} tokens" in report
        assert [p.read_bytes() for p in paths] == before
        rpc('cycle_model')
        assert rpc('get_state')[0]['model']['id'] == 'two'
        rpc('cycle_model')
        active = rpc('get_state')[0]['model']
        assert (active['id'], active['contextWindow'], active['maxTokens']) == ('one', 200000, 16000)
        assert 'Updated 2 models' in rpc('prompt', message='/set-prov local-test context 64k 8k')[1]
        rpc('cycle_model')
        assert rpc('get_session_stats')[0]['contextUsage']['contextWindow'] == 64000
        assert rpc('get_state')[0]['model']['maxTokens'] == 8000
        overrides = json.loads((agent / 'models.json').read_text())['providers']['local-test']['modelOverrides']
        assert (overrides['one']['contextWindow'], overrides['one']['maxTokens']) == (64000, 8000)
        assert overrides['one']['cost'] == {'input': 3}
        assert 'rotated' in rpc('prompt', message='/rotate-fixture')[1]
        config = agent / 'models.json'
        data = json.loads(config.read_text())
        data['providers']['local-test']['models'][1]['limitSource'] = 'detected'
        config.write_text(json.dumps(data))
        cache = agent / 'set-prov/catalog.json'
        before = config.read_bytes()
        assert 'Usage:' in rpc('prompt', message='/set-prov local-test reload --typo')[1]
        preview = rpc('prompt', message='/set-prov local-test reload --preview')[1]
        assert '2 to add' in preview and '1 configured models absent upstream' in preview
        assert config.read_bytes() == before and not cache.exists()
        assert config.read_bytes() == before and not cache.exists()
        assert 'Models to add:' in preview and 'three · ctx 64k · out 8k' in preview
        assert 'four · ctx 64k · out 8k' in preview
        assert 'Limits to update:' in preview and 'two · ctx 64k → 96k · out 8k → 12k' in preview
        assert '2 added, 1 limits updated' in rpc('prompt', message='/set-prov local-test reload')[1]
        assert {m['id'] for m in json.loads(config.read_text())['providers']['local-test']['models']} == {'one', 'two', 'three', 'four'}
        assert 'Switch to another provider' in rpc('prompt', message='/set-prov local-test delete --yes')[1]
    finally:
        proc.terminate()
        proc.wait(timeout=10)
        server.shutdown()
print('Live settings checks passed.')
