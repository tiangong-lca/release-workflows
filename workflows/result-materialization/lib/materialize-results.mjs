import { applyResultVersionPlan } from "./registry-version-plan.mjs";
import {
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { canonicalJson, fail } from "./common.mjs";
import { mapWithConcurrency } from "./concurrency.mjs";
import { loadMaterializationContext, selectAxes } from "./context.mjs";
import { RESULT_PROFILES } from "./identity.mjs";
import { renderResultProcess } from "./result-renderer.mjs";
import {
  assertNoContentCollision,
  hashJson,
  indexPreviousResultVariants,
  resolveExactSourceVariantVersions,
  versionSignificantHash,
} from "./versioning.mjs";

export async function materializeResults({
  intakeDir,
  outDir,
  processUuids,
  includeDirectProviders = false,
  resultProcessLayer = "lci-lcia",
  firstGeneration = false,
  previousManifestPath,
  resultVersionPlan,
  onProgress,
  context: suppliedContext,
  concurrency = 2,
  signal,
}) {
  throwIfAborted(signal);
  if (firstGeneration === Boolean(previousManifestPath)) {
    fail(
      "version_history_choice_required",
      "Choose exactly one of --first-generation or --previous-manifest",
    );
  }
  const previousManifest = previousManifestPath
    ? JSON.parse(await readFile(path.resolve(previousManifestPath), "utf8"))
    : null;
  const previous = indexPreviousResultVariants(previousManifest);
  const context =
    suppliedContext ?? (await loadMaterializationContext(intakeDir));
  const rootAxes = selectAxes(context, processUuids);
  if (!rootAxes.length)
    fail("empty_selection", "Result materialization selection is empty");
  const profile = RESULT_PROFILES[resultProcessLayer];
  if (!profile)
    fail(
      "unsupported_result_process_layer",
      `Unsupported Result Process layer: ${resultProcessLayer}`,
    );
  const rootIndexes = new Set(rootAxes.map((axis) => axis.processIndex));
  const requiredIndexes = new Set(rootIndexes);
  if (includeDirectProviders) {
    for (const edge of context.technosphereEdges) {
      if (rootIndexes.has(edge.dependentProcessIndex)) {
        requiredIndexes.add(edge.balancingProcessIndex);
      }
    }
  }
  const axes = context.axes.filter((axis) =>
    requiredIndexes.has(axis.processIndex),
  );
  await onProgress?.({
    phase: "planning_result_versions",
    completed: 0,
    total: axes.length,
  });
  const drafts = [];
  for (const [index, axis] of axes.entries()) {
    throwIfAborted(signal);
    const provisional = renderResultProcess(
      context,
      axis,
      "01.00.000",
      resultProcessLayer,
    );
    const hashes = resultHashes(provisional);
    drafts.push({
      axis,
      provisional: {
        uuid: provisional.uuid,
        sourceProcess: provisional.sourceProcess,
      },
      hashes,
    });
    await onProgress?.({
      phase: "planning_result_versions",
      completed: index + 1,
      total: axes.length,
      currentProcess: `${axis.rootProcess.id}@${axis.rootProcess.version}`,
    });
  }
  const resolutions = resolveResultVariantVersions(drafts, previous);
  applyResultVersionPlan(
    resultVersionPlan,
    drafts,
    resolutions,
    (draft, version) =>
      hashJson(
        renderResultProcess(context, draft.axis, version, resultProcessLayer)
          .document,
      ),
  );
  const target = path.resolve(outDir);
  const staging = await mkdtemp(`${target}.tmp-`);
  try {
    const datasetDir = path.join(staging, "canonical-datasets", "processes");
    await mkdir(datasetDir, { recursive: true });
    let completed = 0;
    let outputBytes = 0;
    await onProgress?.({
      phase: "materializing_results",
      completed,
      total: drafts.length,
    });
    const descriptors = await mapWithConcurrency(
      drafts,
      concurrency,
      async ({ axis }) => {
        throwIfAborted(signal);
        const { historical, ...resolution } = resolutions.get(
          axis.processIndex,
        );
        const rendered = renderResultProcess(
          context,
          axis,
          resolution.version,
          resultProcessLayer,
        );
        const finalHashes = resultHashes(rendered);
        const descriptor = {
          schemaVersion: "tiangong.release.dataset-descriptor.v1",
          datasetType: "process",
          role: "result_process",
          processIndex: axis.processIndex,
          uuid: rendered.uuid,
          version: rendered.version,
          profile,
          materializationRole: rootIndexes.has(axis.processIndex)
            ? includeDirectProviders
              ? "resulting"
              : "primary"
            : "dependency",
          sourceProcess: rendered.sourceProcess,
          referencePivot: rendered.referencePivot,
          identity: rendered.identity,
          versionChange: resolution.change,
          ...finalHashes,
          counts: rendered.counts,
        };
        assertNoContentCollision(descriptor, historical);
        const fileName = `${descriptor.uuid}_${descriptor.version}.json`;
        const content = canonicalJson(rendered.document);
        await writeFile(path.join(datasetDir, fileName), content, {
          flag: "wx",
        });
        outputBytes += Buffer.byteLength(content);
        completed += 1;
        await onProgress?.({
          phase: "materializing_results",
          completed,
          total: drafts.length,
          outputBytes,
          currentProcess: `${axis.rootProcess.id}@${axis.rootProcess.version}`,
        });
        return {
          ...descriptor,
          path: `canonical-datasets/processes/${fileName}`,
        };
      },
    );
    descriptors.sort((left, right) => left.processIndex - right.processIndex);
    await onProgress?.({
      phase: "freezing_result_catalog",
      completed: 0,
      total: 1,
    });
    const catalogDatasets = [];
    for (const descriptor of descriptors) {
      catalogDatasets.push(descriptor);
    }
    const catalog = {
      schemaVersion: "tiangong.release.result-catalog.v1",
      completeness: "complete-for-selection",
      outputType: includeDirectProviders ? "lifecycle_model" : "result_process",
      resultProcessLayer,
      calculationId: context.intake.source.calculationId,
      bundleContentHash: context.intake.source.bundleContentHash,
      selection: rootAxes.map((axis) => axis.rootProcess).sort(compareIdentity),
      requiredResults: axes
        .map((axis) => axis.rootProcess)
        .sort(compareIdentity),
      datasets: catalogDatasets,
    };
    await writeFile(
      path.join(staging, "result-catalog.json"),
      canonicalJson(catalog),
      { flag: "wx" },
    );
    await onProgress?.({
      phase: "freezing_result_catalog",
      completed: 1,
      total: 1,
    });
    await writeFile(
      path.join(staging, "materialization-report.json"),
      canonicalJson({
        schemaVersion: "tiangong.release.result-materialization-report.v2",
        outcome: "materialized",
        completeness: "complete-for-selection",
        datasetCount: descriptors.length,
        versionChanges: countChanges(descriptors),
        validator: "@tiangong-lca/tidas-sdk@0.6.0",
      }),
      { flag: "wx" },
    );
    await mkdir(path.dirname(target), { recursive: true });
    await rename(staging, target);
    return { path: target, catalog };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (error.code === "EEXIST" || error.code === "ENOTEMPTY") {
      fail(
        error.syscall === "rename" ? "output_exists" : "duplicate_uuid",
        error.syscall === "rename"
          ? `Refusing to overwrite existing output: ${target}`
          : `Duplicate canonical dataset UUID collision: ${error.message}`,
      );
    }
    throw error;
  }
}

export function resultHashes(result) {
  const data = result.document.processDataSet;
  const semantic = {
    schema: "tiangong.release.result-process-semantic.v2",
    profile: result.profile,
    uuid: result.uuid,
    sourceProcess: result.sourceProcess,
    referencePivot: result.referencePivot,
    quantitativeReference: data.processInformation.quantitativeReference,
    typeOfDataSet:
      data.modellingAndValidation.LCIMethodAndAllocation.typeOfDataSet,
    exchanges: asArray(data.exchanges?.exchange).map((exchange) => ({
      flow: {
        uuid: exchange.referenceToFlowDataSet["@refObjectId"].toLowerCase(),
        version: exchange.referenceToFlowDataSet["@version"],
      },
      direction: exchange.exchangeDirection,
      location: exchange.location ?? null,
      meanAmount: exchange.meanAmount,
    })),
    lciaResults: asArray(data.LCIAResults?.LCIAResult).map((item) => ({
      method: {
        uuid: item.referenceToLCIAMethodDataSet["@refObjectId"].toLowerCase(),
        version: item.referenceToLCIAMethodDataSet["@version"],
      },
      meanAmount: item.meanAmount,
    })),
  };
  return {
    versionSignificantHash: versionSignificantHash(result.document),
    semanticHash: hashJson(semantic),
    canonicalContentHash: hashJson(result.document),
  };
}

export function resolveResultVariantVersions(drafts, previous) {
  return resolveExactSourceVariantVersions(drafts, previous, {
    datasetType: "process",
    duplicateCode: "result_source_variant_duplicate",
  });
}

function countChanges(descriptors) {
  return descriptors.reduce((result, item) => {
    result[item.versionChange] = (result[item.versionChange] ?? 0) + 1;
    return result;
  }, {});
}

function compareIdentity(left, right) {
  return (
    left.id.localeCompare(right.id) || left.version.localeCompare(right.version)
  );
}

function asArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  fail("job_cancelled", "Materialization job was cancelled");
}
