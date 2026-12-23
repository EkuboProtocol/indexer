import { tmpdir } from "node:os";

export interface ProcessMetrics {
  wallMs: number;
  userCpuMs: number;
  sysCpuMs: number;
  totalCpuMs: number;
  peakRssMb: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

interface WrapperReport {
  wallMs: number;
  userCpuMs: number;
  sysCpuMs: number;
  peakRssKb: number;
  exitCode: number | null;
}

const RUSAGE_WRAPPER = `
import json, os, resource, signal, subprocess, sys, time

cmd = sys.argv[1:]
t0 = time.monotonic_ns()
proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

def forward_stop(signum, _frame):
    try:
        proc.terminate()
    except ProcessLookupError:
        pass

signal.signal(signal.SIGTERM, forward_stop)
signal.signal(signal.SIGINT, forward_stop)

stdout_data, stderr_data = proc.communicate()
t1 = time.monotonic_ns()
ru = resource.getrusage(resource.RUSAGE_CHILDREN)

report = {
    "wallMs": (t1 - t0) / 1_000_000.0,
    "userCpuMs": ru.ru_utime * 1000.0,
    "sysCpuMs": ru.ru_stime * 1000.0,
    "peakRssKb": ru.ru_maxrss,
    "exitCode": proc.returncode,
}
sys.stdout.buffer.write(stdout_data)
sys.stderr.buffer.write(stderr_data)
sys.stderr.write("\\n__RUSAGE__:" + json.dumps(report) + "\\n")
`;

export interface MeasuredHandle {
  stop(): Promise<ProcessMetrics>;
  exitedEarly(): boolean;
}

function parseMetrics(rawErr: string, rawOut: string): ProcessMetrics {
  const marker = "\n__RUSAGE__:";
  const idx = rawErr.lastIndexOf(marker);
  if (idx === -1) {
    return {
      wallMs: 0,
      userCpuMs: 0,
      sysCpuMs: 0,
      totalCpuMs: 0,
      peakRssMb: 0,
      exitCode: null,
      stdout: rawOut,
      stderr: rawErr,
    };
  }
  const jsonText = rawErr.slice(idx + marker.length).trim();
  const parsed = JSON.parse(jsonText) as WrapperReport;
  return {
    wallMs: parsed.wallMs,
    userCpuMs: parsed.userCpuMs,
    sysCpuMs: parsed.sysCpuMs,
    totalCpuMs: parsed.userCpuMs + parsed.sysCpuMs,
    peakRssMb: parsed.peakRssKb / 1024,
    exitCode: parsed.exitCode,
    stdout: rawOut,
    stderr: rawErr.slice(0, idx),
  };
}

export function spawnMeasured(
  cmd: string[],
  env: Record<string, string>,
  cwd: string = tmpdir(),
): MeasuredHandle {
  const proc = Bun.spawn(["python3", "-c", RUSAGE_WRAPPER, ...cmd], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      NODE_ENV: "test",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const outPromise = new Response(proc.stdout).text();
  const errPromise = new Response(proc.stderr).text();
  let stopped: Promise<ProcessMetrics> | null = null;

  return {
    exitedEarly(): boolean {
      return proc.exitCode !== null;
    },
    stop(): Promise<ProcessMetrics> {
      if (stopped) return stopped;
      stopped = (async () => {
        if (proc.exitCode === null) {
          proc.kill("SIGTERM");
          const done = await Promise.race([
            proc.exited,
            Bun.sleep(5_000).then(() => null),
          ]);
          if (done === null) {
            proc.kill("SIGKILL");
            await proc.exited;
          }
        }
        const [rawOut, rawErr] = await Promise.all([outPromise, errPromise]);
        return parseMetrics(rawErr, rawOut);
      })();
      return stopped;
    },
  };
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
