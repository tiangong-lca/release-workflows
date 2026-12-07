import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import canonicalize from "canonicalize";
import { LifeCycleModelSchema, ProcessSchema } from "@tiangong-lca/tidas-sdk";
import { canonicalJson, sha256Bytes, sha256File } from "../lib/common.mjs";
import { createIntake } from "../lib/intake.mjs";
import { materialize } from "../lib/materialize.mjs";
import { materializeDerivedResult } from "../lib/derived-result.mjs";
import { normalizeCompatibleProcessDocument } from "../lib/process-compat.mjs";
import { hashJson } from "../lib/versioning.mjs";
import {
  reference,
  validUnitProcess,
} from "../test-support/process-fixture.mjs";
import { analyzeTransformation } from "../../dataset-transformation/lib/analysis.mjs";
import { freezeTransformation } from "../../dataset-transformation/lib/freeze.mjs";
import { executeTransformation } from "../../dataset-transformation/lib/execute.mjs";

const execFileAsync = promisify(execFile);

const PROCESS_ID = "11111111-1111-4111-8111-111111111111";
const PROVIDER_ID = "99999999-9999-4999-8999-999999999999";
const FLOW_ID = "22222222-2222-4222-8222-222222222222";
const PROVIDER_FLOW_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LCIA_METHOD_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CALCULATION_ID = "33333333-3333-4333-8333-333333333333";
const VERSION = "01.00.000";

const ZURICH_NFD = "Zu\u0308rich";
const ZURICH_NFC = "Z\u00fcrich";
const MONTREAL_NFD = "Montre\u0301al";
const MONTREAL_NFC = "Montr\u00e9al";

test("golden single-<exchange> Process payload and LifeCycleModel (lifeCycleModelDataSet) pass through result-materialization without crashing or mangling keys", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "golden-materialization-"));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const bundle = path.join(temp, "bundle");
  for (const directory of ["source", "axes", "results", "graph"]) {
    await mkdir(path.join(bundle, directory), { recursive: true });
  }

  // Construct golden single-<exchange> Process payload where XML->JSON emitted a
  // single plain object for exchanges.exchange rather than a 1-element array,
  // plus NFD Unicode strings ("Zürich" / "Montréal") in process metadata.
  const rootProcess = validUnitProcess(
    PROCESS_ID,
    FLOW_ID,
    `Single-exchange grid ${ZURICH_NFD}`,
  );
  rootProcess.processDataSet.processInformation.dataSetInformation[
    "common:generalComment"
  ] = {
    "@xml:lang": "en",
    "#text": `Golden source from ${ZURICH_NFD} to ${MONTREAL_NFD}.`,
  };
  const singleExchangeObject = rootProcess.processDataSet.exchanges.exchange[0];
  rootProcess.processDataSet.exchanges = { exchange: singleExchangeObject };
  const snapshotBeforeCompat = structuredClone(rootProcess);

  // Compatibility normalization wraps the single exchange on a copy without mutating source.
  const compatCopy = normalizeCompatibleProcessDocument(rootProcess);
  assert.deepEqual(rootProcess, snapshotBeforeCompat);
  assert.equal(
    Array.isArray(compatCopy.processDataSet.exchanges.exchange),
    true,
  );
  assert.equal(compatCopy.processDataSet.exchanges.exchange.length, 1);
  assert.equal(ProcessSchema.safeParse(compatCopy).success, true);

  const providerProcess = validUnitProcess(
    PROVIDER_ID,
    PROVIDER_FLOW_ID,
    `Provider plant ${MONTREAL_NFD}`,
  );
  providerProcess.processDataSet.exchanges = {
    exchange: providerProcess.processDataSet.exchanges.exchange[0],
  };

  const sourceRecords = [
    {
      schemaVersion: "tiangong.source-closure.dataset.v1",
      datasetType: "process",
      role: "unit_process",
      uuid: PROCESS_ID,
      version: VERSION,
      path: `processes/${PROCESS_ID}_${VERSION}.json`,
      sha256: sha(Buffer.from(canonicalize(rootProcess))),
      document: rootProcess,
    },
    {
      schemaVersion: "tiangong.source-closure.dataset.v1",
      datasetType: "process",
      role: "unit_process",
      uuid: PROVIDER_ID,
      version: VERSION,
      path: `processes/${PROVIDER_ID}_${VERSION}.json`,
      sha256: sha(Buffer.from(canonicalize(providerProcess))),
      document: providerProcess,
    },
  ];
  const axisRecords = [
    {
      processIndex: 0,
      rootProcess: { id: PROCESS_ID, version: VERSION },
      quantitativeReference: {
        exchangeInternalId: "0",
        flow: { id: FLOW_ID, version: VERSION },
        direction: "Output",
        referenceUnit: "kg",
        meanAmount: 1,
      },
    },
    {
      processIndex: 1,
      rootProcess: { id: PROVIDER_ID, version: VERSION },
      quantitativeReference: {
        exchangeInternalId: "0",
        flow: { id: PROVIDER_FLOW_ID, version: VERSION },
        direction: "Output",
        referenceUnit: "kg",
        meanAmount: 1,
      },
    },
  ];
  const technosphereRecords = [
    {
      dependentProcessIndex: 0,
      residualExchangeInternalId: "1",
      balancingProcessIndex: 1,
      balancingReferenceExchangeInternalId: "0",
      residualCoefficient: -2,
      referenceCoefficient: 1,
      routingWeight: 1,
      activityRequirement: 2,
      flow: { id: PROVIDER_FLOW_ID, version: VERSION },
      location: "GLO",
    },
  ];

  await writeCalculationBundle(bundle, [
    ["source_closure", "source/source-closure.ndjson.gz", sourceRecords],
    ["process_axis", "axes/processes-000000.ndjson.gz", axisRecords],
    ["lci", "results/lci-000000.ndjson.gz", []],
    ["lcia", "results/lcia-000000.ndjson.gz", []],
    ["biosphere_edges", "graph/biosphere-000000.ndjson.gz", []],
    [
      "technosphere_edges",
      "graph/technosphere-000000.ndjson.gz",
      technosphereRecords,
    ],
  ]);

  const intakePath = path.join(temp, "intake");
  await createIntake({ bundle, outDir: intakePath });

  // 1. Result Process materialization from single-<exchange> object payload.
  const resultOnly = await materialize({
    intakeDir: intakePath,
    outDir: path.join(temp, "result-only"),
    processUuids: [`${PROCESS_ID}@${VERSION}`],
    outputType: "result-process",
    resultProcessLayer: "lci",
    firstGeneration: true,
  });
  const resultEntry = resultOnly.manifest.datasets.find(
    (item) => item.role === "result_process",
  );
  const resultRaw = await readFile(
    path.join(resultOnly.path, resultEntry.path),
    "utf8",
  );
  assert.equal(resultRaw.includes(ZURICH_NFC), true);
  assert.equal(resultRaw.includes(MONTREAL_NFC), true);
  assert.equal(resultRaw.includes(ZURICH_NFD), false);
  const resultDoc = JSON.parse(resultRaw);
  assert.equal(ProcessSchema.safeParse(resultDoc).success, true);
  assert.deepEqual(Object.keys(resultDoc), ["processDataSet"]);
  assert.equal(
    Array.isArray(resultDoc.processDataSet.exchanges.exchange),
    true,
  );
  assert.equal(resultDoc.processDataSet.exchanges.exchange.length, 1);
  assert.equal(
    resultDoc.processDataSet.exchanges.exchange[0]["@dataSetInternalID"],
    "0",
  );
  assert.equal(
    resultDoc.processDataSet.exchanges.exchange[0].referenceToFlowDataSet[
      "@refObjectId"
    ],
    FLOW_ID,
  );
  assert.equal(hashJson(resultDoc), resultEntry.canonicalContentHash);

  // 2. LifeCycleModel materialization from single-<exchange> object payloads.
  const modelDelivery = await materialize({
    intakeDir: intakePath,
    outDir: path.join(temp, "lifecycle-model"),
    processUuids: [`${PROCESS_ID}@${VERSION}`],
    outputType: "lifecycle-model",
    resultProcessLayer: "lci-lcia",
    firstGeneration: true,
  });
  assert.equal(modelDelivery.summary.primaryDatasetCount, 1);
  assert.equal(modelDelivery.summary.resultingDatasetCount, 1);
  assert.equal(modelDelivery.summary.dependencyDatasetCount, 1);

  const modelEntry = modelDelivery.manifest.datasets.find(
    (item) => item.datasetType === "lifecyclemodel",
  );
  assert.ok(modelEntry, "LifeCycleModel descriptor must be materialized");
  const modelRaw = await readFile(
    path.join(modelDelivery.path, modelEntry.path),
    "utf8",
  );
  assert.equal(modelRaw.includes(ZURICH_NFC), true);
  assert.equal(modelRaw.includes(ZURICH_NFD), false);
  const modelDoc = JSON.parse(modelRaw);

  // Exact key preservation for lifeCycleModelDataSet (no mangling/lowercasing).
  assert.deepEqual(Object.keys(modelDoc), ["lifeCycleModelDataSet"]);
  const lcm = modelDoc.lifeCycleModelDataSet;
  for (const requiredKey of [
    "@xmlns",
    "@xmlns:acme",
    "@xmlns:common",
    "@xmlns:xsi",
    "@locations",
    "@version",
    "@xsi:schemaLocation",
    "lifeCycleModelInformation",
    "modellingAndValidation",
    "administrativeInformation",
  ]) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(lcm, requiredKey),
      `lifeCycleModelDataSet must preserve exact key ${requiredKey}`,
    );
  }
  assert.equal(
    lcm.lifeCycleModelInformation.dataSetInformation["common:UUID"],
    modelEntry.uuid,
  );
  assert.equal(
    lcm.lifeCycleModelInformation.dataSetInformation
      .referenceToResultingProcess["@refObjectId"],
    modelEntry.resultProcess.uuid,
  );
  assert.equal(
    lcm.lifeCycleModelInformation.quantitativeReference
      .referenceToReferenceProcess,
    0,
  );
  const instances =
    lcm.lifeCycleModelInformation.technology.processes.processInstance;
  assert.equal(instances.length, 2);
  assert.equal(instances[0]["@dataSetInternalID"], "0");
  assert.equal(instances[0].referenceToProcess["@refObjectId"], PROCESS_ID);
  assert.equal(instances[1]["@dataSetInternalID"], "1");
  assert.equal(instances[1]["@multiplicationFactor"], "2");
  assert.equal(
    instances[1].connections.outputExchange["@flowUUID"],
    PROVIDER_FLOW_ID,
  );
  assert.equal(
    instances[1].connections.outputExchange.downstreamProcess["@id"],
    "0",
  );
  assert.equal(LifeCycleModelSchema.safeParse(modelDoc).success, true);
  assert.equal(hashJson(modelDoc), modelEntry.canonicalContentHash);

  // Replay with --previous-manifest preserves LifeCycleModel version and hash cleanly.
  const replay = await materialize({
    intakeDir: intakePath,
    outDir: path.join(temp, "lifecycle-model-replay"),
    processUuids: [`${PROCESS_ID}@${VERSION}`],
    outputType: "lifecycle-model",
    resultProcessLayer: "lci-lcia",
    previousManifestPath: path.join(
      modelDelivery.path,
      "materialization-manifest.json",
    ),
  });
  const replayedModel = replay.manifest.datasets.find(
    (item) => item.datasetType === "lifecyclemodel",
  );
  assert.equal(replayedModel.versionChange, "reuse");
  assert.equal(
    replayedModel.canonicalContentHash,
    modelEntry.canonicalContentHash,
  );
});

test("golden single-<exchange> Result Process handoff passes from dataset-transformation into materializeDerivedResult", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "golden-derived-handoff-"));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const inputIds = [
    "11111111-1111-4111-8111-111111111101",
    "11111111-1111-4111-8111-111111111102",
  ];
  const outputId = "22222222-2222-4222-8222-222222222201";
  const candidate = await createSingleExchangeResultCandidate(temp, inputIds);

  const draft = {
    schemaVersion: "tiangong.release.dataset-transformation-dsl.v0",
    status: "draft",
    operation: {
      type: "result-process.weighted-aggregate.v0",
      inputs: inputIds.map((uuid) => `process:${uuid}@${VERSION}`),
      weighting: {
        mode: "explicit",
        values: {
          [`process:${inputIds[0]}@${VERSION}`]: 0.4,
          [`process:${inputIds[1]}@${VERSION}`]: 0.6,
        },
      },
    },
    output: {
      identity: {
        uuid: outputId,
        version: VERSION,
        uri: `https://lcdn.tiangong.earth/datasetdetail/process.xhtml?uuid=${outputId}&version=${VERSION}`,
      },
      generatedAt: "2026-12-07T00:00:00.000Z",
    },
    policies: {
      prototypeInput: `process:${inputIds[0]}@${VERSION}`,
      exchangeMetadata: {
        base: "take-from-prototype-then-input-order",
        dataSources: "union-deduplicate",
        comments: "replace-with-lineage",
        uncertainty: "reset",
        allocations: "reset",
      },
    },
    decisions: [
      {
        conflictId: "operation:aggregation-target",
        strategy: "select-operation",
        value: "result-process.weighted-aggregate.v0",
        reason: "Golden regression tests derived result handoff",
      },
      {
        conflictId: "field:name",
        strategy: "rewrite",
        value: {
          baseName: [
            { "@xml:lang": "en", "#text": `Derived ${ZURICH_NFD} result` },
          ],
          treatmentStandardsRoutes: [
            { "@xml:lang": "en", "#text": "golden route" },
          ],
          mixAndLocationTypes: [
            { "@xml:lang": "en", "#text": "production mix, GLO" },
          ],
        },
        reason: "Distinct output name",
      },
      {
        conflictId: "field:generalComment",
        strategy: "rewrite",
        value: [
          { "@xml:lang": "en", "#text": `Derived mix for ${MONTREAL_NFD}.` },
        ],
        reason: "Explicit derived comment",
      },
      {
        conflictId: "field:geography",
        strategy: "rewrite",
        value: {
          locationOfOperationSupplyOrProduction: { "@location": "GLO" },
        },
        reason: "Explicit derived geography",
      },
      {
        conflictId: "field:annualVolume",
        strategy: "rewrite",
        value: [{ "@xml:lang": "en", "#text": "100 kg/year" }],
        reason: "Explicit annual-volume policy for derived golden fixture",
      },
    ],
  };

  const dslFile = path.join(temp, "draft.json");
  await writeFile(dslFile, JSON.stringify(draft));

  const analysis = await analyzeTransformation({
    candidateDir: candidate,
    dslFile,
    outDir: path.join(temp, "analysis"),
  });
  assert.equal(analysis.analysis.status, "ready");

  const frozen = await freezeTransformation({
    candidateDir: candidate,
    dslFile,
    analysisDir: analysis.path,
    outDir: path.join(temp, "frozen"),
  });
  const execution = await executeTransformation({
    candidateDir: candidate,
    specDir: frozen.path,
    outDir: path.join(temp, "execution"),
  });
  assert.equal(execution.handoff.status, "ready_for_result_materialization");

  const materialized = await materializeDerivedResult({
    candidateDir: candidate,
    transformationDir: execution.path,
    artifactRoot: path.join(temp, "artifacts"),
  });
  assert.equal(materialized.disposition, "created");
  const dataset = materialized.manifest.datasets[0];
  const raw = await readFile(
    path.join(materialized.path, dataset.path),
    "utf8",
  );
  assert.equal(raw.includes(ZURICH_NFC), true);
  assert.equal(raw.includes(MONTREAL_NFC), true);
  assert.equal(raw.includes(ZURICH_NFD), false);
  const parsed = JSON.parse(raw);
  assert.equal(ProcessSchema.safeParse(parsed).success, true);
  assert.equal(parsed.processDataSet.exchanges.exchange.length, 1);
  assert.equal(
    Number(parsed.processDataSet.exchanges.exchange[0].resultingAmount),
    1,
  );
  assert.equal(
    Number(parsed.processDataSet.LCIAResults.LCIAResult[0].meanAmount),
    22,
  );
  assert.equal(hashJson(parsed), dataset.canonicalContentHash);
});

async function createSingleExchangeResultCandidate(root, inputIds) {
  const candidate = path.join(root, "candidate");
  const resultRoot = path.join(root, "result-package-root");
  await mkdir(path.join(candidate, "packages"), { recursive: true });
  await mkdir(path.join(resultRoot, "processes"), { recursive: true });

  const sharedSource = reference(
    "source data set",
    "sources",
    "66666666-6666-4666-8666-666666666666",
    "Golden source",
  );
  const docs = inputIds.map((uuid, index) => {
    const doc = validUnitProcess(uuid, FLOW_ID, `Result ${index}`);
    const proc = doc.processDataSet;
    proc.modellingAndValidation.LCIMethodAndAllocation.typeOfDataSet =
      "LCI result";
    proc.modellingAndValidation.dataSourcesTreatmentAndRepresentativeness = {
      dataCutOffAndCompletenessPrinciples: {
        "@xml:lang": "en",
        "#text": "Golden completeness principle",
      },
      referenceToDataSource: sharedSource,
      annualSupplyOrProductionVolume: {
        "@xml:lang": "en",
        "#text": "100 kg/year",
      },
    };
    proc.processInformation.geography.locationOfOperationSupplyOrProduction[
      "@location"
    ] = index === 0 ? "CN" : "CH";
    proc.processInformation.dataSetInformation["common:generalComment"] = {
      "@xml:lang": "en",
      "#text": `aggregated LCI/LCIA result generated for ${index === 0 ? PROCESS_ID : PROVIDER_ID}@${VERSION} under calculation ${CALCULATION_ID}.`,
    };
    // Single-object exchange and single-object data source + single-object LCIAResult.
    const refExchange = proc.exchanges.exchange[0];
    refExchange.dataDerivationTypeStatus = "Calculated";
    refExchange.referencesToDataSource = {
      referenceToDataSource: sharedSource,
    };
    proc.exchanges = { exchange: refExchange };
    proc.LCIAResults = {
      LCIAResult: {
        referenceToLCIAMethodDataSet: reference(
          "LCIA method data set",
          "lciamethods",
          LCIA_METHOD_ID,
          "GWP100",
        ),
        meanAmount: String(index === 0 ? 10 : 30),
      },
    };
    return { uuid, doc };
  });

  const entries = [];
  for (const { uuid, doc } of docs) {
    const relative = `processes/${uuid}_${VERSION}.json`;
    const bytes = Buffer.from(canonicalJson(doc));
    await writeFile(path.join(resultRoot, relative), bytes);
    entries.push({
      byteSize: bytes.length,
      canonicalContentHash: hashJson(doc),
      datasetType: "process",
      path: relative,
      role: "result_process",
      sha256: sha256Bytes(bytes),
      uuid,
      version: VERSION,
    });
  }
  const archiveName = "TiangongLCA-golden-ResultDatabase.tidas.zip";
  const archive = path.join(candidate, "packages", archiveName);
  await execFileAsync("zip", ["-X", "-q", "-r", archive, "."], {
    cwd: resultRoot,
  });
  const archiveBytes = await readFile(archive);
  const packages = [
    {
      path: `packages/${archiveName}`,
      mediaType: "application/zip",
      byteSize: archiveBytes.length,
      sha256: await sha256File(archive),
    },
  ];
  const index = {
    schemaVersion: "tiangong.release.canonical-dataset-index.v1",
    datasetCount: entries.length,
    datasets: entries,
  };
  await writeFile(
    path.join(candidate, "canonical-dataset-index.json"),
    canonicalJson(index),
  );
  await writeFile(
    path.join(candidate, "release-candidate.json"),
    canonicalJson({
      schemaVersion: "tiangong.release.release-candidate.v1",
      status: "local_candidate",
      publicationAuthorized: false,
      releaseVersion: "golden",
      profile: "standalone-lifecyclemodel-result-full-closure.v1",
      packagePlanSha256: "a".repeat(64),
      canonicalDatasetIndexSha256: hashJson(index),
      packages,
      packageSetHash: hashJson(
        packages.map(({ path: itemPath, sha256, byteSize }) => ({
          path: itemPath,
          sha256,
          byteSize,
        })),
      ),
      validation: {
        delegatedTo: "tidas-tools",
        outcome: "passed",
        reportPath: "tidas-release-report.json",
        archiveReadbackReportPath: "package-verification-report.json",
      },
      scopeDecisionSha256: null,
    }),
  );
  return candidate;
}

async function writeCalculationBundle(bundle, artifactSpecs) {
  const artifacts = [];
  for (const [kind, relative, records] of artifactSpecs) {
    const plain = Buffer.from(
      records.map((record) => canonicalize(record)).join("\n") +
        (records.length ? "\n" : ""),
    );
    const compressed = gzipSync(plain, { level: 6, mtime: 0 });
    await writeFile(path.join(bundle, relative), compressed);
    artifacts.push({
      kind,
      path: relative,
      schemaVersion: `test.${kind}.v1`,
      mediaType: "application/x-ndjson",
      compression: "gzip",
      sha256: sha(compressed),
      uncompressedSha256: sha(plain),
      byteSize: compressed.length,
      uncompressedByteSize: plain.length,
      recordCount: records.length,
    });
  }
  const manifest = {
    schemaVersion: "tiangong.calculation-bundle.v2",
    calculationContractVersion: "1.0.0",
    calculationId: CALCULATION_ID,
    bundleContentHash: "0".repeat(64),
    scope: {
      coverageMode: "subset",
      processCount: 2,
      selectionManifestHash: "a".repeat(64),
    },
    snapshot: {
      id: "44444444-4444-4444-8444-444444444444",
      sha256: "b".repeat(64),
      processCount: 2,
      flowCount: 2,
      impactCount: 0,
    },
    solver: {},
    methodSet: {},
    artifacts,
    calculationEvidence: {},
    hashes: { algorithm: "sha256", canonicalJson: "RFC8785/JCS" },
  };
  const hashInput = structuredClone(manifest);
  delete hashInput.bundleContentHash;
  manifest.bundleContentHash = sha(Buffer.from(canonicalize(hashInput)));
  await writeFile(
    path.join(bundle, "calculation-bundle.json"),
    canonicalize(manifest),
  );
}

function sha(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
