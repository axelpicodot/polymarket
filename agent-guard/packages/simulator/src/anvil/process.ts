/**
 * Optional helper that owns an `anvil` child process.
 *
 * Production deployments point `AnvilSimulator` at a long-lived fork; this is
 * for tests and local runs.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export interface AnvilProcessOptions {
  forkUrl: string;
  forkBlockNumber?: number;
  port?: number;
  binary?: string;
  startupTimeoutMs?: number;
}

export class AnvilProcess {
  private child?: ChildProcessWithoutNullStreams;
  readonly port: number;

  constructor(private readonly options: AnvilProcessOptions) {
    this.port = options.port ?? 8545;
  }

  get rpcUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    const args = [
      '--fork-url',
      this.options.forkUrl,
      '--port',
      String(this.port),
      '--base-fee',
      '0',
      '--gas-price',
      '0',
      '--silent',
    ];
    if (this.options.forkBlockNumber !== undefined) {
      args.push('--fork-block-number', String(this.options.forkBlockNumber));
    }

    const child = spawn(this.options.binary ?? 'anvil', args, { stdio: 'pipe' });
    this.child = child;

    const timeoutMs = this.options.startupTimeoutMs ?? 60_000;
    const deadline = Date.now() + timeoutMs;
    let lastError = 'anvil did not become ready';

    child.once('error', (err) => {
      lastError = err.message;
    });

    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`anvil exited (${child.exitCode}): ${lastError}`);
      try {
        const res = await fetch(this.rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        });
        if (res.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    await this.stop();
    throw new Error(`anvil did not become ready within ${timeoutMs}ms: ${lastError}`);
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(undefined);
      }, 5_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(undefined);
      });
    });
  }
}
