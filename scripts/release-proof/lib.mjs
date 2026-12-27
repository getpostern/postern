/* global process, fetch, setTimeout, clearTimeout, AbortSignal */
// SPDX-License-Identifier: Apache-2.0
//
// Small helpers for the release proof. Only node: modules: the proof must run with nothing but Node,
// from a checkout that has not run `npm ci`, because what it proves is the installed package.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";

export class ProofError extends Error {}

/** A line on stderr. stdout carries the proof's one JSON result. */
export function say(msg) {
  process.stderr.write(`[proof ${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
}

/** Fails the proof with `what` unless `cond` holds. */
export function check(cond, what) {
  if (!cond) throw new ProofError(what);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const randomHex = (bytes) => randomBytes(bytes).toString("hex");

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
export const sha256File = (p) => sha256(readFileSync(p));

export const modeOf = (p) => statSync(p).mode & 0o777;
export const octal = (m) => "0" + m.toString(8);

/**
 * Runs a program and waits for it. Resolves { code, signal, stdout, stderr, pipesClosed }.
 * `pipesClosed` is false when the program exited but something it started still holds its output
 * open: a detached supervisor that inherited the pipe would make every caller that reads to the end
 * (an agent's tool call, `postern start | cat`) wait forever. The proof treats that as a defect.
 */
export function run(cmd, args, { env = process.env, cwd, timeoutMs = 120_000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let closed = false;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", () => (closed = true));
    child.on("error", reject);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new ProofError(`${cmd} ${args.join(" ")} did not finish within ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("exit", async (code, signal) => {
      clearTimeout(timer);
      for (let i = 0; i < 40 && !closed; i++) await sleep(50);
      if (!closed) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
      resolve({ code, signal, stdout, stderr, pipesClosed: closed });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Every process of the machine as { pid, args }, from `ps` (full command lines, no truncation). */
export async function processes() {
  const r = await run("ps", ["-A", "-ww", "-o", "pid=", "-o", "args="], { timeoutMs: 20_000 });
  check(r.code === 0, `ps failed: ${r.stderr}`);
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = /^(\d+)\s+(.*)$/.exec(l);
      return m ? { pid: Number(m[1]), args: m[2] } : null;
    })
    .filter(Boolean);
}

/** Whether a process with this pid exists (EPERM: it exists, and it is not ours). */
export function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Polls `fn` until it returns a truthy value; fails with `what` after `timeoutMs`. */
export async function waitFor(what, fn, timeoutMs = 30_000, everyMs = 250) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(everyMs);
  }
  throw new ProofError(
    `timed out after ${timeoutMs} ms waiting for ${what}${last instanceof Error ? `: ${last.message}` : ""}`,
  );
}

/** One HTTP request with a deadline. Returns { status, headers, text, json }. */
export async function http(url, { method = "GET", headers = {}, body, timeoutMs = 15_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json", ...headers } : headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}

/** Resolves "refused" when nothing accepts a TCP connection at host:port, "open" when something does. */
export function tcpProbe(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done("timeout"));
    s.on("connect", () => done("open"));
    s.on("error", (e) => done(e.code === "ECONNREFUSED" ? "refused" : `error:${e.code}`));
  });
}

/** An IPv4 address of this machine that is not loopback, or null. */
export function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return null;
}

/** Parses `--name value` and `--flag` arguments. */
export function parseArgs(argv, { flags = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    if (flags.includes(key)) out[key] = true;
    else {
      const v = argv[++i];
      if (v === undefined) throw new ProofError(`--${key} needs a value`);
      out[key] = v;
    }
  }
  return out;
}
