import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  cancelMaterializationJob,
  expectedRunnerIsAlive,
  getMaterializationJob,
  inspectProcessCommandLine,
  jobsRoot,
  startMaterializationJob,
  writeJobStatus,
} from "../lib/background-job.mjs";
import { canonicalJson } from "../lib/common.mjs";
import { resolveResultVariantVersions } from "../lib/materialize-results.mjs";
import { indexPreviousResultVariants } from "../lib/versioning.mjs";
import { runMaterializationJob, writeActiveJobStatus } from "../job-runner.mjs";

const JOB_RUNNER_PATH = fileURLToPath(
  new URL("../job-runner.mjs", import.meta.url),
);

test("expectedRunnerIsAlive uses PowerShell CIM lookup on win32 without calling POSIX ps", () => {
  const jobDir = "C:\\Work\\Artifacts\\result-materialization\\jobs\\1234";
  const calls = [];
  const winRunCommand = (command, args, options) => {
    calls.push({ command, args, options });
    return {
      status: 0,
      stdout: `"C:\\Program Files\\nodejs\\node.exe" "C:\\repo\\workflows\\result-materialization\\job-runner.mjs" "${jobDir.toLowerCase()}"\r\n`,
    };
  };

  assert.equal(
    expectedRunnerIsAlive(4321, jobDir, {
      platform: "win32",
      signalProcess: () => true,
      runCommand: winRunCommand,
    }),
    true,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "powershell.exe");
  assert.equal(calls[0].options.windowsHide, true);
  assert.match(calls[0].args.join(" "), /Get-CimInstance Win32_Process/);
  assert.match(calls[0].args.join(" "), /ProcessId = 4321/);
  assert.equal(
    calls.some((call) => call.command === "ps"),
    false,
  );

  // Falls back to pwsh when powershell.exe is unavailable (ENOENT).
  const fallbackCalls = [];
  const fallbackRunCommand = (command, args) => {
    fallbackCalls.push(command);
    if (command === "powershell.exe") {
      return {
        status: null,
        error: Object.assign(new Error("missing"), { code: "ENOENT" }),
      };
    }
    assert.match(args.join(" "), /ProcessId = 9999/);
    return {
      status: 0,
      stdout: `node.exe job-runner.mjs ${jobDir}\n`,
    };
  };
  assert.equal(
    expectedRunnerIsAlive(9999, jobDir, {
      platform: "win32",
      signalProcess: () => true,
      runCommand: fallbackRunCommand,
    }),
    true,
  );
  assert.deepEqual(fallbackCalls, ["powershell.exe", "pwsh"]);

  // Rejects reused PID belonging to an unrelated process.
  assert.equal(
    expectedRunnerIsAlive(4321, jobDir, {
      platform: "win32",
      signalProcess: () => true,
      runCommand: () => ({ status: 0, stdout: "notepad.exe notes.txt\r\n" }),
    }),
    false,
  );

  // Rejects dead PID before invoking process inspection.
  let inspectedDead = false;
  assert.equal(
    expectedRunnerIsAlive(4321, jobDir, {
      platform: "win32",
      signalProcess: () => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      },
      runCommand: () => {
        inspectedDead = true;
        return { status: 0, stdout: "" };
      },
    }),
    false,
  );
  assert.equal(inspectedDead, false);
});

test("inspectProcessCommandLine uses ps -ww on POSIX and matches exact job directory", () => {
  const jobDir = "/tmp/artifacts/result-materialization/jobs/job-1";
  const calls = [];
  const posixRunCommand = (command, args) => {
    calls.push({ command, args });
    return {
      status: 0,
      stdout: `/usr/local/bin/node /repo/workflows/result-materialization/job-runner.mjs ${jobDir}\n`,
    };
  };
  assert.match(
    inspectProcessCommandLine(888, {
      platform: "linux",
      runCommand: posixRunCommand,
    }),
    /job-runner\.mjs/,
  );
  assert.deepEqual(calls[0], {
    command: "ps",
    args: ["-ww", "-p", "888", "-o", "command="],
  });
  assert.equal(
    expectedRunnerIsAlive(888, jobDir, {
      platform: "linux",
      signalProcess: () => true,
      runCommand: posixRunCommand,
    }),
    true,
  );
  assert.equal(
    expectedRunnerIsAlive(888, "/tmp/other-job", {
      platform: "linux",
      signalProcess: () => true,
      runCommand: posixRunCommand,
    }),
    false,
  );
});

test("writeActiveJobStatus and recordProgress never overwrite state: cancelling back to running", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "job-cancel-race-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const jobDir = path.join(temp, "job");
  await mkdir(jobDir, { recursive: true });
  const createdAt = "2026-12-07T00:00:00.000Z";
  const cancelAt = "2026-12-07T00:00:02.000Z";

  await writeJobStatus(jobDir, {
    state: "cancelling",
    phase: "materializing_results",
    createdAt,
    updatedAt: cancelAt,
    cancellationRequestedAt: cancelAt,
  });

  // Case 1: on-disk status is already "cancelling" before SIGTERM arrives.
  const updated = await writeActiveJobStatus(
    jobDir,
    {
      phase: "materializing_results",
      createdAt,
      startedAt: createdAt,
      updatedAt: "2026-12-07T00:00:03.000Z",
      progress: { phase: "materializing_results", completed: 1, total: 2 },
    },
    { isCancellationRequested: () => false },
  );
  assert.equal(updated.state, "cancelling");
  assert.equal(updated.cancellationRequestedAt, cancelAt);
  const persisted = JSON.parse(
    await readFile(path.join(jobDir, "status.json"), "utf8"),
  );
  assert.equal(persisted.state, "cancelling");
  assert.equal(persisted.cancellationRequestedAt, cancelAt);

  // Case 2: SIGTERM sets the in-memory cancellation flag even if on-disk status was "running".
  await writeJobStatus(jobDir, {
    state: "running",
    phase: "preparing",
    createdAt,
    updatedAt: createdAt,
  });
  const sigtermTime = "2026-12-07T00:00:04.000Z";
  const afterFlag = await writeActiveJobStatus(
    jobDir,
    {
      phase: "materializing_results",
      createdAt,
      startedAt: createdAt,
      updatedAt: "2026-12-07T00:00:05.000Z",
    },
    {
      isCancellationRequested: () => true,
      cancellationRequestedAt: () => sigtermTime,
    },
  );
  assert.equal(afterFlag.state, "cancelling");
  assert.equal(afterFlag.cancellationRequestedAt, sigtermTime);
});

test("job-runner handles SIGTERM, keeps cancelling across progress writes, and finishes cancelled", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "job-runner-sigterm-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const artifactRoot = path.join(temp, "artifacts");
  const jobId = randomUUID();
  const jobDir = path.join(jobsRoot(artifactRoot), jobId);
  await mkdir(jobDir, { recursive: true });
  const createdAt = new Date().toISOString();
  const outputPath = path.join(temp, "output");
  await writeFile(
    path.join(jobDir, "job.json"),
    canonicalJson({
      schemaVersion: "tiangong.release.materialization-job.v1",
      jobId,
      createdAt,
      request: {
        intakeDir: path.join(temp, "intake"),
        outDir: outputPath,
        outputType: "result-process",
        resultProcessLayer: "lci",
        firstGeneration: true,
      },
      outputPath,
      paths: {
        job: path.join(jobDir, "job.json"),
        status: path.join(jobDir, "status.json"),
        process: path.join(jobDir, "process.json"),
        log: path.join(jobDir, "job.log"),
        exitCode: path.join(jobDir, "exit-code"),
        result: path.join(jobDir, "result.json"),
      },
    }),
  );
  await writeJobStatus(jobDir, {
    state: "queued",
    phase: "queued",
    createdAt,
    updatedAt: createdAt,
  });

  const events = [];
  const observedStatesDuringRun = [];
  let recordedExitCode = null;

  const outcome = await runMaterializationJob(jobDir, {
    emitImpl: (event) => events.push(event),
    setExitCode: (code) => {
      recordedExitCode = code;
    },
    materializeImpl: async ({ onProgress, signal }) => {
      await onProgress({
        phase: "planning_result_versions",
        completed: 1,
        total: 4,
      });
      observedStatesDuringRun.push(
        JSON.parse(await readFile(path.join(jobDir, "status.json"), "utf8"))
          .state,
      );

      // Simulate cancelMaterializationJob setting state: "cancelling" before SIGTERM arrives.
      const beforeCancel = JSON.parse(
        await readFile(path.join(jobDir, "status.json"), "utf8"),
      );
      await writeJobStatus(jobDir, {
        ...beforeCancel,
        state: "cancelling",
        updatedAt: new Date().toISOString(),
        cancellationRequestedAt: new Date().toISOString(),
      });

      // A progress write racing before SIGTERM must NOT revert "cancelling" to "running".
      await onProgress({
        phase: "materializing_results",
        completed: 1,
        total: 4,
      });
      observedStatesDuringRun.push(
        JSON.parse(await readFile(path.join(jobDir, "status.json"), "utf8"))
          .state,
      );

      // Deliver SIGTERM to the runner handler.
      process.emit("SIGTERM");
      assert.equal(signal.aborted, true);

      // Any subsequent progress callback after SIGTERM must preserve "cancelling" and reject with job_cancelled.
      await onProgress({
        phase: "materializing_results",
        completed: 2,
        total: 4,
      });
      assert.fail("Expected cancellation error after SIGTERM");
    },
  });

  assert.deepEqual(observedStatesDuringRun, ["running", "cancelling"]);
  assert.equal(outcome.state, "cancelled");
  assert.equal(recordedExitCode, 143);
  assert.ok(
    events.some((event) => event.event === "job_cancellation_requested"),
  );
  assert.ok(events.some((event) => event.event === "job_cancelled"));

  const finalStatus = JSON.parse(
    await readFile(path.join(jobDir, "status.json"), "utf8"),
  );
  assert.equal(finalStatus.state, "cancelled");
  assert.equal(finalStatus.phase, "cancelled");
  assert.equal(finalStatus.error.code, "job_cancelled");

  const finalResult = JSON.parse(
    await readFile(path.join(jobDir, "result.json"), "utf8"),
  );
  assert.equal(finalResult.ok, false);
  assert.equal(finalResult.cancelled, true);

  const inspected = await getMaterializationJob({ artifactRoot, jobId });
  assert.equal(inspected.state, "cancelled");
  assert.equal(inspected.exitCode, 143);
});

test(
  "cancelMaterializationJob sends SIGTERM to a live detached runner and reaches cancelled",
  { skip: process.platform === "win32" },
  async (t) => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "job-live-cancel-"));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const artifactRoot = path.join(temp, "artifacts");
    const jobId = randomUUID();
    const jobDir = path.join(jobsRoot(artifactRoot), jobId);
    await mkdir(jobDir, { recursive: true });
    const createdAt = new Date().toISOString();
    const script = `
      import { writeJobStatus } from ${JSON.stringify(fileURLToPath(new URL("../lib/background-job.mjs", import.meta.url)))};
      const jobDir = process.argv[2];
      process.on("SIGTERM", async () => {
        await writeJobStatus(jobDir, {
          state: "cancelled",
          phase: "cancelled",
          createdAt: ${JSON.stringify(createdAt)},
          updatedAt: new Date().toISOString(),
        });
        process.exit(143);
      });
      await writeJobStatus(jobDir, {
        state: "running",
        phase: "preparing",
        createdAt: ${JSON.stringify(createdAt)},
        updatedAt: new Date().toISOString(),
      });
      setInterval(() => {}, 1000);
    `;
    const fakeRunner = path.join(temp, "job-runner.mjs");
    await writeFile(fakeRunner, script);
    await writeFile(
      path.join(jobDir, "job.json"),
      canonicalJson({
        schemaVersion: "tiangong.release.materialization-job.v1",
        jobId,
        createdAt,
        request: { intakeDir: temp, outDir: path.join(temp, "out") },
        outputPath: path.join(temp, "out"),
        paths: {
          job: path.join(jobDir, "job.json"),
          status: path.join(jobDir, "status.json"),
          process: path.join(jobDir, "process.json"),
          log: path.join(jobDir, "job.log"),
          exitCode: path.join(jobDir, "exit-code"),
          result: path.join(jobDir, "result.json"),
        },
      }),
    );
    await writeJobStatus(jobDir, {
      state: "queued",
      phase: "queued",
      createdAt,
      updatedAt: createdAt,
    });
    const child = spawn(process.execPath, [fakeRunner, jobDir], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    t.after(() => {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {}
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    await writeFile(
      path.join(jobDir, "process.json"),
      canonicalJson({
        pid: child.pid,
        startedAt: new Date().toISOString(),
        runner: "detached-node.v1",
        jobDir,
      }),
    );

    // Wait for child to transition to running.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const current = await getMaterializationJob({ artifactRoot, jobId });
      if (current.state === "running" && current.processAlive) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const cancelResponse = await cancelMaterializationJob({
      artifactRoot,
      jobId,
    });
    assert.equal(cancelResponse.cancellationRequested, true);
    assert.ok(["cancelling", "cancelled"].includes(cancelResponse.state));

    let finalJob;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      finalJob = await getMaterializationJob({ artifactRoot, jobId });
      if (finalJob.state === "cancelled" && !finalJob.processAlive) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(finalJob.state, "cancelled");
    assert.equal(finalJob.processAlive, false);
    assert.ok(JOB_RUNNER_PATH.endsWith("job-runner.mjs"));
  },
);

test("startMaterializationJob spawns detached Node directly without nohup", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "job-detached-spawn-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const artifactRoot = path.join(temp, "artifacts");
  const started = await startMaterializationJob({
    artifactRoot,
    request: {
      intakeDir: path.join(temp, "missing-intake"),
      outDir: path.join(temp, "output"),
      processUuids: ["11111111-1111-4111-8111-111111111111@01.00.000"],
      outputType: "result-process",
      resultProcessLayer: "lci",
      firstGeneration: true,
    },
  });
  const processRecord = JSON.parse(
    await readFile(path.join(started.jobDir, "process.json"), "utf8"),
  );
  assert.equal(processRecord.runner, "detached-node.v1");
  assert.equal(Number.isInteger(processRecord.pid), true);
  assert.ok(processRecord.pid > 0);
  let observed;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    observed = await getMaterializationJob({
      artifactRoot,
      jobId: started.jobId,
    });
    if (["failed", "interrupted"].includes(observed.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(observed.state, "failed");
  assert.equal(observed.exitCode, 1);
});

test("resolveResultVariantVersions delegates duplicate variant rejection cleanly", () => {
  const duplicateDraft = {
    axis: { processIndex: 0 },
    provisional: {
      uuid: "e69b636c-c09d-5584-a00e-5ae3380594de",
      sourceProcess: {
        id: "11111111-1111-4111-8111-111111111111",
        version: "01.00.000",
      },
    },
    hashes: {
      semanticHash: "a".repeat(64),
      versionSignificantHash: "a".repeat(64),
      canonicalContentHash: "a".repeat(64),
    },
  };
  assert.throws(
    () =>
      resolveResultVariantVersions(
        [duplicateDraft, { ...duplicateDraft, axis: { processIndex: 1 } }],
        indexPreviousResultVariants(null),
      ),
    (error) => error.code === "result_source_variant_duplicate",
  );
});
