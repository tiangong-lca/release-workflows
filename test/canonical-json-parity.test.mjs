import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as releaseCandidateCommon from "../workflows/release-candidate/lib/common.mjs";
import { writePublicationCatalogFile } from "../workflows/release-candidate/lib/publication-catalog.mjs";
import * as publicationCommon from "../workflows/publication/lib/common.mjs";
import * as materializationCommon from "../workflows/result-materialization/lib/common.mjs";
import * as materializationVersioning from "../workflows/result-materialization/lib/versioning.mjs";
import * as transformationCommon from "../workflows/dataset-transformation/lib/common.mjs";

const ZURICH_NFC = "Z\u00fcrich";
const ZURICH_NFD = "Zu\u0308rich";
const MONTREAL_NFC = "Montr\u00e9al";
const MONTREAL_NFD = "Montre\u0301al";

assert.notEqual(ZURICH_NFD, ZURICH_NFC);
assert.notEqual(MONTREAL_NFD, MONTREAL_NFC);
assert.equal(ZURICH_NFD.normalize("NFC"), ZURICH_NFC);
assert.equal(MONTREAL_NFD.normalize("NFC"), MONTREAL_NFC);

const WORKFLOW_HELPERS = [
  ["release-candidate", releaseCandidateCommon],
  ["publication", publicationCommon],
  ["result-materialization", materializationCommon],
  ["dataset-transformation", transformationCommon],
];

test("canonicalJson and hashJson unify Unicode NFC strings and keys across all four workflows", () => {
  const nfdPayload = {
    location: ZURICH_NFD,
    destination: MONTREAL_NFD,
    [ZURICH_NFD]: {
      [MONTREAL_NFD]: [ZURICH_NFD, MONTREAL_NFD, { nested: ZURICH_NFD }],
    },
    processDataSet: {
      "@version": "1.1",
      processInformation: {
        dataSetInformation: {
          "common:UUID": "11111111-1111-4111-8111-111111111111",
          name: {
            baseName: [
              { "@xml:lang": "de", "#text": `Strommix ${ZURICH_NFD}` },
              { "@xml:lang": "fr", "#text": `Electricite ${MONTREAL_NFD}` },
            ],
          },
        },
      },
    },
  };
  const nfcPayload = {
    location: ZURICH_NFC,
    destination: MONTREAL_NFC,
    [ZURICH_NFC]: {
      [MONTREAL_NFC]: [ZURICH_NFC, MONTREAL_NFC, { nested: ZURICH_NFC }],
    },
    processDataSet: {
      "@version": "1.1",
      processInformation: {
        dataSetInformation: {
          "common:UUID": "11111111-1111-4111-8111-111111111111",
          name: {
            baseName: [
              { "@xml:lang": "de", "#text": `Strommix ${ZURICH_NFC}` },
              { "@xml:lang": "fr", "#text": `Electricite ${MONTREAL_NFC}` },
            ],
          },
        },
      },
    },
  };

  const canonicalOutputs = new Set();
  const hashOutputs = new Set();

  for (const [name, helper] of WORKFLOW_HELPERS) {
    const nfdCanonical = helper.canonicalJson(nfdPayload);
    const nfcCanonical = helper.canonicalJson(nfcPayload);
    assert.equal(
      nfdCanonical,
      nfcCanonical,
      `${name} canonicalJson must normalize NFD strings and keys to NFC`,
    );
    assert.equal(
      nfdCanonical.includes(ZURICH_NFC),
      true,
      `${name} canonicalJson must emit NFC Zürich`,
    );
    assert.equal(
      nfdCanonical.includes(MONTREAL_NFC),
      true,
      `${name} canonicalJson must emit NFC Montréal`,
    );
    assert.equal(
      nfdCanonical.includes(ZURICH_NFD),
      false,
      `${name} canonicalJson must not leak NFD Zürich`,
    );
    assert.equal(
      nfdCanonical.includes(MONTREAL_NFD),
      false,
      `${name} canonicalJson must not leak NFD Montréal`,
    );

    const nfdHash = helper.hashJson(nfdPayload);
    const nfcHash = helper.hashJson(nfcPayload);
    assert.equal(
      nfdHash,
      nfcHash,
      `${name} hashJson must match between NFD and NFC payloads`,
    );

    canonicalOutputs.add(nfdCanonical);
    hashOutputs.add(nfdHash);
  }

  assert.equal(
    materializationVersioning.hashJson(nfdPayload),
    materializationCommon.hashJson(nfcPayload),
    "result-materialization versioning.hashJson must stay identical to common.hashJson",
  );
  assert.equal(
    canonicalOutputs.size,
    1,
    "all four workflows must emit byte-identical canonicalJson",
  );
  assert.equal(
    hashOutputs.size,
    1,
    "all four workflows must compute identical hashJson digests",
  );
});

test("streamed publication-catalog serialization matches NFC canonicalJson", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "catalog-nfc-parity-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const catalog = {
    schemaVersion: "tiangong.release.candidate-publication-catalog.v1",
    canonicalDatasetIndexSha256: "a".repeat(64),
    catalogSetHash: "b".repeat(64),
    datasetCount: 1,
    components: {
      unitProcess: {
        available: true,
        roots: [`process:${ZURICH_NFD}@01.00.000`],
        datasets: [`process:${ZURICH_NFD}@01.00.000`],
      },
      result: { available: false, roots: [], datasets: [] },
    },
    datasets: [
      {
        key: `process:${ZURICH_NFD}@01.00.000`,
        datasetType: "process",
        role: "unit_process",
        uuid: "11111111-1111-4111-8111-111111111111",
        version: "01.00.000",
        path: `processes/${MONTREAL_NFD}.json`,
        sha256: "c".repeat(64),
        canonicalContentHash: "d".repeat(64),
        references: [],
        components: ["unit_process"],
      },
    ],
  };
  const file = path.join(temp, "publication-catalog.json");
  await writePublicationCatalogFile(catalog, file);
  const written = await readFile(file, "utf8");
  assert.equal(written, releaseCandidateCommon.canonicalJson(catalog));
});

test("verified zero-reference dead exports are removed from result-materialization", () => {
  assert.equal("canonicalBytes" in materializationCommon, false);
  assert.equal("indexPrevious" in materializationVersioning, false);
});
