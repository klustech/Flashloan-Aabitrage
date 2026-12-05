// Static invariants for deployment manifests that unit tests of the code cannot see.
const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("fs"),
  path = require("path"),
  yaml = require("js-yaml");
const ROOT = path.resolve(__dirname, "../..");
const load = (file) =>
  yaml.loadAll(fs.readFileSync(path.join(ROOT, file), "utf8")).filter(Boolean);

test("the k8s bot runs exactly one signer and never overlaps two during a rollout", () => {
  const deploy = load("k8s/bot-deployment.yaml").find(
    (d) => d.kind === "Deployment"
  );
  assert.equal(deploy.spec.replicas, 1);
  assert.equal(deploy.spec.strategy?.type, "Recreate");
  const env = Object.fromEntries(
    deploy.spec.template.spec.containers[0].env.map((e) => [e.name, e])
  );
  // server/utils/redisClient.js reads only REDIS_URL.
  assert.match(
    env.REDIS_URL?.value || "",
    /^redis:\/\/:\$\(REDIS_PASSWORD\)@redis:6379$/
  );
  const names = Object.keys(env);
  assert.ok(
    names.indexOf("REDIS_PASSWORD") < names.indexOf("REDIS_URL"),
    "$(REDIS_PASSWORD) must be defined first"
  );
});

for (const file of [
  ".github/workflows/deploy-production.yml",
  ".github/workflows/deploy-staging.yml",
]) {
  test(`${path.basename(
    file
  )} rolls out single, digest-pinned image references`, () => {
    const [wf] = load(file),
      build = wf.jobs["build-and-push"];
    for (const [key, value] of Object.entries(build.outputs).filter(([k]) =>
      k.endsWith("-image")
    ))
      assert.match(value, /steps\.images\.outputs\./, key);
    const ids = build.steps.map((s) => s.id);
    for (const id of ["build-bot", "build-ml", "build-frontend", "images"])
      assert.ok(ids.includes(id), id);
    const deployJob = Object.values(wf.jobs).find((j) =>
      (j.steps || []).some((s) => s.id === "set-images")
    );
    const runs = deployJob.steps
      .map((s) => s.run || "")
      .join("\n")
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.doesNotMatch(
      runs,
      /\$\{\{\s*needs\.build-and-push\.outputs\.[a-z]+-image/,
      "pass image refs through env, not inline"
    );
    assert.doesNotMatch(runs, /\bcurl\b/, "node:22-alpine images have no curl");
  });
}

test("production release tagging can push, and only a failed rollout rolls back", () => {
  const [wf] = load(".github/workflows/deploy-production.yml"),
    job = wf.jobs["deploy-production"];
  assert.equal(job.permissions?.contents, "write");
  const rollback = job.steps.find((s) => s.name === "Rollback on failure");
  for (const id of ["set-images", "rollout", "health"])
    assert.match(
      rollback.if,
      new RegExp(`steps\\.${id}\\.outcome == 'failure'`)
    );
});

test("the contract deploy gets every address deploy-production.js requires, matching the validation run", () => {
  const [wf] = load(".github/workflows/deploy-production.yml");
  const step = wf.jobs["deploy-contracts"].steps.find((s) =>
    /deploy:production/.test(s.run || "")
  );
  const script = fs.readFileSync(
    path.join(ROOT, "scripts/deploy-production.js"),
    "utf8"
  );
  for (const [, name] of script.matchAll(/requiredAddress\('([A-Z_]+)'\)/g))
    assert.ok(step.env[name], name);
  const [validation] = load(".github/workflows/backrun-validation.yml");
  assert.equal(
    validation.jobs.full.env.OPERATOR_ADDRESS,
    step.env.OPERATOR_ADDRESS,
    "OPERATOR_ADDRESS is in the profile fingerprint"
  );
});

test("every workflow pins third-party actions to a commit and defaults to a read-only token", () => {
  const dir = path.join(ROOT, ".github/workflows");
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".yml"))) {
    const [wf] = load(`.github/workflows/${file}`);
    assert.deepEqual(wf.permissions, { contents: "read" }, file);
    for (const [name, job] of Object.entries(wf.jobs))
      for (const step of job.steps || [])
        if (step.uses && !step.uses.startsWith("./"))
          assert.match(
            step.uses,
            /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/,
            `${file} ${name}: ${step.uses}`
          );
  }
});
