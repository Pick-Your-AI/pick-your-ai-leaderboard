import test from "node:test";
import assert from "node:assert/strict";
import {
  assertAllowedProductionViteEnvKeys,
  assertProductionUiMode,
  documentHeaders,
  documentPolicy,
  documentPolicyForApiBase,
  resolveAllowIndexing,
  resolveProductionControlsBase,
  validateProductionBuildEnv,
} from "../security-policy.ts";

test("production CSP has no executable inline, external, image or embedding allowance", () => {
  const rules = new Map(
    documentPolicy.split("; ").map((rule) => {
      const [name, ...values] = rule.split(" ");
      return [name, values.join(" ")];
    }),
  );
  for (const name of [
    "default-src",
    "script-src-attr",
    "img-src",
    "object-src",
    "base-uri",
    "frame-src",
    "worker-src",
  ]) {
    assert.equal(rules.get(name), "'none'");
  }
  for (const name of ["script-src", "style-src", "font-src", "connect-src", "form-action"]) {
    assert.equal(rules.get(name), "'self'");
  }
  assert.equal(rules.has("frame-ancestors"), false);
  assert.equal(documentHeaders["Content-Security-Policy"], "frame-ancestors 'none'");
  assert.equal(documentHeaders["X-Content-Type-Options"], "nosniff");
  assert.equal(documentHeaders["Referrer-Policy"], "no-referrer");
});

test("only the exact normalized HTTPS API origin gains a connection allowance", () => {
  for (const value of [undefined, "", "/api/v1", "api/v1", "/approved_api/v2/"]) {
    assert.equal(documentPolicyForApiBase(value), documentPolicy);
  }
  for (const [base, origin] of [
    ["https://api.example.invalid/api/v1", "https://api.example.invalid"],
    ["HTTPS://API.EXAMPLE.INVALID:443/api/v1/", "https://api.example.invalid"],
    ["https://api.example.invalid:8443/public/v1", "https://api.example.invalid:8443"],
    ["https://127.0.0.1:8443/api/v1", "https://127.0.0.1:8443"],
  ]) {
    assert.equal(
      documentPolicyForApiBase(base),
      documentPolicy.replace("connect-src 'self'", `connect-src 'self' ${origin}`),
    );
  }
});

test("ambiguous or unsafe build configuration cannot become a CSP source", () => {
  for (const value of [
    "http://api.example.invalid/api/v1",
    "//api.example.invalid/api/v1",
    "https:api.example.invalid/api/v1",
    "https:///api.example.invalid/api/v1",
    "https://user:password@api.example.invalid/api/v1",
    "https://api.example.invalid/api/v1?token=x",
    "https://api.example.invalid/api/v1?",
    "https://api.example.invalid/api/v1#fragment",
    "https://api.example.invalid/api/v1#",
    "https://api.example.invalid//api/v1",
    "https://api.example.invalid/api//v1",
    "https://api.example.invalid./api/v1",
    "https://api.example.invalid/api/%2Fv1",
    "https://api.example.invalid/",
    "https://*.example.invalid/api/v1",
    "https://api.example.invalid;script-src/api/v1",
    "https://api.example.invalid/api/v1; script-src *",
    "https://api.example.invalid\\api\\v1",
    "https://api.example.invalid/\napi/v1",
    " https://api.example.invalid/api/v1",
    "https://api.example.invalid:99999/api/v1",
    "https://[::1]/api/v1",
    "data:text/plain,api/v1",
    "javascript:alert(1)",
    "/api//v1",
    "/api/v1//",
    "/api/v1?x",
    "/api/v1#x",
    "///api/v1",
  ])
    assert.throws(() => documentPolicyForApiBase(value), /Invalid VITE_PUBLIC_API_BASE/, value);
});

test("production build env defaults to /api/v1, /controls, connect-src 'self', and noindex", () => {
  const resolved = validateProductionBuildEnv({});
  assert.equal(resolved.apiBase, "/api/v1");
  assert.equal(resolved.controlsBase, "/controls");
  assert.equal(resolved.controlsEnabled, true);
  assert.equal(resolved.indexingAllowed, false);
  assert.equal(resolved.policy, documentPolicy);
  assert.ok(resolved.policy.includes("connect-src 'self';"));

  const indexed = validateProductionBuildEnv({
    VITE_PUBLIC_API_BASE: "/api/v1",
    VITE_PUBLIC_CONTROLS_BASE: "/controls",
    VITE_UI_MODE: "api",
    VITE_ALLOW_INDEXING: "1",
  });
  assert.equal(indexed.indexingAllowed, true);
  assert.equal(indexed.controlsEnabled, true);

  const withoutControls = validateProductionBuildEnv({ VITE_PUBLIC_CONTROLS_BASE: "" });
  assert.equal(withoutControls.controlsBase, "");
  assert.equal(withoutControls.controlsEnabled, false);
});

test("VITE_ALLOW_INDEXING, VITE_UI_MODE, VITE_PUBLIC_CONTROLS_BASE, and VITE_* allowlist fail closed", () => {
  for (const value of [undefined, "", "0"]) assert.equal(resolveAllowIndexing(value), false);
  assert.equal(resolveAllowIndexing("1"), true);
  for (const invalid of ["true", "false", "yes", "2", " 1", "1 "]) {
    assert.throws(() => resolveAllowIndexing(invalid), /Invalid VITE_ALLOW_INDEXING/);
  }

  for (const ok of [undefined, "", "api"]) assert.doesNotThrow(() => assertProductionUiMode(ok));
  for (const forbidden of ["prototype", "PROTOTYPE", " prototype ", "fixture"]) {
    assert.throws(() => assertProductionUiMode(forbidden), /Invalid VITE_UI_MODE/);
  }

  assert.equal(resolveProductionControlsBase(undefined), "/controls");
  assert.equal(resolveProductionControlsBase(""), "");
  assert.equal(resolveProductionControlsBase("/controls"), "/controls");
  assert.equal(
    resolveProductionControlsBase("https://accounts.example.invalid/controls"),
    "https://accounts.example.invalid/controls",
  );
  for (const badControls of [
    "http://accounts.example.invalid/controls",
    "javascript:alert(1)",
    "https://user:pass@accounts.example.invalid/controls",
    "/controls?token=1",
  ]) {
    assert.throws(() => resolveProductionControlsBase(badControls), /Invalid VITE_PUBLIC_CONTROLS_BASE/);
  }

  assert.throws(
    () => assertAllowedProductionViteEnvKeys({ VITE_GITHUB_TOKEN: "synthetic-secret-value-never-logged" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Disallowed build environment variable "VITE_GITHUB_TOKEN"/);
      assert.ok(!error.message.includes("synthetic-secret-value-never-logged"));
      return true;
    },
  );

  assert.throws(
    () => assertAllowedProductionViteEnvKeys({ DATABASE_URL: "postgres://never-leak" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Disallowed build environment variable "DATABASE_URL"/);
      assert.ok(!error.message.includes("never-leak"));
      return true;
    },
  );
});
