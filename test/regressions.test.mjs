/**
 * Regression tests that do not need a live model.
 *
 * The "stub executable" tests run the built package against a small Node
 * script standing in for the Swift binary, so failures can be produced on
 * demand. The "Swift executable" tests drive the real binary.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// A copy of the package whose Swift executable is the stub below
const stubRoot = mkdtempSync(join(tmpdir(), 'afm-stub-'));
cpSync(join(root, 'dist'), join(stubRoot, 'dist'), { recursive: true });
cpSync(join(root, 'package.json'), join(stubRoot, 'package.json'));
mkdirSync(join(stubRoot, 'swift', '.build', 'release'), { recursive: true });
const stubPath = join(stubRoot, 'swift', '.build', 'release', 'AppleFoundationModelsWrapper');
const logPath = join(stubRoot, 'commands.log');
// The stub has no extension, so say how Node should load it
writeFileSync(join(stubRoot, 'swift', '.build', 'release', 'package.json'), '{"type":"commonjs"}');
writeFileSync(stubPath, `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const line = (value) => process.stdout.write(JSON.stringify(value) + '\\n');

if (process.argv.includes('--persistent-server')) {
  const socketPath = process.argv[process.argv.indexOf('--socket') + 1];
  net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (data) => {
      buffer += data;
      const lines = buffer.split('\\n');
      buffer = lines.pop();
      for (const text of lines) {
        const { id, method } = JSON.parse(text);
        const send = (result) => socket.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
        if (method.startsWith('generateStream')) {
          send({ chunk: 'one ', done: false });
          setTimeout(() => { send({ chunk: 'two', done: false }); send({ chunk: '', done: true }); }, 20);
        } else {
          send({ text: 'ok' });
        }
      }
    });
    socket.on('close', () => { fs.rmSync(socketPath, { force: true }); process.exit(0); });
  }).listen(socketPath);
} else {
  const command = JSON.parse(fs.readFileSync(0, 'utf8'));
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(command) + '\\n');
  const { action, parameters } = command;
  const last = String(parameters.prompt).split('User: ').pop();
  if (last === 'endless') fs.writeFileSync(${JSON.stringify(join(stubRoot, 'endless.pid'))}, String(process.pid));
  if (action === 'availability') {
    line({ success: true, data: { availability: 'appleIntelligenceNotEnabled' } });
  } else if (last === 'fail') {
    line({ success: false, error: 'the model said no' });
    process.exitCode = 1;
  } else if (action === 'generateStream') {
    line({ success: true, data: { chunk: 'first', done: false } });
    if (last === 'endless') {
      setTimeout(() => {}, 20000);
    } else {
      line({ success: true, data: { chunk: '', done: true } });
    }
  } else {
    // "slow" is held until the test releases it
    const reply = () => {
      if (last === 'slow' && !fs.existsSync(${JSON.stringify(join(stubRoot, 'release'))})) return setTimeout(reply, 20);
      line({ success: true, data: { text: 're ' + last } });
    };
    reply();
  }
}
`);
chmodSync(stubPath, 0o755);

const { LanguageModelSession, SystemLanguageModel, UseCase, SamplingMode, Availability, ToolOutput } =
  await import(pathToFileURL(join(stubRoot, 'dist', 'index.mjs')).href);

after(() => rmSync(stubRoot, { recursive: true, force: true }));

const commands = () => readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const collect = async (stream) => {
  let text = '';
  for await (const chunk of stream) text += chunk;
  return text;
};
const tool = { name: 'noop', description: 'does nothing', call: async () => new ToolOutput('') };

describe('session behaviour (stub executable)', () => {
  it('reports the wrapper error when the process exits non-zero', async () => {
    await assert.rejects(new LanguageModelSession().respond('fail'), { message: 'the model said no' });
  });

  it('reports the wrapper error from a stream', async () => {
    await assert.rejects(collect(new LanguageModelSession().streamResponse('fail')), { message: 'the model said no' });
  });

  it('does not resend a failed turn', async () => {
    const session = new LanguageModelSession();
    await assert.rejects(session.respond('fail'));
    await assert.rejects(collect(session.streamResponse('fail')));
    await session.respond('hi');
    assert.equal(commands().at(-1).parameters.prompt, 'User: hi');
    assert.deepEqual(session.transcript.map((e) => e.type), ['prompt', 'response']);
  });

  it('stops the process when the consumer breaks out of a stream', async () => {
    for await (const _ of new LanguageModelSession().streamResponse('endless')) break;
    const pid = Number(readFileSync(join(stubRoot, 'endless.pid'), 'utf8'));
    const alive = () => { try { return process.kill(pid, 0); } catch { return false; } };
    // Left alone the stub runs for 20s, so anything well short of that means it was killed
    for (let i = 0; i < 100 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(), false);
  });

  it('passes generation options to a stream', async () => {
    await collect(new LanguageModelSession().streamResponse('hi', {
      temperature: 1,
      maximumResponseTokens: 5,
      sampling: SamplingMode.Greedy,
    }));
    const { temperature, maxTokens, sampling } = commands().at(-1).parameters;
    assert.deepEqual({ temperature, maxTokens, sampling }, { temperature: 1, maxTokens: 5, sampling: 'greedy' });
  });

  it('sends the use case of its model', async () => {
    const session = new LanguageModelSession(new SystemLanguageModel(UseCase.ContentTagging));
    await session.respond('hi');
    assert.equal(commands().at(-1).parameters.useCase, 'contentTagging');
    await collect(session.streamResponse('hi'));
    assert.equal(commands().at(-1).parameters.useCase, 'contentTagging');
  });

  it('reports the availability the framework reports', () => {
    assert.equal(SystemLanguageModel.default.availability, Availability.AppleIntelligenceNotEnabled);
    assert.equal(SystemLanguageModel.default.isAvailable, false);
  });

  it('keeps isResponding and the transcript order with overlapping calls', async () => {
    const session = new LanguageModelSession();
    const slow = session.respond('slow');
    await session.respond('quick');
    assert.equal(session.isResponding, true);
    writeFileSync(join(stubRoot, 'release'), '');
    await slow;
    assert.equal(session.isResponding, false);
    assert.deepEqual(session.transcript.map((e) => e.content), ['slow', 're slow', 'quick', 're quick']);
  });

  it('streams every chunk on a session with tools', async () => {
    const session = new LanguageModelSession(undefined, undefined, [tool]);
    try {
      const deadline = new Promise((_, reject) => setTimeout(() => reject(new Error('stream hung')), 5000).unref());
      assert.equal(await Promise.race([collect(session.streamResponse('hi')), deadline]), 'one two');
    } finally {
      await session.close();
    }
  });

  it('lets Node exit when a session with tools is left open', () => {
    const script = `
      import { LanguageModelSession } from ${JSON.stringify(pathToFileURL(join(stubRoot, 'dist', 'index.mjs')).href)};
      await new LanguageModelSession(undefined, undefined, [{ name: 'n', description: 'd' }]).respond('hi');
    `;
    const started = Date.now();
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 15000 });
    assert.equal(result.status, 0, String(result.stderr));
    assert.ok(Date.now() - started < 10000, 'Node stayed alive after the request finished');
  });
});

describe('Swift executable', () => {
  const executable = join(root, 'swift', '.build', 'release', 'AppleFoundationModelsWrapper');

  it('writes a failure as a single line', () => {
    const result = spawnSync(executable, [], { input: '{"action":1}\n', encoding: 'utf8' });
    assert.equal(result.stdout.trim().split('\n').length, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout).success, false);
  });

  // Starts a server, runs `exchange` against it, and cleans up
  async function withServer(exchange) {
    const socketPath = `/tmp/afm-test-${process.pid}-${Math.random().toString(36).slice(2)}.sock`;
    const server = spawn(executable, ['--persistent-server', '--socket', socketPath], { stdio: 'ignore' });
    const exited = new Promise((resolve) => server.once('exit', resolve));
    try {
      while (!existsSync(socketPath)) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 100));
      const socket = net.createConnection(socketPath);
      await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject));
      const request = (method, params, timeoutMs = 5000) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no response')), timeoutMs);
        socket.once('data', (data) => { clearTimeout(timer); resolve(JSON.parse(String(data).split('\n')[0])); });
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: '1', method, params }) + '\n');
      });
      await exchange({ request, socket, socketPath, exited });
    } finally {
      server.kill('SIGKILL');
      rmSync(socketPath, { force: true });
    }
  }

  it('reads multibyte text that spans several socket reads', () => withServer(async ({ request, socket }) => {
    // Both byte offsets, so that one of them splits a character at a read boundary
    for (const prefix of ['', 'a']) {
      const response = await request('noSuchMethod', { prompt: prefix + 'é'.repeat(6000) });
      assert.equal(response.error.code, -32601);
    }
    socket.destroy();
  }));

  it('answers a failed request with an error', () => withServer(async ({ request, socket }) => {
    const response = await request('generateText', {});
    assert.match(response.error?.message ?? '', /prompt/);
    socket.destroy();
  }));

  it('exits and removes its socket when the client disconnects', () => withServer(async ({ request, socket, socketPath, exited }) => {
    await request('registerTools', { tools: [] });
    socket.destroy();
    const deadline = new Promise((resolve) => setTimeout(resolve, 5000, 'running').unref());
    assert.equal(await Promise.race([exited, deadline]), 0);
    assert.equal(existsSync(socketPath), false);
  }));
});
