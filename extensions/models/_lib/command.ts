/**
 * The one way extension-pack-inspect runs other programs: `swamp` and `gh`,
 * each signed in by the person running it. Tests pass a fake runner instead
 * of {@link makeRealRunner}.
 *
 * @module
 */

/** What one command gave back. `code` is null when it never ran or was killed. */
export interface CommandResult {
  /** The exit code, or null if the command could not start or hit its time limit. */
  code: number | null;
  /** Standard output, up to {@link MAX_OUTPUT} bytes (the end of it for long output). */
  stdout: string;
  /** Standard error, up to {@link MAX_OUTPUT} bytes. */
  stderr: string;
  /** True when the command was killed at its time limit. */
  timedOut: boolean;
}

/** Options for one command. */
export interface CommandOptions {
  /** Time limit in milliseconds: the command is killed when it is reached. */
  timeoutMs: number;
}

/** The programs this extension runs. */
export type Program = "swamp" | "gh";

/** Runs one program with these arguments. */
export type Runner = (
  program: Program,
  args: string[],
  options: CommandOptions,
) => Promise<CommandResult>;

/** The most output kept from one stream. Longer output keeps its end. */
export const MAX_OUTPUT = 32 * 1024 * 1024;

async function readTail(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
      while (size - chunks[0].length >= MAX_OUTPUT) {
        size -= chunks.shift()!.length;
      }
    }
  } catch {
    // Cancelled at the time limit: keep what was read.
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(
    size > MAX_OUTPUT ? all.subarray(size - MAX_OUTPUT) : all,
  );
}

/** Environment that keeps gh from prompting or printing colour and update notices. */
const GH_ENV: Record<string, string> = {
  GH_PROMPT_DISABLED: "1",
  NO_COLOR: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
};

/**
 * A {@link Runner} that starts the real programs from the PATH. Each keeps
 * its own sign-in; no token is read or passed here. At the time limit the
 * program is killed and its output streams are cancelled, so a child that
 * holds them open can't keep the run waiting.
 */
export function makeRealRunner(): Runner {
  return async (program, args, options) => {
    let child: Deno.ChildProcess;
    try {
      // swamp-quality-ignore deno-command
      child = new Deno.Command(program, {
        args,
        env: program === "gh" ? GH_ENV : { NO_COLOR: "1" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
    } catch (error) {
      return {
        code: null,
        stdout: "",
        stderr: `${program} could not start: ${
          error instanceof Error ? error.message : String(error)
        }`,
        timedOut: false,
      };
    }
    const stop = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      stop.abort();
    }, options.timeoutMs);
    try {
      const [stdout, stderr, status] = await Promise.all([
        readTail(child.stdout, stop.signal),
        readTail(child.stderr, stop.signal),
        child.status,
      ]);
      return { code: timedOut ? null : status.code, stdout, stderr, timedOut };
    } finally {
      clearTimeout(timer);
    }
  };
}
