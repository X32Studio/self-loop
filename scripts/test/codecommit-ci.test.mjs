// F-0013, F-0021, D-0016, D-0052, D-0053
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { requiredChecks } from "../lib/check-runs.mjs";
import { classifyAwsError, normalizeCodeBuildBuild } from "../lib/ci-codebuild.mjs";
import { awsPartition, codecommitHost } from "../lib/ci-destination.mjs";
import { verifyLiveDestinationCi } from "../lib/release-receipts.mjs";
import { fakeAws, git, initGitRepo, runNode, skill } from "./helpers.mjs";

const ACCOUNT = "123456789012", OTHER_ACCOUNT = "999999999999", REPO_URL = "https://git-codecommit.us-east-1.amazonaws.com/v1/repos/MyRepo";
const uuid = n => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

function makeBuild({
  project = "verify", n = 1, region = "us-east-1", account = ACCOUNT, repoName = "MyRepo", sourceLocation = null,
  sourceType = "CODECOMMIT", sha = "a".repeat(40), resolvedSourceVersion = undefined, sourceVersion = undefined,
  buildStatus = "SUCCEEDED", startTime = "2026-11-23T08:00:00+04:00", buildBatchArn = undefined, extra = {},
} = {}) {
  const id = `${project}:${uuid(n)}`, loc = sourceLocation ?? `https://${codecommitHost(region)}/v1/repos/${repoName}`;
  const build = {
    id, arn: `arn:${awsPartition(region)}:codebuild:${region}:${account}:build/${id}`, buildNumber: n, projectName: project,
    buildStatus, startTime, source: { type: sourceType, location: loc },
    resolvedSourceVersion: resolvedSourceVersion === undefined ? sha : resolvedSourceVersion,
    ...(sourceVersion !== undefined ? { sourceVersion } : {}), ...(buildBatchArn !== undefined ? { buildBatchArn } : {}), ...extra,
  };
  if (build.resolvedSourceVersion === null) delete build.resolvedSourceVersion;
  return build;
}

const ciGreenCli = (args, env) => runNode("ci-green.mjs", args, { env });
const makeRepo = (url = REPO_URL) => { const r = initGitRepo({ "a.txt": "1\n" }, { remote: url }); return { r, sha: git(r, "rev-parse", "HEAD") }; };
const queryCi = (r, sha, env) => ciGreenCli(["--repo", r, "--sha", sha, "--require", "codebuild/verify"], env);
const queryJson = (r, sha, env) => JSON.parse(queryCi(r, sha, env).stdout);
const awsState = (buildsArr, extra = {}) => ({
  account: ACCOUNT, projects: { verify: { ids: buildsArr.map(b => b.id) } },
  builds: Object.fromEntries(buildsArr.map(b => [b.id, b])), ...extra,
});

test("AC-04..AC-06 & CC-10(d)(f): manual pagination, stop on match, cap at 500, and newer status beats older SUCCEEDED", () => {
  const { r, sha } = makeRepo(), ids = [], builds = {};
  for (let n = 600; n >= 1; n--) { const b = makeBuild({ n, sha: n === 450 ? sha : "b".repeat(40) }); ids.push(b.id); builds[b.id] = b; }
  const aws = fakeAws({ account: ACCOUNT, projects: { verify: { ids } }, builds });
  const res = queryCi(r, sha, aws.env), reading = JSON.parse(res.stdout);
  assert.deepEqual([res.status, reading.ci, reading.runs["codebuild/verify"].id], [0, "success", 450]);
  const listCalls = aws.calls().filter(c => c.argv[0] === "codebuild" && c.argv[1] === "list-builds-for-project");
  assert.equal(listCalls.length, 2);
  assert.ok(listCalls.every(c => c.argv.includes("--max-items=100") && !c.argv.some(a => a.startsWith("--sort-order") || a.startsWith("--next-token") || a === "--no-paginate")));
  assert.ok(listCalls[1].argv.includes("--starting-token=tok_100"));

  aws.clearCalls();
  builds[`verify:${uuid(50)}`] = makeBuild({ n: 50, sha }); builds[`verify:${uuid(450)}`] = makeBuild({ n: 450, sha: "c".repeat(40) });
  aws.serve({ account: ACCOUNT, projects: { verify: { ids } }, builds });
  const miss = queryCi(r, sha, aws.env);
  assert.deepEqual([miss.status, JSON.parse(miss.stdout).ci, aws.calls().filter(c => c.argv[1] === "list-builds-for-project").length], [2, "absent", 5]);
  assert.equal(JSON.parse(spawnSync("aws", ["codebuild", "list-builds-for-project", "--project-name=verify"], { encoding: "utf8", env: aws.env }).stdout).ids.length, 600);
  for (const bad of [["--next-token=x"], ["--no-paginate", "--max-items=100"], ["--sort-order=DESCENDING"]]) {
    assert.notEqual(spawnSync("aws", ["codebuild", "list-builds-for-project", "--project-name=verify", ...bad], { encoding: "utf8", env: aws.env }).status, 0);
  }

  for (const [status, expectedCi] of [["IN_PROGRESS", "pending"], ["FAILED", "failure"]]) {
    const pIds = [], pBuilds = {};
    for (let n = 150; n >= 1; n--) {
      const b = n === 51 ? makeBuild({ n, sha, buildStatus: status }) : n === 50 ? makeBuild({ n, sha, buildStatus: "SUCCEEDED" }) : makeBuild({ n, sha: "b".repeat(40) });
      pIds.push(b.id); pBuilds[b.id] = b;
    }
    const awsP = fakeAws({ account: ACCOUNT, projects: { verify: { ids: pIds } }, builds: pBuilds });
    const pr = queryCi(r, sha, awsP.env);
    assert.deepEqual([pr.status, JSON.parse(pr.stdout).ci, awsP.calls().filter(c => c.argv[1] === "list-builds-for-project").length], [2, expectedCi, 1]);
  }
});

test("AC-07: non-strictly-decreasing buildNumber within a page or across page boundary fails closed as unknown", () => {
  const { r, sha } = makeRepo();
  const r1 = queryJson(r, sha, fakeAws(awsState([makeBuild({ n: 10, sha: "b".repeat(40) }), makeBuild({ n: 12, sha })])).env);
  assert.equal(r1.ci, "unknown"); assert.match(r1.error, /buildNumber ordering violation/); assert.match(r1.missing[0], /buildNumber ordering violation/);

  const page1Ids = [], builds2 = {};
  for (let n = 100; n >= 1; n--) { const b = makeBuild({ n, sha: "b".repeat(40) }); page1Ids.push(b.id); builds2[b.id] = b; }
  const cross = makeBuild({ n: 5, sha, extra: { id: `verify:${uuid(999)}`, arn: `arn:aws:codebuild:us-east-1:${ACCOUNT}:build/verify:${uuid(999)}` } });
  builds2[cross.id] = cross;
  const r2 = queryJson(r, sha, fakeAws({ account: ACCOUNT, projects: { verify: { pages: [{ ids: page1Ids, NextToken: "page_1" }, { ids: [cross.id] }] } }, builds: builds2 }).env);
  assert.equal(r2.ci, "unknown"); assert.match(r2.error, /buildNumber ordering violation/);
});

test("AC-11 & CC-10(b)(c): AWS child env strips AWS_ENDPOINT_URL*, disables prompts/pager, pins region, and uses --flag=value", () => {
  const dirty = {
    AWS_ENDPOINT_URL: "http://evil.invalid", AWS_ENDPOINT_URL_CODEBUILD: "http://evil-cb.invalid", aws_endpoint_url_sts: "http://evil-sts.invalid",
    AWS_CLI_AUTO_PROMPT: "on", AWS_PAGER: "less", AWS_REGION: "ap-south-1", AWS_DEFAULT_REGION: "ap-south-1",
  };
  const { r, sha } = makeRepo("codecommit::us-east-1://ops@MyRepo"), aws = fakeAws(awsState([makeBuild({ n: 5, sha })]));
  assert.equal(queryCi(r, sha, { ...process.env, ...dirty, PATH: aws.env.PATH }).status, 0);
  assert.ok(aws.calls().length >= 3);
  for (const call of aws.calls()) {
    assert.deepEqual(
      [call.env.endpointKeys, call.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS, call.env.AWS_CLI_AUTO_PROMPT, call.env.AWS_PAGER, call.env.AWS_REGION, call.env.AWS_DEFAULT_REGION],
      [[], "true", "off", "", "us-east-1", "us-east-1"],
    );
    assert.ok(call.argv.includes("--profile=ops") && call.argv.includes("--region=us-east-1"));
    for (const tok of call.argv.filter(t => t.startsWith("--"))) assert.ok(tok.includes("="), tok);
  }
  const { r: r2, sha: sha2 } = makeRepo("codecommit://ops@MyRepo");
  aws.clearCalls(); aws.serve({ account: ACCOUNT, profiles: { ops: { region: "us-east-1" } }, projects: { verify: { ids: [] } }, builds: {} });
  const env2 = { ...process.env, ...dirty, PATH: aws.env.PATH }; delete env2.AWS_REGION; delete env2.AWS_DEFAULT_REGION;
  queryCi(r2, sha2, env2);
  const cfgCall = aws.calls().find(c => c.argv[0] === "configure");
  assert.deepEqual([Boolean(cfgCall), cfgCall?.env.endpointKeys, cfgCall?.env.AWS_REGION, cfgCall?.env.AWS_DEFAULT_REGION], [true, [], undefined, undefined]);
});

test("AC-12..AC-14: hostile build IDs/NextToken, mismatched projectName, ARN drift, and cross-account ARN fail closed", () => {
  const { r, sha } = makeRepo();
  for (const badId of ["--endpoint-url=http://evil", `other:${uuid(1)}`]) {
    const aws = fakeAws({ account: ACCOUNT, projects: { verify: { ids: [badId] } }, builds: {} });
    assert.equal(queryJson(r, sha, aws.env).ci, "unknown");
    assert.ok(aws.calls().every(c => !c.argv.some(a => a.includes(badId))) && aws.calls().filter(c => c.argv[1] === "batch-get-builds").length === 0);
  }
  const b = makeBuild({ n: 1, sha: "b".repeat(40) });
  for (const badTok of ["--endpoint-url=http://evil", "tok with space", "tok\nnewline", "tok\x00nul"]) {
    const aws = fakeAws({ account: ACCOUNT, projects: { verify: { pages: [{ ids: [b.id], NextToken: badTok }] } }, builds: { [b.id]: b } });
    const out = queryJson(r, sha, aws.env);
    assert.equal(out.ci, "unknown", JSON.stringify(badTok));
    assert.match(out.error, /invalid NextToken/); assert.match(out.missing[0], /invalid NextToken/);
    assert.ok(aws.calls().every(c => !c.argv.some(a => a.includes(badTok))));
  }
  for (const [label, extra] of [
    ["wrong-projectName", { projectName: "other" }], ["missing-projectName", { projectName: undefined }],
    ["arn-wrong-region", { arn: `arn:aws:codebuild:eu-west-1:${ACCOUNT}:build/verify:${uuid(1)}` }],
    ["arn-wrong-partition", { arn: `arn:aws-cn:codebuild:us-east-1:${ACCOUNT}:build/verify:${uuid(1)}` }],
    ["arn-wrong-uuid", { arn: `arn:aws:codebuild:us-east-1:${ACCOUNT}:build/verify:${uuid(9)}` }],
  ]) {
    const out = queryJson(r, sha, fakeAws(awsState([makeBuild({ n: 1, sha, extra })])).env);
    assert.deepEqual([out.ci, out.ok], ["unknown", false], label);
  }
  const outCross = queryJson(r, sha, fakeAws(awsState([makeBuild({ n: 1, sha, account: OTHER_ACCOUNT })])).env);
  assert.equal(outCross.ci, "unknown");
  assert.ok(outCross.error.includes(OTHER_ACCOUNT) && outCross.error.includes(ACCOUNT));
  assert.ok(outCross.missing[0].includes(OTHER_ACCOUNT) && outCross.missing[0].includes(ACCOUNT));
});

test("AC-15 & AC-16: all CodeCommit URL transports converge to identical canonical identity + DEBT.md entries", () => {
  const expected = { forge: "codecommit", host: "git-codecommit.us-east-1.amazonaws.com", region: "us-east-1", account: ACCOUNT, repository: "MyRepo" };
  for (const url of [
    REPO_URL, "https://git-codecommit-fips.us-east-1.amazonaws.com/v1/repos/MyRepo.git",
    "https://vpce-0123abcd-ef45.git-codecommit.us-east-1.vpce.amazonaws.com/v1/repos/MyRepo",
    "ssh://APKAEXAMPLE12345678@git-codecommit.us-east-1.amazonaws.com/v1/repos/MyRepo",
    "APKAEXAMPLE12345678@git-codecommit.us-east-1.amazonaws.com:v1/repos/MyRepo", "codecommit::us-east-1://MyRepo", "codecommit://MyRepo",
  ]) {
    const { r, sha } = makeRepo(url), aws = fakeAws(awsState([makeBuild({ n: 3, sha })], { profiles: { default: { region: "us-east-1" } } }));
    const env = { ...aws.env }; delete env.AWS_REGION; delete env.AWS_DEFAULT_REGION;
    const res = queryCi(r, sha, env), out = JSON.parse(res.stdout);
    assert.equal(res.status, 0, `${url}: ${res.stderr}`);
    assert.deepEqual({ forge: out.forge, host: out.host, region: out.region, account: out.account, repository: out.repository }, expected, url);
    assert.equal(out.source, "live");
  }
  const debt = readFileSync(join(skill, "DEBT.md"), "utf8");
  assert.match(debt, /D-0053 Option \(a\)/); assert.match(debt, /R-0007-actor-a/);
});

test("AC-17..AC-25: batch builds, unresolved reruns, missing/duplicate builds, tie-break, timestamps, source filtering, and status mappings", () => {
  const { r, sha } = makeRepo(), batchArn = n => `arn:aws:codebuild:us-east-1:${ACCOUNT}:build-batch/verify:${uuid(n)}`;
  const r17 = queryJson(r, sha, fakeAws(awsState([makeBuild({ n: 10, sha, buildBatchArn: batchArn(10) }), makeBuild({ n: 9, sha, buildStatus: "FAILED", buildBatchArn: batchArn(10) })])).env);
  assert.deepEqual([r17.ci, r17.error], ["unknown", "CodeBuild batch builds are not read in batch 1"]);

  const olderOk = makeBuild({ n: 19, sha });
  const aws18 = fakeAws(awsState([makeBuild({ n: 20, sha, resolvedSourceVersion: null, sourceVersion: "refs/heads/main", buildStatus: "IN_PROGRESS" }), olderOk]));
  assert.equal(queryJson(r, sha, aws18.env).ci, "pending");
  aws18.serve(awsState([makeBuild({ n: 20, sha: "d".repeat(40), sourceVersion: "refs/heads/main" }), olderOk]));
  assert.equal(queryJson(r, sha, aws18.env).ci, "success");
  aws18.serve(awsState([makeBuild({ n: 21, sha, resolvedSourceVersion: null, sourceVersion: "refs/heads/main", buildStatus: "IN_PROGRESS", buildBatchArn: batchArn(21) }), olderOk]));
  const rPb = queryJson(r, sha, aws18.env);
  assert.deepEqual([rPb.ci, rPb.error], ["unknown", "CodeBuild batch builds are not read in batch 1"]); assert.match(rPb.missing[0], /batch builds.*not read/);

  for (const [state, re] of [
    [{ account: ACCOUNT, projects: { verify: { ids: [olderOk.id] } }, builds: {} }, /buildsNotFound/],
    [awsState([olderOk], { omitIds: [olderOk.id] }), /exact requested builds/],
    [awsState([olderOk], { extraBuilds: [olderOk] }), /duplicate.*build entry/],
  ]) {
    const res = queryCi(r, sha, fakeAws(state).env), out = JSON.parse(res.stdout);
    assert.deepEqual([res.status, out.ci], [2, "unknown"]);
    assert.match(out.error, re); assert.match(out.missing[0], re);
  }
  assert.equal(queryJson(r, sha, fakeAws(awsState([
    makeBuild({ n: 30, sha, resolvedSourceVersion: null, sourceVersion: sha }),
    makeBuild({ n: 29, sha, resolvedSourceVersion: null, sourceVersion: "main" }),
  ])).env).ci, "absent");

  const tie = requiredChecks([normalizeCodeBuildBuild(makeBuild({ n: 5, sha })), normalizeCodeBuildBuild(makeBuild({ n: 5, sha, buildStatus: "FAILED" }))], ["codebuild/verify"], sha);
  assert.deepEqual([tie.ok, tie.conclusions["codebuild/verify"]], [false, "failure"]);
  assert.equal(queryJson(r, sha, fakeAws(awsState([makeBuild({ n: 7, sha, extra: { buildNumber: undefined } })])).env).ci, "unknown");
  assert.equal(normalizeCodeBuildBuild(makeBuild({ n: 8, sha, startTime: 1700000000.5 })).started_at, "2023-11-14T22:13:20.500Z");
  assert.equal(normalizeCodeBuildBuild(makeBuild({ n: 9, sha, startTime: "2026-11-23T08:00:00+04:00" })).started_at, "2026-11-23T04:00:00.000Z");

  const ignored = [
    makeBuild({ n: 9, sha, repoName: "OtherRepo" }), makeBuild({ n: 8, sha, repoName: "myrepo" }),
    makeBuild({ n: 7, sha, sourceLocation: "https://git-codecommit.eu-west-1.amazonaws.com/v1/repos/MyRepo" }),
    makeBuild({ n: 6, sha, sourceType: "GITHUB", sourceLocation: "https://github.com/o/r" }),
    makeBuild({ n: 5, sha, sourceType: "S3", sourceLocation: "my-bucket/key.zip" }),
    makeBuild({ n: 4, sha, sourceType: "NO_SOURCE", sourceLocation: "" }), makeBuild({ n: 3, sha, sourceType: "CODEPIPELINE", sourceLocation: "" }),
    makeBuild({ n: 2, sha, sourceType: "NO_SOURCE", sourceLocation: "", extra: { secondarySources: [{ type: "CODECOMMIT", location: REPO_URL }] } }),
  ];
  const aws = fakeAws(awsState(ignored));
  assert.equal(queryJson(r, sha, aws.env).ci, "absent");
  for (const loc of ["https://GIT-CODECOMMIT.US-EAST-1.AMAZONAWS.COM/v1/repos/MyRepo.git/", "https://git-codecommit-fips.us-east-1.amazonaws.com/v1/repos/MyRepo.git"]) {
    aws.serve(awsState([makeBuild({ n: 1, sha, sourceLocation: loc })]));
    assert.equal(queryJson(r, sha, aws.env).ci, "success", loc);
  }
  for (const [st, exp] of [["FAILED", "failure"], ["FAULT", "failure"], ["TIMED_OUT", "failure"], ["STOPPED", "failure"], ["IN_PROGRESS", "pending"]]) {
    aws.serve(awsState([makeBuild({ n: 2, sha, buildStatus: st }), makeBuild({ n: 1, sha })]));
    assert.equal(queryJson(r, sha, aws.env).ci, exp, st);
  }
  aws.serve(awsState([makeBuild({ n: 2, sha }), makeBuild({ n: 1, sha, buildStatus: "FAILED" })]));
  assert.equal(queryJson(r, sha, aws.env).ci, "success");
});

test("AC-27 & CC-11: verifyLiveDestinationCi dual-ref account checks and redacted AWS CLI error classification", () => {
  const { r, sha } = makeRepo("codecommit://MyRepo");
  const aws = fakeAws(awsState([makeBuild({ n: 41, sha })], { profiles: { default: { region: "us-east-1" } } }));
  const saved = { PATH: process.env.PATH, AWS_REGION: process.env.AWS_REGION, AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION };
  process.env.PATH = aws.env.PATH; delete process.env.AWS_REGION; delete process.env.AWS_DEFAULT_REGION;
  try {
    const mkRef = (c, p, h, g) => ({ repository: "synthetic://records", commit: c.repeat(40), path: p, sha256: h.repeat(64), gitBlob: g.repeat(40) });
    const certRaw = mkRef("1", "evidence/cert-ci.json", "2", "3"), liveRaw = mkRef("4", "evidence/live-ci.json", "5", "6");
    const cert = { candidate: { tip: sha }, destination: { host: "git-codecommit.us-east-1.amazonaws.com", repository: "MyRepo", requiredChecks: ["codebuild/verify"] }, ci: [{ check: "codebuild/verify", runId: "41", raw: certRaw }] };
    const liveCI = [{ check: "codebuild/verify", runId: "41", raw: liveRaw }];
    const mkRaw = acct => JSON.stringify({ forge: "codecommit", host: "git-codecommit.us-east-1.amazonaws.com", region: "us-east-1", ...(acct !== undefined ? { account: acct } : {}), repository: "MyRepo", sha, ci: "success", ok: true });
    const readFrom = (cA, lA) => ref => { const m = { [certRaw.path]: mkRaw(cA), [liveRaw.path]: mkRaw(lA) }; assert.ok(Object.hasOwn(m, ref.path)); return m[ref.path]; };

    assert.equal(verifyLiveDestinationCi({ repo: r, certificate: cert, liveCI, readRaw: readFrom(ACCOUNT, ACCOUNT) }).ci.account, ACCOUNT);
    for (const [cA, lA] of [[OTHER_ACCOUNT, ACCOUNT], [ACCOUNT, OTHER_ACCOUNT], [undefined, ACCOUNT]]) {
      assert.throws(() => verifyLiveDestinationCi({ repo: r, certificate: cert, liveCI, readRaw: readFrom(cA, lA) }), /account drift/);
    }
    assert.throws(() => verifyLiveDestinationCi({ repo: r, certificate: { ...cert, destination: { ...cert.destination, host: "git-codecommit.eu-west-1.amazonaws.com" } }, liveCI, readRaw: readFrom(ACCOUNT, ACCOUNT) }), /destination identity changed/);
    aws.clearCalls(); process.env.CODE_COMMIT_ENDPOINT = "https://attacker.example";
    try {
      assert.throws(() => verifyLiveDestinationCi({ repo: r, certificate: cert, liveCI, readRaw: readFrom(ACCOUNT, ACCOUNT) }), /CODE_COMMIT_ENDPOINT/);
      assert.deepEqual(aws.calls(), []);
    } finally { delete process.env.CODE_COMMIT_ENDPOINT; }
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.AWS_REGION === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = saved.AWS_REGION;
    if (saved.AWS_DEFAULT_REGION === undefined) delete process.env.AWS_DEFAULT_REGION; else process.env.AWS_DEFAULT_REGION = saved.AWS_DEFAULT_REGION;
  }

  const { r: sr, sha: ssha } = makeRepo("codecommit::us-east-1://secretprof@MyRepo");
  for (const [label, state, re] of [
    ["ExpiredTokenException", { stsError: { status: 254, stderr: "An error occurred (ExpiredTokenException) for profile secretprof secret=MYSECRET" } }, /ExpiredTokenException/],
    ["AccessDeniedException", { account: ACCOUNT, listError: { status: 254, stderr: "AccessDeniedException token=MYSECRET profile=secretprof" } }, /AccessDeniedException/],
    ["ResourceNotFoundException", { account: ACCOUNT, projects: { verify: null } }, /ResourceNotFoundException/],
    ["invalid-json", { account: ACCOUNT, stsRaw: "not json at all" }, /invalid JSON/],
    ["non-object-array", { account: ACCOUNT, stsRaw: "[]" }, /non-object JSON/],
    ["non-object-null", { account: ACCOUNT, stsRaw: "null" }, /non-object JSON/],
    ["non-object-number", { account: ACCOUNT, stsRaw: "42" }, /non-object JSON/],
    ["ids-not-array", { account: ACCOUNT, projects: { verify: { listRaw: '{"ids":"not-an-array"}' } } }, /invalid ids/],
  ]) {
    const out = queryJson(sr, ssha, fakeAws(state).env);
    assert.deepEqual([out.ci, out.ok, out.runs], ["unknown", false, null], label);
    assert.match(out.error, re, label); assert.match(out.missing[0], re, label);
    assert.doesNotMatch(JSON.stringify(out), /secretprof|MYSECRET/, label);
  }
  const noAws = queryJson(sr, ssha, { ...process.env, PATH: "/usr/bin:/bin" });
  assert.equal(noAws.ci, "unknown"); assert.match(noAws.error, /ENOENT/); assert.doesNotMatch(JSON.stringify(noAws), /secretprof/);
  assert.equal(classifyAwsError("sts get-caller-identity", { code: "ETIMEDOUT" }), "aws CLI timed out");
  assert.equal(classifyAwsError("sts get-caller-identity", { code: "ENOENT" }), "aws CLI not found (ENOENT)");
  assert.equal(classifyAwsError("codebuild batch-get-builds", { stderr: "Throttling secret=abc" }), "aws codebuild batch-get-builds failed (Throttling)");
  assert.equal(classifyAwsError("sts get-caller-identity", { status: 255, stderr: "secret=abc" }), "aws sts get-caller-identity exited 255");
});
