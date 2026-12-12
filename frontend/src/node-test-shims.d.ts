// Minimal type declarations for Node built-ins used only by Vitest acceptance harnesses.
declare const __dirname: string;
declare const process: { env: Record<string, string | undefined> };

declare module 'node:child_process' {
  export interface ChildProcess {
    exitCode: number | null;
    stderr: { on(event: 'data', listener: (chunk: { toString(): string }) => void): void } | null;
    kill(signal?: string): boolean;
    once(event: 'exit', listener: () => void): void;
  }
  export function spawn(
    command: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string | undefined>; stdio?: unknown[] },
  ): ChildProcess;
}

declare module 'node:fs' {
  const fs: {
    mkdtempSync(prefix: string): string;
    mkdirSync(path: string, options?: { mode?: number; recursive?: boolean }): void;
    rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  };
  export default fs;
}

declare module 'node:net' {
  interface Server {
    listen(port: number, host: string, cb: () => void): void;
    address(): string | { port: number } | null;
    close(cb?: () => void): void;
    on(event: 'error', listener: (err: Error) => void): void;
  }
  const net: { createServer(): Server };
  export default net;
}

declare module 'node:os' {
  const os: { tmpdir(): string };
  export default os;
}

declare module 'node:path' {
  const path: {
    resolve(...paths: string[]): string;
    join(...paths: string[]): string;
  };
  export default path;
}
