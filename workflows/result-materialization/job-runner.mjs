#!/usr/bin/env node
import { readFile, statfs, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import path from "node:path";
import { canonicalJson } from "./lib/common.mjs";
import {
  TERMINAL_JOB_STATES,
  readOptionalJobStatus,
  writeJobStatus,
} from "./lib/background-job.mjs";
import { materialize } from "./lib/materialize.mjs";

export function createJobCancelledError(signal = "SIGTERM") {
  const error = new Error(`Materialization job was cancelled by ${signal}`);
  error.code = "job_cancelled";
  error.details = { signal };
  return error;
}

export async function writeActiveJobStatus(
  jobDir,
  statusPayload,
  {
    isCancellationRequested = () => false,
    cancellationRequestedAt = () => null,
  } = {},
) {
  const current = await readOptionalJobStatus(jobDir);
  if (current && TERMINAL_JOB_STATES.has(current.state)) {
    return current;
  }
  const cancelling =
    isCancellationRequested() || current?.state === "cancelling";
  const requestedAt =
    current?.cancellationRequestedAt ?? cancellationRequestedAt();
  const nextStatus = {
    ...statusPayload,
    state: cancelling ? "cancelling" : "running",
    ...(cancelling && requestedAt
      ? { cancellationRequestedAt: requestedAt }
      : {}),
  };
  await writeJobStatus(jobDir, nextStatus);
  return nextStatus;
}

export async function runMaterializationJob(
  rawJobDir,
  {
    materializeImpl = materialize,
    emitImpl = emit,
    registerSignals = true,
    setExitCode = (code) => {
      process.exitCode = code;
    },
  } = {},
) {
  const jobDir = path.resolve(rawJobDir ?? "");
  let job;
  let resourceTimer;
  let progressQueue = Promise.resolve();
  let startedAt = null;
  let latestProgress = null;
  let latestResources = null;
  let cancellationRequested = false;
  let cancellationSignal = null;
  let cancellationRequestedAt = null;
  const abortController = new AbortController();

  const cancellationControl = {
    isCancellationRequested: () => cancellationRequested,
    cancellationRequestedAt: () => cancellationRequestedAt,
  };

  const onCancelSignal = (signal) => {
    if (cancellationRequested) return;
    cancellationRequested = true;
    cancellationSignal = signal;
    cancellationRequestedAt = new Date().toISOString();
    abortController.abort(createJobCancelledError(signal));
    emitImpl({
      event: "job_cancellation_requested",
      jobId: job?.jobId ?? null,
      signal,
      time: cancellationRequestedAt,
    });
    progressQueue = progressQueue.then(async () => {
      try {
        const current = await readOptionalJobStatus(jobDir);
        if (current && TERMINAL_JOB_STATES.has(current.state)) return;
        await writeJobStatus(jobDir, {
          ...(current ?? {}),
          state: "cancelling",
          phase: current?.phase ?? latestProgress?.phase ?? "preparing",
          createdAt:
            current?.createdAt ?? job?.createdAt ?? cancellationRequestedAt,
          ...(startedAt ? { startedAt } : {}),
          updatedAt: cancellationRequestedAt,
          cancellationRequestedAt:
            current?.cancellationRequestedAt ?? cancellationRequestedAt,
          ...(latestProgress !== null ? { progress: latestProgress } : {}),
          ...(latestResources !== null ? { resources: latestResources } : {}),
        });
      } catch {}
    });
  };

  const handleSigterm = () => onCancelSignal("SIGTERM");
  const handleSighup = () => {};

  if (registerSignals) {
    process.on("SIGTERM", handleSigterm);
    if (process.platform !== "win32") {
      process.on("SIGHUP", handleSighup);
    }
  }

  try {
    job = JSON.parse(await readFile(path.join(jobDir, "job.json"), "utf8"));
    startedAt = new Date().toISOString();
    let lastProgressWriteAt = 0;
    let lastProgressPhase = null;
    const startedAtMs = Date.now();
    let phaseStartedAtMs = startedAtMs;
    await writeActiveJobStatus(
      jobDir,
      {
        phase: "preparing",
        createdAt: job.createdAt,
        startedAt,
        updatedAt: startedAt,
        progress: null,
      },
      cancellationControl,
    );
    emitImpl({ event: "job_started", jobId: job.jobId, time: startedAt });
    const sampleResources = async () => {
      const memory = process.memoryUsage();
      const usage = process.resourceUsage();
      const elapsedSeconds = Math.max(0, (Date.now() - startedAtMs) / 1000);
      const phaseElapsedSeconds = Math.max(
        0,
        (Date.now() - phaseStartedAtMs) / 1000,
      );
      const completed = latestProgress?.completed;
      const total = latestProgress?.total;
      const itemsPerSecond =
        Number.isFinite(completed) && phaseElapsedSeconds > 0
          ? completed / phaseElapsedSeconds
          : null;
      let diskFreeBytes = null;
      try {
        const disk = await statfs(path.dirname(job.outputPath), {
          bigint: true,
        });
        diskFreeBytes = Number(disk.bavail * disk.bsize);
      } catch {}
      return {
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        heapLimitBytes: getHeapStatistics().heap_size_limit,
        externalBytes: memory.external,
        arrayBuffersBytes: memory.arrayBuffers,
        maxRssBytes: usage.maxRSS * 1024,
        userCpuMicros: usage.userCPUTime,
        systemCpuMicros: usage.systemCPUTime,
        elapsedSeconds,
        phaseElapsedSeconds,
        itemsPerSecond,
        etaSeconds:
          Number.isFinite(total) && itemsPerSecond > 0
            ? Math.max(0, (total - completed) / itemsPerSecond)
            : null,
        outputBytes: latestProgress?.outputBytes ?? null,
        diskFreeBytes,
      };
    };
    resourceTimer = setInterval(() => {
      progressQueue = progressQueue.then(async () => {
        try {
          const time = new Date().toISOString();
          latestResources = await sampleResources();
          emitImpl({
            event: "resource_sample",
            jobId: job.jobId,
            time,
            phase: lastProgressPhase ?? "preparing",
            ...latestResources,
          });
          const current = await readOptionalJobStatus(jobDir);
          if (!current || TERMINAL_JOB_STATES.has(current.state)) return;
          await writeActiveJobStatus(
            jobDir,
            {
              ...current,
              updatedAt: time,
              resources: latestResources,
            },
            cancellationControl,
          );
        } catch {}
      });
    }, 5000);
    resourceTimer.unref();
    const recordProgress = async (progress) => {
      latestProgress = progress;
      const now = Date.now();
      const phaseChanged = progress.phase !== lastProgressPhase;
      if (phaseChanged) phaseStartedAtMs = now;
      const phaseCompleted =
        Number.isInteger(progress.total) &&
        progress.completed === progress.total;
      if (
        !phaseChanged &&
        !phaseCompleted &&
        now - lastProgressWriteAt < 1000
      ) {
        return;
      }
      lastProgressWriteAt = now;
      lastProgressPhase = progress.phase;
      const updatedAt = new Date().toISOString();
      const resources = await sampleResources();
      latestResources = resources;
      emitImpl({
        event: "progress",
        jobId: job.jobId,
        time: updatedAt,
        ...progress,
        resources,
      });
      try {
        await writeActiveJobStatus(
          jobDir,
          {
            phase: progress.phase,
            createdAt: job.createdAt,
            startedAt,
            updatedAt,
            progress,
            resources,
          },
          cancellationControl,
        );
      } catch (error) {
        emitImpl({
          event: "status_write_failed",
          jobId: job.jobId,
          time: new Date().toISOString(),
          message: error.message,
        });
      }
    };
    const onProgress = (progress) => {
      progressQueue = progressQueue.then(() => recordProgress(progress));
      if (cancellationRequested) {
        return progressQueue.then(() => {
          throw createJobCancelledError(cancellationSignal ?? "SIGTERM");
        });
      }
      return progressQueue;
    };
    if (cancellationRequested) {
      throw createJobCancelledError(cancellationSignal ?? "SIGTERM");
    }
    const request = job.request;
    const result = await materializeImpl({
      intakeDir: request.intakeDir,
      outDir: request.outDir,
      artifactRoot: request.artifactRoot,
      processUuids: request.processUuids,
      outputType: request.outputType,
      resultProcessLayer: request.resultProcessLayer,
      firstGeneration: request.firstGeneration,
      previousManifestPath: request.previousManifestPath,
      resultVersionPlanPath: request.resultVersionPlanPath,
      concurrency: request.concurrency,
      signal: abortController.signal,
      onProgress,
    });
    const completedAt = new Date().toISOString();
    clearInterval(resourceTimer);
    await progressQueue;
    const payload = {
      ok: true,
      jobId: job.jobId,
      output: result.path,
      manifest: path.join(result.path, "materialization-manifest.json"),
      request: result.request,
      summary: result.summary,
      disposition: result.disposition,
      pathPolicy: result.pathPolicy,
      artifactIdentity: result.artifactIdentity,
      completedAt,
    };
    await writeFile(job.paths.result, canonicalJson(payload), { flag: "wx" });
    await writeFile(job.paths.exitCode, "0\n", { flag: "wx" });
    await writeJobStatus(jobDir, {
      state: "succeeded",
      phase: "completed",
      createdAt: job.createdAt,
      startedAt,
      updatedAt: completedAt,
      completedAt,
      progress: { phase: "completed", ...result.summary },
      resources: latestResources,
    });
    emitImpl({
      event: "job_completed",
      jobId: job.jobId,
      time: completedAt,
      ...result.summary,
    });
    return { state: "succeeded", exitCode: 0, payload };
  } catch (error) {
    if (resourceTimer) clearInterval(resourceTimer);
    await progressQueue.catch(() => {});
    if (cancellationRequested || error?.code === "job_cancelled") {
      const cancelledAt = new Date().toISOString();
      const signal = cancellationSignal ?? error?.details?.signal ?? "SIGTERM";
      const cancelError = {
        code: "job_cancelled",
        message:
          error?.message ?? `Materialization job was cancelled by ${signal}`,
        details: { signal },
      };
      const payload = {
        ok: false,
        cancelled: true,
        jobId: job?.jobId ?? null,
        error: cancelError,
        cancelledAt,
      };
      emitImpl({
        event: "job_cancelled",
        jobId: job?.jobId ?? null,
        time: cancelledAt,
        signal,
      });
      try {
        await writeFile(
          path.join(jobDir, "result.json"),
          canonicalJson(payload),
          { flag: "wx" },
        );
      } catch {}
      try {
        await writeJobStatus(jobDir, {
          state: "cancelled",
          phase: "cancelled",
          createdAt: job?.createdAt ?? cancelledAt,
          ...(startedAt ? { startedAt } : {}),
          updatedAt: cancelledAt,
          cancelledAt,
          ...(cancellationRequestedAt ? { cancellationRequestedAt } : {}),
          progress: latestProgress,
          resources: latestResources,
          error: cancelError,
        });
      } catch {}
      try {
        await writeFile(path.join(jobDir, "exit-code"), "143\n", {
          flag: "wx",
        });
      } catch {}
      setExitCode(143);
      return { state: "cancelled", exitCode: 143, payload };
    }
    const failedAt = new Date().toISOString();
    const payload = {
      ok: false,
      error: {
        code: error.code ?? "unexpected_error",
        message: error.message,
        details: error.details ?? {},
      },
      failedAt,
    };
    emitImpl({
      event: "job_failed",
      jobId: job?.jobId ?? null,
      time: failedAt,
      ...payload.error,
    });
    try {
      await writeFile(
        path.join(jobDir, "result.json"),
        canonicalJson(payload),
        { flag: "wx" },
      );
      await writeFile(path.join(jobDir, "exit-code"), "1\n", { flag: "wx" });
      await writeJobStatus(jobDir, {
        state: "failed",
        phase: "failed",
        createdAt: job?.createdAt ?? failedAt,
        updatedAt: failedAt,
        failedAt,
        error: payload.error,
      });
    } catch {}
    setExitCode(1);
    return { state: "failed", exitCode: 1, payload };
  } finally {
    if (resourceTimer) clearInterval(resourceTimer);
    if (registerSignals) {
      process.off("SIGTERM", handleSigterm);
      if (process.platform !== "win32") {
        process.off("SIGHUP", handleSighup);
      }
    }
  }
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function isDirectEntry() {
  return (
    Boolean(process.argv[1]) &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  );
}

if (isDirectEntry()) {
  await runMaterializationJob(process.argv[2]);
}
