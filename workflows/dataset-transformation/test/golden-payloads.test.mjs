import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { analyzeTransformation } from "../lib/analysis.mjs";
import { loadCandidate, loadProcessInputs } from "../lib/candidate.mjs";
import {
  canonicalJson,
  hashJson,
  sha256Bytes,
  sha256File,
} from "../lib/common.mjs";
import { executeTransformation } from "../lib/execute.mjs";
import { freezeTransformation } from "../lib/freeze.mjs";
import {
  reference,
  validUnitProcess,
} from "../../result-materialization/test-support/process-fixture.mjs";

const execFileAsync = promisify(execFile);

const UNIT_INPUTS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
];
const RESULT_INPUTS = [
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
];
const MODEL_ID = "55555555-5555-4555-8555-555555555555";
const OUTPUT_UNIT_ID = "66666666-6666-4666-8666-666666666666";
const OUTPUT_RESULT_ID = "77777777-7777-4777-8777-777777777777";
const FLOW_REFERENCE = "88888888-8888-4888-8888-888888888888";
const LCIA_METHOD = "99999999-9999-4999-8999-999999999999";
const CALCULATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VERSION = "01.00.000";
const ZURICH_NFD = "Zu\u0308rich";
const ZURICH_NFC = "Z\u00fcrich";
const MONTREAL_NFD = "Montre\u0301al";
const MONTREAL_NFC = "Montr\u00e9al";

test("golden single-<exchange> Process payloads and Candidate LifeCycleModel (lifeCycleModelDataSet) entries pass through dataset-transformation cleanly", async (t) => {
  const fixture = await createGoldenCandidateWithLifecycleModel();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));

  // Candidate containing lifeCycleModelDataSet entries loads cleanly without mangling keys.
  const loaded = await loadCandidate(fixture.candidate, {
    requiredRole: "unit_process",
  });
  const modelKey = `lifecyclemodel:${MODEL_ID}@${VERSION}`;
  assert.equal(loaded.byKey.has(modelKey), true);
  assert.equal(
    loaded.byKey.get(modelKey).canonicalContentHash,
    fixture.modelHash,
  );
  const archivedModel = JSON.parse(
    await readFile(fixture.modelFilePath, "utf8"),
  );
  assert.deepEqual(Object.keys(archivedModel), ["lifeCycleModelDataSet"]);
  assert.equal(
    archivedModel.lifeCycleModelDataSet.lifeCycleModelInformation
      .dataSetInformation["common:UUID"],
    MODEL_ID,
  );

  // Selecting a lifecyclemodel dataset as a weighted-aggregation input fails closed cleanly.
  await assert.rejects(
    loadProcessInputs(
      loaded,
      [modelKey, `process:${UNIT_INPUTS[0]}@${VERSION}`],
      {
        role: "unit_process",
      },
    ),
    (error) => error.code === "transformation_input_role_unsupported",
  );

  // 1. Single-<exchange> Unit Process aggregation preserves all keys and computes exact normalized amounts.
  const unitDraftPath = path.join(fixture.root, "unit-draft.json");
  await writeFile(
    unitDraftPath,
    JSON.stringify(
      buildDraft({
        operationType: "unit-process.weighted-aggregate.v1",
        inputs: UNIT_INPUTS,
        outputUuid: OUTPUT_UNIT_ID,
      }),
    ),
  );
  const unitAnalysis = await analyzeTransformation({
    candidateDir: fixture.candidate,
    dslFile: unitDraftPath,
    outDir: path.join(fixture.root, "unit-analysis"),
  });
  assert.equal(unitAnalysis.analysis.status, "ready");
  const unitFrozen = await freezeTransformation({
    candidateDir: fixture.candidate,
    dslFile: unitDraftPath,
    analysisDir: unitAnalysis.path,
    outDir: path.join(fixture.root, "unit-frozen"),
  });
  const unitExecution = await executeTransformation({
    candidateDir: fixture.candidate,
    specDir: unitFrozen.path,
    outDir: path.join(fixture.root, "unit-execution"),
  });
  assert.equal(unitExecution.receipt.validation.outcome, "passed");
  const unitOutputRaw = await readFile(
    path.join(
      unitExecution.path,
      "canonical-datasets",
      unitExecution.dataset.path,
    ),
    "utf8",
  );
  assert.equal(unitOutputRaw.includes(ZURICH_NFC), true);
  assert.equal(unitOutputRaw.includes(ZURICH_NFD), false);
  const unitOutput = JSON.parse(unitOutputRaw);
  assert.deepEqual(Object.keys(unitOutput), ["processDataSet"]);
  assert.equal(unitOutput.processDataSet["@version"], "1.1");
  assert.equal(unitOutput.processDataSet.exchanges.exchange.length, 1);
  assert.equal(
    unitOutput.processDataSet.exchanges.exchange[0]["@dataSetInternalID"],
    "0",
  );
  assert.equal(
    unitOutput.processDataSet.exchanges.exchange[0].referenceToFlowDataSet[
      "@refObjectId"
    ],
    FLOW_REFERENCE,
  );
  assert.equal(unitOutput.processDataSet.exchanges.exchange[0].location, "GLO");
  assert.equal(
    unitOutput.processDataSet.exchanges.exchange[0].referencesToDataSource
      .referenceToDataSource.length,
    1,
  );

  // 2. Single-<exchange> Result Process aggregation (with single-object LCIAResult) passes cleanly.
  const resultDraftPath = path.join(fixture.root, "result-draft.json");
  await writeFile(
    resultDraftPath,
    JSON.stringify(
      buildDraft({
        operationType: "result-process.weighted-aggregate.v0",
        inputs: RESULT_INPUTS,
        outputUuid: OUTPUT_RESULT_ID,
      }),
    ),
  );
  const resultAnalysis = await analyzeTransformation({
    candidateDir: fixture.candidate,
    dslFile: resultDraftPath,
    outDir: path.join(fixture.root, "result-analysis"),
  });
  assert.equal(resultAnalysis.analysis.status, "ready");
  const resultFrozen = await freezeTransformation({
    candidateDir: fixture.candidate,
    dslFile: resultDraftPath,
    analysisDir: resultAnalysis.path,
    outDir: path.join(fixture.root, "result-frozen"),
  });
  const resultExecution = await executeTransformation({
    candidateDir: fixture.candidate,
    specDir: resultFrozen.path,
    outDir: path.join(fixture.root, "result-execution"),
  });
  assert.equal(resultExecution.receipt.validation.outcome, "passed");
  const resultOutputRaw = await readFile(
    path.join(
      resultExecution.path,
      "canonical-datasets",
      resultExecution.dataset.path,
    ),
    "utf8",
  );
  assert.equal(resultOutputRaw.includes(MONTREAL_NFC), true);
  assert.equal(resultOutputRaw.includes(MONTREAL_NFD), false);
  const resultOutput = JSON.parse(resultOutputRaw);
  assert.deepEqual(Object.keys(resultOutput), ["processDataSet"]);
  assert.equal(resultOutput.processDataSet.exchanges.exchange.length, 1);
  assert.equal(
    Number(resultOutput.processDataSet.exchanges.exchange[0].resultingAmount),
    1,
  );
  assert.equal(resultOutput.processDataSet.LCIAResults.LCIAResult.length, 1);
  assert.equal(
    Number(resultOutput.processDataSet.LCIAResults.LCIAResult[0].meanAmount),
    26,
  );
});

function buildDraft({ operationType, inputs, outputUuid }) {
  const keys = inputs.map((uuid) => `process:${uuid}@${VERSION}`);
  return {
    schemaVersion: "tiangong.release.dataset-transformation-dsl.v0",
    status: "draft",
    operation: {
      type: operationType,
      inputs: keys,
      weighting: {
        mode: "explicit",
        values: {
          [keys[0]]: 0.2,
          [keys[1]]: 0.8,
        },
      },
    },
    output: {
      identity: {
        uuid: outputUuid,
        version: VERSION,
        uri: `https://example.test/process?uuid=${outputUuid}&version=${VERSION}`,
      },
      generatedAt: "2026-12-07T00:00:00.000Z",
    },
    policies: {
      prototypeInput: keys[0],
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
        value: operationType,
        reason: "Golden regression test confirms aggregation target",
      },
      {
        conflictId: "field:name",
        strategy: "rewrite",
        value: {
          baseName: [
            {
              "@xml:lang": "en",
              "#text": `Aggregated ${ZURICH_NFD} ${MONTREAL_NFD}`,
            },
          ],
          treatmentStandardsRoutes: [
            { "@xml:lang": "en", "#text": "golden route" },
          ],
          mixAndLocationTypes: [
            { "@xml:lang": "en", "#text": "production mix, GLO" },
          ],
        },
        reason: "Explicit golden aggregate name",
      },
      {
        conflictId: "field:generalComment",
        strategy: "rewrite",
        value: [
          {
            "@xml:lang": "en",
            "#text": `Golden aggregated comment for ${MONTREAL_NFD}.`,
          },
        ],
        reason: "Explicit golden comment",
      },
      {
        conflictId: "field:geography",
        strategy: "rewrite",
        value: {
          locationOfOperationSupplyOrProduction: { "@location": "GLO" },
        },
        reason: "Explicit golden geography",
      },
      {
        conflictId: "field:annualVolume",
        strategy: "drop",
        reason: "Explicit annual-volume policy for golden fixture",
      },
    ],
  };
}

async function createGoldenCandidateWithLifecycleModel() {
  const root = await mkdtemp(path.join(os.tmpdir(), "golden-transform-"));
  const candidate = path.join(root, "candidate");
  const unitRoot = path.join(root, "unit-package-root");
  const resultRoot = path.join(root, "result-package-root");
  await mkdir(path.join(candidate, "packages"), { recursive: true });
  await mkdir(path.join(unitRoot, "processes"), { recursive: true });
  await mkdir(path.join(resultRoot, "processes"), { recursive: true });
  await mkdir(path.join(resultRoot, "lifecyclemodels"), { recursive: true });

  const sharedSource = reference(
    "source data set",
    "sources",
    "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    "Golden source",
  );
  const entries = [];

  for (const [index, uuid] of UNIT_INPUTS.entries()) {
    const doc = validUnitProcess(uuid, FLOW_REFERENCE, `Unit ${index}`);
    const proc = doc.processDataSet;
    proc.processInformation.geography.locationOfOperationSupplyOrProduction[
      "@location"
    ] = index === 0 ? "CH" : "CA";
    const refExchange = proc.exchanges.exchange[0];
    refExchange.location = "GLO";
    refExchange.meanAmount = String(index === 0 ? 2 : 4);
    refExchange.resultingAmount = String(index === 0 ? 2 : 4);
    refExchange.referencesToDataSource = {
      referenceToDataSource: sharedSource,
    };
    proc.exchanges = { exchange: refExchange };

    const relative = `processes/${uuid}_${VERSION}.json`;
    const bytes = Buffer.from(canonicalJson(doc));
    await writeFile(path.join(unitRoot, relative), bytes);
    entries.push({
      byteSize: bytes.length,
      canonicalContentHash: hashJson(doc),
      datasetType: "process",
      path: relative,
      role: "unit_process",
      sha256: sha256Bytes(bytes),
      uuid,
      version: VERSION,
    });
  }

  for (const [index, uuid] of RESULT_INPUTS.entries()) {
    const doc = validUnitProcess(uuid, FLOW_REFERENCE, `Result ${index}`);
    const proc = doc.processDataSet;
    proc.modellingAndValidation.LCIMethodAndAllocation.typeOfDataSet =
      "LCI result";
    proc.processInformation.geography.locationOfOperationSupplyOrProduction[
      "@location"
    ] = index === 0 ? "CH" : "CA";
    proc.processInformation.dataSetInformation["common:generalComment"] = {
      "@xml:lang": "en",
      "#text": `aggregated LCI/LCIA result generated for ${UNIT_INPUTS[index]}@${VERSION} under calculation ${CALCULATION_ID}.`,
    };
    const refExchange = proc.exchanges.exchange[0];
    refExchange.location = "GLO";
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
          LCIA_METHOD,
          "GWP100",
        ),
        meanAmount: String(index === 0 ? 10 : 30),
      },
    };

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

  // Include a canonical LifeCycleModel (lifeCycleModelDataSet) inside the Candidate.
  const baseUnit = validUnitProcess(
    UNIT_INPUTS[0],
    FLOW_REFERENCE,
    `Model ${ZURICH_NFD}`,
  ).processDataSet;
  const modelDoc = {
    lifeCycleModelDataSet: {
      "@xmlns": "http://eplca.jrc.ec.europa.eu/ILCD/LifeCycleModel/2017",
      "@xmlns:acme": "http://acme.com/custom",
      "@xmlns:common": "http://lca.jrc.it/ILCD/Common",
      "@xmlns:xsi": "http://www.w3.org/2001/XMLSchema-instance",
      "@locations": "../ILCDLocations.xml",
      "@version": "1.1",
      "@xsi:schemaLocation":
        "http://eplca.jrc.ec.europa.eu/ILCD/LifeCycleModel/2017 ../../schemas/ILCD_LifeCycleModelDataSet.xsd",
      lifeCycleModelInformation: {
        dataSetInformation: {
          "common:UUID": MODEL_ID,
          name: structuredClone(
            baseUnit.processInformation.dataSetInformation.name,
          ),
          classificationInformation: structuredClone(
            baseUnit.processInformation.dataSetInformation
              .classificationInformation,
          ),
          referenceToResultingProcess: reference(
            "process data set",
            "processes",
            RESULT_INPUTS[0],
            "Golden resulting process",
          ),
          "common:generalComment": {
            "@xml:lang": "en",
            "#text": `Golden LifeCycleModel for ${ZURICH_NFD}.`,
          },
        },
        quantitativeReference: { referenceToReferenceProcess: 0 },
        technology: {
          processes: {
            processInstance: [
              {
                "@dataSetInternalID": "0",
                "@multiplicationFactor": "1",
                referenceToProcess: reference(
                  "process data set",
                  "processes",
                  UNIT_INPUTS[0],
                  "Golden root unit process",
                ),
              },
            ],
          },
        },
      },
      modellingAndValidation: {
        validation: {
          review: {
            "@type": "Not reviewed",
            "common:referenceToNameOfReviewerAndInstitution": structuredClone(
              baseUnit.administrativeInformation.dataEntryBy[
                "common:referenceToPersonOrEntityEnteringTheData"
              ],
            ),
          },
        },
        complianceDeclarations: structuredClone(
          baseUnit.modellingAndValidation.complianceDeclarations,
        ),
      },
      administrativeInformation: structuredClone(
        baseUnit.administrativeInformation,
      ),
    },
  };
  const modelRelative = `lifecyclemodels/${MODEL_ID}_${VERSION}.json`;
  const modelFilePath = path.join(resultRoot, modelRelative);
  const modelBytes = Buffer.from(canonicalJson(modelDoc));
  const modelHash = hashJson(modelDoc);
  await writeFile(modelFilePath, modelBytes);
  entries.push({
    byteSize: modelBytes.length,
    canonicalContentHash: modelHash,
    datasetType: "lifecyclemodel",
    path: modelRelative,
    role: "lifecycle_model",
    sha256: sha256Bytes(modelBytes),
    uuid: MODEL_ID,
    version: VERSION,
  });

  const unitArchiveName = "TiangongLCA-golden-UnitProcessDatabase.tidas.zip";
  const unitArchive = path.join(candidate, "packages", unitArchiveName);
  await execFileAsync("zip", ["-X", "-q", "-r", unitArchive, "."], {
    cwd: unitRoot,
  });
  const resultArchiveName = "TiangongLCA-golden-ResultDatabase.tidas.zip";
  const resultArchive = path.join(candidate, "packages", resultArchiveName);
  await execFileAsync("zip", ["-X", "-q", "-r", resultArchive, "."], {
    cwd: resultRoot,
  });
  const unitInfo = await readFile(unitArchive);
  const resultInfo = await readFile(resultArchive);
  const packages = [
    {
      path: `packages/${unitArchiveName}`,
      mediaType: "application/zip",
      byteSize: unitInfo.length,
      sha256: await sha256File(unitArchive),
    },
    {
      path: `packages/${resultArchiveName}`,
      mediaType: "application/zip",
      byteSize: resultInfo.length,
      sha256: await sha256File(resultArchive),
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
  return { root, candidate, modelFilePath, modelHash };
}
