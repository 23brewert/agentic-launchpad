import type { BaseImageRule } from "@launchpad/core";
import { describe, expect, it } from "vitest";
import { checkCompliance } from "./check.js";
import { parseDockerfile } from "./dockerfile.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const RULES: BaseImageRule[] = [
  { id: "distroless", repository: "gcr.io/distroless/*", tags: [], digests: [], mirrors: [], tiers: [] },
  { id: "python", repository: "docker.io/library/python", tags: ["3.14-slim*"], digests: [], mirrors: [], tiers: [] },
];

const GOOD_DOCKERFILE = `# syntax=docker/dockerfile:1
ARG GO_VERSION=1.27
FROM golang:\${GO_VERSION}@${DIGEST} AS build
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -o /out/app ./cmd/app

FROM gcr.io/distroless/static-debian13:nonroot@${DIGEST}
LABEL org.opencontainers.image.base.name="gcr.io/distroless/static-debian13:nonroot"
COPY --from=build /out/app /app
EXPOSE 8080
USER 65532
ENTRYPOINT ["/app"]
`;

const GOOD_SPEC = `apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: orders }
services:
  - name: api
    image: ghcr.io/example/orders
    port: 8080
    healthCheck: { path: /healthz }
    ingress: { path: / }
    replicas: { dev: 1, prod: 3 }
    uses: [db]
dependencies:
  - name: db
    kind: postgres
`;

const files = (extra: Record<string, string> = {}) => ({
  Dockerfile: GOOD_DOCKERFILE,
  "launchpad.yaml": GOOD_SPEC,
  ".dockerignore": ".git\n.env*\n",
  ...extra,
});

const rules = (report: ReturnType<typeof checkCompliance>) => report.findings.map((f) => `${f.severity}:${f.rule}`);

describe("parseDockerfile", () => {
  it("splits stages, follows continuations and substitutes ARG defaults in FROM", () => {
    const { stages } = parseDockerfile("ARG V=3.14\nFROM python:${V}-slim AS base\nRUN apt-get update \\\n  && apt-get install -y curl\nFROM base\nUSER 10001\n");
    expect(stages.map((s) => s.from)).toEqual(["python:3.14-slim", "base"]);
    expect(stages[0]!.instructions[0]).toMatchObject({ keyword: "RUN", line: 3 });
  });
});

describe("checkCompliance", () => {
  it("passes a compliant Go app with a distroless runtime", () => {
    const report = checkCompliance({ files: files(), baseImageRules: RULES });
    expect(rules(report)).toEqual([]);
    expect(report.compliant).toBe(true);
    expect(report.baseImages).toEqual([
      { file: "Dockerfile", ref: `gcr.io/distroless/static-debian13:nonroot@${DIGEST}`, allowedTiers: ["dev", "test", "stage", "prod"] },
    ]);
  });

  it("flags a typical legacy Python Dockerfile with fixes for each problem", () => {
    const legacy = `FROM python:latest
ENV DB_PASSWORD=hunter2
ADD https://example.com/tool.tar.gz /opt/
COPY .env /app/.env
COPY . /app
EXPOSE 5000
CMD ["python", "/app/main.py"]
`;
    const report = checkCompliance({ files: { "services/web/Dockerfile": legacy }, baseImageRules: RULES });
    expect(rules(report)).toEqual(
      expect.arrayContaining([
        "error:image.tag_pinned",
        "error:secrets.not_in_image",
        "warning:build.no_remote_add",
        "error:runtime.non_root",
        "error:image.allowlisted",
        "warning:image.base_label",
        "warning:build.dockerignore",
        "error:config.present",
      ]),
    );
    expect(report.compliant).toBe(false);
    expect(report.findings.every((f) => f.fix.length > 10)).toBe(true);
    expect(report.findings.find((f) => f.rule === "secrets.not_in_image")).toMatchObject({ file: "services/web/Dockerfile", line: 2 });
  });

  it("requires a numeric non-root UID", () => {
    const named = GOOD_DOCKERFILE.replace("USER 65532", "USER app");
    expect(rules(checkCompliance({ files: files({ Dockerfile: named }), baseImageRules: RULES }))).toContain("error:runtime.non_root");
  });

  it("reports schema problems and secrets in launchpad.yaml", () => {
    const spec = GOOD_SPEC.replace("port: 8080", "port: 9090\n    env: { API_TOKEN: abc }").replace("uses: [db]", "uses: [cache]");
    const report = checkCompliance({ files: files({ "launchpad.yaml": spec }), baseImageRules: RULES });
    expect(report.findings.find((f) => f.rule === "config.valid")?.message).toContain("cache");
    const fixed = spec.replace("uses: [cache]", "uses: [db]");
    expect(rules(checkCompliance({ files: files({ "launchpad.yaml": fixed }), baseImageRules: RULES }))).toEqual(
      expect.arrayContaining(["warning:config.port_matches", "error:secrets.not_in_image"]),
    );
  });

  it("explains that nothing can pass until admins allow base images", () => {
    const report = checkCompliance({ files: files(), baseImageRules: [] });
    expect(report.findings.find((f) => f.rule === "image.allowlisted")?.message).toContain("no allowed base images");
  });

  it("warns when a base image is allowed only in lower tiers", () => {
    const devOnly = [{ ...RULES[0]!, tiers: ["dev" as const, "test" as const] }];
    const report = checkCompliance({ files: files(), baseImageRules: devOnly });
    expect(report.findings.find((f) => f.rule === "image.allowlisted")).toMatchObject({ severity: "warning" });
    expect(report.baseImages[0]!.allowedTiers).toEqual(["dev", "test"]);
  });
});

describe("multi-service advice", () => {
  it("reports service URL mistakes with a fix", () => {
    const spec = GOOD_SPEC.replace("uses: [db]", "uses: [db]\n    env: { PAYMENTS_URL: http://localhost:9000 }");
    const report = checkCompliance({ files: files({ "launchpad.yaml": spec }), baseImageRules: RULES });
    const finding = report.findings.find((f) => f.rule === "config.service_url");
    expect(finding?.severity).toBe("warning");
    expect(finding?.fix).toMatch(/http:\/\/<name>/);
  });

  it("passes on the fix that validate_config suggests for an unknown field", () => {
    const spec = GOOD_SPEC.replace("port: 8080", "ports: [8080]");
    const report = checkCompliance({ files: files({ "launchpad.yaml": spec }), baseImageRules: RULES });
    expect(report.findings.find((f) => f.rule === "config.valid")?.fix).toMatch(/^use port/);
  });
});
